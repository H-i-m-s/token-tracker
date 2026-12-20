// schema v5：上传拆账列的迁移、旧数据补 0（未测量）、空占位库自动建最新表。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { SCHEMA_VERSION, TURN_COLS, CALL_COLS } from "../runtime/engine/services/usage-schema.js";
import { rebuildSummaryAll } from "../runtime/engine/services/usage-summary.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

function tempDir(prefix = "tt-schema5-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function allRows(file, sql, ...params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    try { db.close(); } catch {}
  }
}

// 造一个 v4 结构的库：turns / calls / traffic_daily 都只有旧列，带一行旧数据。
function makeV4Database(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  db.exec(`CREATE TABLE turns (
    session_key TEXT NOT NULL, seq INTEGER NOT NULL, at TEXT NOT NULL, day TEXT NOT NULL,
    agent TEXT NOT NULL, type TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    total INTEGER NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
    reasoning INTEGER, calls INTEGER, failed_calls INTEGER NOT NULL DEFAULT 0,
    up_text INTEGER NOT NULL DEFAULT 0, up_image INTEGER NOT NULL DEFAULT 0,
    down_text INTEGER NOT NULL DEFAULT 0, down_media INTEGER NOT NULL DEFAULT 0,
    elapsed_ms INTEGER, origin TEXT NOT NULL DEFAULT 'scan',
    PRIMARY KEY (session_key, seq)
  )`);
  db.exec(`CREATE TABLE calls (
    session_key TEXT NOT NULL, turn_no INTEGER NOT NULL DEFAULT 0, call_no INTEGER NOT NULL,
    entry_id TEXT, at TEXT NOT NULL, day TEXT NOT NULL, hour INTEGER,
    agent TEXT NOT NULL, type TEXT NOT NULL, provider TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
    failed INTEGER NOT NULL DEFAULT 0, has_usage INTEGER NOT NULL DEFAULT 0,
    input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0,
    reasoning INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
    up_text INTEGER NOT NULL DEFAULT 0, up_image INTEGER NOT NULL DEFAULT 0,
    down_text INTEGER NOT NULL DEFAULT 0, gap_ms INTEGER, duration_ms INTEGER,
    cost REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (session_key, call_no)
  )`);
  db.exec(`CREATE TABLE traffic_daily (
    day TEXT NOT NULL, agent TEXT NOT NULL, bucket TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL,
    up_text INTEGER NOT NULL DEFAULT 0, up_image INTEGER NOT NULL DEFAULT 0,
    down_text INTEGER NOT NULL DEFAULT 0, down_media INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, agent, bucket, model, provider)
  ) WITHOUT ROWID`);
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(JSON.stringify(4));
  db.prepare(
    "INSERT INTO turns (session_key, seq, at, day, agent, type, provider, model, total, input, output, calls, " +
    "failed_calls, up_text, up_image, down_text, down_media, origin) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).run("old::desktop::::a.jsonl", 1, "2026-12-01T10:00:00.000Z", "2026-12-01", "hanako", "desktop", "p1", "mA",
    100, 80, 20, 1, 0, 4096, 512, 2048, 64, "scan");
  db.prepare(
    "INSERT INTO calls (session_key, turn_no, call_no, entry_id, at, day, hour, agent, type, provider, model, " +
    "failed, has_usage, input, output, total, up_text, up_image, down_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
  ).run("old::desktop::::a.jsonl", 1, 1, "e-old", "2026-12-01T10:00:01.000Z", "2026-12-01", 10, "hanako", "desktop",
    "p1", "mA", 0, 1, 80, 20, 100, 4096, 512, 2048);
  db.prepare(
    "INSERT INTO traffic_daily (day, agent, bucket, model, provider, up_text, up_image, down_text, down_media) " +
    "VALUES (?,?,?,?,?,?,?,?,?)"
  ).run("2026-12-01", "hanako", "desktop", "mA", "p1", 4096, 512, 2048, 64);
  db.close();
}

test("schema v5 迁移：v4 库加拆账列，旧行保留旧值且新列补 0（未测量），不伪造拆分", SKIP, () => {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  makeV4Database(file);

  const store = openUsageStore({ DatabaseSync, file, log });
  try {
    assert.equal(SCHEMA_VERSION, 5);
    assert.equal(store.getSchemaVersion(), 5);

    const turnCols = allRows(file, "PRAGMA table_info(turns)").map((c) => c.name);
    assert.deepEqual(turnCols.slice(-4), ["up_system", "up_tools", "up_conversation", "up_requests"]);
    const callCols = allRows(file, "PRAGMA table_info(calls)").map((c) => c.name);
    assert.deepEqual(callCols.slice(-3), ["up_system", "up_tools", "up_conversation"]);
    const trafficCols = allRows(file, "PRAGMA table_info(traffic_daily)").map((c) => c.name);
    assert.deepEqual(trafficCols.slice(-4), ["up_system", "up_tools", "up_conversation", "up_requests"]);
    for (const table of ["turns", "calls", "traffic_daily"]) {
      for (const c of allRows(file, `PRAGMA table_info(${table})`)) {
        if (!["up_system", "up_tools", "up_conversation", "up_requests"].includes(c.name)) continue;
        assert.equal(Number(c.notnull), 1, `${table}.${c.name} 必须 NOT NULL`);
        assert.equal(Number(c.dflt_value), 0, `${table}.${c.name} 默认 0`);
      }
    }

    // 旧行：既有流量原样保留，新列是 0（未测量）。
    const turn = allRows(file, "SELECT * FROM turns WHERE session_key = ?", "old::desktop::::a.jsonl")[0];
    assert.equal(turn.up_text, 4096);
    assert.equal(turn.up_image, 512);
    assert.equal(turn.down_text, 2048);
    assert.equal(turn.down_media, 64);
    assert.equal(turn.up_system, 0);
    assert.equal(turn.up_tools, 0);
    assert.equal(turn.up_conversation, 0);
    assert.equal(turn.up_requests, 0);

    const call = allRows(file, "SELECT * FROM calls WHERE session_key = ?", "old::desktop::::a.jsonl")[0];
    assert.equal(call.up_text, 4096);
    assert.equal(call.up_system, 0);
    assert.equal(call.up_tools, 0);
    assert.equal(call.up_conversation, 0);

    const td = allRows(file, "SELECT * FROM traffic_daily")[0];
    assert.equal(td.up_text, 4096);
    assert.equal(td.up_image, 512);
    assert.equal(td.down_text, 2048);
    assert.equal(td.down_media, 64);
    assert.equal(td.up_system, 0);
    assert.equal(td.up_tools, 0);
    assert.equal(td.up_conversation, 0);
    assert.equal(td.up_requests, 0);

    // 新数据写拆账列：增量汇总累加到同一 traffic_daily 行，旧列与新列各自正确。
    store.appendSession({
      key: "new::desktop::::b.jsonl",
      file: { agent: "hanako", type: "desktop", filePath: "/x/b.jsonl", fileName: "b.jsonl", mtime: 1, size: 1 },
      turns: [{
        seq: 1, at: "2026-12-01T11:00:00.000Z", day: "2026-12-01", agent: "hanako", type: "desktop",
        provider: "p1", model: "mA", total: 10, input: 8, output: 2, calls: 1, failedCalls: 0,
        upText: 1000, upImage: 100, downText: 200, downMedia: 0,
        upSystem: 400, upTools: 300, upConversation: 250, upRequests: 2,
      }],
      calls: [{
        turnNo: 1, callNo: 1, entryId: "e-new", at: "2026-12-01T11:00:01.000Z", day: "2026-12-01", hour: 11,
        agent: "hanako", type: "desktop", provider: "p1", model: "mA", failed: false, hasUsage: true,
        input: 8, output: 2, total: 10, upText: 1000, upImage: 100, downText: 200,
        upSystem: 400, upTools: 300, upConversation: 250,
      }],
    });
    // 新会话先标 pending；flush 后汇总增量才落到 traffic_daily（与 usage-store 既有口径一致）。
    store.flushPendingSummary();
    const td2 = allRows(file, "SELECT * FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ?",
      "2026-12-01", "hanako", "desktop", "mA", "p1");
    assert.equal(td2.length, 1, "同组累加在一行");
    assert.equal(td2[0].up_text, 4096 + 1000);
    assert.equal(td2[0].up_system, 400);
    assert.equal(td2[0].up_tools, 300);
    assert.equal(td2[0].up_conversation, 250);
    assert.equal(td2[0].up_requests, 2);

    const newCall = allRows(file, "SELECT * FROM calls WHERE session_key = ?", "new::desktop::::b.jsonl")[0];
    assert.equal(newCall.up_system, 400);
    assert.equal(newCall.up_tools, 300);
    assert.equal(newCall.up_conversation, 250);
    assert.equal(CALL_COLS.slice(-3).join(","), "up_system,up_tools,up_conversation");

    // 全量重建：旧行按未测量（0）聚合，新行拆账照原值汇总。
    rebuildSummaryAll(store);
    const rebuilt = allRows(file, "SELECT * FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ?",
      "2026-12-01", "hanako", "desktop", "mA", "p1")[0];
    assert.equal(rebuilt.up_text, 4096 + 1000);
    assert.equal(rebuilt.up_system, 400);
    assert.equal(rebuilt.up_tools, 300);
    assert.equal(rebuilt.up_conversation, 250);
    assert.equal(rebuilt.up_requests, 2);
    assert.equal(TURN_COLS.length, 26);
  } finally {
    store.close();
  }
});

test("空占位库自动建最新表：schema_version=5、新列齐全", SKIP, () => {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  fs.writeFileSync(file, ""); // 空文件占位

  const store = openUsageStore({ DatabaseSync, file, log });
  try {
    assert.equal(store.getSchemaVersion(), 5);
    for (const table of ["turns", "calls", "traffic_daily"]) {
      const cols = allRows(file, `PRAGMA table_info(${table})`).map((c) => c.name);
      assert.ok(cols.includes("up_system"), table + " 缺 up_system");
      assert.ok(cols.includes("up_tools"), table + " 缺 up_tools");
      assert.ok(cols.includes("up_conversation"), table + " 缺 up_conversation");
    }
    assert.ok(allRows(file, "PRAGMA table_info(turns)").some((c) => c.name === "up_requests"));
    assert.ok(allRows(file, "PRAGMA table_info(traffic_daily)").some((c) => c.name === "up_requests"));
  } finally {
    store.close();
  }
});
