// 账本增量同步：只读 entry_order 之后的新行；库重置 / 全量 / key 没变的情况都走对路径。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ledger-inc-home-"));
process.env.HANA_HOME = home;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ledger-inc-data-"));
process.env.TOKEN_TRACKER_DATA_DIR = dataDir;

const warns = [];
const infos = [];
const log = {
  info: (...a) => infos.push(a.join(" ")),
  warn: (...a) => warns.push(a.join(" ")),
  error: (...a) => warns.push(a.join(" ")),
};

const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");
const Driver = loadSqliteDriver();
const LEDGER = path.join(home, "usage-ledger.sqlite");

function openLedger(file = LEDGER) {
  const db = new Driver(file);
  db.exec("CREATE TABLE IF NOT EXISTS usage_entries(entry_order INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL, entry_json TEXT NOT NULL)");
  return db;
}

const entry = (id, day = "2026-09-09") => ({
  requestId: id,
  startedAt: `${day}T06:00:00.000Z`, endedAt: `${day}T06:00:03.000Z`, durationMs: 3000,
  status: "ok", attribution: { kind: "memory", agentId: "hanako" },
  model: { provider: "deepseek", modelId: "deepseek-flash" },
  usage: { totalTokens: 150, input: { totalTokens: 100 }, output: { totalTokens: 50 } },
});

function writeLedger(ids, { reset = false } = {}) {
  if (reset) {
    try { fs.rmSync(LEDGER, { force: true }); } catch {}
    try { fs.rmSync(LEDGER + "-wal", { force: true }); } catch {}
    try { fs.rmSync(LEDGER + "-shm", { force: true }); } catch {}
  }
  const db = openLedger();
  const ins = db.prepare("INSERT OR IGNORE INTO usage_entries(request_id, started_at, ended_at, status, provider, model_id, entry_json) VALUES (?,?,?,?,?,?,?)");
  for (const e of ids) ins.run(e.requestId, e.startedAt, e.endedAt, e.status, e.model.provider, e.model.modelId, JSON.stringify(e));
  db.close();
}

const { default: Engine } = await import("../runtime/engine/index.js");

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-ledger-inc-engine-"));
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir: dir,
    config: { get: () => undefined },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  const db = shared.usageStore.open();
  const count = () => Number(db.prepare("SELECT COUNT(*) AS n FROM ledger_entries").get().n) || 0;
  const factSum = () => Number(db.prepare("SELECT COALESCE(SUM(total), 0) AS s FROM usage_facts WHERE bucket = 'ledger'").get().s) || 0;
  const rawSum = () => Number(db.prepare("SELECT COALESCE(SUM(total), 0) AS s FROM ledger_entries WHERE kind IN ('memory', 'utility')").get().s) || 0;
  const pending = () => Number(db.prepare("SELECT COUNT(*) AS n FROM summary_pending").get().n) || 0;
  const rids = () => db.prepare("SELECT rid FROM ledger_entries ORDER BY rid").all().map((r) => r.rid);
  const dispose = () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } };
  return { shared, count, factSum, rawSum, pending, rids, dispose };
}

test("增量同步：首轮全量 10 条，追加 2 条只增量读 2 条；库重置回退触发全量；key 没变不读", { skip: !Driver }, async () => {
  const ten = Array.from({ length: 10 }, (_, i) => entry(`r${String(i + 1).padStart(2, "0")}`));
  writeLedger(ten);
  const { shared, count, factSum, rawSum, pending, rids, dispose } = await boot();
  try {
    assert.equal(count(), 10, "首轮全量写入 10 条");
    assert.equal(factSum(), rawSum(), "账本汇总与明细一致");
    assert.equal(pending(), 0, "扫描收尾清 pending");
    assert.equal(shared.usageStore.getMeta("ledger_last_order", null), 10, "last_order 初始化为 10");

    // 追加两条：第二次扫描应该是增量读，只插 2 条；回调/读取条数由日志与 maxOrder 共同印证。
    writeLedger([entry("r11"), entry("r12")]);
    await shared.scan(false);
    assert.equal(count(), 12, "追加 2 条后总数 12");
    assert.equal(factSum(), rawSum(), "增量账本汇总同步");
    assert.equal(pending(), 0, "增量同步后 pending 清空");
    assert.equal(shared.usageStore.getMeta("ledger_last_order", null), 12, "last_order 前进到 12");
    assert.ok(rids().includes("r11") && rids().includes("r12"));
    assert.ok(!infos.some((s) => s.includes("新增 12 条")), "第二轮不该把旧行当新增写一遍");
    assert.ok(infos.some((s) => s.includes("新增 2 条")), "第二轮只新增两条：" + infos.join(" | "));

    // key 没变时不读账本：把 last_order 改成探测值，scan(false) 必须原样保留它。
    infos.length = 0;
    shared.usageStore.setMeta("ledger_last_order", 777);
    await shared.scan(false);
    assert.equal(shared.usageStore.getMeta("ledger_last_order", null), 777, "key 没变不该重读账本");
    assert.deepEqual(infos.filter((s) => s.includes("ledger_entries 新增")), [], "key 没变不该产生新增日志");
    shared.usageStore.setMeta("ledger_last_order", 12);

    // 形态重置：库被重建成只有 3 条新 rid、entry_order 回退到 1..3 → 必须走全量，不能只读 >12。
    writeLedger([entry("z1"), entry("z2"), entry("z3")], { reset: true });
    await shared.scan(false);
    assert.equal(count(), 15, "重置后的 3 条全量读入（旧 12 条保留，INSERT OR IGNORE 不重复删）");
    assert.equal(factSum(), rawSum(), "重置后账本汇总仍与明细一致");
    assert.equal(pending(), 0);
    assert.deepEqual(rids().filter((x) => x.startsWith("z")), ["z1", "z2", "z3"], "order 回退时全量读而不是白读零行");
    assert.equal(shared.usageStore.getMeta("ledger_last_order", null), 3, "last_order 跟着重置后的 maxOrder 回退");
  } finally {
    dispose();
  }
});
