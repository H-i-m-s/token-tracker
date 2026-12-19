// 同步逐行流式扫描单个会话 JSONL：不把整份文件读进内存，按行喂给流量累加器，
// 同时产出与旧 scanSessionFile 同口径的会话登记、轮次（turns）与逐次调用（calls）。
//
// 拆轮与 token 口径镜像 runtime/engine/index.js 的 scanSessionFile（turn-calls.js 是同一套规则的镜像）：
//   · 被认领的 user message 开新轮（seq 从 1 递增）；后续已认领 assistant 归当前轮；
//     文件末尾未收尾的一轮也收。
//   · 已认领、未失败、带 usage 的 assistant 累加轮 token；calls = 未失败 assistant 数（含无 usage），
//     failedCalls = 失败 assistant 数。
//   · 流量由 createSessionTrafficAccumulator 整份文件统一算（沿 parentId 走上下文、system 文件级合计、
//     compaction 摘要 + 保留尾部、生成媒体回执文件大小），扫完再按 entry id 回填轮与逐次调用。
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { createSessionTrafficAccumulator } from "./traffic.js";

const DEFAULT_CHUNK_SIZE = 1024 * 1024;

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

/**
 * 同步逐行流式扫描一个会话 JSONL。
 *
 * @param {{
 *   filePath: string,
 *   fileName: string,
 *   key: string,
 *   agent: string,
 *   type: string,
 *   channel?: string|null,
 *   claim?: ((entryId: string) => boolean)|null,
 *   log?: { warn?: Function }|null,
 *   chunkSize?: number,
 * }} opts
 * @returns {{
 *   ok: true,
 *   file: object,
 *   turns: Array<object>,
 *   calls: Array<object>,
 * } | { ok: false, code: "STAT_FAILED"|"READ_FAILED", message: string }}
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

  const traffic = createSessionTrafficAccumulator();

  let skippedLines = 0;
  let messageCount = 0;
  let assistantCount = 0;
  let firstAt = null;
  let lastAt = null;
  let currentProvider = null;
  let lastModel = null;
  let currentTurn = null;
  const turnList = [];
  let pendingMediaIds = [];
  const callRows = [];
  let callNo = 0;
  let prevMsgTs = NaN;

  function handleLine(line) {
    if (!line) return;
    let p;
    try {
      p = JSON.parse(line);
    } catch {
      skippedLines++;
      return;
    }
    // 所有解析成功的 entry 都进流量累加器；去重跳过的行仍属于文件上下文。
    traffic.add(p);
    if (!p || typeof p !== "object") return;

    const isMessage = p.type === "message" && !!p.message;
    const isDeferred = p.type === "custom" && p.customType === "hana-deferred-result";
    // 分叉文件会把回执与消息整行复制：同一 entry id 只让一个文件认领。
    if ((isMessage || isDeferred) && typeof p.id === "string" && p.id && typeof claim === "function") {
      if (!claim(p.id)) return;
    }

    if (p.type === "model_change" && p.provider) {
      currentProvider = p.provider;
      lastModel = null;
      return;
    }

    if (isDeferred) {
      if (currentTurn) currentTurn._mediaIds.push(p.id);
      else pendingMediaIds.push(p.id);
      return;
    }

    if (p.type !== "message" || !p.message) return;
    const m = p.message;
    const ts = p.timestamp || m.timestamp || "";
    const evTs = ts ? new Date(ts).getTime() : NaN;

    if (!firstAt) firstAt = ts;
    lastAt = ts;
    messageCount++;

    if (m.role === "user") {
      if (currentTurn) turnList.push(currentTurn);
      currentTurn = {
        seq: turnList.length + 1,
        at: ts,
        day: localDayOf(ts),
        agent,
        type,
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
        _mediaIds: pendingMediaIds,
      };
      pendingMediaIds = [];
    }

    if (m.role === "assistant") {
      const failed = isAssistantFailed(m);
      const u = m.usage || null;
      if (u && !failed) assistantCount++;

      if (currentTurn) {
        if (!failed) {
          currentTurn.calls++;
          if (!currentTurn.model) {
            currentTurn.model = m.model || "";
            currentTurn.provider = m.provider || "";
          }
          if (u) {
            const inp = tokVal(u.input);
            const out = tokVal(u.output);
            currentTurn.total += u.totalTokens ?? (inp + out);
            // 轮 input 含命中：未命中 + 命中缓存（与旧 conversations.inTokens 同口径）。
            currentTurn.input += inp + tokVal(u.cacheRead);
            currentTurn.output += out;
            currentTurn.cacheRead += u.cacheRead || 0;
            currentTurn.cacheWrite += u.cacheWrite || 0;
            currentTurn.reasoning += tokVal(u.reasoning);
          }
        } else {
          currentTurn.failedCalls++;
        }
      }

      const provider = m.provider || currentProvider || "";
      const model = m.model || "unknown";
      if (!failed && u) {
        // 模型变了但没有 model_change 事件 → 不知道供应商，不归属后续调用。
        if (lastModel !== null && lastModel !== model) currentProvider = null;
        lastModel = model;
      }

      const input = u ? tokVal(u.input) : 0;
      const output = u ? tokVal(u.output) : 0;
      const gap = gapMsOf(evTs, prevMsgTs);
      callRows.push({
        sessionKey: key,
        turnNo: currentTurn ? currentTurn.seq : 0,
        callNo: ++callNo,
        entryId: p.id ?? null,
        at: ts,
        day: localDayOf(ts),
        hour: localHourOf(ts),
        agent,
        type,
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
      });
    }

    if (currentTurn) currentTurn._lastTs = evTs;
    prevMsgTs = evTs;
  }

  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const size = Number.isFinite(chunkSize) && chunkSize > 0 ? Math.floor(chunkSize) : DEFAULT_CHUNK_SIZE;
    const buf = Buffer.allocUnsafe(size);
    const decoder = new StringDecoder("utf8");
    let remainder = "";

    const feed = (str) => {
      if (!str && !remainder) return;
      const combined = remainder + str;
      const parts = combined.split("\n");
      remainder = parts.pop();
      for (let i = 0; i < parts.length; i++) handleLine(parts[i]);
    };

    while (true) {
      const n = fs.readSync(fd, buf, 0, size, null);
      if (n <= 0) break;
      feed(decoder.write(n === size ? buf : buf.subarray(0, n)));
    }
    feed(decoder.end());
    if (remainder) handleLine(remainder);
  } catch (e) {
    try { log?.warn?.(`[token-tracker] scanSessionStream 读取失败：${fileName || filePath} — ${e?.message || e}`); } catch {}
    return { ok: false, code: "READ_FAILED", message: e?.message || String(e) };
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  if (currentTurn) turnList.push(currentTurn);

  const { byCall, media } = traffic.finish();

  for (const c of callRows) {
    const raw = c.entryId != null ? byCall.get(c.entryId) : null;
    if (raw) {
      c.upText = raw.upText;
      c.upImage = raw.upImage;
      c.downText = raw.downText;
    }
    if (c.turnNo > 0) {
      const t = turnList[c.turnNo - 1];
      if (t) {
        t.upText += c.upText;
        t.upImage += c.upImage;
        t.downText += c.downText;
      }
    }
  }

  const turns = turnList.map((t) => {
    let downMedia = 0;
    for (const id of t._mediaIds) {
      if (id != null) downMedia += media.get(id) || 0;
    }
    const elapsedMs = Number.isFinite(t._firstTs) && Number.isFinite(t._lastTs) ? t._lastTs - t._firstTs : null;
    return {
      sessionKey: key,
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
      downMedia,
      elapsedMs,
      origin: "scan",
    };
  });

  const title = (String(fileName || "").match(/^(\d{4}-\d{2}-\d{2})/) || [])[1] || "unknown";
  const file = {
    key,
    agent,
    type,
    channel: channel || null,
    filePath,
    fileName,
    mtime: stat.mtimeMs,
    size: stat.size,
    firstAt,
    lastAt,
    title,
    messageCount,
    assistantCount,
    skippedLines,
    origin: "scan",
    updatedAt: new Date().toISOString(),
  };

  return { ok: true, file, turns, calls: callRows };
}

export default { scanSessionStream };
