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
  TURN_COLS, TURN_INSERT_SQL, TURN_UPSERT_SQL, turnValues,
  CALL_COLS, CALL_INSERT_SQL, callValues,
  LEDGER_COLS, LEDGER_INSERT_SQL, ledgerValues,
} from "./usage-schema.js";
import {
  rebuildSummaryAllTx, rebuildSummaryDaysTx, markAllSummaryPendingTx,
  applyFactDeltasTx, applyTrafficDeltasTx, bucketOfType,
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
const SESSION_CALL_COUNT_SQL = "SELECT COUNT(*) AS n FROM calls WHERE session_key = ?";
const TURN_OLD_ROW_SQL =
  "SELECT day, agent, type, model, provider, up_text AS upText, up_image AS upImage, " +
  "down_text AS downText, down_media AS downMedia, up_system AS upSystem, up_tools AS upTools, " +
  "up_conversation AS upConversation, up_requests AS upRequests FROM turns WHERE session_key = ? AND seq = ?";
const SUMMARY_PENDING_HAS_SQL = "SELECT 1 AS hit FROM summary_pending LIMIT 1";
const SUMMARY_PENDING_LIST_SQL = "SELECT day FROM summary_pending ORDER BY day";
const META_LIST_PREFIX_SQL = "SELECT key, value FROM meta WHERE substr(key, 1, length(?)) = ?";
const META_DELETE_SQL = "DELETE FROM meta WHERE key = ?";
const SUMMARY_PENDING_DELETE_SQL = "DELETE FROM summary_pending WHERE day = ?";
const SUMMARY_CLEAR_FACTS_SQL = "DELETE FROM usage_facts";
const SUMMARY_CLEAR_TRAFFIC_SQL = "DELETE FROM traffic_daily";
const SUMMARY_CLEAR_LEDGER_SQL = "DELETE FROM ledger_daily";
const SUMMARY_CLEAR_PENDING_SQL = "DELETE FROM summary_pending";
const TURN_DAY_IDX = TURN_COLS.indexOf("day");
const TURN_SEQ_IDX = TURN_COLS.indexOf("seq");
const TURN_AGENT_IDX = TURN_COLS.indexOf("agent");
const TURN_TYPE_IDX = TURN_COLS.indexOf("type");
const TURN_MODEL_IDX = TURN_COLS.indexOf("model");
const TURN_PROVIDER_IDX = TURN_COLS.indexOf("provider");
const TURN_UP_TEXT_IDX = TURN_COLS.indexOf("up_text");
const TURN_UP_IMAGE_IDX = TURN_COLS.indexOf("up_image");
const TURN_DOWN_TEXT_IDX = TURN_COLS.indexOf("down_text");
const TURN_DOWN_MEDIA_IDX = TURN_COLS.indexOf("down_media");
const TURN_UP_SYSTEM_IDX = TURN_COLS.indexOf("up_system");
const TURN_UP_TOOLS_IDX = TURN_COLS.indexOf("up_tools");
const TURN_UP_CONVERSATION_IDX = TURN_COLS.indexOf("up_conversation");
const TURN_UP_REQUESTS_IDX = TURN_COLS.indexOf("up_requests");
const CALL_DAY_IDX = CALL_COLS.indexOf("day");
const CALL_HOUR_IDX = CALL_COLS.indexOf("hour");
const CALL_AT_IDX = CALL_COLS.indexOf("at");
const CALL_AGENT_IDX = CALL_COLS.indexOf("agent");
const CALL_TYPE_IDX = CALL_COLS.indexOf("type");
const CALL_MODEL_IDX = CALL_COLS.indexOf("model");
const CALL_PROVIDER_IDX = CALL_COLS.indexOf("provider");
const CALL_FAILED_IDX = CALL_COLS.indexOf("failed");
const CALL_HAS_USAGE_IDX = CALL_COLS.indexOf("has_usage");
const CALL_INPUT_IDX = CALL_COLS.indexOf("input");
const CALL_OUTPUT_IDX = CALL_COLS.indexOf("output");
const CALL_CACHE_READ_IDX = CALL_COLS.indexOf("cache_read");
const CALL_CACHE_WRITE_IDX = CALL_COLS.indexOf("cache_write");
const CALL_REASONING_IDX = CALL_COLS.indexOf("reasoning");
const CALL_TOTAL_IDX = CALL_COLS.indexOf("total");
const CALL_DURATION_IDX = CALL_COLS.indexOf("duration_ms");
const LEDGER_DAY_IDX = LEDGER_COLS.indexOf("day");
const SPEED_STATE_KEY = "speed_stats_v1";
const SPEED_STATE_VERSION = 1;
const numVal = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

// 归属表：entry_id 为合并主键，owner 是 session_key 的 53 位指纹；重复 claim 靠 INSERT OR IGNORE 的 changes 判「是不是我抢到的」。
const CLAIM_INSERT_SQL = "INSERT OR IGNORE INTO entry_claims (entry_id, owner) VALUES (?, ?)";
const CLAIM_EXISTS_SQL = "SELECT 1 AS hit FROM entry_claims WHERE entry_id = ?";
const CLAIM_RELEASE_SQL = "DELETE FROM entry_claims WHERE owner = ?";
const CLAIM_CLEAR_SQL = "DELETE FROM entry_claims";

/**
 * 打开（不存在则建库建表）并返回读写句柄。驱动缺失或文件打不开时抛错，由调用方决定怎么退化。
 * @param {{DatabaseSync?: Function, file: string, log?: object}} deps
 */
export function openUsageStore({ DatabaseSync = null, file, log = () => {}, connection = null } = {}) {
  const Driver = DatabaseSync || loadSqliteDriver();
  if (!Driver) throw new Error("node:sqlite 驱动不可用");
  if (!file && !connection) throw new Error("openUsageStore 需要 file");

  let db = null;
  const stmts = new Map();
  let txDepth = 0;
  let savepointSeq = 0;

  function open() {
    if (db) return db;
    db = connection || openDatabase(Driver, file, log);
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

  // 按固定前缀列出 meta 原始值（用于压缩状态恢复）；只查匹配前缀的行，不扫全表。
  function listMetaByPrefix(prefix) {
    const p = String(prefix ?? "");
    return stmt(META_LIST_PREFIX_SQL).all(p, p).map((r) => ({ key: r.key, value: r.value }));
  }

  function deleteMeta(key) {
    return Number(stmt(META_DELETE_SQL).run(String(key))?.changes) || 0;
  }

  function getSchemaVersion() {
    const v = Number(getMeta("schema_version", 0));
    return Number.isFinite(v) ? v : 0;
  }

  // ── 全机速度汇总状态（tiny meta，仅用于避免每次扫描重扫 calls 全表）──
  function readSpeedState() {
    const row = stmt(META_GET_SQL).get(SPEED_STATE_KEY);
    if (!row) return null;
    try {
      const s = JSON.parse(row.value);
      return s && typeof s === "object" && s.version === SPEED_STATE_VERSION ? s : null;
    } catch {
      return null;
    }
  }

  function writeSpeedState(state) {
    stmt(META_SET_SQL).run(SPEED_STATE_KEY, JSON.stringify(state));
  }

  function speedStateClean(state) {
    return !!state && state.version === SPEED_STATE_VERSION && state.dirty !== true;
  }

  // 只能在事务内调用：保留旧值但标 dirty，等 refresh 时一次性全表重算。
  function markSpeedDirtyTx() {
    const cur = readSpeedState();
    if (cur && cur.dirty === true) return;
    const base = cur && cur.version === SPEED_STATE_VERSION
      ? { ...cur, dirty: true }
      : { version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 };
    writeSpeedState(base);
  }

  // 正常增量追加：仅把本次新 calls 的合格行累进 meta，不读 calls 表。
  function applySpeedAppendTx(callParams) {
    const state = readSpeedState();
    if (!speedStateClean(state)) return;
    let sumOut = numVal(state.sumOut);
    let sumDur = numVal(state.sumDur);
    let last = state.last || null;
    let changed = false;
    for (const v of callParams) {
      if (Number(v[CALL_FAILED_IDX]) !== 0 || Number(v[CALL_HAS_USAGE_IDX]) !== 1) continue;
      const durRaw = v[CALL_DURATION_IDX];
      if (durRaw == null) continue;
      const durMs = Number(durRaw);
      if (!Number.isFinite(durMs) || durMs < 100 || durMs > 599999) continue;
      const out = numVal(v[CALL_OUTPUT_IDX]);
      const reasoning = numVal(v[CALL_REASONING_IDX]);
      const at = String(v[CALL_AT_IDX] ?? "");
      sumOut += out;
      sumDur += durMs;
      if (!last || at > String(last.at ?? "")) {
        last = {
          at,
          model: String(v[CALL_MODEL_IDX] ?? ""),
          provider: String(v[CALL_PROVIDER_IDX] ?? ""),
          out,
          reasoning,
          durMs,
        };
      }
      changed = true;
    }
    if (!changed) return;
    writeSpeedState({ ...state, last, sumOut, sumDur, dirty: false });
  }

  function getSpeedStatsState() {
    return readSpeedState();
  }

  function setSpeedStatsState(state) {
    return transaction(() => writeSpeedState(state));
  }

  function markSpeedStatsDirty() {
    return transaction(() => markSpeedDirtyTx());
  }

  // ── 事务 ──
  // 只收同步函数（async fn 的 await 会把 COMMIT 提前到 Promise 落地之前）。
  // 嵌套调用用 SAVEPOINT 隔离：内层失败只回滚内层写入，外层事务保持可用，
  // 同批其他会话的写入不会跟着丢。
  function transaction(fn) {
    const d = open();
    if (txDepth > 0) {
      const name = "sp_" + (savepointSeq += 1);
      d.exec("SAVEPOINT " + name);
      txDepth += 1;
      try {
        const out = fn();
        if (out && typeof out.then === "function") throw new Error("transaction 只支持同步函数");
        d.exec("RELEASE " + name);
        return out;
      } catch (e) {
        try { d.exec("ROLLBACK TO " + name); } catch {}
        try { d.exec("RELEASE " + name); } catch {}
        throw e;
      } finally {
        txDepth -= 1;
      }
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
      markSpeedDirtyTx();
      return { turns: turnList.length, calls: callList.length };
    });
  }

  /**
   * 增量追加：不删旧行。
   *   · turns 按主键 (session_key, seq) upsert（已存在的最后一轮可被追加内容改写）
   *   · calls 只 INSERT 新调用（call_no 由解析状态延续，重复主键直接抛错回滚）
   *   · session_files upsert 新元数据
   *   · 汇总层：会话已有 calls 时直接对 usage_facts / traffic_daily 做 UPSERT 加减；
   *     会话之前一行 calls 都没有（legacy 兜底口径）时，变动可能改变 legacy/calls 归属，
   *     把涉及的日期标 pending 让下一次 flush 按日重建。
   * @returns {{turns: number, calls: number}}
   */
  function appendSession({ key, file: fileRow, turns, calls } = {}) {
    if (key == null || key === "") throw new Error("appendSession 需要 key");
    const sessionKey = String(key);
    const f = fileRow && typeof fileRow === "object" ? fileRow : {};
    const turnList = Array.isArray(turns) ? turns : [];
    const callList = Array.isArray(calls) ? calls : [];
    const turnParams = [];
    for (let i = 0; i < turnList.length; i += 1) turnParams.push(turnValues(turnList[i], sessionKey, i));
    const callParams = [];
    for (let i = 0; i < callList.length; i += 1) callParams.push(callValues(callList[i], sessionKey, i));

    return transaction(() => {
      const db = open();
      const mark = stmt(SUMMARY_PENDING_INSERT_SQL);
      const markDay = (d) => { if (d != null && d !== "") mark.run(String(d)); };
      const prevCalls = Number(stmt(SESSION_CALL_COUNT_SQL).get(sessionKey)?.n) || 0;
      const rowTouched = turnParams.length > 0 || callParams.length > 0;
      const legacyScope = prevCalls === 0 && rowTouched;

      // 先把旧轮次流量读出来（做 delta 减法），再写新行。
      const oldTurns = new Map();
      if (prevCalls > 0) {
        for (const v of turnParams) {
          const seq = v[TURN_SEQ_IDX];
          if (!oldTurns.has(seq)) {
            oldTurns.set(seq, stmt(TURN_OLD_ROW_SQL).get(sessionKey, seq) || null);
          }
        }
      }

      if (legacyScope) {
        for (const r of stmt(SESSION_TURN_DAYS_SQL).all(sessionKey)) markDay(r.day);
        for (const v of turnParams) markDay(v[TURN_DAY_IDX]);
        for (const v of callParams) markDay(v[CALL_DAY_IDX]);
      }

      const updatedAt = f.updatedAt == null || f.updatedAt === "" ? new Date().toISOString() : f.updatedAt;
      stmt(SESSION_FILE_INSERT_SQL).run(...sessionFileValues(sessionKey, { ...f, updatedAt }));

      const upTurn = stmt(TURN_UPSERT_SQL);
      for (const v of turnParams) upTurn.run(...v);
      const insCall = stmt(CALL_INSERT_SQL);
      for (const v of callParams) insCall.run(...v);

      if (prevCalls > 0) {
        const factRows = [];
        for (const v of callParams) {
          if (Number(v[CALL_FAILED_IDX]) !== 0 || Number(v[CALL_HAS_USAGE_IDX]) !== 1) continue;
          const hour = v[CALL_HOUR_IDX] == null ? -1 : numVal(v[CALL_HOUR_IDX]);
          factRows.push({
            day: v[CALL_DAY_IDX], hour: Math.floor(hour), agent: v[CALL_AGENT_IDX],
            bucket: bucketOfType(v[CALL_TYPE_IDX]), model: v[CALL_MODEL_IDX], provider: v[CALL_PROVIDER_IDX],
            total: v[CALL_TOTAL_IDX], input: v[CALL_INPUT_IDX], output: v[CALL_OUTPUT_IDX],
            cacheRead: v[CALL_CACHE_READ_IDX], cacheWrite: v[CALL_CACHE_WRITE_IDX], assistant: 1,
          });
        }
        applyFactDeltasTx(db, factRows);

        const trafficRows = [];
        for (const v of turnParams) {
          const old = oldTurns.get(v[TURN_SEQ_IDX]);
          if (old) {
            const o = {
              day: old.day, agent: old.agent, bucket: bucketOfType(old.type), model: old.model, provider: old.provider,
              upText: numVal(old.upText), upImage: numVal(old.upImage),
              downText: numVal(old.downText), downMedia: numVal(old.downMedia),
              upSystem: numVal(old.upSystem), upTools: numVal(old.upTools),
              upConversation: numVal(old.upConversation), upRequests: numVal(old.upRequests),
            };
            if (o.upText || o.upImage || o.downText || o.downMedia ||
                o.upSystem || o.upTools || o.upConversation || o.upRequests) {
              trafficRows.push({
                ...o,
                upText: -o.upText, upImage: -o.upImage, downText: -o.downText, downMedia: -o.downMedia,
                upSystem: -o.upSystem, upTools: -o.upTools, upConversation: -o.upConversation, upRequests: -o.upRequests,
              });
            }
          }
          const n = {
            day: v[TURN_DAY_IDX], agent: v[TURN_AGENT_IDX], bucket: bucketOfType(v[TURN_TYPE_IDX]),
            model: v[TURN_MODEL_IDX], provider: v[TURN_PROVIDER_IDX],
            upText: numVal(v[TURN_UP_TEXT_IDX]), upImage: numVal(v[TURN_UP_IMAGE_IDX]),
            downText: numVal(v[TURN_DOWN_TEXT_IDX]), downMedia: numVal(v[TURN_DOWN_MEDIA_IDX]),
            upSystem: numVal(v[TURN_UP_SYSTEM_IDX]), upTools: numVal(v[TURN_UP_TOOLS_IDX]),
            upConversation: numVal(v[TURN_UP_CONVERSATION_IDX]), upRequests: numVal(v[TURN_UP_REQUESTS_IDX]),
          };
          if (n.upText || n.upImage || n.downText || n.downMedia ||
              n.upSystem || n.upTools || n.upConversation || n.upRequests) trafficRows.push(n);
        }
        applyTrafficDeltasTx(db, trafficRows);
      }

      applySpeedAppendTx(callParams);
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
      markSpeedDirtyTx();
      return { sessionFiles, turns, calls };
    });
  }

  // ── 账本条目 ──
  /**
   * 批量写入，INSERT OR IGNORE（同 rid 先到先得），单事务。
   * ledger_daily 的增量由 ledger_entries 上的触发器在同一事务里按 Delta 维护（同事务失败一起回滚）。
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
      stmt(SUMMARY_CLEAR_LEDGER_SQL).run();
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

  // 供日志存储等外部调用方拿到底层连接（事务与语句缓存仍由本对象维护）。
  function connectionHandle() {
    return open();
  }

  return {
    open, close, connectionHandle,
    getSchemaVersion, getMeta, setMeta, listMetaByPrefix, deleteMeta,
    getSessionFile, listSessionFiles, replaceSession, appendSession, deleteSession,
    getSpeedStatsState, setSpeedStatsState, markSpeedStatsDirty,
    insertLedgerEntries, countLedgerEntries,
    hasPendingSummary, flushPendingSummary, rebuildSummaryAll, clearSummary, markAllSummaryPending,
    claimEntry, claimExists, releaseClaims, clearClaims,
    transaction,
  };
}

export default { openUsageStore };
