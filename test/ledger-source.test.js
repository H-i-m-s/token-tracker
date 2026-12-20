import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { loadLedger, ledgerSourceInfo, forEachLedgerEntry } from "../runtime/engine/services/ledger-source.js";

const Driver = loadSqliteDriver();
const log = { info() {}, warn() {}, error() {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tt-ledger-"));

// sqlite 的建表语句照抄宿主（只留读取需要的列）
function writeSqlite(dir, entries) {
  const db = new Driver(path.join(dir, "usage-ledger.sqlite"));
  db.exec("CREATE TABLE IF NOT EXISTS usage_entries(entry_order INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, started_at TEXT NOT NULL, ended_at TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL, entry_json TEXT NOT NULL)");
  const ins = db.prepare("INSERT OR IGNORE INTO usage_entries(request_id, started_at, ended_at, status, provider, model_id, entry_json) VALUES (?,?,?,?,?,?,?)");
  for (const e of entries) ins.run(e.requestId, e.startedAt, e.endedAt, e.status, e.model.provider, e.model.modelId, JSON.stringify(e));
  db.close();
}

const entry = (id, kind, provider, modelId) => ({
  requestId: id, startedAt: "2026-09-09T14:00:00.000Z", endedAt: "2026-09-09T14:00:03.000Z",
  durationMs: 3000, status: "ok", attribution: { kind, agentId: "hanako" },
  model: { provider, modelId }, usage: { totalTokens: 100, input: { totalTokens: 60 }, output: { totalTokens: 40 } },
});

test("账本读取：优先 sqlite，条目原样返回", { skip: !Driver }, () => {
  const dir = tmp();
  writeSqlite(dir, [entry("r1", "memory", "deepseek", "deepseek-flash"), entry("r2", "utility", "火山引擎", "glm-5.3-flash")]);
  const led = loadLedger(dir, log);
  assert.equal(led.entries.length, 2);
  assert.deepEqual(led.entries.map((e) => e.requestId), ["r1", "r2"], "按写入顺序返回");
  assert.equal(led.entries[0].model.modelId, "deepseek-flash", "条目形状与旧 json 一致，上层不用改");
  assert.ok(led.sourcePath.endsWith("usage-ledger.sqlite"));
  assert.match(led.key, /^sqlite:/);
  assert.equal(loadLedger(dir, log).entries, led.entries, "指纹没变时复用同一份，不重复解析");
});

test("账本读取：sqlite 变了就重新解析", { skip: !Driver }, () => {
  const dir = tmp();
  writeSqlite(dir, [entry("r1", "memory", "deepseek", "deepseek-flash")]);
  const first = loadLedger(dir, log);
  assert.equal(first.entries.length, 1);
  // 追加一行（重新打开写，指纹随之变化）
  writeSqlite(dir, [entry("r1", "memory", "deepseek", "deepseek-flash"), entry("r2", "memory", "deepseek", "deepseek-pro")]);
  const second = loadLedger(dir, log);
  assert.equal(second.entries.length, 2, "账本长了要读得到");
  assert.notEqual(second.key, first.key);
});

test("账本读取：没有 sqlite 时退回 json", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "usage-ledger.json"), JSON.stringify({ version: 1, entries: [entry("j1", "memory", "deepseek", "deepseek-flash")] }));
  const led = loadLedger(dir, log);
  assert.equal(led.entries.length, 1);
  assert.equal(led.entries[0].requestId, "j1");
  assert.ok(led.sourcePath.endsWith("usage-ledger.json"));
  assert.match(led.key, /^json:/);
});

test("账本读取：两个来源都在时以 sqlite 为准", { skip: !Driver }, () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "usage-ledger.json"), JSON.stringify({ entries: [entry("json-only", "memory", "deepseek", "x")] }));
  writeSqlite(dir, [entry("sqlite-only", "memory", "deepseek", "y")]);
  assert.deepEqual(loadLedger(dir, log).entries.map((e) => e.requestId), ["sqlite-only"]);
});

test("账本读取：来源都缺失或损坏时不抛，返回空", { skip: !Driver }, () => {
  const empty = tmp();
  assert.deepEqual(loadLedger(empty, log).entries, []);
  const broken = tmp();
  fs.writeFileSync(path.join(broken, "usage-ledger.json"), "{ 不是 json");
  assert.deepEqual(loadLedger(broken, log).entries, []);
});

// ───────────────────────────── 不常驻的新接口 ─────────────────────────────

test("ledgerSourceInfo：sqlite 的 kind / sourcePath / key（与 loadLedger 指纹一致，不读内容）", { skip: !Driver }, () => {
  const dir = tmp();
  writeSqlite(dir, [entry("r1", "memory", "deepseek", "deepseek-flash")]);
  const info = ledgerSourceInfo(dir, log);
  assert.equal(info.kind, "sqlite");
  assert.ok(info.sourcePath.endsWith("usage-ledger.sqlite"));
  assert.match(info.key, /^sqlite:/);
  assert.equal(info.maxOrder, 1, "sqlite 要带出 MAX(entry_order)");
  // 键算法与 loadLedger 一致
  assert.equal(info.key, loadLedger(dir, log).key);

  // 追加行后指纹变化，maxOrder 跟着前进
  const dir2 = tmp();
  writeSqlite(dir2, [entry("r1", "memory", "deepseek", "deepseek-flash"), entry("r2", "memory", "deepseek", "deepseek-pro")]);
  const info2 = ledgerSourceInfo(dir2, log);
  assert.notEqual(info2.key, info.key, "账本变了指纹要变");
  assert.equal(info2.key, loadLedger(dir2, log).key);
  assert.equal(info2.maxOrder, 2);

  // 空表 maxOrder 是 0；非 sqlite 是 null
  const emptyDir = tmp();
  writeSqlite(emptyDir, []);
  assert.equal(ledgerSourceInfo(emptyDir, log).maxOrder, 0, "无行给 0");
  const jsonDir = tmp();
  fs.writeFileSync(path.join(jsonDir, "usage-ledger.json"), JSON.stringify({ entries: [] }));
  const ji = ledgerSourceInfo(jsonDir, log);
  assert.equal(ji.kind, "json");
  assert.equal(ji.maxOrder, null, "非 sqlite 给 null");
  assert.equal(ledgerSourceInfo(tmp(), log).maxOrder, null);
});

test("forEachLedgerEntry：sqlite 按 entry_order 逐条回调，坏行跳过；不缓存、不常驻", { skip: !Driver }, () => {
  const dir = tmp();
  writeSqlite(dir, [entry("r1", "memory", "deepseek", "deepseek-flash"), entry("r2", "utility", "deepseek", "deepseek-pro")]);
  // 插一条 entry_json 损坏的行（旧 loadLedger 会跳过）
  const db = new Driver(path.join(dir, "usage-ledger.sqlite"));
  db.prepare("INSERT INTO usage_entries(request_id, started_at, ended_at, status, provider, model_id, entry_json) VALUES (?,?,?,?,?,?,?)")
    .run("bad", "2026-09-09T14:00:00.000Z", "2026-09-09T14:00:01.000Z", "ok", "p", "m", "{not json");
  db.close();

  const ids = [];
  const n = forEachLedgerEntry(dir, (e) => ids.push(e.requestId), log);
  assert.equal(n, 2, "坏行跳过");
  assert.deepEqual(ids, ["r1", "r2"], "按 entry_order 顺序逐条回调");

  // 再长一行：不缓存旧结果，新调用能看到新行（依然跳过坏行）
  writeSqlite(dir, [entry("r1", "memory", "deepseek", "deepseek-flash"), entry("r2", "utility", "deepseek", "deepseek-pro"), entry("r3", "memory", "deepseek", "deepseek-flash")]);
  const ids2 = [];
  const n2 = forEachLedgerEntry(dir, (e) => ids2.push(e.requestId), log);
  assert.equal(n2, 3);
  assert.deepEqual(ids2, ["r1", "r2", "r3"], "逐条流式读，没有旧 memo 挡着");
});

test("ledgerSourceInfo / forEachLedgerEntry：来源缺失返回 none / 0 条；json 回退逐条读", () => {
  const empty = tmp();
  const info = ledgerSourceInfo(empty, log);
  assert.equal(info.kind, "none");
  assert.equal(info.key, "json:missing", "缺失的 key 沿用旧规则");
  assert.ok(info.sourcePath.endsWith("usage-ledger.json"));
  let called = 0;
  assert.equal(forEachLedgerEntry(empty, () => { called += 1; }, log), 0);
  assert.equal(called, 0);

  const dir = tmp();
  fs.writeFileSync(path.join(dir, "usage-ledger.json"), JSON.stringify({ entries: [entry("j1", "memory", "deepseek", "x"), entry("j2", "memory", "deepseek", "y")] }));
  const ji = ledgerSourceInfo(dir, log);
  assert.equal(ji.kind, "json");
  assert.match(ji.key, /^json:\d/);
  assert.ok(ji.sourcePath.endsWith("usage-ledger.json"));
  const ids = [];
  assert.equal(forEachLedgerEntry(dir, (e) => ids.push(e.requestId), log), 2);
  assert.deepEqual(ids, ["j1", "j2"]);

  // 坏 json：不抛，warn 后返回 0 条
  const broken = tmp();
  fs.writeFileSync(path.join(broken, "usage-ledger.json"), "{ 不是 json");
  const warns = [];
  const got = forEachLedgerEntry(broken, () => { called += 1; }, { info() {}, warn: (...a) => warns.push(a.join(" ")) });
  assert.equal(got, 0);
  assert.ok(warns.some((w) => w.includes("账本 json 读取失败")));
});

test("forEachLedgerEntry：afterOrder 只读新增行，返回条数与实际看到的最大 entry_order", { skip: !Driver }, () => {
  const dir = tmp();
  const ten = Array.from({ length: 10 }, (_, i) => entry(`r${i + 1}`, i % 2 ? "utility" : "memory", "deepseek", "deepseek-flash"));
  writeSqlite(dir, ten);

  // 不传 options 仍旧只返回条数（旧 dashboard / 旧测试契约）
  const allIds = [];
  assert.equal(forEachLedgerEntry(dir, (e) => allIds.push(e.requestId), log), 10);
  assert.equal(allIds.length, 10);

  const full = forEachLedgerEntry(dir, () => {}, log, {});
  assert.deepEqual(full, { count: 10, maxOrder: 10 }, "全量读也要给出最终 maxOrder");

  // 追加两条（只写新行，不重写旧行）
  const appendDb = new Driver(path.join(dir, "usage-ledger.sqlite"));
  const appendIns = appendDb.prepare("INSERT INTO usage_entries(request_id, started_at, ended_at, status, provider, model_id, entry_json) VALUES (?,?,?,?,?,?,?)");
  for (const e of [entry("r11", "memory", "deepseek", "deepseek-pro"), entry("r12", "utility", "deepseek", "deepseek-pro")]) {
    appendIns.run(e.requestId, e.startedAt, e.endedAt, e.status, e.model.provider, e.model.modelId, JSON.stringify(e));
  }
  appendDb.close();
  const ids = [];
  const inc = forEachLedgerEntry(dir, (e) => ids.push(e.requestId), log, { afterOrder: 10 });
  assert.equal(inc.count, 2, "只回调新增的两条");
  assert.equal(inc.maxOrder, 12, "maxOrder 前进到 12");
  assert.deepEqual(ids, ["r11", "r12"]);

  // 没有新增时只给条数 0，不给旧数据
  const none = forEachLedgerEntry(dir, () => { throw new Error("不该回调"); }, log, { afterOrder: 12 });
  assert.deepEqual(none, { count: 0, maxOrder: null });

  // 坏行跳过交付，但它的 entry_order 仍算“看到了”，这样下次不会被反复读
  const db = new Driver(path.join(dir, "usage-ledger.sqlite"));
  db.prepare("INSERT INTO usage_entries(request_id, started_at, ended_at, status, provider, model_id, entry_json) VALUES (?,?,?,?,?,?,?)")
    .run("bad13", "2026-09-09T14:00:00.000Z", "2026-09-09T14:00:01.000Z", "ok", "p", "m", "{bad json");
  db.close();
  const bad = forEachLedgerEntry(dir, () => { throw new Error("坏行不该回调"); }, log, { afterOrder: 12 });
  assert.deepEqual(bad, { count: 0, maxOrder: 13 });
});

test("forEachLedgerEntry：json 回退时 options 返回 { count, maxOrder:null }", () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "usage-ledger.json"), JSON.stringify({ entries: [entry("j1", "memory", "deepseek", "x")] }));
  assert.deepEqual(forEachLedgerEntry(dir, () => {}, log, {}), { count: 1, maxOrder: null });
});

test("forEachLedgerEntry：sqlite 打不开时 warn 并退回 json；两个来源都在时以 sqlite 为准", { skip: !Driver }, () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "usage-ledger.sqlite"), "not a sqlite database");
  fs.writeFileSync(path.join(dir, "usage-ledger.json"), JSON.stringify({ entries: [entry("jx", "memory", "deepseek", "x")] }));
  const warns = [];
  const ids = [];
  const n = forEachLedgerEntry(dir, (e) => ids.push(e.requestId), { info() {}, warn: (...a) => warns.push(a.join(" ")) });
  assert.equal(n, 1, "退回 json 仍读得到");
  assert.deepEqual(ids, ["jx"]);
  assert.ok(warns.some((w) => w.includes("账本 sqlite 读取失败")));

  const both = tmp();
  fs.writeFileSync(path.join(both, "usage-ledger.json"), JSON.stringify({ entries: [entry("json-only", "memory", "deepseek", "x")] }));
  writeSqlite(both, [entry("sqlite-only", "memory", "deepseek", "y")]);
  const got = [];
  assert.equal(forEachLedgerEntry(both, (e) => got.push(e.requestId), log), 1);
  assert.deepEqual(got, ["sqlite-only"], "以 sqlite 为准，不读 json");
});
