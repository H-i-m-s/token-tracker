import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 必须在 import 引擎前指定 HOME，引擎顶层会据此解析 agents / usage-ledger 路径。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-migrate-home-"));
process.env.HANA_HOME = home;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-migrate-data-"));

const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");
const DatabaseSync = loadSqliteDriver();

const log = { info() {}, warn() {}, error() {} };
const disposers = [];
const sessionDir = path.join(home, "agents", "hanako", "sessions");
fs.mkdirSync(sessionDir, { recursive: true });

const line = (ts, message) => JSON.stringify({ type: "message", timestamp: ts, message });
const FILE_A = "2026-10-23T10-00-00-000Z_mig.jsonl";
const KEY_A = `hanako::desktop::::${FILE_A}`;
fs.writeFileSync(path.join(sessionDir, FILE_A), [
  line("2026-10-23T10:00:00.000Z", { role: "user", content: "问" }),
  line("2026-10-23T10:00:05.000Z", { role: "assistant", model: "m", provider: "p", usage: { input: 100, output: 20, totalTokens: 120 } }),
].join("\n") + "\n");

// 宿主机账本（json 形态）：memory 与 utility 各一条
fs.writeFileSync(path.join(home, "usage-ledger.json"), JSON.stringify({
  entries: [
    {
      requestId: "req-mem", startedAt: "2026-08-01T10:00:00.000Z", endedAt: "2026-08-01T10:00:02.000Z", durationMs: 2000,
      attribution: { agentId: "hanako", kind: "memory", conversationType: "memory" },
      model: { provider: "deepseek", modelId: "deepseek-chat" },
      source: { subsystem: "memory", surface: "chat" },
      usage: { input: { totalTokens: 100 }, output: { totalTokens: 50 }, totalTokens: 150, costTotal: 0.02 },
    },
    {
      requestId: "req-util", startedAt: "2026-08-02T10:00:00.000Z", endedAt: "2026-08-02T10:00:01.000Z", durationMs: 1000,
      attribution: { agentId: "hanako", kind: "utility" },
      model: { provider: "deepseek", modelId: "deepseek-chat" },
      source: { subsystem: "tools" },
      usage: { input: 10, output: 5, totalTokens: 15, cost: 0.01 },
    },
  ],
}));

const GONE_FILE = "2026-01-01T00-00-00-000Z_gone.jsonl";
const GONE_KEY = `hanako::desktop::::${GONE_FILE}`;

function writeLegacyFiles() {
  // 旧 cache.sqlite：一条文件已不在磁盘上的 legacy 会话 + meta
  const legacyCache = path.join(dataDir, "cache.sqlite");
  const db = new DatabaseSync(legacyCache);
  db.exec("CREATE TABLE sessions (key TEXT PRIMARY KEY, mtime REAL, size REAL, record TEXT NOT NULL)");
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const rec = {
    agent: "hanako", type: "desktop", channelName: null,
    filePath: path.join(sessionDir, GONE_FILE), fileName: GONE_FILE,
    mtime: 1, size: 10, title: "2026-01-01", msgCount: 2, assistantCount: 1, totalTokens: 42,
  };
  db.prepare("INSERT INTO sessions (key, mtime, size, record) VALUES (?,?,?,?)").run(GONE_KEY, 1, 10, JSON.stringify(rec));
  db.prepare("INSERT INTO meta (key, value) VALUES (?,?)").run("state", JSON.stringify({ lastScan: "2026-01-01T00:00:00.000Z", agentNames: { hanako: "Hanako" } }));
  db.close();

  // 旧归档（短键追加日志）
  fs.writeFileSync(path.join(dataDir, "usage-archive.jsonl"), [
    JSON.stringify({
      rid: "legacy-1",
      v: { t: "2026-07-01T00:00:00.000Z", e: "2026-07-01T00:00:01.000Z", d: 1000, a: "hanako", m: "deepseek-flash", p: "deepseek", i: 1, o: 2, c: 0, cw: 0, tot: 3, cost: 0.001, sub: "memory", k: "utility", sf: "", ct: "" },
    }),
    JSON.stringify({ meta: 1, version: 1, updatedAt: "2026-07-01T00:00:01.000Z" }),
  ].join("\n") + "\n");
}

const { default: Engine } = await import("../runtime/engine/index.js");

function makeEngine() {
  const engine = new Engine();
  const bus = {
    async request() { return { agents: [] }; },
    subscribe() { return () => {}; },
    handle() { return () => {}; },
    emit() {},
  };
  engine.ctx = { dataDir, config: { get: () => undefined }, log, bus };
  engine.register = (fn) => disposers.push(fn);
  return engine;
}

test("启动迁移：旧 cache.sqlite + usage-archive.jsonl 并入 usage.sqlite，旧文件移入 legacy-storage-* 留底", { skip: !DatabaseSync }, async () => {
  writeLegacyFiles();
  const engine = makeEngine();
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  try {
    await shared.scanPromise;

    // 新库已创建；旧文件整体移入留底目录，原位不再有旧文件
    assert.ok(fs.existsSync(path.join(dataDir, "usage.sqlite")), "usage.sqlite 已创建");
    const legacyDirs = fs.readdirSync(dataDir).filter((n) => n.startsWith("legacy-storage-"));
    assert.equal(legacyDirs.length, 1, "旧存储应移入一个留底目录");
    assert.ok(fs.existsSync(path.join(dataDir, legacyDirs[0], "cache.sqlite")), "cache.sqlite 留底");
    assert.ok(fs.existsSync(path.join(dataDir, legacyDirs[0], "usage-archive.jsonl")), "usage-archive.jsonl 留底");
    assert.ok(!fs.existsSync(path.join(dataDir, "cache.sqlite")), "旧 cache.sqlite 已移走");
    assert.ok(!fs.existsSync(path.join(dataDir, "usage-archive.jsonl")), "旧归档已移走");

    const db = shared.usageStore.open();
    // 旧归档条目并入 ledger_entries，kind 保留
    const legacyRow = db.prepare("SELECT * FROM ledger_entries WHERE rid = 'legacy-1'").get();
    assert.ok(legacyRow, "旧归档条目必须保留");
    assert.equal(legacyRow.kind, "utility");
    assert.equal(legacyRow.total, 3);

    // 账本当前条目写入 ledger_entries，memory / utility 都保留
    const mem = db.prepare("SELECT * FROM ledger_entries WHERE rid = 'req-mem'").get();
    const util = db.prepare("SELECT * FROM ledger_entries WHERE rid = 'req-util'").get();
    assert.ok(mem && util, "memory 与 utility 都写入 ledger_entries");
    assert.equal(mem.kind, "memory");
    assert.equal(mem.agent, "hanako");
    assert.equal(mem.model, "deepseek-chat");
    assert.equal(mem.provider, "deepseek");
    assert.equal(mem.subsystem, "memory");
    assert.equal(mem.input, 100);
    assert.equal(mem.output, 50);
    assert.equal(mem.total, 150);
    assert.equal(mem.duration_ms, 2000);
    assert.equal(util.kind, "utility");
    assert.equal(util.total, 15);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ledger_entries").get().n, 3, "三条账本条目");

    // 缺失文件的 legacy 会话统计保留（legacy 行不被 sweep 清掉）
    const gone = shared.usageStore.getSessionFile(GONE_KEY);
    assert.ok(gone, "缺失文件的旧会话统计保留");
    assert.equal(gone.origin, "legacy");

    // 现行会话被全量扫进新库
    assert.equal(shared.usageStore.getSessionFile(KEY_A).origin, "scan");
    assert.equal(Number(db.prepare("SELECT SUM(total) AS n FROM turns WHERE session_key = ?").get(KEY_A).n), 120);

    // 再次全量扫描：不重复统计
    await shared.scan(true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ledger_entries").get().n, 3, "重复扫描不重复写账本");
    assert.equal(Number(db.prepare("SELECT SUM(total) AS n FROM turns WHERE session_key = ?").get(KEY_A).n), 120, "重复扫描不翻倍");
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM calls WHERE session_key = ?").get(KEY_A).n), 1, "重复扫描不重复写调用");
    assert.ok(shared.usageStore.getSessionFile(GONE_KEY), "重复扫描后 legacy 行仍在");
  } finally {
    for (const fn of disposers.reverse()) { try { fn(); } catch {} }
  }
});
