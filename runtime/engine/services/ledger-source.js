// 宿主账本的来源。
//
// 背景：宿主在 2026-09-09 把账本从 usage-ledger.json 迁到了 usage-ledger.sqlite，
// json 那份从此冻结（最后一笔停在 09-09 22:55）。App 之前一直读 json，于是
// memory / utility 这两类没有 JSONL 的调用从 9 月 10 日起就不再进入统计
// （按天图里「账本」那一层停止增长）。
//
// 两个来源的条目形状是同一份：sqlite 的 entry_json 存的就是原来那个条目对象，
// 所以换来源之后上层代码一行都不用改。
//
// 指纹：WAL 模式下主库文件的 mtime 只在检查点才动，所以把 -wal 的大小与时间也算进去，
// 否则「刚写进去、还没检查点」的那段时间会被当成没变化。

import fs from "node:fs";
import path from "node:path";
import { loadSqliteDriver } from "./cache-store.js";

const EMPTY = (sourcePath, key) => ({ entries: [], sourcePath, key });

// 同一份账本只解析一次：20000 条 entry_json 全量读+解析约 150 ms，
// 看板每次请求都会问到它（OpenCode Go 的几处估算），不能每次都重来。
// 注意：这是永久驻留整份对象数组的旧接口（约 100 MB 堆），只留给旧测试；
// 生产路径一律用下面的 ledgerSourceInfo + forEachLedgerEntry，不常驻。
let memo = { key: "", value: null };

function sqliteSourcePath(homeDir) {
  return path.join(homeDir, "usage-ledger.sqlite");
}
function jsonSourcePath(homeDir) {
  return path.join(homeDir, "usage-ledger.json");
}

// 主库 mtime:size + WAL 边车 mtime:size（WAL 模式主库只在检查点动）。
function sqliteKeyOf(sqlitePath) {
  const st = fs.statSync(sqlitePath);
  let wal = "";
  try { const w = fs.statSync(sqlitePath + "-wal"); wal = `:${w.mtimeMs}:${w.size}`; } catch {}
  return `sqlite:${st.mtimeMs}:${st.size}${wal}`;
}

/**
 * 当前账本来源与指纹（不读 entry_json、不常驻）。sqlite 额外给出 MAX(entry_order)，
 * 让同步方能增量读取新追加的条目；MAX 走主键索引，不扫全表。
 * @returns {{kind: "sqlite"|"json"|"none", sourcePath: string, key: string, maxOrder: number|null}}
 */
export function ledgerSourceInfo(homeDir, log = () => {}) {
  const sqlitePath = sqliteSourcePath(homeDir);
  const jsonPath = jsonSourcePath(homeDir);
  const Driver = loadSqliteDriver();
  if (Driver && fs.existsSync(sqlitePath)) {
    try {
      const key = sqliteKeyOf(sqlitePath);
      // 指纹保持原样（只 stat 主库与 WAL）；maxOrder 只做一条聚合查询，不读 entry_json。
      let maxOrder = 0;
      const db = new Driver(sqlitePath, { readOnly: true });
      try {
        const row = db.prepare("SELECT MAX(entry_order) AS m FROM usage_entries").get();
        const n = Number(row?.m);
        if (Number.isFinite(n) && n > 0) maxOrder = Math.floor(n);
      } finally {
        try { db.close(); } catch {}
      }
      return { kind: "sqlite", sourcePath: sqlitePath, key, maxOrder };
    } catch (e) {
      log?.warn?.("[token-tracker] 账本 sqlite 读取失败，退回 json：", e?.code || "", e?.message || e);
    }
  }
  try {
    if (!fs.existsSync(jsonPath)) return { kind: "none", sourcePath: jsonPath, key: "json:missing", maxOrder: null };
    const st = fs.statSync(jsonPath);
    return { kind: "json", sourcePath: jsonPath, key: `json:${st.mtimeMs}:${st.size}`, maxOrder: null };
  } catch (e) {
    log?.warn?.("[token-tracker] 账本 json 读取失败：", e?.code || "", e?.message || e);
    return { kind: "none", sourcePath: jsonPath, key: "json:error", maxOrder: null };
  }
}

/**
 * 逐条读取并回调解析后的账本 entry，不保留数组、不当缓存（关闭连接即释放）。
 * sqlite：prepare(...).iterate() 逐行 JSON.parse，坏行跳过；可传 options.afterOrder
 * 只读 entry_order > afterOrder 的新行（增量同步用）。json：只作为没有 sqlite 时的旧分支，
 * 整份读一遍（宿主早已不用它）。异常按旧逻辑 warn 后返回，不抛。
 *
 * 兼容旧调用：不传 options 时返回交付条数（number）。传 options 时返回
 * { count, maxOrder }，maxOrder 为实际读到的最大 entry_order；sqlite 全量空表为 0，
 * 增量没读到行或退回 json 时为 null。
 * @param {string} homeDir
 * @param {(entry: any) => void} cb
 * @param {object|Function} [log]
 * @param {{ afterOrder?: number|null }} [options]
 * @returns {number|{count: number, maxOrder: number|null}}
 */
export function forEachLedgerEntry(homeDir, cb, log = () => {}, options = null) {
  // 允许 (homeDir, cb, options) / (homeDir, cb, log, options) 两种写法。
  if (typeof log !== "function" && log && typeof log === "object" &&
      (Object.prototype.hasOwnProperty.call(log, "afterOrder") || Object.prototype.hasOwnProperty.call(log, "withMeta")) &&
      options == null) {
    options = log;
    log = () => {};
  }
  const wantMeta = options != null;
  const result = { count: 0, maxOrder: null };
  if (typeof cb !== "function") return wantMeta ? result : 0;
  const afterOrderRaw = options && options.afterOrder != null ? Number(options.afterOrder) : null;
  const afterOrder = afterOrderRaw != null && Number.isFinite(afterOrderRaw) && afterOrderRaw >= 0
    ? Math.floor(afterOrderRaw)
    : null;
  const sqlitePath = sqliteSourcePath(homeDir);
  const jsonPath = jsonSourcePath(homeDir);
  const Driver = loadSqliteDriver();
  if (Driver && fs.existsSync(sqlitePath)) {
    let db = null;
    let delivered = 0;
    let seenMax = afterOrder == null ? 0 : null;
    try {
      db = new Driver(sqlitePath, { readOnly: true });
      const sql = afterOrder == null
        ? "SELECT entry_order, entry_json FROM usage_entries ORDER BY entry_order"
        : "SELECT entry_order, entry_json FROM usage_entries WHERE entry_order > ? ORDER BY entry_order";
      const st = db.prepare(sql);
      const rows = afterOrder == null ? st.iterate() : st.iterate(afterOrder);
      for (const row of rows) {
        const order = Number(row.entry_order);
        if (Number.isFinite(order) && (seenMax == null || order > seenMax)) seenMax = order;
        let e;
        try { e = JSON.parse(row.entry_json); } catch { continue; }
        if (!e) continue;
        cb(e);
        delivered += 1;
      }
      result.count = delivered;
      result.maxOrder = seenMax;
      return wantMeta ? result : delivered;
    } catch (e) {
      log?.warn?.("[token-tracker] 账本 sqlite 读取失败，退回 json：", e?.code || "", e?.message || e);
      if (delivered > 0) {
        result.count = delivered;
        result.maxOrder = seenMax;
        return wantMeta ? result : delivered; // 已经逐条交出去了，不再走 json 重复一遍
      }
    } finally {
      try { db?.close(); } catch {}
    }
  }
  // 退回 json（老版本宿主，或 sqlite 驱动不可用）
  try {
    if (!fs.existsSync(jsonPath)) return wantMeta ? result : 0;
    const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    let delivered = 0;
    for (const e of entries) {
      if (!e) continue;
      cb(e);
      delivered += 1;
    }
    result.count = delivered;
    result.maxOrder = null;
    return wantMeta ? result : delivered;
  } catch (e) {
    log?.warn?.("[token-tracker] 账本 json 读取失败：", e?.code || "", e?.message || e);
    return wantMeta ? result : 0;
  }
}

export function loadLedger(homeDir, log = () => {}) {
  const sqlitePath = path.join(homeDir, "usage-ledger.sqlite");
  const jsonPath = path.join(homeDir, "usage-ledger.json");

  const Driver = loadSqliteDriver();
  if (Driver && fs.existsSync(sqlitePath)) {
    try {
      const key = sqliteKeyOf(sqlitePath);
      if (memo.key === key) return memo.value;
      const db = new Driver(sqlitePath, { readOnly: true });
      let entries = [];
      try {
        entries = db.prepare("SELECT entry_json FROM usage_entries ORDER BY entry_order").all()
          .map((row) => { try { return JSON.parse(row.entry_json); } catch { return null; } })
          .filter(Boolean);
      } finally { try { db.close(); } catch {} }
      memo = { key, value: { entries, sourcePath: sqlitePath, key } };
      return memo.value;
    } catch (e) {
      log.warn("[token-tracker] 账本 sqlite 读取失败，退回 json：", e.code || "", e.message);
    }
  }

  // 退回 json（老版本宿主，或 sqlite 驱动不可用）
  try {
    if (!fs.existsSync(jsonPath)) return EMPTY(jsonPath, "json:missing");
    const st = fs.statSync(jsonPath);
    const key = `json:${st.mtimeMs}:${st.size}`;
    if (memo.key === key) return memo.value;
    const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    memo = { key, value: { entries, sourcePath: jsonPath, key } };
    return memo.value;
  } catch (e) {
    log.warn("[token-tracker] 账本 json 读取失败：", e.code || "", e.message);
    return EMPTY(jsonPath, "json:error");
  }
}
