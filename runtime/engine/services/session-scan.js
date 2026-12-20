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
// v2：轮次/调用新增上传拆账（upSystem / upTools / upConversation）与轮级 upRequests。
export const SCAN_STATE_VERSION = 2;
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
  "upSystem", "upTools", "upConversation", "upRequests",
];

const SCAN_STATE_KEYS = [
  "version", "filePath", "fileName", "key", "agent", "type", "channel",
  "skippedLines", "messageCount", "assistantCount",
  "firstAt", "lastAt", "currentProvider", "lastModel",
  "currentTurn", "pendingMediaIds", "turnCount", "lastTurnRow", "callNo", "prevMsgTs",
  "traffic", "offset", "tailNoNewline", "headHash", "tailHash",
  "dev", "ino", "birthtimeMs", "lastByCall", "lastMedia",
];

function scanIdKeyOrNull(v) {
  return typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean"
    ? v
    : null;
}

function cloneScanTurn(t) {
  return {
    seq: t.seq,
    at: t.at,
    day: t.day,
    agent: t.agent,
    type: t.type,
    provider: t.provider,
    model: t.model,
    total: t.total,
    input: t.input,
    output: t.output,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    reasoning: t.reasoning,
    calls: t.calls,
    failedCalls: t.failedCalls,
    upText: t.upText,
    upImage: t.upImage,
    downText: t.downText,
    downMedia: t.downMedia,
    upSystem: t.upSystem,
    upTools: t.upTools,
    upConversation: t.upConversation,
    upRequests: t.upRequests,
    elapsedMs: Number.isFinite(t.elapsedMs) ? t.elapsedMs : null,
    _firstTs: Number.isFinite(t._firstTs) ? t._firstTs : null,
    _lastTs: Number.isFinite(t._lastTs) ? t._lastTs : null,
    _mediaIds: (t._mediaIds || []).map(scanIdKeyOrNull),
    _callIds: (t._callIds || []).map(scanIdKeyOrNull),
  };
}

function cloneScanTurnRow(r) {
  const out = {};
  for (const k of TURN_ROW_KEYS) out[k] = r[k] === undefined ? null : r[k];
  return out;
}

/**
 * 把单会话续扫状态转成纯 JSON（Maps 转 [id, value] 对，保留 id 类型；关键字段不丢）。
 * 输出可直接 JSON.stringify，交给 restoreScanState 还原。
 */
export function serializeScanState(state) {
  if (!state || typeof state !== "object") throw new TypeError("serializeScanState 需要状态对象");
  const traffic = state.traffic;
  if (!traffic || typeof traffic.snapshot !== "function") throw new TypeError("状态缺少可序列化的流量累加器");
  return {
    version: SCAN_STATE_VERSION,
    filePath: state.filePath,
    fileName: state.fileName,
    key: state.key,
    agent: state.agent,
    type: state.type,
    channel: state.channel ?? null,
    skippedLines: state.skippedLines,
    messageCount: state.messageCount,
    assistantCount: state.assistantCount,
    firstAt: state.firstAt ?? null,
    lastAt: state.lastAt ?? null,
    currentProvider: state.currentProvider ?? null,
    lastModel: state.lastModel ?? null,
    currentTurn: state.currentTurn ? cloneScanTurn(state.currentTurn) : null,
    pendingMediaIds: (state.pendingMediaIds || []).map(scanIdKeyOrNull),
    turnCount: state.turnCount,
    lastTurnRow: state.lastTurnRow ? cloneScanTurnRow(state.lastTurnRow) : null,
    callNo: state.callNo,
    prevMsgTs: Number.isFinite(state.prevMsgTs) ? state.prevMsgTs : null,
    traffic: traffic.snapshot(),
    offset: state.offset,
    tailNoNewline: !!state.tailNoNewline,
    headHash: state.headHash || "",
    tailHash: state.tailHash || "",
    dev: state.dev ?? null,
    ino: state.ino ?? null,
    birthtimeMs: state.birthtimeMs ?? null,
    lastByCall: state.lastByCall
      ? [...state.lastByCall].map(([id, v]) => [scanIdKeyOrNull(id), {
        upText: v.upText,
        upSystem: v.upSystem,
        upTools: v.upTools,
        upConversation: v.upConversation,
        upImage: v.upImage,
        downText: v.downText,
        ...(v.failed ? { failed: true } : {}),
      }])
      : null,
    lastMedia: state.lastMedia
      ? [...state.lastMedia].map(([id, n]) => [scanIdKeyOrNull(id), n])
      : null,
  };
}

/**
 * 从 serializeScanState 的输出（通常再经 JSON 往返）恢复可续扫状态；任何坏数据返回 null，不抛。
 */
export function restoreScanState(saved) {
  try {
    const fail = () => { throw new Error("invalid scan state"); };
    const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
    const isNum = (v) => typeof v === "number" && Number.isFinite(v);
    const isInt = (v) => typeof v === "number" && Number.isInteger(v) && v >= 0;
    const isStr = (v) => typeof v === "string";
    const isKey = (v) => isStr(v) || isNum(v) || typeof v === "boolean";
    const reqStr = (v) => { if (!isStr(v)) fail(); return v; };
    const reqNonEmptyStr = (v) => { if (!isStr(v) || !v) fail(); return v; };
    const reqNum = (v) => { if (!isNum(v)) fail(); return v; };
    const reqInt = (v) => { if (!isInt(v)) fail(); return v; };
    const optNum = (v) => (v === null ? null : reqNum(v));
    const optStr = (v) => (v === null ? null : reqStr(v));
    const reqBool = (v) => { if (typeof v !== "boolean") fail(); return v; };
    const reqKeyArray = (v) => {
      if (!Array.isArray(v)) fail();
      return v.map((x) => {
        if (x !== null && !isKey(x)) fail();
        return x;
      });
    };

    if (!isObj(saved)) return null;
    if (saved.version !== SCAN_STATE_VERSION) return null;
    for (const k of SCAN_STATE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(saved, k)) return null;
    }

    let currentTurn = null;
    if (saved.currentTurn !== null) {
      const t = saved.currentTurn;
      if (!isObj(t)) return null;
      const seq = reqInt(t.seq);
      if (seq < 1) return null;
      currentTurn = {
        seq,
        at: reqStr(t.at),
        day: reqStr(t.day),
        agent: reqStr(t.agent),
        type: reqStr(t.type),
        provider: reqStr(t.provider),
        model: reqStr(t.model),
        total: reqNum(t.total),
        input: reqNum(t.input),
        output: reqNum(t.output),
        cacheRead: reqNum(t.cacheRead),
        cacheWrite: reqNum(t.cacheWrite),
        reasoning: reqNum(t.reasoning),
        calls: reqNum(t.calls),
        failedCalls: reqNum(t.failedCalls),
        upText: reqNum(t.upText),
        upImage: reqNum(t.upImage),
        downText: reqNum(t.downText),
        downMedia: reqNum(t.downMedia),
        upSystem: reqNum(t.upSystem),
        upTools: reqNum(t.upTools),
        upConversation: reqNum(t.upConversation),
        upRequests: reqNum(t.upRequests),
        elapsedMs: t.elapsedMs === null ? null : reqNum(t.elapsedMs),
        _firstTs: t._firstTs === null ? NaN : reqNum(t._firstTs),
        _lastTs: t._lastTs === null ? NaN : reqNum(t._lastTs),
        _mediaIds: reqKeyArray(t._mediaIds),
        _callIds: reqKeyArray(t._callIds),
      };
    }

    let lastTurnRow = null;
    if (saved.lastTurnRow !== null) {
      const r = saved.lastTurnRow;
      if (!isObj(r)) return null;
      lastTurnRow = {
        sessionKey: reqStr(r.sessionKey),
        seq: reqInt(r.seq),
        at: reqStr(r.at),
        day: reqStr(r.day),
        agent: reqStr(r.agent),
        type: reqStr(r.type),
        provider: reqStr(r.provider),
        model: reqStr(r.model),
        total: reqNum(r.total),
        input: reqNum(r.input),
        output: reqNum(r.output),
        cacheRead: reqNum(r.cacheRead),
        cacheWrite: reqNum(r.cacheWrite),
        reasoning: reqNum(r.reasoning),
        calls: reqNum(r.calls),
        failedCalls: reqNum(r.failedCalls),
        upText: reqNum(r.upText),
        upImage: reqNum(r.upImage),
        downText: reqNum(r.downText),
        downMedia: reqNum(r.downMedia),
        upSystem: reqNum(r.upSystem),
        upTools: reqNum(r.upTools),
        upConversation: reqNum(r.upConversation),
        upRequests: reqNum(r.upRequests),
        elapsedMs: r.elapsedMs === null ? null : reqNum(r.elapsedMs),
        origin: reqStr(r.origin),
      };
    }

    let lastByCall = null;
    if (saved.lastByCall !== null) {
      if (!Array.isArray(saved.lastByCall)) return null;
      lastByCall = new Map();
      for (const pair of saved.lastByCall) {
        if (!Array.isArray(pair) || pair.length !== 2) return null;
        const [id, v] = pair;
        if (!isKey(id) || !isObj(v)) return null;
        const value = {
          upText: reqNum(v.upText),
          upSystem: reqNum(v.upSystem),
          upTools: reqNum(v.upTools),
          upConversation: reqNum(v.upConversation),
          upImage: reqNum(v.upImage),
          downText: reqNum(v.downText),
        };
        if (v.failed !== undefined) {
          if (typeof v.failed !== "boolean") return null;
          if (v.failed) value.failed = true;
        }
        lastByCall.set(id, value);
      }
    }

    let lastMedia = null;
    if (saved.lastMedia !== null) {
      if (!Array.isArray(saved.lastMedia)) return null;
      lastMedia = new Map();
      for (const pair of saved.lastMedia) {
        if (!Array.isArray(pair) || pair.length !== 2) return null;
        const [id, n] = pair;
        if (!isKey(id) || !isNum(n)) return null;
        lastMedia.set(id, n);
      }
    }

    const traffic = createSessionTrafficAccumulator();
    if (!traffic.restore(saved.traffic)) return null;

    return {
      filePath: reqNonEmptyStr(saved.filePath),
      fileName: reqNonEmptyStr(saved.fileName),
      key: reqNonEmptyStr(saved.key),
      agent: reqNonEmptyStr(saved.agent),
      type: reqNonEmptyStr(saved.type),
      channel: saved.channel === null ? null : reqStr(saved.channel),
      skippedLines: reqInt(saved.skippedLines),
      messageCount: reqInt(saved.messageCount),
      assistantCount: reqInt(saved.assistantCount),
      firstAt: optStr(saved.firstAt),
      lastAt: optStr(saved.lastAt),
      currentProvider: optStr(saved.currentProvider),
      lastModel: optStr(saved.lastModel),
      currentTurn,
      pendingMediaIds: reqKeyArray(saved.pendingMediaIds),
      turnCount: reqInt(saved.turnCount),
      lastTurnRow,
      callNo: reqInt(saved.callNo),
      prevMsgTs: saved.prevMsgTs === null ? NaN : reqNum(saved.prevMsgTs),
      traffic,
      offset: reqInt(saved.offset),
      tailNoNewline: reqBool(saved.tailNoNewline),
      headHash: reqStr(saved.headHash),
      tailHash: reqStr(saved.tailHash),
      dev: optNum(saved.dev),
      ino: optNum(saved.ino),
      birthtimeMs: optNum(saved.birthtimeMs),
      lastByCall,
      lastMedia,
    };
  } catch {
    return null;
  }
}

function turnRowsEqual(a, b) {
  if (!a || !b) return false;
  for (const k of TURN_ROW_KEYS) if (a[k] !== b[k]) return false;
  return true;
}

function makeTurnRow(turn, keyByConfig, byCall, media) {
  let upText = 0, upImage = 0, downText = 0;
  let upSystem = 0, upTools = 0, upConversation = 0, upRequests = 0;
  for (const id of turn._callIds || []) {
    if (id == null) continue;
    const raw = byCall.get(id);
    if (!raw) continue;
    upText += raw.upText;
    upSystem += raw.upSystem;
    upTools += raw.upTools;
    upConversation += raw.upConversation;
    upImage += raw.upImage;
    downText += raw.downText;
    // 每次调用只要有上传（文本或图片）就算一次请求。
    if (raw.upText + raw.upImage > 0) upRequests += 1;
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
    upSystem,
    upTools,
    upConversation,
    upRequests,
    elapsedMs,
    origin: "scan",
  };
}

function oldTrafficChanged(prevByCall, prevMedia, byCall, media) {
  if (prevByCall) {
    for (const [id, a] of prevByCall) {
      const b = byCall.get(id);
      if (!b) return true;
      if (a.upText !== b.upText || a.upSystem !== b.upSystem || a.upTools !== b.upTools ||
          a.upConversation !== b.upConversation || a.upImage !== b.upImage || a.downText !== b.downText ||
          !!a.failed !== !!b.failed) {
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
        upSystem: 0,
        upTools: 0,
        upConversation: 0,
        upRequests: 0,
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
        upSystem: 0,
        upTools: 0,
        upConversation: 0,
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
        c.upSystem = raw.upSystem;
        c.upTools = raw.upTools;
        c.upConversation = raw.upConversation;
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
function readAndFeed({ fd, state, parser, mode, chunkSize, limit = Infinity }) {
  const start = state.offset;
  const size = Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : DEFAULT_CHUNK_SIZE;
  const buf = Buffer.allocUnsafe(size);
  const hardLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : Infinity;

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

  while (readPos < hardLimit) {
    const want = Math.min(size, hardLimit - readPos);
    if (want <= 0) break;
    const n = fs.readSync(fd, buf, 0, want, readPos);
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
 * 把旧检查点的解析状态推进到 targetSize（通常取数据库里 session_files.size），只重建状态、
 * 不产出不写入行。用于检查点落后于数据库时：崩溃前日志已提交的调用由日志保留，
 * 这里只补上解析器在内存里的续扫位置，下一次增量从检查点之后继续。
 * 校验不通过（截断/替换/指纹变化）返回 INCREMENTAL_MISMATCH，由调用方丢弃状态全量重整。
 */
export function catchUpScanState({
  state, targetSize, filePath, fileName, key, agent, type, channel, claim, chunkSize, log = null,
} = {}) {
  if (!state || typeof state !== "object" || !state.traffic) {
    return { ok: false, code: "INCREMENTAL_MISMATCH", message: "缺少可续扫状态" };
  }
  const config = normalizeConfig({ filePath, fileName, key, agent, type, channel });
  for (const k of ["key", "filePath", "fileName", "agent", "type", "channel"]) {
    if (state[k] !== config[k]) return { ok: false, code: "INCREMENTAL_MISMATCH", message: "续扫状态与文件不匹配：" + k };
  }
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) { return { ok: false, code: "STAT_FAILED", message: e?.message || String(e) }; }
  if (!stat.isFile()) return { ok: false, code: "READ_FAILED", message: "不是普通文件" };
  const target = Number.isFinite(Number(targetSize)) ? Math.max(0, Math.min(Number(targetSize), stat.size)) : stat.size;
  if (target < state.offset) return { ok: false, code: "INCREMENTAL_MISMATCH", message: "检查点偏移超过目标大小" };
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    if (stat.size < state.offset) return { ok: false, code: "INCREMENTAL_MISMATCH", message: "文件变小/被截断" };
    if (state.dev != null && (stat.dev !== state.dev || stat.ino !== state.ino || stat.birthtimeMs !== state.birthtimeMs)) {
      return { ok: false, code: "INCREMENTAL_MISMATCH", message: "文件身份变化（替换）" };
    }
    const fp = fileFingerprint(fd, state.offset);
    if (fp.headHash !== state.headHash || fp.tailHash !== state.tailHash) {
      return { ok: false, code: "INCREMENTAL_MISMATCH", message: "已读前缀/尾部指纹不一致" };
    }
    if (state.tailNoNewline && target > state.offset) {
      if (readByte(fd, state.offset) !== NEWLINE) return { ok: false, code: "INCREMENTAL_MISMATCH", message: "上轮无换行尾行被续写，退回全量" };
    }
    if (target === state.offset) return { ok: true, state, unchanged: true };
    const parser = createParser(state, config, { claim, mode: "incremental" });
    const read = readAndFeed({ fd, state, parser, mode: "incremental", chunkSize, limit: target });
    if (!read.consumedAny || read.lastCompleteOffset === state.offset) return { ok: true, state, unchanged: true };
    const out = parser.finish();
    if (!out.ok) return out;
    state.offset = read.lastCompleteOffset;
    state.tailNoNewline = read.tailNoNewline;
    state.dev = stat.dev; state.ino = stat.ino; state.birthtimeMs = stat.birthtimeMs;
    const nextFp = fileFingerprint(fd, state.offset);
    state.headHash = nextFp.headHash; state.tailHash = nextFp.tailHash;
    return { ok: true, state, unchanged: false };
  } catch (e) {
    try { log?.warn?.(`[token-tracker] catchUpScanState 失败：${fileName || filePath} — ${e?.message || e}`); } catch {}
    return { ok: false, code: "READ_FAILED", message: e?.message || String(e) };
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * 进程内会话续扫状态 LRU：按 key 存取，超过 limit 淘汰最久未用；销毁/全量重建时 clear。
 */
export function createSessionScanCache(limit = SCAN_STATE_LIMIT, options = {}) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : SCAN_STATE_LIMIT;
  const onEvict = typeof options?.onEvict === "function" ? options.onEvict : null;
  const map = new Map();
  function evictOldest() {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
      if (onEvict) {
        try { onEvict(oldest); } catch {}
      }
    }
  }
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
      evictOldest();
      return state;
    },
    delete(key) { return map.delete(key); },
    clear() { map.clear(); },
    size() { return map.size; },
    keys() { return [...map.keys()]; },
  };
}

export default { scanSessionStream, scanSessionIncremental, catchUpScanState, createSessionScanCache, serializeScanState, restoreScanState };
