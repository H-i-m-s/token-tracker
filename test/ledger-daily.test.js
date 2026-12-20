// schema v4 ledger_daily：迁移回填、增量维护（新增/更新/删除）、全量/按日重建、看板 sessionCount 口径一致。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { SCHEMA_VERSION } from "../runtime/engine/services/usage-schema.js";
import { rebuildSummaryAll, rebuildSummaryDays } from "../runtime/engine/services/usage-summary.js";
import {
  buildUsageReport, normalizeReportFilters, resolveDateRange,
} from "../runtime/engine/services/usage-report.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

const TRIGGERS = [
  "ledger_daily_insert", "ledger_daily_update_add", "ledger_daily_update_remove", "ledger_daily_delete",
];

function tempDir(prefix = "tt-ledger-daily-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  return { dir, file, store: openUsageStore({ DatabaseSync, file, log }) };
}

function allRows(file, sql, ...params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    try { db.close(); } catch {}
  }
}

function scalar(file, sql, ...params) {
  return Object.values(allRows(file, sql, ...params)[0] || {})[0];
}

function ledgerDailyRows(file) {
  return allRows(file,
    "SELECT day, agent, kind, model, provider, total FROM ledger_daily " +
    "ORDER BY day, agent, kind, model, provider",
  );
}

// 从 ledger_entries 现算与 ledger_daily 同口径的明细行（零组剔除）。
function ledgerOracleRows(file) {
  return allRows(file,
    "SELECT day, agent, kind, model, provider, SUM(total) AS total FROM ledger_entries " +
    "WHERE kind IN ('memory', 'utility') GROUP BY day, agent, kind, model, provider " +
    "HAVING SUM(total) <> 0 ORDER BY day, agent, kind, model, provider",
  );
}

function assertLedgerConsistent(file) {
  assert.deepEqual(ledgerDailyRows(file), ledgerOracleRows(file), "ledger_daily 必须与 ledger_entries 现算一致");
}

function entry(rid, day, agent, model, provider, kind, total) {
  return {
    rid, at: day + "T10:00:00", day, hour: 10,
    agent, model, provider, kind,
    input: total, output: 0, cacheRead: 0, cacheWrite: 0, total,
  };
}

// 把已建好的新库退回 v3 结构：删掉 ledger_daily 与四个触发器，版本号写 3。
function downgradeToV3(file) {
  const db = new DatabaseSync(file);
  try {
    for (const name of TRIGGERS) db.exec("DROP TRIGGER IF EXISTS " + name);
    db.exec("DROP TABLE ledger_daily");
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(JSON.stringify(3));
  } finally { db.close(); }
}

test("新库直接是 schema v5：ledger_daily 主键/非空/WITHOUT ROWID、维护触发器齐全", SKIP, () => {
  const { file, store } = newStore();
  try {
    assert.equal(SCHEMA_VERSION, 5);
    assert.equal(store.getSchemaVersion(), 5);
    const cols = allRows(file, "PRAGMA table_info(ledger_daily)");
    assert.deepEqual(cols.map((c) => c.name), ["day", "agent", "kind", "model", "provider", "total"]);
    for (const c of cols) assert.equal(Number(c.notnull), 1, c.name + " 必须 NOT NULL");
    assert.equal(String(cols.find((c) => c.name === "total").type).toUpperCase(), "INTEGER");
    assert.deepEqual(cols.filter((c) => Number(c.pk) > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
      ["day", "agent", "kind", "model", "provider"], "主键覆盖 day/agent/kind/model/provider");
    const ddl = scalar(file, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ledger_daily'");
    assert.match(String(ddl), /WITHOUT ROWID/i);
    const triggers = allRows(file, "SELECT name FROM sqlite_master WHERE type = 'trigger'").map((r) => r.name);
    for (const t of TRIGGERS) assert.ok(triggers.includes(t), "缺触发器 " + t);
  } finally {
    store.close();
  }
});

test("v3 → v4 升级：从 ledger_entries 一次性回填，版本写 4，触发器接管后续增量", SKIP, () => {
  const { file, store } = newStore();
  store.insertLedgerEntries([
    entry("e1", "2024-01-01", "a", "m1", "p1", "memory", 10),
    entry("e2", "2024-01-01", "a", "m1", "p1", "memory", 15),
    entry("e3", "2024-01-01", "a", "m2", "p2", "utility", 7),
    entry("e4", "2024-01-02", "b", "m1", "p1", "memory", 0),
    entry("e5", "2024-01-02", "b", "m1", "p1", "memory", 4),
    entry("e6", "2024-01-02", "b", "m1", "p1", "memory", -4),
    entry("e7", "2024-01-02", "b", "m1", "p1", "session", 999),
  ]);
  store.close();
  downgradeToV3(file);

  const logs = [];
  const cap = { info: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push(a.join(" ")), error() {} };
  const migrated = openUsageStore({ DatabaseSync, file, log: cap });
  try {
    assert.equal(migrated.getSchemaVersion(), 5);
    assert.ok(logs.some((l) => l.includes("schema 升级 3 → 4")), "升级要留日志");
    assert.ok(logs.some((l) => l.includes("schema 升级 4 → 5")), "v3 库要顺序升到 v5");
    assert.deepEqual(ledgerDailyRows(file), [
      { day: "2024-01-01", agent: "a", kind: "memory", model: "m1", provider: "p1", total: 25 },
      { day: "2024-01-01", agent: "a", kind: "utility", model: "m2", provider: "p2", total: 7 },
    ], "只回填 memory/utility 非零组，kind=session 与合计为 0 的组不入表");
    assertLedgerConsistent(file);

    // 升级后触发器生效：新写入立即维护 ledger_daily
    migrated.insertLedgerEntries([entry("e8", "2024-01-01", "a", "m1", "p1", "memory", 5)]);
    assert.equal(ledgerDailyRows(file)[0].total, 30);
    assertLedgerConsistent(file);
  } finally {
    migrated.close();
  }
});

test("v3 → v4 升级失败：事务回滚、版本不写 4、不留半截触发器；清障后重试成功", SKIP, () => {
  const { file, store } = newStore();
  store.insertLedgerEntries([
    entry("e1", "2024-01-01", "a", "m1", "p1", "memory", 10),
    entry("e2", "2024-01-01", "a", "m2", "p2", "utility", 7),
  ]);
  store.close();
  downgradeToV3(file);
  {
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE ledger_daily (day TEXT)"); // 占住名字但缺列，回填必失败
    db.close();
  }
  assert.throws(() => openUsageStore({ DatabaseSync, file, log }), /ledger_daily|column/i);
  {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const version = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value);
      assert.equal(version, 3, "失败不写版本 4");
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((r) => r.name);
      for (const t of TRIGGERS) assert.ok(!triggers.includes(t), "失败回滚后不应残留触发器 " + t);
    } finally { db.close(); }
  }
  {
    const db = new DatabaseSync(file);
    db.exec("DROP TABLE ledger_daily");
    db.close();
  }
  const fixed = openUsageStore({ DatabaseSync, file, log });
  try {
    assert.equal(fixed.getSchemaVersion(), 5);
    assert.deepEqual(ledgerDailyRows(file), [
      { day: "2024-01-01", agent: "a", kind: "memory", model: "m1", provider: "p1", total: 10 },
      { day: "2024-01-01", agent: "a", kind: "utility", model: "m2", provider: "p2", total: 7 },
    ]);
    assertLedgerConsistent(file);
  } finally {
    fixed.close();
  }
});

test("增量维护：账本新增 / 更新（含换键、归零、kind 切换）/ 删除后 ledger_daily 与 ledger_entries 一致", SKIP, () => {
  const { file, store } = newStore();
  try {
    const db = store.open();

    // 新增：同 key 合并、session 不入表、total=0 不落行、重复 rid 不叠加
    assert.equal(store.insertLedgerEntries([
      entry("r1", "2024-03-01", "a", "m1", "p1", "memory", 100),
      entry("r2", "2024-03-01", "a", "m2", "p2", "utility", 30),
      entry("r3", "2024-03-01", "a", "m1", "p1", "memory", 50),
      entry("r4", "2024-03-01", "a", "m1", "p1", "session", 999),
      entry("r5", "2024-03-01", "a", "m3", "p1", "memory", 0),
    ]), 5);
    assert.deepEqual(ledgerDailyRows(file), [
      { day: "2024-03-01", agent: "a", kind: "memory", model: "m1", provider: "p1", total: 150 },
      { day: "2024-03-01", agent: "a", kind: "utility", model: "m2", provider: "p2", total: 30 },
    ]);
    assert.equal(store.insertLedgerEntries([entry("r1", "2024-03-09", "z", "z", "z", "memory", 777)]), 0);
    assertLedgerConsistent(file);

    // 更新 total：同 key 加减
    db.prepare("UPDATE ledger_entries SET total = 120 WHERE rid = 'r1'").run();
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-01' AND model = 'm1' AND kind = 'memory'"), 170);
    assertLedgerConsistent(file);

    // 更新换键 / 换 kind：旧组扣减归零删行，新组增加
    db.prepare("UPDATE ledger_entries SET day = '2024-03-02', agent = 'b', kind = 'memory', model = 'm1', provider = 'p1', total = 40 WHERE rid = 'r2'").run();
    assert.deepEqual(ledgerDailyRows(file), [
      { day: "2024-03-01", agent: "a", kind: "memory", model: "m1", provider: "p1", total: 170 },
      { day: "2024-03-02", agent: "b", kind: "memory", model: "m1", provider: "p1", total: 40 },
    ]);
    assertLedgerConsistent(file);

    // 组内加减抵消到 0：删行保持紧凑
    db.prepare("UPDATE ledger_entries SET total = -50 WHERE rid = 'r3'").run(); // 120 - 50 = 70
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-01' AND agent = 'a' AND model = 'm1'"), 70);
    db.prepare("UPDATE ledger_entries SET total = 0 WHERE rid = 'r1'").run(); // 0 + (-50) = -50
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-01' AND agent = 'a' AND model = 'm1'"), -50);
    db.prepare("UPDATE ledger_entries SET total = 50 WHERE rid = 'r1'").run(); // 50 + (-50) = 0 → 删行
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM ledger_daily WHERE day = '2024-03-01' AND agent = 'a' AND model = 'm1'"), 0);
    assertLedgerConsistent(file);

    // kind 从 session 切到 utility / 再切回 session
    db.prepare("UPDATE ledger_entries SET kind = 'utility', total = 12 WHERE rid = 'r4'").run();
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-01' AND agent = 'a' AND kind = 'utility' AND model = 'm1'"), 12);
    assertLedgerConsistent(file);
    db.prepare("UPDATE ledger_entries SET kind = 'session', total = 88 WHERE rid = 'r4'").run();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM ledger_daily WHERE day = '2024-03-01' AND agent = 'a' AND kind = 'utility' AND model = 'm1'"), 0);
    assertLedgerConsistent(file);

    // total 从 0 更新为正值：原来不存在的组重新出现
    db.prepare("UPDATE ledger_entries SET total = 9 WHERE rid = 'r5'").run();
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-01' AND model = 'm3'"), 9);
    assertLedgerConsistent(file);

    // 删除：扣减、归零删行、全部删空
    db.prepare("DELETE FROM ledger_entries WHERE rid = 'r2'").run();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM ledger_daily WHERE day = '2024-03-02' AND agent = 'b'"), 0);
    assertLedgerConsistent(file);
    db.prepare("DELETE FROM ledger_entries WHERE rid = 'r5'").run();
    db.prepare("DELETE FROM ledger_entries WHERE rid IN ('r1', 'r3', 'r4')").run();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM ledger_daily"), 0, "账本删空后 ledger_daily 为空");
    assertLedgerConsistent(file);
  } finally {
    store.close();
  }
});

test("全量重建 / 按日重建 / summary_pending flush / clearSummary 都重建 ledger_daily", SKIP, () => {
  const { file, store } = newStore();
  try {
    store.replaceSession({
      key: "s1",
      file: { agent: "a", type: "desktop", filePath: "/x/s1.jsonl", fileName: "s1.jsonl", mtime: 1, size: 1 },
      turns: [
        { seq: 1, at: "2024-03-01T09:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m1",
          total: 100, input: 100, output: 0, calls: 1 },
      ],
      calls: [],
    });
    store.insertLedgerEntries([
      entry("L1", "2024-03-01", "a", "m1", "p1", "memory", 100),
      entry("L2", "2024-03-01", "a", "m2", "p2", "utility", 60),
      entry("L3", "2024-03-02", "b", "m1", "p1", "memory", 40),
    ]);
    store.flushPendingSummary();
    assertLedgerConsistent(file);
    const expected = ledgerDailyRows(file);

    // 1) 破坏后全量重建
    const db = store.open();
    db.exec("DELETE FROM ledger_daily");
    db.exec("UPDATE usage_facts SET total = 0");
    const allRes = rebuildSummaryAll(store);
    assert.ok(allRes.ledger >= 3, "全量重建返回 ledger_daily 行数");
    assert.deepEqual(ledgerDailyRows(file), expected);
    assertLedgerConsistent(file);

    // 2) 只重建单日：只恢复该日，别的日不动
    db.prepare("DELETE FROM ledger_daily WHERE day = '2024-03-01'").run();
    db.prepare("UPDATE ledger_daily SET total = 999 WHERE day = '2024-03-02'").run();
    const dayRes = rebuildSummaryDays(store, ["2024-03-01"]);
    assert.equal(dayRes.ledger, 2, "按日重建返回该日 ledger_daily 行数");
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-02'"), 999, "其他日不参与本次重建");
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM ledger_daily WHERE day = '2024-03-01'"), 2);
    rebuildSummaryAll(store);
    assert.deepEqual(ledgerDailyRows(file), expected);

    // 3) summary_pending 全量日重算路径：pending day 重建时也重建 ledger_daily
    store.insertLedgerEntries([entry("L4", "2024-03-03", "a", "m1", "p1", "memory", 55)]);
    assert.equal(store.hasPendingSummary(), true);
    // 把该日 ledger_daily 故意抹掉，验证 flush 会按日重建
    db.prepare("DELETE FROM ledger_daily WHERE day = '2024-03-03'").run();
    store.flushPendingSummary();
    assert.equal(store.hasPendingSummary(), false);
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-03' AND agent = 'a' AND kind = 'memory'"), 55);
    assertLedgerConsistent(file);

    // 4) clearSummary 清空含 ledger_daily；全量重建后恢复一致
    store.clearSummary();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM ledger_daily"), 0);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts"), 0);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM traffic_daily"), 0);
    rebuildSummaryAll(store);
    assertLedgerConsistent(file);
    assert.equal(scalar(file, "SELECT total FROM ledger_daily WHERE day = '2024-03-03' AND agent = 'a'"), 55);
  } finally {
    store.close();
  }
});

// ───────────────────── 看板 sessionCount 与旧 ledger_entries 查询逐项对拍 ─────────────────────

function seedReportFixture() {
  const { store, file } = newStore();
  const addTurns = (key, turns) => {
    store.replaceSession({
      key,
      file: { agent: key.split("::")[0], type: "desktop", filePath: "/x/" + key + ".jsonl", fileName: key + ".jsonl", mtime: 1, size: 1 },
      turns,
      calls: [],
    });
  };
  addTurns("a::desktop::::s1.jsonl", [
    { seq: 1, at: "2024-03-01T09:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m1",
      total: 100, input: 100, output: 0, calls: 1 },
    { seq: 2, at: "2024-03-02T09:00:00", day: "2024-03-02", agent: "a", type: "desktop", provider: "p1", model: "m1",
      total: 0, input: 0, output: 0, calls: 1 },
  ]);
  addTurns("b::sub::::s2.jsonl", [
    { seq: 1, at: "2024-03-02T10:00:00", day: "2024-03-02", agent: "b", type: "sub", provider: "p2", model: "m2",
      total: 200, input: 200, output: 0, calls: 1 },
  ]);
  store.insertLedgerEntries([
    entry("L1", "2024-03-01", "a", "m1", "p1", "memory", 100),
    entry("L2", "2024-03-01", "a", "m1", "p1", "memory", 50),
    entry("L3", "2024-03-01", "a", "m2", "p2", "utility", 60),
    entry("L4", "2024-03-01", "a", "m1", "p1", "utility", 25),
    entry("L5", "2024-03-02", "a", "m1", "p1", "memory", 40),
    entry("L6", "2024-03-02", "b", "m1", "p1", "memory", 0),
    entry("L7", "2024-03-02", "b", "m1", "p1", "utility", 20),
    entry("L8", "2024-03-02", "b", "m2", "p2", "utility", -20),
    entry("L9", "2024-03-03", "b", "m1", "p1", "memory", 30),
    entry("L10", "2024-03-03", "b", "m2", "p2", "memory", -30),
    entry("L11", "2024-03-01", "a", "m1", "p1", "session", 99999),
    entry("L12", "2024-03-04", "a", "m1", "p1", "memory", 80),
  ]);
  return { store, file };
}

function oldTurnsSessionCount(db, F, dayFrom, dayTo) {
  const conds = [];
  const params = [];
  if (dayFrom) { conds.push("day >= ?"); params.push(dayFrom); }
  if (dayTo) { conds.push("day <= ?"); params.push(dayTo); }
  const pushIn = (col, list) => {
    if (!list.length) return;
    conds.push(col + " IN (" + list.map(() => "?").join(",") + ")");
    params.push(...list);
  };
  pushIn("agent", F.agent);
  pushIn("model", F.model);
  pushIn("provider", F.provider);
  pushIn("type", F.type);
  conds.push("total > 0");
  return Number(db.prepare("SELECT COUNT(DISTINCT session_key) AS n FROM turns WHERE " + conds.join(" AND ")).get(...params)?.n) || 0;
}

function oldLedgerGroupCount(db, F, dayFrom, dayTo) {
  if (F.type.length && !F.type.includes("ledger")) return 0;
  const conds = ["kind IN ('memory', 'utility')"];
  const params = [];
  if (dayFrom) { conds.push("day >= ?"); params.push(dayFrom); }
  if (dayTo) { conds.push("day <= ?"); params.push(dayTo); }
  const pushIn = (col, list) => {
    if (!list.length) return;
    conds.push(col + " IN (" + list.map(() => "?").join(",") + ")");
    params.push(...list);
  };
  pushIn("agent", F.agent);
  pushIn("model", F.model);
  pushIn("provider", F.provider);
  return Number(db.prepare(
    "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ledger_entries WHERE " + conds.join(" AND ") +
    " GROUP BY agent, kind, day HAVING SUM(total) > 0)"
  ).get(...params)?.n) || 0;
}

function ledgerDailyGroupCount(db, F, dayFrom, dayTo) {
  if (F.type.length && !F.type.includes("ledger")) return 0;
  const conds = ["kind IN ('memory', 'utility')"];
  const params = [];
  if (dayFrom) { conds.push("day >= ?"); params.push(dayFrom); }
  if (dayTo) { conds.push("day <= ?"); params.push(dayTo); }
  const pushIn = (col, list) => {
    if (!list.length) return;
    conds.push(col + " IN (" + list.map(() => "?").join(",") + ")");
    params.push(...list);
  };
  pushIn("agent", F.agent);
  pushIn("model", F.model);
  pushIn("provider", F.provider);
  return Number(db.prepare(
    "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ledger_daily WHERE " + conds.join(" AND ") +
    " GROUP BY agent, kind, day HAVING SUM(total) > 0)"
  ).get(...params)?.n) || 0;
}

test("看板 sessionCount 的账本组数在日期/agent/model/provider/type/限额组合下与旧口径逐项一致", SKIP, () => {
  const { store, file } = seedReportFixture();
  try {
    const db = store.open();
    const cases = [
      {},
      { from: "2024-03-01", to: "2024-03-01" },
      { from: "2024-03-02", to: "2024-03-03" },
      { from: "2024-03-01", to: "2024-03-04" },
      { agent: ["a"] },
      { agent: ["b"] },
      { agent: ["a", "b"] },
      { model: ["m1"] },
      { model: ["m2"] },
      { model: ["m1", "m2"] },
      { provider: ["p1"] },
      { provider: ["p2"] },
      { type: ["desktop"] },
      { type: ["ledger"] },
      { type: ["desktop", "ledger"] },
      { type: ["sub", "ledger"] },
      { agent: ["a"], provider: ["p1"], model: ["m1"], from: "2024-03-01", to: "2024-03-02" },
      { agent: ["b"], type: ["sub", "ledger"] },
      { minTokens: 150 },
      { sortKey: "tokens", order: "asc", page: 2, pageSize: 1, minTokens: 50 },
      { sortKey: "hit", order: "desc", pageSize: 10 },
    ];
    for (const filters of cases) {
      const F = normalizeReportFilters(filters);
      const { from: dayFrom, to: dayTo } = resolveDateRange("all", F);
      const rep = buildUsageReport({
        store, agentNames: {}, range: "all", filters, fxRate: 1, priceTable: {},
      });
      const label = JSON.stringify(filters);
      const expTurns = oldTurnsSessionCount(db, F, dayFrom, dayTo);
      const expLedger = oldLedgerGroupCount(db, F, dayFrom, dayTo);
      const fromDaily = ledgerDailyGroupCount(db, F, dayFrom, dayTo);
      assert.equal(fromDaily, expLedger, "ledger_daily 与 ledger_entries 旧 SQL 组数一致 " + label);
      assert.equal(rep.analytics.sessionCount, expTurns + expLedger, "看板 sessionCount 与旧口径一致 " + label);
    }
    // 零行 fixture 也一致
    const empty = newStore();
    try {
      const eRep = buildUsageReport({ store: empty.store, agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable: {} });
      assert.equal(eRep.analytics.sessionCount, 0);
    } finally { empty.store.close(); }
  } finally {
    store.close();
  }
});

test("看板账本 sessionCount 只读 ledger_daily：ledger_entries 不可用时仍能算出账本组数", SKIP, () => {
  const { store } = seedReportFixture();
  try {
    store.flushPendingSummary();
    const db = store.open();
    const before = buildUsageReport({ store, agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable: {} });
    const expectedLedger = ledgerDailyGroupCount(db, normalizeReportFilters({}), "", "");
    assert.ok(expectedLedger > 0);
    // 删掉明细账本表（连带触发器），看板仍读 ledger_daily 得到同一账本组数
    db.exec("DROP TABLE ledger_entries");
    const after = buildUsageReport({ store, agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable: {} });
    assert.equal(after.analytics.sessionCount, before.analytics.sessionCount, "口径不变");
    assert.equal(
      ledgerDailyGroupCount(db, normalizeReportFilters({}), "", ""),
      expectedLedger,
    );
  } finally {
    store.close();
  }
});
