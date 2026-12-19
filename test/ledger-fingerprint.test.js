// 账本条目写入 ledger_entries：内容没变不重复写，只有真正新增的那几条会被插入。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 引擎顶层就要求这两个环境变量，必须先设好再 import。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-fp-home-"));
process.env.HANA_HOME = home;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-fp-data-"));
process.env.TOKEN_TRACKER_DATA_DIR = dataDir;

const log = { info() {}, warn() {}, error() {} };
const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");
const Driver = loadSqliteDriver();
const LEDGER = path.join(home, "usage-ledger.sqlite");

// 建表语句照抄宿主（只留读取需要的列）
function openLedger() {
  const db = new Driver(LEDGER);
  db.exec("CREATE TABLE IF NOT EXISTS usage_entries(entry_order INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL, entry_json TEXT NOT NULL)");
  return db;
}

const entry = (id, day) => ({
  requestId: id, startedAt: `${day}T06:00:00.000Z`, endedAt: `${day}T06:00:03.000Z`, durationMs: 3000,
  status: "ok", attribution: { kind: "memory", agentId: "hanako" },
  model: { provider: "deepseek", modelId: "deepseek-flash" },
  usage: { totalTokens: 150, input: { totalTokens: 100 }, output: { totalTokens: 50 } },
});

function append(rows) {
  const db = openLedger();
  const ins = db.prepare("INSERT OR IGNORE INTO usage_entries(request_id, started_at, ended_at, status, provider, model_id, entry_json) VALUES (?,?,?,?,?,?,?)");
  for (const e of rows) ins.run(e.requestId, e.startedAt, e.endedAt, e.status, e.model.provider, e.model.modelId, JSON.stringify(e));
  db.close();
}

// 碰一下账本文件：来源指纹（mtime/size）变了，内容一个字节没动。
function touchLedgerFile() {
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(LEDGER, t, t);
}

function localDay(ts) {
  const d = ts ? new Date(ts) : null;
  if (!d || isNaN(d.getTime())) return "unknown";
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

append([entry("r1", "2026-09-09"), entry("r2", "2026-09-09")]);

const { default: Engine } = await import("../runtime/engine/index.js");

async function boot() {
  const engine = new Engine();
  engine.ctx = {
    dataDir, config: { get: () => undefined }, log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = () => {};
  await engine.onload();
  return engine;
}

test("账本写 ledger_entries：内容没变不新增，新记录只插新增的那几条", { skip: !Driver }, async () => {
  const engine = await boot();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  const db = shared.usageStore.open();
  const rowsOf = () => db.prepare("SELECT * FROM ledger_entries ORDER BY rid").all();

  await shared.scan(false);
  assert.equal(rowsOf().length, 2, "首扫写入账本两条");

  // 账本文件动了但内容没变：不新增、不重算（INSERT OR IGNORE 去重）
  touchLedgerFile();
  await shared.scan(false);
  assert.equal(rowsOf().length, 2, "账本内容没变不该新增行");
  const day = rowsOf()[0].day;
  assert.equal(day, localDay("2026-09-09T06:00:00.000Z"), "day 由 at 按本地时区算");
  assert.equal(Number(rowsOf().reduce((s, r) => s + r.total, 0)), 300, "两条 × 150");

  // 真多了一条记录、落在另一天：只新增这一条
  append([entry("r3", "2026-09-10")]);
  await shared.scan(false);
  assert.equal(rowsOf().length, 3, "新增一条记录");
  const r3 = db.prepare("SELECT * FROM ledger_entries WHERE rid = 'r3'").get();
  assert.equal(r3.kind, "memory");
  assert.equal(r3.agent, "hanako");
  assert.equal(r3.model, "deepseek-flash");
  assert.equal(r3.provider, "deepseek");
  assert.equal(r3.total, 150);
  assert.equal(r3.duration_ms, 3000);

  // 同一天再来一条：只新增那一条
  append([entry("r4", "2026-09-10")]);
  await shared.scan(false);
  assert.equal(rowsOf().length, 4, "同一天的新记录仍然只新增一条");
  const sumOfDay = (d) => Number(db.prepare("SELECT COALESCE(SUM(total), 0) AS n FROM ledger_entries WHERE day = ?").get(d).n) || 0;
  assert.equal(sumOfDay(localDay("2026-09-09T06:00:00.000Z")), 300, "09-09 仍是两笔");
  assert.equal(sumOfDay(localDay("2026-09-10T06:00:00.000Z")), 300, "09-10 也是两笔");

  // 全量重扫也不翻倍
  await shared.scan(true);
  assert.equal(rowsOf().length, 4, "全量重扫后账本条目数不变");
  assert.equal(Number(rowsOf().reduce((s, r) => s + r.total, 0)), 600);
});
