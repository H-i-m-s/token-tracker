// 同步逐行流式扫描单个会话 JSONL：不把整份文件读进内存，按行喂给流量累加器，
// 同时产出与旧 scanSessionFile 同口径的会话登记、轮次（turns）与逐次调用（calls）。
//
// 两套入口共用这一份解析状态机：
//   · scanSessionStream     从文件 0 全量扫到尾，旧调用/测试行为不变，并返回可续扫 state。
//   · scanSessionIncremental 从 state.offset 接着扫新增字节，只消费完整 `\n` 行；行中
//     截断的尾巴留到下次（不推进偏移、不提交部分 JSON 行）。
//
// 状态（进程内 LRU，默认 16 个会话）只保留轻量元数据：计数器、当前未完成轮次、
// 流量累加器的 byId 字节元数据 / calls / mediaEntries，不存 session 原文。
//
// 拆轮与 token 口径镜像 runtime/engine/index.js 的 scanSessionFile（turn-calls.js 是同一套规则的镜像）：
//   · 被认领的 user message 开新轮（seq 从 1 递增）；后续已认领 assistant 归当前轮；
//     文件末尾未收尾的一轮也收。
//   · 已认领、未失败、带 usage 的 assistant 累加轮 token；calls = 未失败 assistant 数（含无 usage），
//     failedCalls = 失败 assistant 数。
//   · 流量由 createSessionTrafficAccumulator 整份文件统一算（沿 parentId 走上下文、system 文件级合计、
//     compaction 摘要 + 保留尾部、生成媒体回执文件大小），扫完再按 entry id 回填轮与逐次调用。
//     增量续扫复用同一累加器的轻量元数据：旧调用 byCall/media 值变了（如插了新 system 行导致
//     sysBytes 变化、媒体文件大小变化、重复 id 覆盖）会返回 MISMATCH，由调用方退回全量。
import fs from "node:fs";
import crypto from "node:crypto";
import { createSessionTrafficAccumulator } from "./traffic.js";

const DEFAULT_CHUNK_SIZE = 1024 * 1024;
export const SCAN_STATE_LIMIT = 16;
const FINGERPRINT_WINDOW = 4096;
const NEWLINE = 0x0a;

function tokVal(v) {
  if (v == null) return 0;
  if (typeof v === "number") return v;
  if (typeof v === "object") return v.totalTokens || 0;
  return 0;
}

function parseTs(ts) {
  if (!ts) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

// 本地时区取日（与 index.js localDayOf / turns-store 同写法）；无效给 "unknown"。
function localDayOf(ts) {
  const d = parseTs(ts);
  if (!d) return "unknown";
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// 本地小时（0–23）；无效给 null。
function localHourOf(ts) {
  const d = parseTs(ts);
  return d ? d.getHours() : null;
}

// 间隔 = 本条消息时间 − 上一条已认领 message 行时间（任何 role）；>=100ms 且 <600000ms 才给数字。
function gapMsOf(evTs, prevEvTs) {
  if (!Number.isFinite(evTs) || !Number.isFinite(prevEvTs)) return null;
  const d = evTs - prevEvTs;
  return d >= 100 && d < 600000 ? d : null;
}

function isAssistantFailed(m) {
  return m.stopReason === "error" || m.isError === true || !!m.errorMessage;
}

function normalizeConfig({ filePath, fileName, key, agent, type, channel } = {}) {
  return {
    filePath, fileName, key, agent, type,
    channel: channel ?? null,
  };
}

function createScanState(config) {
  return {
    ...config,
    skippedLines: 0,
    messageCount: 0,
    assistantCount: 0,
    firstAt: null,
    lastAt: null,
    currentProvider: null,
    lastModel: null,
    currentTurn: null,
    pendingMediaIds: [],
    turnCount: 0,
    lastTurnRow: null,
    callNo: 0,
    prevMsgTs: NaN,
    traffic: createSessionTrafficAccumulator(),
    // 已提交（或全量已扫）的字节偏移/尾行状态；增量只从这里往后读。
    offset: 0,
    tailNoNewline: false,
    headHash: "",
    tailHash: "",
    // 文件身份与指纹：替换 / 截断 / 原地改写同一个 inode 都要退回全量。
    dev: null,
    ino: null,
    birthtimeMs: null,
    lastByCall: null,
    lastMedia: null,
  };
}

const TURN_ROW_KEYS = [
  "sessionKey", "seq", "at", "day", "agent", "type", "provider", "model",
  "total", "input", "output", "cacheRead", "cacheWrite", "reasoning",
  "calls", "failedCalls", "upText", "upImage", "downText", "downMedia",
  "elapsedMs", "origin",
];

function turnRowsEqual(a, b) {
  if (!a || !b) return false;
  for (const k of TURN_ROW_KEYS) if (a[k] !== b[k]) return false;
  return true;
}

function makeTurnRow(turn, keyByConfig, byCall, media) {
  let upText = 0, upImage = 0, downText = 0;
  for (const id of turn._callIds || []) {
    if (id == null) continue;
    const raw = byCall.get(id);
    if (!raw) continue;
    upText += raw.upText;
    upImage += raw.upImage;
    downText += raw.downText;
  }
  let downMedia = 0;
  for (const id of turn._mediaIds || []) {
    if (id != null) downMedia += media.get(id) || 0;
  }
  const elapsedMs = Number.isFinite(turn._firstTs) && Number.isFinite(turn._lastTs)
    ? turn._lastTs - turn._firstTs : null;
  return {
    sessionKey: keyByConfig,
    seq: turn.seq,
    at: turn.at,
    day: turn.day,
    agent: turn.agent,
    type: turn.type,
    provider: turn.provider,
    model: turn.model,
    total: turn.total,
    input: turn.input,
    output: turn.output,
    cacheRead: turn.cacheRead,
    cacheWrite: turn.cacheWrite,
    reasoning: turn.reasoning,
    calls: turn.calls,
    failedCalls: turn.failedCalls,
    upText,
    upImage,
    downText,
    downMedia,
    elapsedMs,
    origin: "scan",
  };
}

function oldTrafficChanged(prevByCall, prevMedia, byCall, media) {
  if (prevByCall) {
    for (const [id, a] of prevByCall) {
      const b = byCall.get(id);
      if (!b) return true;
      if (a.upText !== b.upText || a.upImage !== b.upImage || a.downText !== b.downText || !!a.failed !== !!b.failed) {
        return true;
      }
    }
  }
  if (prevMedia) {
    for (const [id, a] of prevMedia) {
      const b = media.get(id);
      if (b == null || b !== a) return true;
    }
  }
  return false;
}

/**
 * 核心解析状态机：full / incremental 都从同一份 state 往前走。
 */
function createParser(state, config, { claim, mode }) {
  const key = config.key;
  const prevCurrentTurn = mode === "incremental" ? state.currentTurn : null;
  const prevLastTurnRow = mode === "incremental" ? state.lastTurnRow : null;
  const prevByCall = mode === "incremental" ? state.lastByCall : null;
  const prevMedia = mode === "incremental" ? state.lastMedia : null;
  const closedTurns = [];
  const newCalls = [];

  function handleLine(line) {
    if (!line) return;
    let p;
    try {
      p = JSON.parse(line);
    } catch {
      state.skippedLines++;
      return;
    }
    // 所有解析成功的 entry 都进流量累加器；去重跳过的行仍属于文件上下文。
    state.traffic.add(p);
    if (!p || typeof p !== "object") return;

    const isMessage = p.type === "message" && !!p.message;
    const isDeferred = p.type === "custom" && p.customType === "hana-deferred-result";
    // 分叉文件会把回执与消息整行复制：同一 entry id 只让一个文件认领。
    if ((isMessage || isDeferred) && typeof p.id === "string" && p.id && typeof claim === "function") {
      if (!claim(p.id)) return;
    }

    if (p.type === "model_change" && p.provider) {
      state.currentProvider = p.provider;
      state.lastModel = null;
      return;
    }

    if (isDeferred) {
      if (state.currentTurn) state.currentTurn._mediaIds.push(p.id);
      else state.pendingMediaIds.push(p.id);
      return;
    }

    if (p.type !== "message" || !p.message) return;
    const m = p.message;
    const ts = p.timestamp || m.timestamp || "";
    const evTs = ts ? new Date(ts).getTime() : NaN;

    if (!state.firstAt) state.firstAt = ts;
    state.lastAt = ts;
    state.messageCount++;

    if (m.role === "user") {
      if (state.currentTurn) closedTurns.push(state.currentTurn);
      state.turnCount += 1;
      state.currentTurn = {
        seq: state.turnCount,
        at: ts,
        day: localDayOf(ts),
        agent: config.agent,
        type: config.type,
        provider: "",
        model: "",
        total: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        calls: 0,
        failedCalls: 0,
        upText: 0,
        upImage: 0,
        downText: 0,
        downMedia: 0,
        elapsedMs: null,
        _firstTs: evTs,
        _lastTs: evTs,
        _mediaIds: state.pendingMediaIds,
        _callIds: [],
      };
      state.pendingMediaIds = [];
    }

    if (m.role === "assistant") {
      const failed = isAssistantFailed(m);
      const u = m.usage || null;
      if (u && !failed) state.assistantCount++;

      if (state.currentTurn) {
        if (!failed) {
          state.currentTurn.calls++;
          if (!state.currentTurn.model) {
            state.currentTurn.model = m.model || "";
            state.currentTurn.provider = m.provider || "";
          }
          if (u) {
            const inp = tokVal(u.input);
            const out = tokVal(u.output);
            state.currentTurn.total += u.totalTokens ?? (inp + out);
            // 轮 input 含命中：未命中 + 命中缓存（与旧 conversations.inTokens 同口径）。
            state.currentTurn.input += inp + tokVal(u.cacheRead);
            state.currentTurn.output += out;
            state.currentTurn.cacheRead += u.cacheRead || 0;
            state.currentTurn.cacheWrite += u.cacheWrite || 0;
            state.currentTurn.reasoning += tokVal(u.reasoning);
          }
        } else {
          state.currentTurn.failedCalls++;
        }
      }

      const provider = m.provider || state.currentProvider || "";
      const model = m.model || "unknown";
      if (!failed && u) {
        // 模型变了但没有 model_change 事件 → 不知道供应商，不归属后续调用。
        if (state.lastModel !== null && state.lastModel !== model) state.currentProvider = null;
        state.lastModel = model;
      }

      const input = u ? tokVal(u.input) : 0;
      const output = u ? tokVal(u.output) : 0;
      const gap = gapMsOf(evTs, state.prevMsgTs);
      state.callNo += 1;
      const call = {
        sessionKey: key,
        turnNo: state.currentTurn ? state.currentTurn.seq : 0,
        callNo: state.callNo,
        entryId: p.id ?? null,
        at: ts,
        day: localDayOf(ts),
        hour: localHourOf(ts),
        agent: config.agent,
        type: config.type,
        provider,
        model,
        failed: !!failed,
        hasUsage: u ? 1 : 0,
        input,
        output,
        cacheRead: u ? (u.cacheRead || 0) : 0,
        cacheWrite: u ? (u.cacheWrite || 0) : 0,
        reasoning: u ? tokVal(u.reasoning) : 0,
        total: u ? (u.totalTokens ?? (input + output)) : 0,
        upText: 0,
        upImage: 0,
        downText: 0,
        gapMs: gap,
        durationMs: gap,
        cost: u ? (Number(u.cost?.total) || 0) : 0,
      };
      newCalls.push(call);
      if (state.currentTurn) state.currentTurn._callIds.push(call.entryId);
    }

    if (state.currentTurn) state.currentTurn._lastTs = evTs;
    state.prevMsgTs = evTs;
  }

  /** @returns {{ok:false,code:"INCREMENTAL_MISMATCH",message:string}|{ok:true,turns:Array<object>,calls:Array<object>}} */
  function finish() {
    const { byCall, media } = state.traffic.finish();

    for (const c of newCalls) {
      const raw = c.entryId != null ? byCall.get(c.entryId) : null;
      if (raw) {
        c.upText = raw.upText;
        c.upImage = raw.upImage;
        c.downText = raw.downText;
      }
    }

    if (mode === "incremental" && oldTrafficChanged(prevByCall, prevMedia, byCall, media)) {
      return {
        ok: false,
        code: "INCREMENTAL_MISMATCH",
        message: "旧调用/媒体流量值发生变化，退回全量重扫",
      };
    }

    const candidates = [];
    for (const t of closedTurns) candidates.push(t);
    if (state.currentTurn) candidates.push(state.currentTurn);

    const turns = [];
    let finalCurrentRow = null;
    for (const t of candidates) {
      const row = makeTurnRow(t, key, byCall, media);
      const prevRow = t === prevCurrentTurn ? prevLastTurnRow : null;
      if (prevRow && turnRowsEqual(prevRow, row)) {
        if (t === state.currentTurn) finalCurrentRow = row;
        continue;
      }
      turns.push(row);
      if (t === state.currentTurn) finalCurrentRow = row;
    }

    state.lastByCall = byCall;
    state.lastMedia = media;
    state.lastTurnRow = finalCurrentRow;
    return { ok: true, turns, calls: newCalls };
  }

  return { handleLine, finish };
}

function hashRange(fd, pos, len) {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, buf, got, len - got, pos + got);
    if (!n) break;
    got += n;
  }
  return crypto.createHash("sha1").update(buf.subarray(0, got)).digest("hex");
}

function fileFingerprint(fd, offset) {
  if (!offset) return { headHash: "", tailHash: "" };
  const len = Math.min(FINGERPRINT_WINDOW, offset);
  return {
    headHash: hashRange(fd, 0, len),
    tailHash: hashRange(fd, offset - len, len),
  };
}

function readByte(fd, pos) {
  const buf = Buffer.allocUnsafe(1);
  const n = fs.readSync(fd, buf, 0, 1, pos);
  return n === 1 ? buf[0] : -1;
}

function buildFileRow(state, config, stat) {
  const title = (String(config.fileName || "").match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || "unknown";
  return {
    key: config.key,
    agent: config.agent,
    type: config.type,
    channel: config.channel || null,
    filePath: config.filePath,
    fileName: config.fileName,
    mtime: stat.mtimeMs,
    size: stat.size,
    firstAt: state.firstAt,
    lastAt: state.lastAt,
    title,
    messageCount: state.messageCount,
    assistantCount: state.assistantCount,
    skippedLines: state.skippedLines,
    origin: "scan",
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 从 fd 的 startOffset 读新增字节并喂给解析器。
 * full 模式：读到 EOF，尾部无换行也按旧口径消费一次。
 * incremental 模式：只消费完整 `\n` 行；尾部无换行的完整 JSON 行也消费（与全量一致），
 * 解析不了的尾巴留给下一次。
 */
function readAndFeed({ fd, state, parser, mode, chunkSize }) {
  const start = state.offset;
  const size = Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : DEFAULT_CHUNK_SIZE;
  const buf = Buffer.allocUnsafe(size);

  let readPos = start;
  let lastCompleteOffset = start;
  let tailNoNewline = !!state.tailNoNewline;
  let parts = [];
  let partsLen = 0;
  let consumedAny = false;
  if (mode === "incremental" && state.tailNoNewline) {
    // 校验阶段已确认 offset 处是 \n：把上轮无换行尾行的终结符吃掉。
    readPos = start + 1;
    lastCompleteOffset = start + 1;
    tailNoNewline = false;
    consumedAny = true;
  }

  const consumeLine = (lineBuf) => {
    parser.handleLine(lineBuf.toString("utf8"));
  };

  while (true) {
    const n = fs.readSync(fd, buf, 0, size, readPos);
    if (n <= 0) break;
    const chunkBase = readPos;
    readPos += n;
    const view = buf.subarray(0, n);
    let cursor = 0;
    while (true) {
      const idx = view.indexOf(NEWLINE, cursor);
      if (idx < 0) break;
      const seg = view.subarray(cursor, idx);
      let lineBuf;
      if (partsLen === 0) {
        lineBuf = seg;
      } else {
        parts.push(seg);
        lineBuf = Buffer.concat(parts, partsLen + seg.length);
        parts = [];
        partsLen = 0;
      }
      consumeLine(lineBuf);
      lastCompleteOffset = chunkBase + idx + 1;
      tailNoNewline = false;
      consumedAny = true;
      cursor = idx + 1;
    }
    if (cursor < n) {
      // buf 下一轮会被覆写：跨块的残行必须拷贝。
      const rest = Buffer.from(view.subarray(cursor));
      parts.push(rest);
      partsLen += rest.length;
    }
  }

  if (mode === "full") {
    if (partsLen > 0) {
      const lineBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLen);
      consumeLine(lineBuf);
      consumedAny = true;
      tailNoNewline = true;
    } else {
      tailNoNewline = false;
    }
    lastCompleteOffset = readPos;
  } else if (partsLen > 0) {
    const lineBuf = parts.length === 1 ? parts[0] : Buffer.concat(parts, partsLen);
    const text = lineBuf.toString("utf8");
    let complete = false;
    try {
      if (text.trim() !== "") {
        JSON.parse(text);
        complete = true;
      }
    } catch {}
    if (complete) {
      parser.handleLine(text);
      lastCompleteOffset = readPos;
      tailNoNewline = true;
      consumedAny = true;
    }
  } else {
    tailNoNewline = false;
  }

  return { readPos, lastCompleteOffset, tailNoNewline, consumedAny };
}

/**
 * 同步逐行流式扫描一个会话 JSONL（全量）。
 * 返回的 state 可交给 scanSessionIncremental 继续续扫。
 */
export function scanSessionStream({
  filePath,
  fileName,
  key,
  agent,
  type,
  channel,
  claim,
  log,
  chunkSize = DEFAULT_CHUNK_SIZE,
} = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (e) {
    return { ok: false, code: "STAT_FAILED", message: e?.message || String(e) };
  }
  if (!stat.isFile()) {
    return { ok: false, code: "READ_FAILED", message: `不是普通文件：${filePath}` };
  }

  const config = normalizeConfig({ filePath, fileName, key, agent, type, channel });
  const state = createScanState(config);
  const parser = createParser(state, config, { claim, mode: "full" });
  let fd = null;
  let read;
  try {
    fd = fs.openSync(filePath, "r");
    read = readAndFeed({ fd, state, parser, mode: "full", chunkSize });
  } catch (e) {
    try { if (fd != null) fs.closeSync(fd); } catch {}
    try { log?.warn?.(`[token-tracker] scanSessionStream 读取失败：${fileName || filePath} — ${e?.message || e}`); } catch {}
    return { ok: false, code: "READ_FAILED", message: e?.message || String(e) };
  }

  let out;
  try {
    out = parser.finish();
    if (!out.ok) {
      // 全量模式不会走 mismatch；防御性兜底。
      throw new Error(out.message || "扫描失败");
    }
    state.offset = read.lastCompleteOffset;
    state.tailNoNewline = read.tailNoNewline;
    state.dev = stat.dev;
    state.ino = stat.ino;
    state.birthtimeMs = stat.birthtimeMs;
    const fp = fileFingerprint(fd, state.offset);
    state.headHash = fp.headHash;
    state.tailHash = fp.tailHash;
  } catch (e) {
    try { if (fd != null) fs.closeSync(fd); } catch {}
    try { log?.warn?.(`[token-tracker] scanSessionStream 解析失败：${fileName || filePath} — ${e?.message || e}`); } catch {}
    return { ok: false, code: "READ_FAILED", message: e?.message || String(e) };
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  const file = buildFileRow(state, config, stat);
  return { ok: true, file, turns: out.turns, calls: out.calls, state };
}

/**
 * 从已有 state 续扫。只有校验通过（同一文件、只增长、完整行边界、前缀/尾部指纹一致）
 * 才读取新增字节；否则返回 INCREMENTAL_MISMATCH，由调用方回退全量。
 *
 * 成功时：
 *   · unchanged=true：没有任何字节被提交（touch / 尾巴仍不完整），turns/calls 为空。
 *   · unchanged=false：file 为本轮新元数据，turns 为新增/变化轮次，calls 为新增调用。
 * state 会被原地推进；调用方必须在数据库事务提交成功后才保留它，失败时丢弃该 state。
 */
export function scanSessionIncremental({
  state,
  filePath,
  fileName,
  key,
  agent,
  type,
  channel,
  claim,
  log,
  chunkSize = DEFAULT_CHUNK_SIZE,
} = {}) {
  if (!state || typeof state !== "object" || !state.traffic) {
    return { ok: false, code: "INCREMENTAL_MISMATCH", message: "缺少可续扫状态" };
  }
  if (String(fileName || "").includes(".repair.jsonl")) {
    return { ok: false, code: "INCREMENTAL_MISMATCH", message: "repair 文件退回全量" };
  }
  const config = normalizeConfig({ filePath, fileName, key, agent, type, channel });
  for (const k of ["key", "filePath", "fileName", "agent", "type", "channel"]) {
    if (state[k] !== config[k]) {
      return { ok: false, code: "INCREMENTAL_MISMATCH", message: `续扫状态与文件不匹配：${k}` };
    }
  }

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (e) {
    return { ok: false, code: "STAT_FAILED", message: e?.message || String(e) };
  }
  if (!stat.isFile()) {
    return { ok: false, code: "READ_FAILED", message: `不是普通文件：${filePath}` };
  }

  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");

    if (stat.size < state.offset) {
      return { ok: false, code: "INCREMENTAL_MISMATCH", message: "文件变小/被截断" };
    }
    if (state.dev != null && (stat.dev !== state.dev || stat.ino !== state.ino || stat.birthtimeMs !== state.birthtimeMs)) {
      return { ok: false, code: "INCREMENTAL_MISMATCH", message: "文件身份变化（替换）" };
    }
    const fp = fileFingerprint(fd, state.offset);
    if (fp.headHash !== state.headHash || fp.tailHash !== state.tailHash) {
      return { ok: false, code: "INCREMENTAL_MISMATCH", message: "已读前缀/尾部指纹不一致" };
    }
    if (state.tailNoNewline && stat.size > state.offset) {
      if (readByte(fd, state.offset) !== NEWLINE) {
        return { ok: false, code: "INCREMENTAL_MISMATCH", message: "上轮无换行尾行被续写，退回全量" };
      }
    }
    if (stat.size === state.offset) {
      return { ok: true, unchanged: true, turns: [], calls: [], state };
    }

    const parser = createParser(state, config, { claim, mode: "incremental" });
    let read;
    try {
      read = readAndFeed({ fd, state, parser, mode: "incremental", chunkSize });
    } catch (e) {
      return { ok: false, code: "INCREMENTAL_FAILED", message: e?.message || String(e) };
    }
    if (!read.consumedAny || read.lastCompleteOffset === state.offset) {
      return { ok: true, unchanged: true, turns: [], calls: [], state };
    }

    const out = parser.finish();
    if (!out.ok) return out;

    state.offset = read.lastCompleteOffset;
    state.tailNoNewline = read.tailNoNewline;
    state.dev = stat.dev;
    state.ino = stat.ino;
    state.birthtimeMs = stat.birthtimeMs;
    const nextFp = fileFingerprint(fd, state.offset);
    state.headHash = nextFp.headHash;
    state.tailHash = nextFp.tailHash;

    const file = buildFileRow(state, config, stat);
    return { ok: true, unchanged: false, file, turns: out.turns, calls: out.calls, state };
  } catch (e) {
    try { log?.warn?.(`[token-tracker] scanSessionIncremental 读取失败：${fileName || filePath} — ${e?.message || e}`); } catch {}
    return { ok: false, code: "READ_FAILED", message: e?.message || String(e) };
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * 进程内会话续扫状态 LRU：按 key 存取，超过 limit 淘汰最久未用；销毁/全量重建时 clear。
 */
export function createSessionScanCache(limit = SCAN_STATE_LIMIT) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : SCAN_STATE_LIMIT;
  const map = new Map();
  return {
    limit: max,
    get(key) {
      if (!map.has(key)) return null;
      const v = map.get(key);
      map.delete(key);
      map.set(key, v);
      return v;
    },
    set(key, state) {
      if (map.has(key)) map.delete(key);
      map.set(key, state);
      while (map.size > max) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      return state;
    },
    delete(key) { return map.delete(key); },
    clear() { map.clear(); },
    size() { return map.size; },
    keys() { return [...map.keys()]; },
  };
}

export default { scanSessionStream, scanSessionIncremental, createSessionScanCache };
