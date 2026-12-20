// 旧历史流量拆账回填：v1 快照 / 旧库里的会话行新列为 0（未测量）。
// 这里只从仍在磁盘上的会话源文件按当前口径全量重扫 scan 来源的会话，把
// up_system / up_tools / up_conversation / up_requests 找回来；找不到源文件或读取失败的行
// 原地保留（继续按未测量处理），绝不 deleteSession，也不动 legacy / ledger 行。
//
// 回填完成后写 meta 标记（traffic_breakdown_backfill_v2）并在真的重写过会话时落下
// dataDir/usage-log/.compact-next-boot，让下一次启动（打开 store 之前）强制压缩成 v2 快照。
import fs from "node:fs";
import path from "node:path";
import { scanSessionStream } from "./session-scan.js";

export const TRAFFIC_BACKFILL_META_KEY = "traffic_breakdown_backfill_v2";
export const TRAFFIC_BACKFILL_VERSION = 2;
export const COMPACT_NEXT_BOOT_FILE = ".compact-next-boot";

const YIELD_EVERY = 20;

export function trafficBackfillCompactMarkerPath(dataDir) {
  return path.join(String(dataDir || ""), "usage-log", COMPACT_NEXT_BOOT_FILE);
}

function isDoneValue(value) {
  if (value === "done") return true;
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Number(value.version) === TRAFFIC_BACKFILL_VERSION;
}

export function isTrafficBackfillDone(store) {
  if (!store || typeof store.getMeta !== "function") return false;
  try {
    return isDoneValue(store.getMeta(TRAFFIC_BACKFILL_META_KEY, null));
  } catch {
    return false;
  }
}

/** 还需要回填：标记不是完成态，且 store 里已有会话行（空库无需扫描）。 */
export function needsTrafficBackfill(store) {
  if (!store || typeof store.getMeta !== "function" || typeof store.listSessionFiles !== "function") return false;
  if (isTrafficBackfillDone(store)) return false;
  try {
    return store.listSessionFiles().length > 0;
  } catch {
    return false;
  }
}

export function markTrafficBackfillDone(store, {
  scanned = 0, skipped = 0, failed = 0, now = Date.now,
} = {}) {
  const ts = typeof now === "function" ? now() : Number(now);
  const atMs = Number.isFinite(ts) ? ts : Date.now();
  const meta = {
    version: TRAFFIC_BACKFILL_VERSION,
    at: new Date(atMs).toISOString(),
    scanned: Number(scanned) || 0,
    skipped: Number(skipped) || 0,
    failed: Number(failed) || 0,
  };
  if (store && typeof store.setMeta === "function") store.setMeta(TRAFFIC_BACKFILL_META_KEY, meta);
  return meta;
}

function resolvePaths(store, dataDir) {
  let logDir = "";
  let resolvedDataDir = dataDir ? String(dataDir) : "";
  try {
    const p = typeof store?.getPath === "function" ? store.getPath() : null;
    if (p && typeof p === "object") {
      if (p.logDir) logDir = String(p.logDir);
      if (!resolvedDataDir && p.dataDir) resolvedDataDir = String(p.dataDir);
    }
  } catch {}
  if (!resolvedDataDir && logDir) resolvedDataDir = path.dirname(logDir);
  if (!logDir && resolvedDataDir) logDir = path.join(resolvedDataDir, "usage-log");
  const markerPath = resolvedDataDir
    ? path.join(resolvedDataDir, "usage-log", COMPACT_NEXT_BOOT_FILE)
    : (logDir ? path.join(logDir, COMPACT_NEXT_BOOT_FILE) : "");
  return { dataDir: resolvedDataDir, logDir, markerPath };
}

/**
 * 逐会话回填历史流量拆账。每个会话独立事务：releaseClaims → 全量扫描 → replaceSession；
 * 读取/解析/落库失败只记 warning 并保留旧行，不中断整批。
 */
export async function backfillTrafficBreakdown({
  store,
  scanCache = null,
  writeScanStateMeta = null,
  dataDir = null,
  log = { info() {}, warn() {}, error() {} },
  emit = null,
  now = Date.now,
  yieldEvery = YIELD_EVERY,
} = {}) {
  if (!store || typeof store.listSessionFiles !== "function" || typeof store.transaction !== "function") {
    throw new Error("backfillTrafficBreakdown 需要 usage store");
  }
  if (isTrafficBackfillDone(store)) {
    return { ok: true, done: true, scanned: 0, skipped: 0, failed: 0, markerWritten: false };
  }
  const stats = { scanned: 0, skipped: 0, failed: 0 };
  const paths = resolvePaths(store, dataDir);
  let rows = [];
  try {
    rows = store.listSessionFiles() || [];
  } catch (e) {
    log?.warn?.("[token-tracker] 历史流量回填读取会话列表失败：", e?.message || e);
    rows = [];
  }
  const every = Number.isFinite(Number(yieldEvery)) && Number(yieldEvery) > 0 ? Math.floor(Number(yieldEvery)) : YIELD_EVERY;
  const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
  let processed = 0;

  for (const row of rows) {
    processed += 1;
    const key = row && row.key != null ? String(row.key) : "";
    const fp = row && typeof row.filePath === "string" ? row.filePath : "";
    // 只处理 scan 来源的普通会话；legacy / ledger / 缺失路径跳过（旧行原样保留）。
    if (!key || !fp || row.origin !== "scan" || row.type === "ledger") {
      stats.skipped += 1;
      if (processed % every === 0) await yieldToLoop();
      continue;
    }
    let isFile = false;
    try { isFile = fs.statSync(fp).isFile(); } catch { isFile = false; }
    if (!isFile) {
      stats.skipped += 1;
      if (processed % every === 0) await yieldToLoop();
      continue;
    }
    const fileName = row.fileName || path.basename(fp);
    const agent = row.agent || "";
    const type = row.type || "desktop";
    const channel = row.channel ?? null;
    const claim = (id) => store.claimEntry(id, key);
    try {
      store.transaction(() => {
        store.releaseClaims(key);
        const out = scanSessionStream({
          filePath: fp, fileName, key, agent, type, channel, claim, log,
        });
        if (!out || !out.ok) {
          const err = new Error((out && out.message) || "会话扫描失败");
          err.code = (out && out.code) || "READ_FAILED";
          throw err;
        }
        store.replaceSession({ key, file: out.file, turns: out.turns, calls: out.calls });
        if (scanCache && out.state) {
          try { scanCache.set(key, out.state); } catch {}
        }
        if (typeof writeScanStateMeta === "function") {
          try { writeScanStateMeta(store, scanCache, key, log); } catch (e) {
            log?.warn?.("[token-tracker] 历史流量回填后写续扫状态失败（" + key + "）：", e?.message || e);
          }
        }
      });
      stats.scanned += 1;
    } catch (e) {
      stats.failed += 1;
      stats.skipped += 1;
      // 事务已回滚；清掉该 key 的续扫状态（内存与持久化），下次普通扫描走全量。
      try { scanCache?.delete?.(key); } catch {}
      log?.warn?.("[token-tracker] 历史流量拆账回填失败（保留旧行并跳过 " + key + "）：", e?.code || "", e?.message || e);
    }
    if (processed % every === 0) await yieldToLoop();
  }

  // usage-store 的 replaceSession 走按日 pending；日志存储即时维护，调用是 no-op。
  try {
    if (typeof store.hasPendingSummary === "function" && store.hasPendingSummary() &&
        typeof store.flushPendingSummary === "function") {
      store.flushPendingSummary();
    }
  } catch (e) {
    log?.warn?.("[token-tracker] 历史流量回填后汇总 pending 刷新失败：", e?.message || e);
  }

  const ts = typeof now === "function" ? now() : Number(now);
  const atMs = Number.isFinite(ts) ? ts : Date.now();
  let markerWritten = false;
  if (stats.scanned > 0 && paths.markerPath) {
    try {
      fs.mkdirSync(path.dirname(paths.markerPath), { recursive: true });
      fs.writeFileSync(paths.markerPath, JSON.stringify({ at: new Date(atMs).toISOString(), scanned: stats.scanned }) + "\n");
      markerWritten = true;
    } catch (e) {
      log?.warn?.("[token-tracker] 写压缩标记失败（下次启动不强制压缩）：", e?.message || e);
    }
  }
  const meta = markTrafficBackfillDone(store, { ...stats, now: () => atMs });
  const summary = { ok: true, done: true, ...stats, markerWritten, meta };
  log?.info?.(
    "[token-tracker] 历史流量拆账回填完成：scanned=" + stats.scanned +
    " skipped=" + stats.skipped + " failed=" + stats.failed
  );
  if (typeof emit === "function") {
    try { emit(summary); } catch (e) { log?.warn?.("[token-tracker] 历史流量回填 emit 回调失败：", e?.message || e); }
  }
  return summary;
}

export default {
  TRAFFIC_BACKFILL_META_KEY, TRAFFIC_BACKFILL_VERSION, COMPACT_NEXT_BOOT_FILE,
  trafficBackfillCompactMarkerPath, isTrafficBackfillDone, needsTrafficBackfill,
  markTrafficBackfillDone, backfillTrafficBreakdown,
};
