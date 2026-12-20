// 新单库 usage.sqlite 的表契约：DDL、列顺序、一行怎么规范化成参数元组。
//
// 为什么单独拎出来：在线读写（usage-store）与旧数据迁移（usage-migrate）必须往同一批表、
// 同一批列、同一套缺省值里写。把「表长什么样、undefined 变成什么」只写在一处，两边不会漂移。
//
// 三条约定：
//   · NOT NULL 列缺值给 0 / 空串；可空列缺值给 NULL —— 不拿 0 冒充「不知道」。
//   · day / hour 一律本地时区（与 turns-store 的 localDay 同写法）；时间无效 day='unknown'、hour=NULL。
//   · 绑定值只允许 string / number / null：node:sqlite 不认 boolean，标志位在这里折成 1/0。
import fs from "node:fs";
import path from "node:path";
import { rebuildSummaryAllTx } from "./usage-summary.js";

export const SCHEMA_VERSION = 5;

// session_key → 53 位稳定指纹（同一套双散列口径见 entry-owner.js 的 hashEntryId）。
// 空 / null 按 "" 算：归属表不再存 session_key 原文（40 万行重复 87 字符太贵）。
export function hashSessionKey(key) {
  const s = key == null ? "" : String(key);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  // h1 最大 4294967295，乘以 2^21 得 9.007e15，仍小于 2^53 = 9.0072e15，整数不丢精度。
  return h1 * 0x200000 + (h2 & 0x1fffff);
}

// v3 三张表：usage_facts（事实层）、traffic_daily（流量）、summary_pending（过期日期）。
// 所有计数字段 NOT NULL；usage_facts 的无小时桶用 hour = -1。
const V3_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS usage_facts (
     day TEXT NOT NULL,
     hour INTEGER NOT NULL,
     agent TEXT NOT NULL,
     bucket TEXT NOT NULL,
     model TEXT NOT NULL,
     provider TEXT NOT NULL,
     total INTEGER NOT NULL DEFAULT 0,
     input INTEGER NOT NULL DEFAULT 0,
     output INTEGER NOT NULL DEFAULT 0,
     cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0,
     assistant INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, hour, agent, bucket, model, provider)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS traffic_daily (
     day TEXT NOT NULL,
     agent TEXT NOT NULL,
     bucket TEXT NOT NULL,
     model TEXT NOT NULL,
     provider TEXT NOT NULL,
     up_text INTEGER NOT NULL DEFAULT 0,
     up_image INTEGER NOT NULL DEFAULT 0,
     down_text INTEGER NOT NULL DEFAULT 0,
     down_media INTEGER NOT NULL DEFAULT 0,
     up_system INTEGER NOT NULL DEFAULT 0,
     up_tools INTEGER NOT NULL DEFAULT 0,
     up_conversation INTEGER NOT NULL DEFAULT 0,
     up_requests INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, agent, bucket, model, provider)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS summary_pending (
     day TEXT PRIMARY KEY
   ) WITHOUT ROWID`,
];

// v4 账本分组小表：只汇总 kind IN ('memory','utility') 的账本用量，给看板 sessionCount 的账本组数直接读。
// 主键覆盖看板全部筛选维度（day / agent / kind / model / provider）；total 为 0 的组不落行。
const V4_TABLE_SQL = [
  `CREATE TABLE IF NOT EXISTS ledger_daily (
     day TEXT NOT NULL,
     agent TEXT NOT NULL,
     kind TEXT NOT NULL,
     model TEXT NOT NULL,
     provider TEXT NOT NULL,
     total INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (day, agent, kind, model, provider)
   ) WITHOUT ROWID`,
];

// ledger_daily 的增量一致性由触发器保证：任何写入路径（store、迁移、原生 SQL）对 ledger_entries
// 做新增 / 更新 / 删除时都按 Delta 加减，组内 total 归零即删行，保持表紧凑。
// 全量重建只读 ledger_entries 写 ledger_daily，不会触发这里的触发器，两边不会互相叠加。
const V4_TRIGGER_SQL = [
  `CREATE TRIGGER IF NOT EXISTS ledger_daily_insert AFTER INSERT ON ledger_entries
   WHEN NEW.kind IN ('memory', 'utility')
   BEGIN
     INSERT INTO ledger_daily (day, agent, kind, model, provider, total)
     VALUES (NEW.day, NEW.agent, NEW.kind, NEW.model, NEW.provider, NEW.total)
     ON CONFLICT(day, agent, kind, model, provider) DO UPDATE SET total = total + excluded.total;
     DELETE FROM ledger_daily
      WHERE day = NEW.day AND agent = NEW.agent AND kind = NEW.kind
        AND model = NEW.model AND provider = NEW.provider AND total = 0;
   END`,
  `CREATE TRIGGER IF NOT EXISTS ledger_daily_update_add AFTER UPDATE OF day, agent, kind, model, provider, total ON ledger_entries
   WHEN NEW.kind IN ('memory', 'utility')
   BEGIN
     INSERT INTO ledger_daily (day, agent, kind, model, provider, total)
     VALUES (NEW.day, NEW.agent, NEW.kind, NEW.model, NEW.provider, NEW.total)
     ON CONFLICT(day, agent, kind, model, provider) DO UPDATE SET total = total + excluded.total;
     DELETE FROM ledger_daily
      WHERE day = NEW.day AND agent = NEW.agent AND kind = NEW.kind
        AND model = NEW.model AND provider = NEW.provider AND total = 0;
   END`,
  `CREATE TRIGGER IF NOT EXISTS ledger_daily_update_remove AFTER UPDATE OF day, agent, kind, model, provider, total ON ledger_entries
   WHEN OLD.kind IN ('memory', 'utility')
   BEGIN
     UPDATE ledger_daily SET total = total - OLD.total
      WHERE day = OLD.day AND agent = OLD.agent AND kind = OLD.kind
        AND model = OLD.model AND provider = OLD.provider;
     DELETE FROM ledger_daily
      WHERE day = OLD.day AND agent = OLD.agent AND kind = OLD.kind
        AND model = OLD.model AND provider = OLD.provider AND total = 0;
   END`,
  `CREATE TRIGGER IF NOT EXISTS ledger_daily_delete AFTER DELETE ON ledger_entries
   WHEN OLD.kind IN ('memory', 'utility')
   BEGIN
     UPDATE ledger_daily SET total = total - OLD.total
      WHERE day = OLD.day AND agent = OLD.agent AND kind = OLD.kind
        AND model = OLD.model AND provider = OLD.provider;
     DELETE FROM ledger_daily
      WHERE day = OLD.day AND agent = OLD.agent AND kind = OLD.kind
        AND model = OLD.model AND provider = OLD.provider AND total = 0;
   END`,
];

export const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS session_files (
     key TEXT PRIMARY KEY,
     agent TEXT NOT NULL,
     type TEXT NOT NULL,
     channel TEXT,
     file_path TEXT NOT NULL,
     file_name TEXT NOT NULL,
     mtime REAL NOT NULL,
     size INTEGER NOT NULL,
     first_at TEXT,
     last_at TEXT,
     title TEXT,
     message_count INTEGER NOT NULL DEFAULT 0,
     assistant_count INTEGER NOT NULL DEFAULT 0,
     skipped_lines INTEGER NOT NULL DEFAULT 0,
     origin TEXT NOT NULL DEFAULT 'scan',
     updated_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS turns (
     session_key TEXT NOT NULL,
     seq INTEGER NOT NULL,
     at TEXT NOT NULL,
     day TEXT NOT NULL,
     agent TEXT NOT NULL,
     type TEXT NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     total INTEGER NOT NULL,
     input INTEGER,
     output INTEGER,
     cache_read INTEGER,
     cache_write INTEGER,
     reasoning INTEGER,
     calls INTEGER,
     failed_calls INTEGER NOT NULL DEFAULT 0,
     up_text INTEGER NOT NULL DEFAULT 0,
     up_image INTEGER NOT NULL DEFAULT 0,
     down_text INTEGER NOT NULL DEFAULT 0,
     down_media INTEGER NOT NULL DEFAULT 0,
     elapsed_ms INTEGER,
     origin TEXT NOT NULL DEFAULT 'scan',
     up_system INTEGER NOT NULL DEFAULT 0,
     up_tools INTEGER NOT NULL DEFAULT 0,
     up_conversation INTEGER NOT NULL DEFAULT 0,
     up_requests INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (session_key, seq)
   )`,
  `CREATE INDEX IF NOT EXISTS turns_at ON turns(at)`,
  `CREATE INDEX IF NOT EXISTS turns_day ON turns(day)`,
  `CREATE TABLE IF NOT EXISTS calls (
     session_key TEXT NOT NULL,
     turn_no INTEGER NOT NULL DEFAULT 0,
     call_no INTEGER NOT NULL,
     entry_id TEXT,
     at TEXT NOT NULL,
     day TEXT NOT NULL,
     hour INTEGER,
     agent TEXT NOT NULL,
     type TEXT NOT NULL,
     provider TEXT NOT NULL DEFAULT '',
     model TEXT NOT NULL DEFAULT '',
     failed INTEGER NOT NULL DEFAULT 0,
     has_usage INTEGER NOT NULL DEFAULT 0,
     input INTEGER NOT NULL DEFAULT 0,
     output INTEGER NOT NULL DEFAULT 0,
     cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0,
     reasoning INTEGER NOT NULL DEFAULT 0,
     total INTEGER NOT NULL DEFAULT 0,
     up_text INTEGER NOT NULL DEFAULT 0,
     up_image INTEGER NOT NULL DEFAULT 0,
     down_text INTEGER NOT NULL DEFAULT 0,
     gap_ms INTEGER,
     duration_ms INTEGER,
     cost REAL NOT NULL DEFAULT 0,
     up_system INTEGER NOT NULL DEFAULT 0,
     up_tools INTEGER NOT NULL DEFAULT 0,
     up_conversation INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (session_key, call_no)
   )`,
  `CREATE INDEX IF NOT EXISTS calls_day ON calls(day)`,
  `CREATE TABLE IF NOT EXISTS ledger_entries (
     rid TEXT PRIMARY KEY,
     at TEXT NOT NULL,
     ended_at TEXT,
     day TEXT NOT NULL,
     hour INTEGER,
     agent TEXT NOT NULL,
     model TEXT NOT NULL,
     provider TEXT NOT NULL DEFAULT '',
     kind TEXT NOT NULL,
     subsystem TEXT NOT NULL DEFAULT '',
     surface TEXT NOT NULL DEFAULT '',
     conversation_type TEXT NOT NULL DEFAULT '',
     input INTEGER NOT NULL DEFAULT 0,
     output INTEGER NOT NULL DEFAULT 0,
     cache_read INTEGER NOT NULL DEFAULT 0,
     cache_write INTEGER NOT NULL DEFAULT 0,
     total INTEGER NOT NULL DEFAULT 0,
     cost REAL NOT NULL DEFAULT 0,
     duration_ms REAL NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS ledger_kind ON ledger_entries(kind)`,
  `CREATE INDEX IF NOT EXISTS ledger_day ON ledger_entries(day)`,
  `CREATE INDEX IF NOT EXISTS ledger_agent ON ledger_entries(agent)`,
  `CREATE INDEX IF NOT EXISTS ledger_model ON ledger_entries(model)`,
  `CREATE INDEX IF NOT EXISTS ledger_provider ON ledger_entries(provider)`,
  `CREATE TABLE IF NOT EXISTS entry_claims (
     entry_id TEXT PRIMARY KEY,
     owner INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS entry_claims_owner ON entry_claims(owner)`,
  // v3 预聚合表（看板事实层/流量直接读它们，不再扫明细 calls/ledger）。
  ...V3_TABLE_SQL,
  // v4 账本分组表与维护触发器。
  ...V4_TABLE_SQL,
  ...V4_TRIGGER_SQL,
  // scan_log 与 services/scan-log-store.js 的 SCHEMA 同构：那份 SCHEMA 没导出，本单又不改现有模块，
  // 所以在这里再建一遍（scan-log-store 后续会直接打开新库）。改那边时必须同步这里。
  `CREATE TABLE IF NOT EXISTS scan_log (
     at INTEGER NOT NULL,
     kind TEXT NOT NULL,
     ms INTEGER NOT NULL,
     cpu_user INTEGER NOT NULL,
     cpu_sys INTEGER NOT NULL,
     files INTEGER NOT NULL,
     bytes INTEGER NOT NULL,
     changed INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS scan_log_at ON scan_log(at)`,
];

export const META_GET_SQL = "SELECT value FROM meta WHERE key = ?";
export const META_SET_SQL =
  "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";

// PRAGMA 顺序与现有 cache-store / turns-store / scan-log-store 一致：先给锁等待余量，再定日志模式与落盘强度。
export function configureDatabase(db) {
  try { db.exec("PRAGMA busy_timeout = 5000"); } catch {}
  try { db.exec("PRAGMA journal_mode = WAL"); } catch {}
  try { db.exec("PRAGMA synchronous = NORMAL"); } catch {}
}

export function applySchema(db) {
  for (const sql of SCHEMA_SQL) db.exec(sql);
  // 新库第一次建表时盖上版本号；已有版本不覆盖（升级步骤自己按版本判断）。
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(JSON.stringify(SCHEMA_VERSION));
}

function readSchemaVersion(db) {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    if (!row) return null;
    const n = Number(JSON.parse(row.value));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare("PRAGMA table_info(" + table + ")").all().map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

/**
 * v1 → v2：entry_claims 改存 owner 指纹，并去掉三个没人用的 calls 索引。
 * 单事务完成；任何一步失败回滚且不把 schema_version 写成 2。提交后 checkpoint + VACUUM 收回页。
 * @returns {number} 迁移的 entry_claims 行数
 */
export function migrateSchemaV1ToV2(db, log = () => {}) {
  let rows = 0;
  db.exec("BEGIN");
  try {
    db.exec("DROP TABLE IF EXISTS entry_claims_v2");
    db.exec("CREATE TABLE entry_claims_v2 (entry_id TEXT PRIMARY KEY, owner INTEGER NOT NULL) WITHOUT ROWID");
    const ins = db.prepare("INSERT OR IGNORE INTO entry_claims_v2 (entry_id, owner) VALUES (?, ?)");
    for (const row of db.prepare("SELECT entry_id, session_key FROM entry_claims").iterate()) {
      ins.run(String(row.entry_id), hashSessionKey(row.session_key));
      rows += 1;
    }
    db.exec("DROP TABLE entry_claims");
    db.exec("ALTER TABLE entry_claims_v2 RENAME TO entry_claims");
    db.exec("CREATE INDEX IF NOT EXISTS entry_claims_owner ON entry_claims(owner)");
    db.exec("DROP INDEX IF EXISTS entry_claims_session");
    db.exec("DROP INDEX IF EXISTS calls_entry");
    db.exec("DROP INDEX IF EXISTS calls_at");
    db.exec("DROP INDEX IF EXISTS calls_turn");
    db.prepare(META_SET_SQL).run("schema_version", JSON.stringify(2));
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  log?.info?.("[token-tracker] usage.sqlite schema 升级 1 → 2：entry_claims " + rows + " 行改存 owner 指纹，旧索引已清理");
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  try { db.exec("VACUUM"); } catch (e) {
    log?.warn?.("[token-tracker] usage.sqlite VACUUM 失败（不影响使用）：", e?.message || e);
  }
  // VACUUM 在 WAL 模式下会把整库重写一遍进 WAL；不给第二次 checkpoint，WAL 会停在跟主库一样大。
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  return rows;
}

// v2 → v3：建预聚合表并从现有明细一次性回填；全程单事务，失败回滚且不写 v3。
export function migrateSchemaV2ToV3(db, log = () => {}) {
  let stats = null;
  db.exec("BEGIN");
  try {
    for (const sql of V3_TABLE_SQL) db.exec(sql);
    stats = rebuildSummaryAllTx(db);
    db.prepare(META_SET_SQL).run("schema_version", JSON.stringify(3));
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  log?.info?.(
    "[token-tracker] usage.sqlite schema 升级 2 → 3：usage_facts " + stats.facts +
    " 行，traffic_daily " + stats.traffic + " 行"
  );
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  return stats;
}

// v3 → v4：建 ledger_daily（含维护触发器）并从 ledger_entries 一次性回填 memory/utility 汇总。
// 单事务，失败回滚且不写 schema_version=4；成功后写 4。
export function migrateSchemaV3ToV4(db, log = () => {}) {
  let rows = 0;
  db.exec("BEGIN");
  try {
    for (const sql of V4_TABLE_SQL) db.exec(sql);
    for (const sql of V4_TRIGGER_SQL) db.exec(sql);
    const res = db.prepare(
      "INSERT INTO ledger_daily (day, agent, kind, model, provider, total) " +
      "SELECT day, agent, kind, model, provider, SUM(total) AS total FROM ledger_entries " +
      "WHERE kind IN ('memory', 'utility') GROUP BY day, agent, kind, model, provider " +
      "HAVING SUM(total) <> 0"
    ).run();
    rows = Number(res?.changes) || 0;
    db.prepare(META_SET_SQL).run("schema_version", JSON.stringify(4));
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  log?.info?.("[token-tracker] usage.sqlite schema 升级 3 → 4：ledger_daily " + rows + " 行");
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  return rows;
}

// v4 → v5：turns / traffic_daily 末尾加 up_system / up_tools / up_conversation / up_requests，
// calls 末尾加 up_system / up_tools / up_conversation。老行靠 DEFAULT 0 补齐——0 表示“未测量”，
// 不伪造拆分（旧 traffic_daily 的 up_text 等既有值原样保留）。单事务，失败回滚且不写 5。
const V5_ADD_COLUMNS = [
  ["turns", "up_system"], ["turns", "up_tools"], ["turns", "up_conversation"], ["turns", "up_requests"],
  ["calls", "up_system"], ["calls", "up_tools"], ["calls", "up_conversation"],
  ["traffic_daily", "up_system"], ["traffic_daily", "up_tools"], ["traffic_daily", "up_conversation"], ["traffic_daily", "up_requests"],
];

export function migrateSchemaV4ToV5(db, log = () => {}) {
  let added = 0;
  db.exec("BEGIN");
  try {
    for (const [table, col] of V5_ADD_COLUMNS) {
      const have = tableColumns(db, table);
      if (!have.size) continue; // 表不存在时交给随后的 applySchema 建最新表
      if (have.has(col)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
      added += 1;
    }
    db.prepare(META_SET_SQL).run("schema_version", JSON.stringify(5));
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  }
  log?.info?.("[token-tracker] usage.sqlite schema 升级 4 → 5：新增流量拆账列 " + added + " 个（旧数据记 0 = 未测量）");
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  return added;
}

// 建库（父目录不存在则创建）并建表；旧库在这里按版本顺序一次性升级到 v5。
export function openDatabase(DatabaseSync, file, log = () => {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  configureDatabase(db);
  const version = readSchemaVersion(db);
  if (version === 1) {
    migrateSchemaV1ToV2(db, log);
  }
  if (readSchemaVersion(db) === 2) {
    migrateSchemaV2ToV3(db, log);
  }
  if (readSchemaVersion(db) === 3) {
    migrateSchemaV3ToV4(db, log);
  }
  if (readSchemaVersion(db) === 4) {
    migrateSchemaV4ToV5(db, log);
  }
  applySchema(db);
  // 打开时把上一次运行可能留下的 WAL 收掉（连接刚建、尚无并发读，截断失败就留给自动 checkpoint）。
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
  return db;
}

export function readMeta(db, key, fallback) {
  const row = db.prepare(META_GET_SQL).get(String(key));
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

export function writeMeta(db, key, value) {
  db.prepare(META_SET_SQL).run(String(key), JSON.stringify(value === undefined ? null : value));
}

// ───────────────────────────── 取值规范化 ─────────────────────────────

function text(v, fallback = "") {
  return v == null ? fallback : String(v);
}

// 可空文本：null / undefined / 空串都记 NULL（「空」和「没有」在表里只留一种形态）。
function textOrNull(v) {
  return v == null || v === "" ? null : String(v);
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// 可空数字：缺省给 NULL，不拿 0 冒充（与 turns-store 的 numOrNull 同口径）。
function numOrNull(v) {
  return v == null ? null : num(v);
}

function flag(v) {
  return v === true || Number(v) === 1 ? 1 : 0;
}

function originOf(v) {
  return v == null || v === "" ? "scan" : String(v);
}

function parseDate(ts) {
  const d = ts ? new Date(ts) : null;
  return d && !isNaN(d.getTime()) ? d : null;
}

export function localDay(ts) {
  const d = parseDate(ts);
  if (!d) return "unknown";
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

export function localHour(ts) {
  const d = parseDate(ts);
  return d ? d.getHours() : null;
}

// ───────────────────────────── 各表的列与参数元组 ─────────────────────────────

const placeholders = (cols) => cols.map(() => "?").join(", ");
const insertSql = (table, cols) => `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders(cols)})`;

// session_files：key 作冲突键，其余列整行覆盖（同一 key 重扫 = 更新登记信息）。
export const SESSION_FILE_COLS = [
  "key", "agent", "type", "channel", "file_path", "file_name", "mtime", "size",
  "first_at", "last_at", "title", "message_count", "assistant_count", "skipped_lines",
  "origin", "updated_at",
];
export const SESSION_FILE_INSERT_SQL =
  insertSql("session_files", SESSION_FILE_COLS) +
  " ON CONFLICT(key) DO UPDATE SET " +
  SESSION_FILE_COLS.filter((c) => c !== "key").map((c) => `${c} = excluded.${c}`).join(", ");

export const TURN_COLS = [
  "session_key", "seq", "at", "day", "agent", "type", "provider", "model", "total",
  "input", "output", "cache_read", "cache_write", "reasoning", "calls", "failed_calls",
  "up_text", "up_image", "down_text", "down_media", "elapsed_ms", "origin",
  "up_system", "up_tools", "up_conversation", "up_requests",
];
export const TURN_INSERT_SQL = insertSql("turns", TURN_COLS);
// 增量续扫：按主键 (session_key, seq) upsert 新增/变的轮次，旧轮次不动。
const TURN_PK = ["session_key", "seq"];
export const TURN_UPSERT_SQL = TURN_INSERT_SQL + " ON CONFLICT(session_key, seq) DO UPDATE SET " +
  TURN_COLS.filter((c) => !TURN_PK.includes(c)).map((c) => `${c} = excluded.${c}`).join(", ");

export const CALL_COLS = [
  "session_key", "turn_no", "call_no", "entry_id", "at", "day", "hour", "agent", "type",
  "provider", "model", "failed", "has_usage", "input", "output", "cache_read", "cache_write", "reasoning",
  "total", "up_text", "up_image", "down_text", "gap_ms", "duration_ms", "cost",
  "up_system", "up_tools", "up_conversation",
];
export const CALL_INSERT_SQL = insertSql("calls", CALL_COLS);

export const LEDGER_COLS = [
  "rid", "at", "ended_at", "day", "hour", "agent", "model", "provider", "kind",
  "subsystem", "surface", "conversation_type", "input", "output", "cache_read",
  "cache_write", "total", "cost", "duration_ms",
];
export const LEDGER_INSERT_SQL =
  "INSERT OR IGNORE INTO ledger_entries (" + LEDGER_COLS.join(", ") + ") VALUES (" + placeholders(LEDGER_COLS) + ")";

export function sessionFileValues(key, file) {
  const f = file && typeof file === "object" ? file : {};
  return [
    String(key),
    text(f.agent),
    text(f.type),
    textOrNull(f.channel),
    text(f.filePath),
    text(f.fileName),
    num(f.mtime),
    num(f.size),
    textOrNull(f.firstAt),
    textOrNull(f.lastAt),
    textOrNull(f.title),
    num(f.messageCount),
    num(f.assistantCount),
    num(f.skippedLines),
    originOf(f.origin),
    textOrNull(f.updatedAt),
  ];
}

// seq 缺省按传入次序 1..n（主键 (session_key, seq) 不能有两行都落到 0）。
export function turnValues(turn, sessionKey, index = 0) {
  const t = turn && typeof turn === "object" ? turn : {};
  const at = text(t.at);
  const seqNum = Number(t.seq);
  const seq = t.seq != null && Number.isFinite(seqNum) ? seqNum : index + 1;
  const sk = t.sessionKey == null || t.sessionKey === "" ? String(sessionKey ?? "") : String(t.sessionKey);
  return [
    sk,
    seq,
    at,
    t.day == null || t.day === "" ? localDay(at) : String(t.day),
    text(t.agent),
    text(t.type),
    text(t.provider),
    text(t.model),
    num(t.total),
    numOrNull(t.input),
    numOrNull(t.output),
    numOrNull(t.cacheRead),
    numOrNull(t.cacheWrite),
    numOrNull(t.reasoning),
    numOrNull(t.calls),
    num(t.failedCalls),
    num(t.upText),
    num(t.upImage),
    num(t.downText),
    num(t.downMedia),
    numOrNull(t.elapsedMs),
    originOf(t.origin),
    num(t.upSystem),
    num(t.upTools),
    num(t.upConversation),
    num(t.upRequests),
  ];
}

// call_no 缺省按传入次序 1..n；turn_no=0 表示第一条 user 消息之前的调用。
export function callValues(call, sessionKey, index = 0) {
  const c = call && typeof call === "object" ? call : {};
  const at = text(c.at);
  const callNoNum = Number(c.callNo);
  const callNo = c.callNo != null && Number.isFinite(callNoNum) ? callNoNum : index + 1;
  const sk = c.sessionKey == null || c.sessionKey === "" ? String(sessionKey ?? "") : String(c.sessionKey);
  return [
    sk,
    c.turnNo == null || c.turnNo === "" ? 0 : num(c.turnNo),
    callNo,
    textOrNull(c.entryId),
    at,
    c.day == null || c.day === "" ? localDay(at) : String(c.day),
    c.hour == null || c.hour === "" ? localHour(at) : num(c.hour),
    text(c.agent),
    text(c.type),
    text(c.provider),
    text(c.model),
    flag(c.failed),
    // 这次调用有没有 usage（统计里的 assistantCount 只算有 usage 的成功调用；明细会列全部 assistant 调用）。
    flag(c.hasUsage),
    num(c.input),
    num(c.output),
    num(c.cacheRead),
    num(c.cacheWrite),
    num(c.reasoning),
    num(c.total),
    num(c.upText),
    num(c.upImage),
    num(c.downText),
    numOrNull(c.gapMs),
    numOrNull(c.durationMs),
    num(c.cost),
    num(c.upSystem),
    num(c.upTools),
    num(c.upConversation),
  ];
}

// 缺 rid 的行返回 null（调用方决定跳过并计数）；TEXT 主键在 SQLite 里允许 NULL，必须在这里拦住。
// day / hour 用 at || ended_at 按本地时区算，时间无效给 'unknown' / NULL。
export function ledgerValues(row) {
  if (!row || typeof row !== "object") return null;
  const rid = row.rid == null ? "" : String(row.rid);
  if (!rid) return null;
  const at = text(row.at);
  const endedAt = textOrNull(row.endedAt);
  const ts = row.at != null && row.at !== "" ? row.at : (row.endedAt != null && row.endedAt !== "" ? row.endedAt : "");
  const day = row.day == null || row.day === "" ? localDay(ts) : String(row.day);
  const hour = row.hour == null || row.hour === "" ? localHour(ts) : num(row.hour);
  return [
    rid,
    at,
    endedAt,
    day,
    hour,
    text(row.agent),
    text(row.model),
    text(row.provider),
    text(row.kind),
    text(row.subsystem),
    text(row.surface),
    text(row.conversationType),
    num(row.input),
    num(row.output),
    num(row.cacheRead),
    num(row.cacheWrite),
    num(row.total),
    num(row.cost),
    num(row.durationMs),
  ];
}

export default {
  SCHEMA_VERSION, SCHEMA_SQL, META_GET_SQL, META_SET_SQL,
  configureDatabase, applySchema, openDatabase, readMeta, writeMeta,
  hashSessionKey, migrateSchemaV1ToV2, migrateSchemaV2ToV3, migrateSchemaV3ToV4, migrateSchemaV4ToV5,
  localDay, localHour,
  SESSION_FILE_COLS, SESSION_FILE_INSERT_SQL, sessionFileValues,
  TURN_COLS, TURN_INSERT_SQL, TURN_UPSERT_SQL, turnValues,
  CALL_COLS, CALL_INSERT_SQL, callValues,
  LEDGER_COLS, LEDGER_INSERT_SQL, ledgerValues,
};
