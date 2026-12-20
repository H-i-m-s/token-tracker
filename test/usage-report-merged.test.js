import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildUsageReport, buildUsageDetails } from "../runtime/engine/services/usage-report.js";
import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { summarizeTurns } from "../runtime/engine/services/visual-analytics.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

function tempDir(prefix = "tt-ureport-merged-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  return { store: openUsageStore({ DatabaseSync, file, log }), dir, file };
}

// 边界语料：并列 at / total、NULL input/cache_read、input=0、total=0、大小写 session_key、
// 空 model、legacy 会话、账本。用来对拍合并扫描后的明细/会话数/单轮分布与原 SQL 路径。
function seedEdgeStore() {
  const { store } = newStore();
  const add = (key, file, turns, calls = []) => {
    store.replaceSession({
      key,
      file: { agent: file.agent, type: file.type, filePath: `/${key}.jsonl`, fileName: `${key}.jsonl`, mtime: 1, size: 100, ...file },
      turns,
      calls,
    });
  };

  add("a-1", { agent: "a", type: "desktop" }, [
    { seq: 1, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m1", total: 1000, input: 100, output: 900, cacheRead: 20, cacheWrite: 0, calls: 1 },
    { seq: 2, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m1", total: 500, input: 0, output: 500, cacheRead: 0, cacheWrite: 0, calls: 1 },
    { seq: 3, at: "2024-03-02T09:00:00", day: "2024-03-02", agent: "a", type: "desktop", provider: "p1", model: "m1", total: 0, input: null, output: 0, cacheRead: null, cacheWrite: 0, calls: null },
  ]);
  add("a-2", { agent: "a", type: "desktop" }, [
    { seq: 1, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m2", total: 500, input: 200, output: 300, cacheRead: null, cacheWrite: 0, calls: 1 },
    { seq: 2, at: "2024-03-01T11:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m2", total: 300, input: 200, output: 100, cacheRead: 200, cacheWrite: 0, calls: 1 },
    { seq: 3, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p1", model: "m2", total: 300, input: 100, output: 200, cacheRead: 50, cacheWrite: 0, calls: 1 },
  ]);
  add("b-1", { agent: "b", type: "sub", origin: "legacy" }, [
    { seq: 1, at: "2024-03-01T09:00:00", day: "2024-03-01", agent: "b", type: "sub", provider: "p2", model: "m1", total: 2000, input: 1500, output: 500, cacheRead: 1200, cacheWrite: 0, calls: 2, origin: "legacy" },
  ]);
  add("A-0", { agent: "c", type: "desktop" }, [
    { seq: 1, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "c", type: "desktop", provider: "p1", model: "", total: 700, input: 50, output: 650, cacheRead: 10, cacheWrite: 0, calls: 1 },
  ]);

  store.insertLedgerEntries([
    { rid: "L1", at: "2024-03-01T10:05:00", day: "2024-03-01", hour: 10, agent: "a", model: "m1", provider: "p1", kind: "memory", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
    { rid: "L2", at: "2024-03-02T08:00:00", day: "2024-03-01", hour: 23, agent: "b", model: "m2", provider: "p2", kind: "utility", input: 20, output: 10, cacheRead: 0, cacheWrite: 0, total: 30 },
    { rid: "L3", at: "2024-03-01T12:00:00", day: "2024-03-01", hour: 12, agent: "a", model: "m1", provider: "p1", kind: "session", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 99999 },
  ]);
  return store;
}

const PRICE_TABLE = {
  "p1/m1": { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 4 },
  "p1/m2": { input: 3, output: 3, cacheRead: 1, cacheWrite: 0 },
  "p2/m1": { input: 2, output: 4, cacheRead: 1, cacheWrite: 0 },
};

const FILTER_SETS = [
  { label: "无筛选", filters: {} },
  { label: "agent", filters: { agent: "a" } },
  { label: "model", filters: { model: "m1,m2" } },
  { label: "provider", filters: { provider: "p1" } },
  { label: "type", filters: { type: "desktop" } },
  { label: "日期窗口", filters: { from: "2024-03-01", to: "2024-03-01" } },
  { label: "组合", filters: { agent: "a", provider: "p1", type: "desktop", from: "2024-03-01", to: "2024-03-01" } },
];

test("buildUsageReport 合并 turns 扫描：明细与独立 SQL 路径 buildUsageDetails 完全等价（筛选 × 排序 × 翻页 × minTokens）", SKIP, () => {
  const store = seedEdgeStore();
  const seen = new Set();
  let checks = 0;
  for (const { label, filters } of FILTER_SETS) {
    for (const sortKey of ["time", "tokens", "uncached", "hit"]) {
      for (const order of ["desc", "asc"]) {
        for (const page of [1, 2, 5]) {
          for (const minTokens of [0, 500]) {
            const pageSize = 2;
            const params = { range: "all", ...filters, sortKey, order, page, pageSize, minTokens };
            const rep = buildUsageReport({
              store, agentNames: { a: "A" }, range: "all", filters: params, fxRate: 1, priceTable: PRICE_TABLE,
            });
            const det = buildUsageDetails({ store, agentNames: { a: "A" }, params });
            const tag = `${label}/${sortKey}/${order}/p${page}/min${minTokens}`;
            assert.deepEqual(rep.details, det.details, tag);
            seen.add(rep.details.page);
            checks += 1;
          }
        }
      }
    }
  }
  assert.ok(checks >= 200);
  // 确保矩阵真的覆盖到多页结果，不只是永远 first page
  assert.ok(seen.has(2), "矩阵应覆盖到第 2 页");
  store.close();
});

test("buildUsageReport 合并 turns 扫描：sessionCount 与 turnSize 口径与原 SQL/内存汇总一致", SKIP, () => {
  const store = seedEdgeStore();
  for (const { label, filters } of FILTER_SETS) {
    const rep = buildUsageReport({
      store, agentNames: {}, range: "all", filters, fxRate: 1, priceTable: PRICE_TABLE,
    });
    const db = store.open();
    // 用独立 SQL 重建同一筛选结果的 turns 行，避免用合并扫描的结果给自己作证。
    const where = [];
    const args = [];
    if (filters.from) { where.push("day >= ?"); args.push(filters.from); }
    if (filters.to) { where.push("day <= ?"); args.push(filters.to); }
    if (filters.agent) { where.push("agent = ?"); args.push(filters.agent); }
    if (filters.provider) { where.push("provider = ?"); args.push(filters.provider); }
    if (filters.type) { where.push("type = ?"); args.push(filters.type); }
    if (filters.model) {
      const ms = filters.model.split(",");
      where.push(`model IN (${ms.map(() => "?").join(",")})`);
      args.push(...ms);
    }
    const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
    const rows = db.prepare(
      "SELECT session_key AS k, model, total FROM turns" + whereSql
    ).all(...args);
    const sessionTurns = db.prepare(
      "SELECT COUNT(DISTINCT session_key) AS n FROM turns" + (where.length ? " WHERE " + where.join(" AND ") + " AND total > 0" : " WHERE total > 0")
    ).get(...args).n;

    const lw = [];
    const la = [];
    if (filters.from) { lw.push("day >= ?"); la.push(filters.from); }
    if (filters.to) { lw.push("day <= ?"); la.push(filters.to); }
    if (filters.agent) { lw.push("agent = ?"); la.push(filters.agent); }
    if (filters.provider) { lw.push("provider = ?"); la.push(filters.provider); }
    if (filters.model) {
      const ms = filters.model.split(",");
      lw.push(`model IN (${ms.map(() => "?").join(",")})`);
      la.push(...ms);
    }
    const includeLedger = !filters.type || filters.type.split(",").includes("ledger");
    const ledgerGroups = includeLedger
      ? db.prepare(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ledger_entries WHERE kind IN ('memory','utility')" +
        (lw.length ? " AND " + lw.join(" AND ") : "") + " GROUP BY agent, kind, day HAVING SUM(total) > 0)"
      ).get(...la).n
      : 0;
    assert.equal(rep.analytics.sessionCount, Number(sessionTurns) + Number(ledgerGroups), label);

    const pairs = rows.map((r) => ({ model: r.model ?? "", totalTokens: Number(r.total) || 0 }));
    assert.deepEqual(rep.analytics.turnSize, summarizeTurns(pairs), label);
  }
  store.close();
});

test("buildUsageReport 合并 turns 扫描：明细并列排序与分页边界（total=0 / minTokens 过滤后为空）", SKIP, () => {
  const store = seedEdgeStore();
  // 同一 at 下按 session_key ASC、seq ASC；无命中输入（hit NULL）永远排最后。
  // ROW_COLS 下标：sessionKey=10，seq=11。
  const labelOf = (r) => `${r[10]}#${r[11]}`;
  const hitDesc = buildUsageReport({
    store, agentNames: {}, range: "all", filters: { sortKey: "hit", order: "desc", pageSize: 50 }, priceTable: PRICE_TABLE,
  });
  assert.deepEqual(hitDesc.details.rows.map(labelOf), [
    "a-2#2", // 1
    "b-1#1", // 0.8
    "a-2#3", // 0.5
    "A-0#1", // 0.2（同值：at DESC 相同，session_key ASC："A-0" < "a-1"）
    "a-1#1",
    "a-1#3", // NULL 组：at DESC 2024-03-02 最先
    "a-1#2", // NULL 组同一 at：session_key ASC
    "a-2#1",
  ]);
  const hitAsc = buildUsageReport({
    store, agentNames: {}, range: "all", filters: { sortKey: "hit", order: "asc", pageSize: 50 }, priceTable: PRICE_TABLE,
  });
  assert.deepEqual(hitAsc.details.rows.map(labelOf), [
    "A-0#1", "a-1#1", "a-2#3", "b-1#1", "a-2#2",
    "a-1#3", "a-1#2", "a-2#1",
  ], "升序时 NULL 组仍排最后，方向只作用于非空值");

  // 过滤后 0 行的分页形状：page 夹回 1、totalPages=1、rows 空。
  const empty = buildUsageReport({
    store, agentNames: {}, range: "all",
    filters: { minTokens: 10_000_000, page: 9, pageSize: 50, sortKey: "tokens", order: "asc" },
    priceTable: PRICE_TABLE,
  });
  assert.equal(empty.details.total, 0);
  assert.equal(empty.details.sumTokens, 0);
  assert.equal(empty.details.page, 1);
  assert.equal(empty.details.totalPages, 1);
  assert.deepEqual(empty.details.rows, []);
  const emptySql = buildUsageDetails({
    store, agentNames: {}, params: { range: "all", minTokens: 10_000_000, page: 9, pageSize: 50, sortKey: "tokens", order: "asc" },
  });
  assert.deepEqual(empty.details, emptySql.details);
  store.close();
});
