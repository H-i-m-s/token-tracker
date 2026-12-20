import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { migrateLegacyStore } from "../runtime/engine/services/usage-migrate.js";
import { hashSessionKey } from "../runtime/engine/services/usage-schema.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

function tempDir(prefix = "tt-usage-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore(file) {
  return openUsageStore({ DatabaseSync, file: file || path.join(tempDir(), "usage.sqlite"), log });
}

// 另开只读连接直接看表：store 只暴露登记信息与计数，turns / calls / ledger 的列值要绕过接口核对。
function all(file, sql, ...params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    try { db.close(); } catch {}
  }
}

function one(file, sql, ...params) {
  return all(file, sql, ...params)[0] || null;
}

function countWhere(file, table, col, value) {
  return Number(one(file, `SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`, value).n) || 0;
}

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function leftover(dir, marker) {
  return fs.readdirSync(dir).filter((n) => n.includes(marker));
}

const SESSION_KEY_1 = "hanako::channel::feishu::s1.jsonl";
const SESSION_KEY_2 = "hanako::desktop::::s2.jsonl";
const LEDGER_KEY = "__ledger__hanako::memory::2026-12-01";
// key 以 __ledger__ 开头但 record.type 不是 ledger：旧代码兜底也把这种当账本伪会话
const LEDGER_PREFIX_KEY = "__ledger__hanako::utility::2026-12-02";
const BAD_KEY = "hanako::desktop::::bad.jsonl";

// 合成旧 cache.sqlite：结构照旧版 cache-store / turns-store / entry-owner（WAL，三张业务表 + 归属表）。
// 时间一律本地时间字符串（不带 Z），day / hour 断言不随宿主时区漂。
function buildLegacyCache(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE sessions (key TEXT PRIMARY KEY, mtime REAL, size REAL, record TEXT NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE entry_owner (id TEXT PRIMARY KEY, owner TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE turns (
        session_key TEXT NOT NULL, seq INTEGER NOT NULL,
        at TEXT NOT NULL, day TEXT NOT NULL,
        agent TEXT NOT NULL, type TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL,
        total INTEGER NOT NULL, input INTEGER, output INTEGER,
        cache_read INTEGER, calls INTEGER,
        up_text INTEGER, up_image INTEGER, down_text INTEGER, down_media INTEGER,
        PRIMARY KEY (session_key, seq)
      );
    `);
    const sess = db.prepare("INSERT INTO sessions (key, mtime, size, record) VALUES (?,?,?,?)");
    sess.run(SESSION_KEY_1, 1766000000000, 2048, JSON.stringify({
      agent: "hanako", type: "channel", channelName: "feishu",
      filePath: "/agents/hanako/phone/sessions/feishu-1/s1.jsonl", fileName: "s1.jsonl",
      mtime: 1766000000000, size: 2048,
      firstTime: "2026-12-01T08:00:00", lastTime: "2026-12-01T09:00:00",
      title: "会话一", msgCount: 6, assistantCount: 5, skippedLines: 1,
      conversations: [],
    }));
    sess.run(SESSION_KEY_2, 1766000001000, 512, JSON.stringify({
      agent: "hanako", type: "desktop", channelName: null,
      filePath: "/agents/hanako/sessions/s2.jsonl", fileName: "s2.jsonl",
      mtime: 1766000001000, size: 512,
      firstTime: "2026-12-02T10:00:00", lastTime: null,
      msgCount: 1, assistantCount: 0,
      conversations: [],
    }));
    sess.run(LEDGER_KEY, 0, 12345, JSON.stringify({
      agent: "hanako", type: "ledger", channelName: null,
      filePath: "/home/usage-ledger.sqlite", fileName: "usage-ledger.sqlite",
      mtime: 0, size: 12345, firstTime: "2026-12-01T08:00:00", lastTime: "2026-12-01T09:00:00",
      msgCount: 3, assistantCount: 3, conversations: [],
    }));
    sess.run(BAD_KEY, 0, 0, "{not valid json");
    // key 前缀是 __ledger__、record.type 却是普通类型：两个条件任一命中即跳
    sess.run(LEDGER_PREFIX_KEY, 0, 99, JSON.stringify({
      agent: "hanako", type: "utility", channelName: null,
      filePath: "/home/usage-ledger.sqlite", fileName: "usage-ledger.sqlite",
      mtime: 0, size: 99, firstTime: "2026-12-02T00:00:00", lastTime: "2026-12-02T00:00:00",
      msgCount: 1, assistantCount: 1, conversations: [],
    }));

    const turn = db.prepare(
      "INSERT INTO turns (session_key, seq, at, day, agent, type, provider, model, total, input, output, cache_read, calls, up_text, up_image, down_text, down_media) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    );
    turn.run(SESSION_KEY_1, 1, "2026-12-01T08:00:00", "2026-12-01", "hanako", "channel", "anthropic", "claude", 1200, 1000, 200, 400, 2, 300, 20, 500, 40);
    turn.run(SESSION_KEY_1, 2, "2026-12-01T09:00:00", "2026-12-01", "hanako", "channel", "anthropic", "claude", 800, 700, 100, null, 1, 10, 0, 20, 0);
    turn.run(SESSION_KEY_2, 1, "2026-12-02T10:00:00", "2026-12-02", "hanako", "desktop", "openai", "gpt", 500, 400, 100, 50, 1, 0, 0, 0, 0);

    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("state", JSON.stringify({
      version: 28, lastScan: "2026-12-10T11:22:33.000Z", agentNames: { hanako: "小花" }, persist: { writes: 3 },
    }));
    db.prepare("INSERT INTO entry_owner (id, owner) VALUES (?, ?)").run("old-entry-1", SESSION_KEY_1);
    db.close();
  } catch (e) {
    try { db.close(); } catch {}
    throw e;
  }
}

// 合成旧 usage-archive.jsonl：多条 rid、多种 kind、重复 rid（先到先得）、两条 meta、空行、损坏行、缺 rid / v 为 null。
function buildLegacyArchive(file) {
  const lines = [
    JSON.stringify({ meta: 1, version: 1, updatedAt: "2026-12-01T00:00:00.000Z" }),
    JSON.stringify({ rid: "r1", v: { t: "2026-12-01T09:30:00", e: "2026-12-01T09:30:05", d: 5000, a: "hanako", m: "claude", p: "anthropic", i: 100, o: 20, c: 30, cw: 5, tot: 155, cost: 0.0123, sub: "memory", k: "memory", sf: "chat", ct: "main" } }),
    JSON.stringify({ rid: "r2", v: { t: "", e: "2026-12-02T14:05:00", d: 1200, a: "hanako", m: "gpt", p: "openai", i: 0, o: 5, c: 0, cw: 0, tot: 5, cost: 0, sub: "utility", k: "utility", sf: "tool", ct: "" } }),
    JSON.stringify({ rid: "r3", v: { t: "not-a-date", e: "", d: 0, a: "other", m: "m3", p: "", i: 1, o: 2, c: 0, cw: 0, tot: 3, cost: 0, sub: "", k: "chat", sf: "", ct: "" } }),
    JSON.stringify({ rid: "r1", v: { t: "2026-12-09T00:00:00", a: "dup", m: "dup", k: "dup", tot: 99999 } }),
    JSON.stringify({ rid: "r4", v: null }),
    JSON.stringify({ v: { t: "2026-12-03T00:00:00", a: "a", m: "m", k: "x" } }),
    "{broken line",
    "",
    JSON.stringify({ meta: 1, version: 1, updatedAt: "2026-12-11T22:33:44.000Z" }),
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

// 手工建一个 v1 结构的 usage.sqlite（entry_claims 存 session_key 原文 + 四个旧索引），
// 并放少量 session_files / turns / calls / ledger_entries 行，验证升级不动这些数据。
function buildV1Database(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE session_files (
        key TEXT PRIMARY KEY, agent TEXT NOT NULL, type TEXT NOT NULL, channel TEXT,
        file_path TEXT NOT NULL, file_name TEXT NOT NULL, mtime REAL NOT NULL, size INTEGER NOT NULL,
        first_at TEXT, last_at TEXT, title TEXT, message_count INTEGER NOT NULL DEFAULT 0,
        assistant_count INTEGER NOT NULL DEFAULT 0, skipped_lines INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL DEFAULT 'scan', updated_at TEXT
      );
      CREATE TABLE turns (
        session_key TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, day TEXT NOT NULL,
        agent TEXT NOT NULL, type TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        total INTEGER NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
        reasoning INTEGER, calls INTEGER, failed_calls INTEGER NOT NULL DEFAULT 0,
        up_text INTEGER NOT NULL DEFAULT 0, up_image INTEGER NOT NULL DEFAULT 0,
        down_text INTEGER NOT NULL DEFAULT 0, down_media INTEGER NOT NULL DEFAULT 0,
        elapsed_ms INTEGER, origin TEXT NOT NULL DEFAULT 'scan',
        PRIMARY KEY (session_key, seq)
      );
      CREATE INDEX turns_at ON turns(at);
      CREATE INDEX turns_day ON turns(day);
      CREATE TABLE calls (
        session_key TEXT NOT NULL, turn_no INTEGER NOT NULL DEFAULT 0, call_no INTEGER NOT NULL,
        entry_id TEXT, at TEXT NOT NULL, day TEXT NOT NULL, hour INTEGER, agent TEXT NOT NULL, type TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', failed INTEGER NOT NULL DEFAULT 0,
        has_usage INTEGER NOT NULL DEFAULT 0, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
        cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, reasoning INTEGER NOT NULL DEFAULT 0,
        total INTEGER NOT NULL DEFAULT 0, up_text INTEGER NOT NULL DEFAULT 0, up_image INTEGER NOT NULL DEFAULT 0,
        down_text INTEGER NOT NULL DEFAULT 0, gap_ms INTEGER, duration_ms INTEGER, cost REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (session_key, call_no)
      );
      CREATE INDEX calls_entry ON calls(entry_id);
      CREATE INDEX calls_day ON calls(day);
      CREATE INDEX calls_at ON calls(at);
      CREATE INDEX calls_turn ON calls(session_key, turn_no);
      CREATE TABLE ledger_entries (
        rid TEXT PRIMARY KEY, at TEXT NOT NULL, ended_at TEXT, day TEXT NOT NULL, hour INTEGER,
        agent TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL,
        subsystem TEXT NOT NULL DEFAULT '', surface TEXT NOT NULL DEFAULT '', conversation_type TEXT NOT NULL DEFAULT '',
        input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
        cache_write INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
        duration_ms REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX ledger_kind ON ledger_entries(kind);
      CREATE INDEX ledger_day ON ledger_entries(day);
      CREATE INDEX ledger_agent ON ledger_entries(agent);
      CREATE INDEX ledger_model ON ledger_entries(model);
      CREATE INDEX ledger_provider ON ledger_entries(provider);
      CREATE TABLE entry_claims (entry_id TEXT PRIMARY KEY, session_key TEXT NOT NULL) WITHOUT ROWID;
      CREATE INDEX entry_claims_session ON entry_claims(session_key);
      CREATE TABLE scan_log (
        at INTEGER NOT NULL, kind TEXT NOT NULL, ms INTEGER NOT NULL, cpu_user INTEGER NOT NULL,
        cpu_sys INTEGER NOT NULL, files INTEGER NOT NULL, bytes INTEGER NOT NULL, changed INTEGER NOT NULL
      );
      CREATE INDEX scan_log_at ON scan_log(at);
    `);
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(JSON.stringify(1));
    db.prepare("INSERT INTO session_files (key, agent, type, file_path, file_name, mtime, size, origin) VALUES (?,?,?,?,?,?,?,?)")
      .run("k1", "hanako", "desktop", "/a/k1.jsonl", "k1.jsonl", 100, 10, "scan");
    db.prepare("INSERT INTO turns (session_key, seq, at, day, agent, type, provider, model, total) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("k1", 1, "2026-12-01T09:00:00", "2026-12-01", "hanako", "desktop", "p", "m", 100);
    db.prepare("INSERT INTO calls (session_key, call_no, at, day, agent, type) VALUES (?,?,?,?,?,?)")
      .run("k1", 1, "2026-12-01T09:00:00", "2026-12-01", "hanako", "desktop");
    db.prepare("INSERT INTO ledger_entries (rid, at, day, agent, model, kind, total) VALUES (?,?,?,?,?,?,?)")
      .run("r1", "2026-12-01T09:00:00", "2026-12-01", "hanako", "m", "memory", 50);
    const ins = db.prepare("INSERT INTO entry_claims (entry_id, session_key) VALUES (?, ?)");
    ins.run("e1", "hanako::desktop::::s1.jsonl");
    ins.run("e2", "hanako::desktop::::s1.jsonl");
    ins.run("e3", "hanako::desktop::::s2.jsonl");
    ins.run("e4", "");
  } finally { db.close(); }
}

// ───────────────────────────── 存储层 ─────────────────────────────

test("新库建表：十一张表、索引齐全、schema_version=5、WAL；meta 按 JSON 读写", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = openUsageStore({ DatabaseSync, file, log });
  assert.equal(store.getSchemaVersion(), 5);

  const tables = all(file, "SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name);
  for (const t of ["meta", "session_files", "turns", "calls", "ledger_entries", "entry_claims", "scan_log", "usage_facts", "traffic_daily", "summary_pending", "ledger_daily"]) {
    assert.ok(tables.includes(t), "缺表 " + t);
  }
  const indexes = all(file, "SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name);
  for (const ix of [
    "turns_at", "turns_day", "calls_day",
    "ledger_kind", "ledger_day", "ledger_agent", "ledger_model", "ledger_provider",
    "entry_claims_owner", "scan_log_at",
  ]) {
    assert.ok(indexes.includes(ix), "缺索引 " + ix);
  }
  for (const gone of ["calls_entry", "calls_at", "calls_turn", "entry_claims_session"]) {
    assert.ok(!indexes.includes(gone), "v2 不应再有旧索引 " + gone);
  }
  // entry_claims：只存 entry_id 与 owner 指纹列
  const claimCols = all(file, "PRAGMA table_info(entry_claims)");
  assert.deepEqual(claimCols.map((c) => c.name), ["entry_id", "owner"]);
  assert.equal(String(claimCols[1].type).toUpperCase(), "INTEGER");
  assert.equal(Number(claimCols[1].notnull), 1);
  assert.equal(one(file, "PRAGMA journal_mode").journal_mode, "wal");
  assert.deepEqual(
    all(file, "PRAGMA table_info(scan_log)").map((c) => c.name),
    ["at", "kind", "ms", "cpu_user", "cpu_sys", "files", "bytes", "changed"],
    "scan_log 与 scan-log-store.js 同构"
  );
  // calls 列顺序：has_usage 紧跟 failed，NOT NULL DEFAULT 0
  const callCols = all(file, "PRAGMA table_info(calls)");
  assert.deepEqual(callCols.map((c) => c.name), [
    "session_key", "turn_no", "call_no", "entry_id", "at", "day", "hour", "agent", "type",
    "provider", "model", "failed", "has_usage", "input", "output", "cache_read", "cache_write", "reasoning",
    "total", "up_text", "up_image", "down_text", "gap_ms", "duration_ms", "cost",
    "up_system", "up_tools", "up_conversation",
  ]);
  const hasUsageCol = callCols.find((c) => c.name === "has_usage");
  assert.equal(hasUsageCol.notnull, 1);
  assert.equal(String(hasUsageCol.dflt_value), "0");

  // meta：JSON 编解码、缺省 fallback
  assert.equal(store.getMeta("missing", "fb"), "fb");
  assert.equal(store.getMeta("missing"), undefined);
  store.setMeta("last_scan", "2026-12-19T00:00:00.000Z");
  store.setMeta("agent_names", { hanako: "小花" });
  store.setMeta("migration_pending", 1);
  store.close();

  // 再打开：幂等、不抛，值还在
  const again = openUsageStore({ DatabaseSync, file, log });
  assert.equal(again.getSchemaVersion(), 5);
  assert.equal(again.getMeta("last_scan"), "2026-12-19T00:00:00.000Z");
  assert.deepEqual(again.getMeta("agent_names"), { hanako: "小花" });
  assert.equal(again.getMeta("migration_pending"), 1);
  again.close();
});

test("replaceSession：turns / calls 列值正确、缺失值给默认、session_files upsert", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  const key = "hanako::channel::feishu::s1.jsonl";
  const res = store.replaceSession({
    key,
    file: {
      agent: "hanako", type: "channel", channel: "feishu",
      filePath: "/agents/hanako/phone/sessions/feishu-1/s1.jsonl", fileName: "s1.jsonl",
      mtime: 1766000000000.5, size: 4096,
      firstAt: "2026-12-01T09:00:00", lastAt: "2026-12-01T09:30:00",
      title: "s1", messageCount: 4, assistantCount: 3, skippedLines: 2, origin: "scan",
      updatedAt: "2026-12-02T00:00:00.000Z",
    },
    turns: [
      {
        sessionKey: key, seq: 1, at: "2026-12-01T09:00:00", day: "2026-12-01",
        agent: "hanako", type: "channel", provider: "anthropic", model: "claude",
        total: 1200, input: 1000, output: 200, cacheRead: 400, cacheWrite: 50, reasoning: 10,
        calls: 2, failedCalls: 1, upText: 300, upImage: 20, downText: 500, downMedia: 40, elapsedMs: 1500,
      },
      // 第 2 轮只给最小字段：可空列应是 NULL，NOT NULL 列落缺省（day 由 at 本地时区算出来）
      { seq: 2, at: "2026-12-01T09:30:00", agent: "hanako", type: "channel", provider: "anthropic", model: "claude", total: 800 },
    ],
    calls: [
      {
        sessionKey: key, turnNo: 0, callNo: 1, entryId: "e-pre", at: "2026-12-01T08:59:00",
        agent: "hanako", type: "channel", provider: "anthropic", model: "claude", failed: false, hasUsage: true,
        input: 10, output: 2, cacheRead: 3, cacheWrite: 1, reasoning: 0, total: 12,
        upText: 5, upImage: 1, downText: 7, gapMs: 120, durationMs: 800, cost: 0.01,
      },
      // 失败但带 usage 的尝试：failed 与 hasUsage 两面旗互不干扰
      { entryId: "e-fail", turnNo: 1, callNo: 2, at: "2026-12-01T09:00:00", agent: "hanako", type: "channel", provider: "anthropic", model: "claude", failed: true, hasUsage: true, input: 100, total: 100 },
      { turnNo: 2, callNo: 3, at: "2026-12-01T09:29:00", agent: "hanako", type: "channel", total: 5 },
    ],
  });
  assert.deepEqual(res, { turns: 2, calls: 3 });

  const turns = all(file, "SELECT * FROM turns ORDER BY seq");
  assert.deepEqual(turns, [
    {
      session_key: key, seq: 1, at: "2026-12-01T09:00:00", day: "2026-12-01",
      agent: "hanako", type: "channel", provider: "anthropic", model: "claude",
      total: 1200, input: 1000, output: 200, cache_read: 400, cache_write: 50, reasoning: 10,
      calls: 2, failed_calls: 1, up_text: 300, up_image: 20, down_text: 500, down_media: 40,
      elapsed_ms: 1500, origin: "scan",
      up_system: 0, up_tools: 0, up_conversation: 0, up_requests: 0,
    },
    {
      session_key: key, seq: 2, at: "2026-12-01T09:30:00", day: "2026-12-01",
      agent: "hanako", type: "channel", provider: "anthropic", model: "claude",
      total: 800, input: null, output: null, cache_read: null, cache_write: null, reasoning: null,
      calls: null, failed_calls: 0, up_text: 0, up_image: 0, down_text: 0, down_media: 0,
      elapsed_ms: null, origin: "scan",
      up_system: 0, up_tools: 0, up_conversation: 0, up_requests: 0,
    },
  ]);

  const calls = all(file, "SELECT * FROM calls ORDER BY call_no");
  assert.deepEqual(calls, [
    {
      session_key: key, turn_no: 0, call_no: 1, entry_id: "e-pre", at: "2026-12-01T08:59:00", day: "2026-12-01", hour: 8,
      agent: "hanako", type: "channel", provider: "anthropic", model: "claude", failed: 0, has_usage: 1,
      input: 10, output: 2, cache_read: 3, cache_write: 1, reasoning: 0, total: 12,
      up_text: 5, up_image: 1, down_text: 7, gap_ms: 120, duration_ms: 800, cost: 0.01,
      up_system: 0, up_tools: 0, up_conversation: 0,
    },
    {
      session_key: key, turn_no: 1, call_no: 2, entry_id: "e-fail", at: "2026-12-01T09:00:00", day: "2026-12-01", hour: 9,
      agent: "hanako", type: "channel", provider: "anthropic", model: "claude", failed: 1, has_usage: 1,
      input: 100, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, total: 100,
      up_text: 0, up_image: 0, down_text: 0, gap_ms: null, duration_ms: null, cost: 0,
      up_system: 0, up_tools: 0, up_conversation: 0,
    },
    {
      session_key: key, turn_no: 2, call_no: 3, entry_id: null, at: "2026-12-01T09:29:00", day: "2026-12-01", hour: 9,
      agent: "hanako", type: "channel", provider: "", model: "", failed: 0, has_usage: 0,
      input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, total: 5,
      up_text: 0, up_image: 0, down_text: 0, gap_ms: null, duration_ms: null, cost: 0,
      up_system: 0, up_tools: 0, up_conversation: 0,
    },
  ]);

  assert.deepEqual(store.getSessionFile(key), {
    key, agent: "hanako", type: "channel", channel: "feishu",
    filePath: "/agents/hanako/phone/sessions/feishu-1/s1.jsonl", fileName: "s1.jsonl",
    mtime: 1766000000000.5, size: 4096,
    firstAt: "2026-12-01T09:00:00", lastAt: "2026-12-01T09:30:00",
    title: "s1", messageCount: 4, assistantCount: 3, skippedLines: 2,
    origin: "scan", updatedAt: "2026-12-02T00:00:00.000Z",
  });
  assert.deepEqual(store.listSessionFiles(), [store.getSessionFile(key)]);
  assert.equal(store.getSessionFile("missing"), null);
  store.close();
});

test("replaceSession 重扫同一 key：替换而不是叠加，旧的 legacy 行一并清掉；session_files 不新增行", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  const key = "k-rescan";
  const base = { agent: "hanako", type: "desktop", filePath: "/a/s.jsonl", fileName: "s.jsonl", mtime: 100, size: 10, title: "旧标题", messageCount: 3 };
  store.replaceSession({
    key, file: base,
    turns: [
      { seq: 1, at: "2026-12-01T09:00:00", agent: "a", type: "desktop", provider: "p", model: "m", total: 100, origin: "legacy" },
      { seq: 2, at: "2026-12-01T09:10:00", agent: "a", type: "desktop", provider: "p", model: "m", total: 200 },
    ],
    calls: [
      { callNo: 1, at: "2026-12-01T09:00:00", agent: "a", type: "desktop" },
      { callNo: 2, at: "2026-12-01T09:10:00", agent: "a", type: "desktop" },
    ],
  });
  // 旧版遗留行：不在本次写入里，但属于同一个 key（模拟迁移带过来的 legacy 行）
  const w = new DatabaseSync(file);
  w.exec("PRAGMA busy_timeout = 5000");
  w.prepare("INSERT INTO turns (session_key, seq, at, day, agent, type, provider, model, total, origin) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(key, 99, "", "unknown", "", "", "", "", 0, "legacy");
  w.prepare("INSERT INTO calls (session_key, call_no, at, day, agent, type) VALUES (?,?,?,?,?,?)")
    .run(key, 99, "", "unknown", "", "");
  w.close();
  assert.equal(countWhere(file, "turns", "session_key", key), 3);
  assert.equal(countWhere(file, "calls", "session_key", key), 3);

  store.replaceSession({
    key,
    file: { ...base, title: "新标题", messageCount: 4, mtime: 200, size: 20, updatedAt: "2026-12-03T00:00:00.000Z" },
    turns: [{ seq: 1, at: "2026-12-02T10:00:00", agent: "a", type: "desktop", provider: "p", model: "m2", total: 777 }],
    calls: [{ callNo: 1, at: "2026-12-02T10:00:00", agent: "a", type: "desktop", model: "m2", total: 777 }],
  });

  assert.deepEqual(all(file, "SELECT seq, origin, total FROM turns WHERE session_key = ?", key), [{ seq: 1, origin: "scan", total: 777 }]);
  assert.deepEqual(all(file, "SELECT call_no, total FROM calls WHERE session_key = ?", key), [{ call_no: 1, total: 777 }]);
  assert.equal(all(file, "SELECT COUNT(*) AS n FROM session_files")[0].n, 1, "session_files 是 upsert，不新增行");
  const sf = store.getSessionFile(key);
  assert.equal(sf.title, "新标题");
  assert.equal(sf.messageCount, 4);
  assert.equal(sf.mtime, 200);
  assert.equal(sf.size, 20);
  assert.equal(sf.origin, "scan");
  assert.equal(sf.updatedAt, "2026-12-03T00:00:00.000Z");
  store.close();
});

test("deleteSession：删干净 session_files / turns / calls，不误伤别的 key", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  const mkFile = (who) => ({ agent: who, type: "desktop", filePath: "/" + who, fileName: who + ".jsonl", mtime: 1, size: 2 });
  const mkTurn = (who, seq) => ({ seq, at: "2026-12-01T09:00:00", agent: who, type: "desktop", provider: "", model: "", total: seq });
  store.replaceSession({
    key: "ka", file: mkFile("a"),
    turns: [mkTurn("a", 1), mkTurn("a", 2)],
    calls: [{ callNo: 1, at: "2026-12-01T09:00:00", agent: "a", type: "desktop" }],
  });
  store.replaceSession({
    key: "kb", file: mkFile("b"),
    turns: [mkTurn("b", 1)],
    calls: [{ callNo: 1, at: "2026-12-01T09:00:00", agent: "b", type: "desktop" }],
  });

  assert.deepEqual(store.deleteSession("ka"), { sessionFiles: 1, turns: 2, calls: 1 });
  assert.equal(store.getSessionFile("ka"), null);
  assert.equal(countWhere(file, "turns", "session_key", "ka"), 0);
  assert.equal(countWhere(file, "calls", "session_key", "ka"), 0);
  assert.equal(countWhere(file, "turns", "session_key", "kb"), 1);
  assert.equal(countWhere(file, "calls", "session_key", "kb"), 1);
  assert.ok(store.getSessionFile("kb"), "别的 key 不受影响");

  assert.deepEqual(store.deleteSession("nope"), { sessionFiles: 0, turns: 0, calls: 0 });
  assert.deepEqual(store.deleteSession(""), { sessionFiles: 0, turns: 0, calls: 0 });
  store.close();
});

test("entry_claims：重复 claim 返回 false，release 后可再 claim，clear 清空；空/非字符串 id 不拦", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  assert.equal(store.claimEntry("e1", "s1"), true);
  assert.equal(store.claimEntry("e1", "s2"), false, "已被别的会话认领");
  assert.equal(store.claimExists("e1"), true);
  assert.equal(store.claimExists("e2"), false);
  assert.equal(store.claimEntry("e2", "s1"), true);
  assert.equal(store.claimEntry("e3", "s2"), true);

  // 没 id 的行无法判定归属：返回 true（照常统计），也不落表
  assert.equal(store.claimEntry("", "s1"), true);
  assert.equal(store.claimEntry(null, "s1"), true);
  assert.equal(store.claimEntry(undefined, "s1"), true);
  assert.equal(store.claimEntry(42, "s1"), true);
  assert.equal(store.claimExists(""), false);
  assert.equal(store.claimExists(null), false);
  assert.equal(Number(one(file, "SELECT COUNT(*) AS n FROM entry_claims").n), 3);

  // 表里存的是 session_key 指纹（owner 列），不再存原文
  const ownerRows = all(file, "SELECT entry_id, owner FROM entry_claims ORDER BY entry_id");
  const ownerOf = new Map(ownerRows.map((r) => [r.entry_id, r.owner]));
  assert.equal(ownerOf.get("e1"), hashSessionKey("s1"));
  assert.equal(ownerOf.get("e2"), hashSessionKey("s1"));
  assert.equal(ownerOf.get("e3"), hashSessionKey("s2"));
  assert.equal(typeof ownerOf.get("e1"), "number");
  assert.equal(hashSessionKey(null), hashSessionKey(""), "空/null 按空串算");

  assert.equal(store.releaseClaims("s1"), 2, "退回 s1 认领的 e1 / e2");
  assert.equal(store.claimExists("e1"), false);
  assert.equal(store.claimEntry("e1", "s2"), true, "release 之后别的会话可以重新认领");
  assert.equal(store.claimEntry("e1", "s2"), false);
  assert.equal(store.releaseClaims("nobody"), 0);
  assert.equal(store.releaseClaims(null), 0);

  assert.equal(store.clearClaims(), 2, "清空 e3 / e1");
  assert.equal(Number(one(file, "SELECT COUNT(*) AS n FROM entry_claims").n), 0);
  assert.equal(store.claimExists("e3"), false);
  assert.equal(store.claimEntry("e3", "s1"), true);
  store.close();
});

test("v1 → v2 升级：entry_claims 改存 owner 指纹、旧索引清理、其余数据原样、幂等", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  buildV1Database(file);
  const logs = [];
  const cap = { info: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push(a.join(" ")), error() {} };
  const store = openUsageStore({ DatabaseSync, file, log: cap });
  try {
    assert.equal(store.getSchemaVersion(), 5);
    assert.ok(logs.some((l) => l.includes("schema 升级 1 → 2")), "升级要留日志");

    const cols = all(file, "PRAGMA table_info(entry_claims)");
    assert.deepEqual(cols.map((c) => c.name), ["entry_id", "owner"], "表结构变成 owner");
    assert.equal(String(cols[1].type).toUpperCase(), "INTEGER");
    const idx = all(file, "SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name);
    assert.ok(idx.includes("entry_claims_owner"), "新索引已建");
    assert.ok(idx.includes("calls_day"), "calls_day 保留");
    for (const gone of ["entry_claims_session", "calls_entry", "calls_at", "calls_turn"]) {
      assert.ok(!idx.includes(gone), "旧索引已删：" + gone);
    }

    // 旧行指纹正确（含空 session_key 按 "" 算）
    const rows = all(file, "SELECT entry_id, owner FROM entry_claims ORDER BY entry_id");
    assert.deepEqual(rows.map((r) => r.entry_id), ["e1", "e2", "e3", "e4"]);
    const byId = new Map(rows.map((r) => [r.entry_id, r.owner]));
    assert.equal(byId.get("e1"), hashSessionKey("hanako::desktop::::s1.jsonl"));
    assert.equal(byId.get("e2"), hashSessionKey("hanako::desktop::::s1.jsonl"));
    assert.equal(byId.get("e3"), hashSessionKey("hanako::desktop::::s2.jsonl"));
    assert.equal(byId.get("e4"), hashSessionKey(""));
    assert.equal(typeof byId.get("e1"), "number");

    // 其余表的数据原样
    assert.equal(store.getSessionFile("k1").filePath, "/a/k1.jsonl");
    assert.equal(all(file, "SELECT total FROM turns WHERE session_key = 'k1'")[0].total, 100);
    assert.equal(all(file, "SELECT COUNT(*) AS n FROM calls")[0].n, 1);
    assert.equal(store.countLedgerEntries(), 1);
    assert.equal(all(file, "SELECT rid, total FROM ledger_entries")[0].rid, "r1");
    store.close();

    // 再打开幂等：版本仍为 4、不重跑升级、行数不变
    logs.length = 0;
    const again = openUsageStore({ DatabaseSync, file, log: cap });
    assert.equal(again.getSchemaVersion(), 5);
    assert.ok(!logs.some((l) => l.includes("schema 升级")), "第二次打开不重跑升级");
    assert.equal(all(file, "SELECT COUNT(*) AS n FROM entry_claims")[0].n, 4);

    // 重复 claim / release 语义按指纹生效
    assert.equal(again.claimExists("e1"), true);
    assert.equal(again.claimEntry("e1", "other-session"), false, "已认领的不能被别人抢");
    assert.equal(again.releaseClaims("hanako::desktop::::s1.jsonl"), 2, "按 session_key 指纹释放 s1 的两条");
    assert.equal(again.claimExists("e1"), false);
    assert.equal(again.claimExists("e2"), false);
    assert.equal(again.claimExists("e3"), true, "别的会话不受影响");
    assert.equal(again.claimEntry("e1", "hanako::desktop::::s2.jsonl"), true);
    assert.equal(again.releaseClaims(null), 1, "null 按空串指纹释放 e4");
    assert.equal(all(file, "SELECT COUNT(*) AS n FROM entry_claims")[0].n, 2);
    again.close();
  } finally {
    try { store.close(); } catch {}
  }
});

test("v1 → v2 升级失败：整事务回滚，版本号不写 2，旧表与旧数据原样；清障后可升级", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  buildV1Database(file);
  // 占住 entry_claims_owner 这个名字（表/索引共用命名空间），让升级里的 CREATE INDEX 失败
  const sab = new DatabaseSync(file);
  sab.exec("CREATE TABLE entry_claims_owner (x)");
  sab.close();

  assert.throws(() => openUsageStore({ DatabaseSync, file, log }));
  assert.deepEqual(all(file, "PRAGMA table_info(entry_claims)").map((c) => c.name), ["entry_id", "session_key"], "旧表结构未被改坏");
  assert.equal(one(file, "SELECT value FROM meta WHERE key = 'schema_version'").value, JSON.stringify(1), "版本号仍是 1");
  assert.equal(all(file, "SELECT COUNT(*) AS n FROM entry_claims")[0].n, 4, "旧行仍在");
  const idx = all(file, "SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name);
  assert.ok(idx.includes("entry_claims_session"), "旧索引未被提前删掉");
  assert.ok(!idx.includes("entry_claims_v2"), "临时表不留痕");

  // 清掉障碍再打开：升级成功
  const fix = new DatabaseSync(file);
  fix.exec("DROP TABLE entry_claims_owner");
  fix.close();
  const store = openUsageStore({ DatabaseSync, file, log });
  try {
    assert.equal(store.getSchemaVersion(), 5);
    assert.deepEqual(all(file, "PRAGMA table_info(entry_claims)").map((c) => c.name), ["entry_id", "owner"]);
    assert.equal(all(file, "SELECT COUNT(*) AS n FROM entry_claims")[0].n, 4);
  } finally {
    store.close();
  }
});

test("ledger_entries：INSERT OR IGNORE 去重、字段映射、day/hour 本地时区、无效时间归 unknown", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  const inserted = store.insertLedgerEntries([
    {
      rid: "r1", at: "2026-12-01T09:30:00", endedAt: "2026-12-01T09:30:05",
      agent: "hanako", model: "claude", provider: "anthropic", kind: "memory",
      subsystem: "memory", surface: "chat", conversationType: "main",
      input: 100, output: 20, cacheRead: 30, cacheWrite: 5, total: 155, cost: 0.0123, durationMs: 5000,
    },
    // 没有 at：day/hour 从 endedAt 算；其余 NOT NULL 列落缺省
    { rid: "r2", endedAt: "2026-12-02T14:05:00", agent: "hanako", model: "gpt", kind: "utility" },
    // 时间无效：day='unknown'、hour=NULL
    { rid: "r3", at: "not-a-date", agent: "hanako", model: "m", kind: "other" },
    // 同 rid 重复：忽略，不覆盖先到的
    { rid: "r1", at: "2026-12-09T00:00:00", agent: "dup", model: "dup", kind: "dup" },
    // 缺 rid：跳过
    { at: "2026-12-01T00:00:00", kind: "norid" },
  ]);
  assert.equal(inserted, 3);
  assert.equal(store.countLedgerEntries(), 3);

  assert.deepEqual(all(file, "SELECT * FROM ledger_entries ORDER BY rid"), [
    {
      rid: "r1", at: "2026-12-01T09:30:00", ended_at: "2026-12-01T09:30:05", day: "2026-12-01", hour: 9,
      agent: "hanako", model: "claude", provider: "anthropic", kind: "memory",
      subsystem: "memory", surface: "chat", conversation_type: "main",
      input: 100, output: 20, cache_read: 30, cache_write: 5, total: 155, cost: 0.0123, duration_ms: 5000,
    },
    {
      rid: "r2", at: "", ended_at: "2026-12-02T14:05:00", day: "2026-12-02", hour: 14,
      agent: "hanako", model: "gpt", provider: "", kind: "utility",
      subsystem: "", surface: "", conversation_type: "",
      input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0, duration_ms: 0,
    },
    {
      rid: "r3", at: "not-a-date", ended_at: null, day: "unknown", hour: null,
      agent: "hanako", model: "m", provider: "", kind: "other",
      subsystem: "", surface: "", conversation_type: "",
      input: 0, output: 0, cache_read: 0, cache_write: 0, total: 0, cost: 0, duration_ms: 0,
    },
  ]);

  // 再来一次同 rid：0 新增，内容不变
  assert.equal(store.insertLedgerEntries([{ rid: "r1", at: "2026-12-31T00:00:00", kind: "dup" }]), 0);
  assert.equal(store.countLedgerEntries(), 3);
  assert.equal(one(file, "SELECT kind FROM ledger_entries WHERE rid = 'r1'").kind, "memory");
  assert.equal(store.insertLedgerEntries([]), 0);
  assert.equal(store.insertLedgerEntries(null), 0);
  store.close();
});

test("transaction：抛错整批回滚、嵌套并入外层、async 函数被拒并回滚", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  const mkFile = (key) => ({ key, agent: "a", type: "desktop", filePath: "/" + key, fileName: key + ".jsonl", mtime: 1, size: 2 });

  assert.throws(() => store.transaction(() => {
    store.replaceSession({ key: "k-roll", file: mkFile("k-roll"), turns: [{ seq: 1, at: "2026-12-01T09:00:00", agent: "a", type: "desktop", provider: "", model: "", total: 1 }], calls: [] });
    store.setMeta("tx_mark", 1);
    throw new Error("boom");
  }), /boom/);
  assert.equal(store.getSessionFile("k-roll"), null, "整批回滚：session_files 没写进去");
  assert.equal(countWhere(file, "turns", "session_key", "k-roll"), 0);
  assert.equal(store.getMeta("tx_mark", null), null, "meta 也回滚");

  const out = store.transaction(() => {
    store.replaceSession({ key: "k-a", file: mkFile("k-a"), turns: [], calls: [] });
    store.transaction(() => store.replaceSession({ key: "k-b", file: mkFile("k-b"), turns: [], calls: [] }));
    return "done";
  });
  assert.equal(out, "done");
  assert.ok(store.getSessionFile("k-a") && store.getSessionFile("k-b"));

  assert.throws(() => store.transaction(() => {
    store.setMeta("tx_async", 1);
    return Promise.resolve(1);
  }), /同步/);
  assert.equal(store.getMeta("tx_async", null), null, "async 函数被拒后回滚");
  store.close();
});

test("transaction：嵌套失败用 SAVEPOINT 只回滚内层，外层继续提交", SKIP, () => {
  const file = path.join(tempDir(), "usage.sqlite");
  const store = newStore(file);
  const mkFile = (key) => ({ key, agent: "a", type: "desktop", filePath: "/" + key, fileName: key + ".jsonl", mtime: 1, size: 2 });

  store.transaction(() => {
    store.replaceSession({ key: "k-a", file: mkFile("k-a"), turns: [], calls: [] });
    assert.throws(() => store.transaction(() => {
      store.replaceSession({ key: "k-b", file: mkFile("k-b"), turns: [], calls: [] });
      store.setMeta("inner_mark", 1);
      throw new Error("inner boom");
    }), /inner boom/);
    store.replaceSession({ key: "k-c", file: mkFile("k-c"), turns: [], calls: [] });
    store.setMeta("outer_mark", 1);
  });
  assert.ok(store.getSessionFile("k-a"), "外层先写的 k-a 保留");
  assert.equal(store.getSessionFile("k-b"), null, "内层失败回滚 k-b");
  assert.equal(store.getMeta("inner_mark", null), null, "内层 meta 一起回滚");
  assert.ok(store.getSessionFile("k-c"), "外层后续写的 k-c 成功提交");
  assert.equal(store.getMeta("outer_mark", null), 1, "外层 meta 提交");
  store.close();
});

// ───────────────────────────── 迁移 ─────────────────────────────

test("migrateLegacyStore：sessions / turns / meta / archive 全量迁移，旧文件不动，二次调用不覆盖", SKIP, async () => {
  const dir = tempDir();
  const legacyCache = path.join(dir, "cache.sqlite");
  const legacyArchive = path.join(dir, "usage-archive.jsonl");
  const target = path.join(dir, "usage.sqlite");
  buildLegacyCache(legacyCache);
  buildLegacyArchive(legacyArchive);
  const hashCache = sha(legacyCache);
  const hashArchive = sha(legacyArchive);

  const res = await migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: target, log });
  // skipped = 1（sessions 里损坏的 record）+ 3（归档 v 为 null / 缺 rid / 损坏行）
  assert.deepEqual(res, { migrated: true, sessions: 2, turns: 3, ledger: 3, skipped: 4, skippedCache: false });

  // 旧文件留在原地、字节未变；临时库不留痕；只读打开 WAL 库补建的边车也已清掉
  assert.equal(sha(legacyCache), hashCache);
  assert.equal(sha(legacyArchive), hashArchive);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["cache.sqlite", "usage-archive.jsonl", "usage.sqlite"]);
  assert.deepEqual(leftover(dir, ".migrating"), []);

  const store = openUsageStore({ DatabaseSync, file: target, log });
  assert.equal(store.getSchemaVersion(), 5);
  assert.equal(store.getMeta("migration_pending"), 1);
  assert.equal(store.getMeta("archive_updated_at"), "2026-12-11T22:33:44.000Z", "最后一条 meta 的 updatedAt 为准");
  assert.equal(store.getMeta("last_scan"), "2026-12-10T11:22:33.000Z");
  assert.deepEqual(store.getMeta("agent_names"), { hanako: "小花" });

  // session_files：只搬非 ledger 会话，字段一一对应，origin='legacy'
  assert.deepEqual(store.listSessionFiles(), [
    {
      key: SESSION_KEY_1, agent: "hanako", type: "channel", channel: "feishu",
      filePath: "/agents/hanako/phone/sessions/feishu-1/s1.jsonl", fileName: "s1.jsonl",
      mtime: 1766000000000, size: 2048,
      firstAt: "2026-12-01T08:00:00", lastAt: "2026-12-01T09:00:00",
      title: "会话一", messageCount: 6, assistantCount: 5, skippedLines: 1,
      origin: "legacy", updatedAt: null,
    },
    {
      key: SESSION_KEY_2, agent: "hanako", type: "desktop", channel: null,
      filePath: "/agents/hanako/sessions/s2.jsonl", fileName: "s2.jsonl",
      mtime: 1766000001000, size: 512,
      firstAt: "2026-12-02T10:00:00", lastAt: null,
      title: null, messageCount: 1, assistantCount: 0, skippedLines: 0,
      origin: "legacy", updatedAt: null,
    },
  ]);
  assert.equal(store.getSessionFile(LEDGER_KEY), null, "ledger 伪会话（type=ledger）不进 session_files");
  assert.equal(store.getSessionFile(LEDGER_PREFIX_KEY), null, "key 前缀是 __ledger__ 的同样跳");
  assert.equal(store.getSessionFile(BAD_KEY), null, "损坏 record 的行跳过");

  // turns：全部 origin='legacy'，流量四列与老列逐项对应，老表没有的列给缺省
  const turns = all(target, "SELECT * FROM turns ORDER BY session_key, seq");
  assert.deepEqual(turns, [
    {
      session_key: SESSION_KEY_1, seq: 1, at: "2026-12-01T08:00:00", day: "2026-12-01",
      agent: "hanako", type: "channel", provider: "anthropic", model: "claude",
      total: 1200, input: 1000, output: 200, cache_read: 400, cache_write: null, reasoning: null,
      calls: 2, failed_calls: 0, up_text: 300, up_image: 20, down_text: 500, down_media: 40,
      elapsed_ms: null, origin: "legacy",
      up_system: 0, up_tools: 0, up_conversation: 0, up_requests: 0,
    },
    {
      session_key: SESSION_KEY_1, seq: 2, at: "2026-12-01T09:00:00", day: "2026-12-01",
      agent: "hanako", type: "channel", provider: "anthropic", model: "claude",
      total: 800, input: 700, output: 100, cache_read: null, cache_write: null, reasoning: null,
      calls: 1, failed_calls: 0, up_text: 10, up_image: 0, down_text: 20, down_media: 0,
      elapsed_ms: null, origin: "legacy",
      up_system: 0, up_tools: 0, up_conversation: 0, up_requests: 0,
    },
    {
      session_key: SESSION_KEY_2, seq: 1, at: "2026-12-02T10:00:00", day: "2026-12-02",
      agent: "hanako", type: "desktop", provider: "openai", model: "gpt",
      total: 500, input: 400, output: 100, cache_read: 50, cache_write: null, reasoning: null,
      calls: 1, failed_calls: 0, up_text: 0, up_image: 0, down_text: 0, down_media: 0,
      elapsed_ms: null, origin: "legacy",
      up_system: 0, up_tools: 0, up_conversation: 0, up_requests: 0,
    },
  ]);

  // ledger_entries：全量、按 rid 唯一（重复 r1 先到先得）、短键映射、day/hour 本地时区
  assert.deepEqual(all(target, "SELECT * FROM ledger_entries ORDER BY rid"), [
    {
      rid: "r1", at: "2026-12-01T09:30:00", ended_at: "2026-12-01T09:30:05", day: "2026-12-01", hour: 9,
      agent: "hanako", model: "claude", provider: "anthropic", kind: "memory",
      subsystem: "memory", surface: "chat", conversation_type: "main",
      input: 100, output: 20, cache_read: 30, cache_write: 5, total: 155, cost: 0.0123, duration_ms: 5000,
    },
    {
      rid: "r2", at: "", ended_at: "2026-12-02T14:05:00", day: "2026-12-02", hour: 14,
      agent: "hanako", model: "gpt", provider: "openai", kind: "utility",
      subsystem: "utility", surface: "tool", conversation_type: "",
      input: 0, output: 5, cache_read: 0, cache_write: 0, total: 5, cost: 0, duration_ms: 1200,
    },
    {
      rid: "r3", at: "not-a-date", ended_at: null, day: "unknown", hour: null,
      agent: "other", model: "m3", provider: "", kind: "chat",
      subsystem: "", surface: "", conversation_type: "",
      input: 1, output: 2, cache_read: 0, cache_write: 0, total: 3, cost: 0, duration_ms: 0,
    },
  ]);
  assert.equal(store.countLedgerEntries(), 3);
  // 旧 entry_owner 不搬：归属表为空，留给下一单首次全量重扫重建
  assert.equal(Number(one(target, "SELECT COUNT(*) AS n FROM entry_claims").n), 0);
  store.close();

  // 二次调用：目标已存在 → 什么都不做，目标字节不变
  const hashTarget = sha(target);
  const again = await migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: target, log });
  assert.deepEqual(again, { migrated: false, reason: "exists" });
  assert.equal(sha(target), hashTarget);
  assert.equal(sha(legacyCache), hashCache);
});

test("迁移：归档不存在只搬 cache；cache 不存在只搬归档", SKIP, async () => {
  // A：只有 cache
  const dirA = tempDir();
  const cacheA = path.join(dirA, "cache.sqlite");
  const targetA = path.join(dirA, "usage.sqlite");
  buildLegacyCache(cacheA);
  const resA = await migrateLegacyStore({
    legacyCacheFile: cacheA,
    legacyArchiveFile: path.join(dirA, "usage-archive.jsonl"),
    targetFile: targetA, log,
  });
  assert.deepEqual(resA, { migrated: true, sessions: 2, turns: 3, ledger: 0, skipped: 1, skippedCache: false });
  const sA = openUsageStore({ DatabaseSync, file: targetA, log });
  assert.equal(sA.getMeta("archive_updated_at", null), null);
  assert.equal(sA.countLedgerEntries(), 0);
  assert.equal(sA.listSessionFiles().length, 2);
  assert.equal(sA.getMeta("migration_pending"), 1);
  sA.close();

  // B：只有归档
  const dirB = tempDir();
  const archiveB = path.join(dirB, "usage-archive.jsonl");
  fs.writeFileSync(archiveB, JSON.stringify({
    rid: "a1", v: { t: "2026-12-05T10:00:00", a: "hanako", m: "m", k: "memory", tot: 7, i: 5, o: 2 },
  }) + "\n");
  const targetB = path.join(dirB, "usage.sqlite");
  const resB = await migrateLegacyStore({
    legacyCacheFile: path.join(dirB, "cache.sqlite"),
    legacyArchiveFile: archiveB,
    targetFile: targetB, log,
  });
  assert.deepEqual(resB, { migrated: true, sessions: 0, turns: 0, ledger: 1, skipped: 0, skippedCache: false });
  const sB = openUsageStore({ DatabaseSync, file: targetB, log });
  assert.deepEqual(sB.listSessionFiles(), []);
  assert.equal(sB.countLedgerEntries(), 1);
  const row = all(targetB, "SELECT * FROM ledger_entries")[0];
  assert.equal(row.rid, "a1");
  assert.equal(row.day, "2026-12-05");
  assert.equal(row.hour, 10);
  assert.equal(row.total, 7);
  assert.equal(row.provider, "");
  sB.close();
});

test("旧 cache 整体读不了：不拦迁移（skippedCache:true），照常建目标并迁归档，旧 cache 原样留底", SKIP, async () => {
  const dir = tempDir();
  const legacyCache = path.join(dir, "cache.sqlite");
  const legacyArchive = path.join(dir, "usage-archive.jsonl");
  const target = path.join(dir, "usage.sqlite");
  const garbage = "this is not a sqlite database at all, just garbage bytes........";
  fs.writeFileSync(legacyCache, garbage);
  buildLegacyArchive(legacyArchive);

  const warns = [];
  const capture = { info() {}, warn: (...a) => warns.push(a.join(" ")), error() {} };
  const res = await migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: target, log: capture });
  // cache 整体没搬（turns / sessions 计数留在 0，不算 half-way 写入），归档照常：ledger 3、skipped 3（v 为 null / 缺 rid / 损坏行）
  assert.deepEqual(res, { migrated: true, sessions: 0, turns: 0, ledger: 3, skipped: 3, skippedCache: true });
  assert.ok(warns.some((w) => w.includes("旧 cache.sqlite 读取失败")), "cache 读不了要留日志");
  assert.equal(fs.readFileSync(legacyCache, "utf8"), garbage, "旧 cache 原样留底");
  assert.deepEqual(leftover(dir, ".migrating"), []);

  const store = openUsageStore({ DatabaseSync, file: target, log });
  assert.equal(store.getSchemaVersion(), 5);
  assert.equal(store.getMeta("migration_pending"), 1);
  assert.equal(store.getMeta("archive_updated_at"), "2026-12-11T22:33:44.000Z");
  assert.deepEqual(store.listSessionFiles(), []);
  assert.equal(store.countLedgerEntries(), 3);
  assert.equal(Number(one(target, "SELECT COUNT(*) AS n FROM turns").n), 0, "cache 阶段回滚后不留半截 turns");
  store.close();
});

test("迁移中断：目标已存在不碰；临时库残留先清再建；写目标库失败时抛错、旧文件不动、排除后可重试", SKIP, async () => {
  const dir = tempDir();
  const legacyCache = path.join(dir, "cache.sqlite");
  const legacyArchive = path.join(dir, "usage-archive.jsonl");
  buildLegacyCache(legacyCache);
  buildLegacyArchive(legacyArchive);
  const hashCache = sha(legacyCache);
  const hashArchive = sha(legacyArchive);

  // 1) 目标已存在：直接返回，不碰它
  const existing = path.join(dir, "exists.sqlite");
  fs.writeFileSync(existing, "sentinel");
  const r0 = await migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: existing, log });
  assert.deepEqual(r0, { migrated: false, reason: "exists" });
  assert.equal(fs.readFileSync(existing, "utf8"), "sentinel");

  // 2) 上次中断留下的临时库残留：先清再建，正常迁移
  const targetA = path.join(dir, "a.sqlite");
  fs.writeFileSync(targetA + ".migrating", "stale leftover");
  fs.writeFileSync(targetA + ".migrating-wal", "stale wal");
  const ra = await migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: targetA, log });
  assert.deepEqual(ra, { migrated: true, sessions: 2, turns: 3, ledger: 3, skipped: 4, skippedCache: false });
  assert.ok(fs.existsSync(targetA));
  assert.deepEqual(leftover(dir, ".migrating"), []);

  // 3) 写目标库本身失败（临时库路径被目录占住，开不了库）：抛错、不产生目标、旧文件不动
  const targetB = path.join(dir, "b.sqlite");
  fs.mkdirSync(targetB + ".migrating");
  await assert.rejects(() => migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: targetB, log }));
  assert.equal(fs.existsSync(targetB), false, "失败后不应留下目标文件");
  assert.equal(sha(legacyCache), hashCache, "旧 cache 不动");
  assert.equal(sha(legacyArchive), hashArchive, "旧归档不动");

  // 排除障碍后重试成功
  fs.rmdirSync(targetB + ".migrating");
  const rb = await migrateLegacyStore({ legacyCacheFile: legacyCache, legacyArchiveFile: legacyArchive, targetFile: targetB, log });
  assert.deepEqual(rb, { migrated: true, sessions: 2, turns: 3, ledger: 3, skipped: 4, skippedCache: false });
  assert.ok(fs.existsSync(targetB));
  assert.deepEqual(leftover(dir, ".migrating"), []);
  const s = openUsageStore({ DatabaseSync, file: targetB, log });
  assert.equal(s.getSchemaVersion(), 5);
  assert.equal(s.countLedgerEntries(), 3);
  assert.equal(s.listSessionFiles().length, 2);
  assert.equal(s.getMeta("migration_pending"), 1);
  s.close();
});
