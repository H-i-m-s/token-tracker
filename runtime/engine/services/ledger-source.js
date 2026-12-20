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
 * 当前账本来源与指纹（只 stat，不读内容、不常驻）。
 * @returns {{kind: "sqlite"|"json"|"none", sourcePath: string, key: string}}
 */
export function ledgerSourceInfo(homeDir, log = () => {}) {
  const sqlitePath = sqliteSourcePath(homeDir);
  const jsonPath = jsonSourcePath(homeDir);
  const Driver = loadSqliteDriver();
  if (Driver && fs.existsSync(sqlitePath)) {
    try {
      return { kind: "sqlite", sourcePath: sqlitePath, key: sqliteKeyOf(sqlitePath) };
    } catch (e) {
      log?.warn?.("[token-tracker] 账本 sqlite 读取失败，退回 json：", e?.code || "", e?.message || e);
    }
  }
  try {
    if (!fs.existsSync(jsonPath)) return { kind: "none", sourcePath: jsonPath, key: "json:missing" };
    const st = fs.statSync(jsonPath);
    return { kind: "json", sourcePath: jsonPath, key: `json:${st.mtimeMs}:${st.size}` };
  } catch (e) {
    log?.warn?.("[token-tracker] 账本 json 读取失败：", e?.code || "", e?.message || e);
    return { kind: "none", sourcePath: jsonPath, key: "json:error" };
  }
}

/**
 * 逐条读取并回调解析后的账本 entry，不保留数组、不当缓存（关闭连接即释放）。
 * sqlite：prepare(...).iterate() 逐行 JSON.parse，坏行跳过；
 * json：只作为没有 sqlite 时的旧分支，整份读一遍（宿主早已不用它）。
 * 异常按旧逻辑 warn 后返回，不抛。
 * @returns {number} 成功回调的条数
 */
export function forEachLedgerEntry(homeDir, cb, log = () => {}) {
  if (typeof cb !== "function") return 0;
  const sqlitePath = sqliteSourcePath(homeDir);
  const jsonPath = jsonSourcePath(homeDir);
  const Driver = loadSqliteDriver();
  if (Driver && fs.existsSync(sqlitePath)) {
    let db = null;
    let delivered = 0;
    try {
      db = new Driver(sqlitePath, { readOnly: true });
      for (const row of db.prepare("SELECT entry_json FROM usage_entries ORDER BY entry_order").iterate()) {
        let e;
        try { e = JSON.parse(row.entry_json); } catch { continue; }
        if (!e) continue;
        cb(e);
        delivered += 1;
      }
      return delivered;
    } catch (e) {
      log?.warn?.("[token-tracker] 账本 sqlite 读取失败，退回 json：", e?.code || "", e?.message || e);
      if (delivered > 0) return delivered; // 已经逐条交出去了，不再走 json 重复一遍
    } finally {
      try { db?.close(); } catch {}
    }
  }
  // 退回 json（老版本宿主，或 sqlite 驱动不可用）
  try {
    if (!fs.existsSync(jsonPath)) return 0;
    const data = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    let delivered = 0;
    for (const e of entries) {
      if (!e) continue;
      cb(e);
      delivered += 1;
    }
    return delivered;
  } catch (e) {
    log?.warn?.("[token-tracker] 账本 json 读取失败：", e?.code || "", e?.message || e);
    return 0;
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
