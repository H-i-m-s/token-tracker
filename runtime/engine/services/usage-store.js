// 新单库 usage.sqlite 的在线读写接口：一个库、几张职责清楚的表，启动不再整份读进内存。
//
// 表结构与行的规范化在 usage-schema.js（迁移器共用同一份契约），这里只做连接、事务与语句缓存。
//
// 几句约定：
//   · 语句一律 prepare 一次、缓存在连接上复用（stmt()）：entry_claims 全量重建要逐条 claim 40 万次，
//     每次重新 prepare 是实打实的浪费。
//   · 写操作都在事务里做，失败回滚并向上抛 —— 不吞异常返回默认值假装成功。
//   · 旧存储的文件（cache.sqlite / usage-archive.jsonl）与本库无关，这里一个字都不碰。
import { loadSqliteDriver } from "./cache-store.js";
import {
  META_GET_SQL, META_SET_SQL,
  openDatabase, hashSessionKey,
  SESSION_FILE_INSERT_SQL, sessionFileValues,
  TURN_COLS, TURN_INSERT_SQL, turnValues,
  CALL_COLS, CALL_INSERT_SQL, callValues,
  LEDGER_COLS, LEDGER_INSERT_SQL, ledgerValues,
} from "./usage-schema.js";
import {
  rebuildSummaryAllTx, rebuildSummaryDaysTx, markAllSummaryPendingTx,
} from "./usage-summary.js";

export { migrateLegacyStore } from "./usage-migrate.js";

const SESSION_FILE_SELECT =
  "SELECT key, agent, type, channel, file_path AS filePath, file_name AS fileName, mtime, size, " +
  "first_at AS firstAt, last_at AS lastAt, title, message_count AS messageCount, " +
  "assistant_count AS assistantCount, skipped_lines AS skippedLines, origin, updated_at AS updatedAt " +
  "FROM session_files";

const DELETE_TURNS_SQL = "DELETE FROM turns WHERE session_key = ?";
const DELETE_CALLS_SQL = "DELETE FROM calls WHERE session_key = ?";
const DELETE_SESSION_FILE_SQL = "DELETE FROM session_files WHERE key = ?";
const COUNT_LEDGER_SQL = "SELECT COUNT(*) AS n FROM ledger_entries";
const SESSION_TURN_DAYS_SQL = "SELECT DISTINCT day FROM turns WHERE session_key = ?";
const SESSION_CALL_DAYS_SQL = "SELECT DISTINCT day FROM calls WHERE session_key = ?";
const SUMMARY_PENDING_INSERT_SQL = "INSERT OR IGNORE INTO summary_pending (day) VALUES (?)";
const SUMMARY_PENDING_HAS_SQL = "SELECT 1 AS hit FROM summary_pending LIMIT 1";
const SUMMARY_PENDING_LIST_SQL = "SELECT day FROM summary_pending ORDER BY day";
const SUMMARY_PENDING_DELETE_SQL = "DELETE FROM summary_pending WHERE day = ?";
const SUMMARY_CLEAR_FACTS_SQL = "DELETE FROM usage_facts";
const SUMMARY_CLEAR_TRAFFIC_SQL = "DELETE FROM traffic_daily";
const SUMMARY_CLEAR_PENDING_SQL = "DELETE FROM summary_pending";
const TURN_DAY_IDX = TURN_COLS.indexOf("day");
const CALL_DAY_IDX = CALL_COLS.indexOf("day");
const LEDGER_DAY_IDX = LEDGER_COLS.indexOf("day");

// 归属表：entry_id 为合并主键，owner 是 session_key 的 53 位指纹；重复 claim 靠 INSERT OR IGNORE 的 changes 判「是不是我抢到的」。
const CLAIM_INSERT_SQL = "INSERT OR IGNORE INTO entry_claims (entry_id, owner) VALUES (?, ?)";
const CLAIM_EXISTS_SQL = "SELECT 1 AS hit FROM entry_claims WHERE entry_id = ?";
const CLAIM_RELEASE_SQL = "DELETE FROM entry_claims WHERE owner = ?";
const CLAIM_CLEAR_SQL = "DELETE FROM entry_claims";

/**
 * 打开（不存在则建库建表）并返回读写句柄。驱动缺失或文件打不开时抛错，由调用方决定怎么退化。
 * @param {{DatabaseSync?: Function, file: string, log?: object}} deps
 */
export function openUsageStore({ DatabaseSync = null, file, log = () => {} } = {}) {
  const Driver = DatabaseSync || loadSqliteDriver();
  if (!Driver) throw new Error("node:sqlite 驱动不可用");
  if (!file) throw new Error("openUsageStore 需要 file");

  let db = null;
  const stmts = new Map();
  let txDepth = 0;

  function open() {
    if (db) return db;
    db = openDatabase(Driver, file, log);
    stmts.clear();
    return db;
  }

  function stmt(sql) {
    let s = stmts.get(sql);
    if (!s) {
      s = open().prepare(sql);
      stmts.set(sql, s);
    }
    return s;
  }

  // 构造即打开：库路径不对 / 驱动不可用在这一步就暴露，而不是拖到第一次查询。
  open();

  // ── meta（值按 JSON 存） ──
  function getMeta(key, fallback) {
    const row = stmt(META_GET_SQL).get(String(key));
    if (!row) return fallback;
    try {
      return JSON.parse(row.value);
    } catch (e) {
      log?.warn?.("[token-tracker] usage meta 解析失败（" + key + "）：", e?.message || e);
      return fallback;
    }
  }

  function setMeta(key, value) {
    stmt(META_SET_SQL).run(String(key), JSON.stringify(value === undefined ? null : value));
  }

  function getSchemaVersion() {
    const v = Number(getMeta("schema_version", 0));
    return Number.isFinite(v) ? v : 0;
  }

  // ── 事务 ──
  // 只收同步函数（async fn 的 await 会把 COMMIT 提前到 Promise 落地之前），嵌套调用并入最外层事务。
  function transaction(fn) {
    const d = open();
    if (txDepth > 0) {
      txDepth += 1;
      try { return fn(); } finally { txDepth -= 1; }
    }
    d.exec("BEGIN");
    txDepth = 1;
    try {
      const out = fn();
      if (out && typeof out.then === "function") throw new Error("transaction 只支持同步函数");
      d.exec("COMMIT");
      return out;
    } catch (e) {
      try { d.exec("ROLLBACK"); } catch {}
      throw e;
    } finally {
      txDepth = 0;
    }
  }

  // ── session_files ──
  function getSessionFile(key) {
    const row = stmt(SESSION_FILE_SELECT + " WHERE key = ?").get(String(key));
    return row ? { ...row } : null;
  }

  function listSessionFiles() {
    return stmt(SESSION_FILE_SELECT + " ORDER BY key").all().map((r) => ({ ...r }));
  }

  /**
   * 整会话替换：单事务内删掉该 key 的全部 turns / calls（含 legacy 行）、upsert session_files、
   * 再插入新的 turns 与 calls。重扫同一 key 是替换而不是叠加。
   * @returns {{turns: number, calls: number}} 写入的行数
   */
  function replaceSession({ key, file: fileRow, turns, calls } = {}) {
    if (key == null || key === "") throw new Error("replaceSession 需要 key");
    const sessionKey = String(key);
    const f = fileRow && typeof fileRow === "object" ? fileRow : {};
    const turnList = Array.isArray(turns) ? turns : [];
    const callList = Array.isArray(calls) ? calls : [];
    const turnParams = [];
    for (let i = 0; i < turnList.length; i += 1) turnParams.push(turnValues(turnList[i], sessionKey, i));
    const callParams = [];
    for (let i = 0; i < callList.length; i += 1) callParams.push(callValues(callList[i], sessionKey, i));
    return transaction(() => {
      // 先把旧行与新行涉及的 day 标进 pending（同一事务），再删除/重写原始行。
      const mark = stmt(SUMMARY_PENDING_INSERT_SQL);
      const markDay = (d) => { if (d != null && d !== "") mark.run(String(d)); };
      for (const r of stmt(SESSION_TURN_DAYS_SQL).all(sessionKey)) markDay(r.day);
      for (const r of stmt(SESSION_CALL_DAYS_SQL).all(sessionKey)) markDay(r.day);
      for (const v of turnParams) markDay(v[TURN_DAY_IDX]);
      for (const v of callParams) markDay(v[CALL_DAY_IDX]);
      stmt(DELETE_TURNS_SQL).run(sessionKey);
      stmt(DELETE_CALLS_SQL).run(sessionKey);
      const updatedAt = f.updatedAt == null || f.updatedAt === "" ? new Date().toISOString() : f.updatedAt;
      stmt(SESSION_FILE_INSERT_SQL).run(...sessionFileValues(sessionKey, { ...f, updatedAt }));
      const insTurn = stmt(TURN_INSERT_SQL);
      for (const v of turnParams) insTurn.run(...v);
      const insCall = stmt(CALL_INSERT_SQL);
      for (const v of callParams) insCall.run(...v);
      return { turns: turnList.length, calls: callList.length };
    });
  }

  /** 事务内删 session_files / turns / calls；删除前把旧行涉及的 day 标进 pending。 */
  function deleteSession(key) {
    if (key == null || key === "") return { sessionFiles: 0, turns: 0, calls: 0 };
    const sessionKey = String(key);
    return transaction(() => {
      const mark = stmt(SUMMARY_PENDING_INSERT_SQL);
      const markDay = (d) => { if (d != null && d !== "") mark.run(String(d)); };
      for (const r of stmt(SESSION_TURN_DAYS_SQL).all(sessionKey)) markDay(r.day);
      for (const r of stmt(SESSION_CALL_DAYS_SQL).all(sessionKey)) markDay(r.day);
      const turns = Number(stmt(DELETE_TURNS_SQL).run(sessionKey).changes) || 0;
      const calls = Number(stmt(DELETE_CALLS_SQL).run(sessionKey).changes) || 0;
      const sessionFiles = Number(stmt(DELETE_SESSION_FILE_SQL).run(sessionKey).changes) || 0;
      return { sessionFiles, turns, calls };
    });
  }

  // ── 账本条目 ──
  /**
   * 批量写入，INSERT OR IGNORE（同 rid 先到先得），单事务。
   * @returns {number} 真正新增的行数（缺 rid 的行跳过；已存在的 rid 不计入）
   */
  function insertLedgerEntries(rows) {
    if (!Array.isArray(rows) || !rows.length) return 0;
    const ins = stmt(LEDGER_INSERT_SQL);
    let inserted = 0;
    let invalid = 0;
    transaction(() => {
      const mark = stmt(SUMMARY_PENDING_INSERT_SQL);
      for (const row of rows) {
        const values = ledgerValues(row);
        if (!values) { invalid += 1; continue; }
        if (Number(ins.run(...values)?.changes) > 0) {
          inserted += 1;
          // 只标记真正插入的行；day 取 LEDGER_COLS 的实际下标。
          if (values[LEDGER_DAY_IDX] != null && values[LEDGER_DAY_IDX] !== "") {
            mark.run(String(values[LEDGER_DAY_IDX]));
          }
        }
      }
    });
    if (invalid) log?.warn?.("[token-tracker] ledger 写入跳过 " + invalid + " 行（缺 rid）");
    return inserted;
  }

  function hasPendingSummary() {
    return !!stmt(SUMMARY_PENDING_HAS_SQL).get();
  }

  /** 按 pending days 重建汇总并清掉这批 pending；失败整体回滚，pending 保留。 */
  function flushPendingSummary() {
    const days = stmt(SUMMARY_PENDING_LIST_SQL).all().map((r) => String(r.day)).filter((d) => d !== "");
    if (!days.length) return { facts: 0, traffic: 0, days: 0 };
    return transaction(() => {
      const res = rebuildSummaryDaysTx(open(), days);
      const del = stmt(SUMMARY_PENDING_DELETE_SQL);
      for (const d of days) del.run(d);
      return res;
    });
  }

  /** 全量重建汇总（清空 pending）；用于 scanAll(force) / 迁移后。 */
  function rebuildSummaryAll() {
    return transaction(() => rebuildSummaryAllTx(open()));
  }

  /** 全量扫描重建原始表前清空汇总与 pending。 */
  function clearSummary() {
    return transaction(() => {
      stmt(SUMMARY_CLEAR_FACTS_SQL).run();
      stmt(SUMMARY_CLEAR_TRAFFIC_SQL).run();
      stmt(SUMMARY_CLEAR_PENDING_SQL).run();
    });
  }

  /** 全量汇总重建失败时的兜底：把所有原始表出现过的 day 重新标为 pending。 */
  function markAllSummaryPending() {
    return transaction(() => markAllSummaryPendingTx(open()));
  }

  function countLedgerEntries() {
    return Number(stmt(COUNT_LEDGER_SQL).get()?.n) || 0;
  }

  // ── 去重归属（entry_claims） ──
  // 与旧 entry-owner 同口径：没有 id 的行无法判定归属，不拦（返回 true，宁可重复也不能丢）。
  function claimEntry(entryId, sessionKey) {
    if (typeof entryId !== "string" || entryId === "") return true;
    return Number(stmt(CLAIM_INSERT_SQL).run(entryId, hashSessionKey(sessionKey))?.changes) > 0;
  }

  function claimExists(entryId) {
    if (typeof entryId !== "string" || entryId === "") return false;
    return !!stmt(CLAIM_EXISTS_SQL).get(entryId);
  }

  /** 退回某个会话的全部归属（重扫该文件之前调），返回删除条数。 */
  function releaseClaims(sessionKey) {
    return Number(stmt(CLAIM_RELEASE_SQL).run(hashSessionKey(sessionKey))?.changes) || 0;
  }

  function clearClaims() {
    return Number(stmt(CLAIM_CLEAR_SQL).run()?.changes) || 0;
  }

  function close() {
    stmts.clear();
    txDepth = 0;
    try { db?.close(); } catch {}
    db = null;
  }

  return {
    open, close,
    getSchemaVersion, getMeta, setMeta,
    getSessionFile, listSessionFiles, replaceSession, deleteSession,
    insertLedgerEntries, countLedgerEntries,
    hasPendingSummary, flushPendingSummary, rebuildSummaryAll, clearSummary, markAllSummaryPending,
    claimEntry, claimExists, releaseClaims, clearClaims,
    transaction,
  };
}

export default { openUsageStore };
