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

export const SCHEMA_VERSION = 1;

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
     PRIMARY KEY (session_key, call_no)
   )`,
  `CREATE INDEX IF NOT EXISTS calls_entry ON calls(entry_id)`,
  `CREATE INDEX IF NOT EXISTS calls_day ON calls(day)`,
  `CREATE INDEX IF NOT EXISTS calls_at ON calls(at)`,
  `CREATE INDEX IF NOT EXISTS calls_turn ON calls(session_key, turn_no)`,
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
     session_key TEXT NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS entry_claims_session ON entry_claims(session_key)`,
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
  // 新库第一次建表时盖上版本号；已有版本不覆盖（将来的升级步骤自己按版本判断）。
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(JSON.stringify(SCHEMA_VERSION));
}

// 建库（父目录不存在则创建）并建表。store 与迁移器共用这一个入口，PRAGMA 与表结构不会两样。
export function openDatabase(DatabaseSync, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  configureDatabase(db);
  applySchema(db);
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
];
export const TURN_INSERT_SQL = insertSql("turns", TURN_COLS);

export const CALL_COLS = [
  "session_key", "turn_no", "call_no", "entry_id", "at", "day", "hour", "agent", "type",
  "provider", "model", "failed", "has_usage", "input", "output", "cache_read", "cache_write", "reasoning",
  "total", "up_text", "up_image", "down_text", "gap_ms", "duration_ms", "cost",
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
  localDay, localHour,
  SESSION_FILE_COLS, SESSION_FILE_INSERT_SQL, sessionFileValues,
  TURN_COLS, TURN_INSERT_SQL, turnValues,
  CALL_COLS, CALL_INSERT_SQL, callValues,
  LEDGER_COLS, LEDGER_INSERT_SQL, ledgerValues,
};
