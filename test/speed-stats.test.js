// 全机速度汇总（_speedStats）：只在启动/缺失/dirty 时全表算一次；增量追加只更新 meta 状态。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tt-speed-home-"));
process.env.HANA_HOME = HOME;

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const J = (o) => JSON.stringify(o);
const BASE = Date.parse("2024-03-05T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();

const { default: Engine } = await import("../runtime/engine/index.js");

function tempDir(prefix = "tt-speed-data-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEngine(dataDir) {
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: () => undefined },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  return { engine, disposers };
}

async function boot(dataDir) {
  const { engine, disposers } = makeEngine(dataDir);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  await shared.scan(false);
  return {
    shared,
    dispose: () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } },
  };
}

function futureMtime(file, n = 1) {
  const t = new Date(Date.now() + n * 60_000);
  fs.utimesSync(file, t, t);
}

function readOnly(file) {
  const db = new Driver(file, { readOnly: true });
  return {
    rows(sql, ...p) { return db.prepare(sql).all(...p).map((r) => ({ ...r })); },
    close() { try { db.close(); } catch {} },
  };
}

// 与旧 index.js computeSpeedStats 完全相同的 SQL 口径，用作对照。
function expectedSpeedStats(file) {
  const db = new Driver(file, { readOnly: true });
  try {
    const where = "FROM calls WHERE failed = 0 AND has_usage = 1 AND duration_ms BETWEEN 100 AND 599999";
    const lastRow = db.prepare("SELECT at, model, provider, output AS out, reasoning, duration_ms AS durMs " + where + " ORDER BY at DESC LIMIT 1").get();
    if (!lastRow) return null;
    const agg = db.prepare("SELECT SUM(output) AS out, SUM(duration_ms) AS dur " + where).get() || {};
    const durMs = Number(lastRow.durMs) || 0;
    const out = Number(lastRow.out) || 0;
    const rsn = Number(lastRow.reasoning) || 0;
    const sumOut = Number(agg.out) || 0;
    const sumDur = Number(agg.dur) || 0;
    return {
      last: {
        ts: Date.parse(lastRow.at) || 0,
        model: lastRow.model,
        provider: lastRow.provider,
        tps: durMs > 0 ? Math.round(out / (durMs / 1000)) : 0,
        textTps: durMs > 0 ? Math.round((out - rsn) / (durMs / 1000)) : 0,
        out, durMs,
      },
      avgTps: sumDur > 0 ? Math.round(sumOut / (sumDur / 1000)) : 0,
    };
  } finally {
    try { db.close(); } catch {}
  }
}

// 拦截 index 里 computeSpeedStatsState 的 db.prepare（它调用 store.open() 属性），
// 统计是否真的执行了全表 calls SQL；store 内部缓存语句走闭包 open()，不受影响。
function instrumentFullSql(store) {
  const origOpen = store.open;
  let fullQueries = 0;
  store.open = () => {
    const db = origOpen();
    return new Proxy(db, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql, ...rest) => {
            if (typeof sql === "string" &&
                /FROM calls WHERE failed = 0 AND has_usage = 1 AND duration_ms BETWEEN/.test(sql)) {
              fullQueries += 1;
            }
            return target.prepare(sql, ...rest);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  };
  return {
    count: () => fullQueries,
    restore: () => { store.open = origOpen; },
  };
}

const AGENT = "speedagent";
const DIR = path.join(HOME, "agents", AGENT, "sessions");
fs.mkdirSync(DIR, { recursive: true });
const FILE_A = "2024-03-05T10-00-00-000Z_speed-a.jsonl";
const FILE_B = "2024-03-05T10-00-00-000Z_speed-b.jsonl";
const PATH_A = path.join(DIR, FILE_A);
const PATH_B = path.join(DIR, FILE_B);
const KEY_A = `${AGENT}::desktop::::${FILE_A}`;
const KEY_B = `${AGENT}::desktop::::${FILE_B}`;

function fileContent(tag, userTs, assistantTs, output, reasoning, model, provider) {
  return [
    J({ type: "message", id: `${tag}-u1`, parentId: null, timestamp: T(userTs), message: { role: "user", content: "问" } }),
    J({
      type: "message", id: `${tag}-a1`, parentId: `${tag}-u1`, timestamp: T(assistantTs),
      message: {
        role: "assistant", model, provider, content: "答",
        usage: { input: 10, output, reasoning, cacheRead: 0, cacheWrite: 0, totalTokens: 10 + output },
      },
    }),
  ].join("\n") + "\n";
}

test("速度汇总：首轮全表口径一致；追加只增量更新不扫全表；删除/全量后重算一次；启动读持久状态", SKIP, async () => {
  // A: gap 3000-1000=2000ms；B: gap 5000-2000=3000ms
  fs.writeFileSync(PATH_A, fileContent("a", 1000, 3000, 100, 20, "mA", "pA"));
  fs.writeFileSync(PATH_B, fileContent("b", 2000, 5000, 200, 10, "mB", "pB"));
  futureMtime(PATH_A, 1);
  futureMtime(PATH_B, 2);
  const dataDir = tempDir();
  const first = await boot(dataDir);
  const store = first.shared.usageStore;
  try {
    assert.deepEqual(first.shared.data._speedStats, expectedSpeedStats(first.shared.usageFile), "初始全量后与原 SQL 口径一致");
    const st0 = store.getSpeedStatsState();
    assert.equal(st0.dirty, false);
    assert.equal(st0.sumOut, 300);
    assert.equal(st0.sumDur, 5000);

    const spy = instrumentFullSql(store);

    // 追加 A：a2 距上一条 a1 (T3000) 7000ms -> duration 7000；output 300/reasoning 30
    fs.appendFileSync(PATH_A, J({
      type: "message", id: "a-a2", parentId: "a-a1", timestamp: T(10000),
      message: { role: "assistant", model: "mC", provider: "pC", content: "追加答", usage: { input: 20, output: 300, reasoning: 30, totalTokens: 320 } },
    }) + "\n");
    futureMtime(PATH_A, 3);
    await first.shared.scan(false);
    assert.equal(spy.count(), 0, "正常追加扫描不能调用全表 calls SQL");
    assert.deepEqual(first.shared.data._speedStats, expectedSpeedStats(first.shared.usageFile));
    assert.equal(first.shared.data._speedStats.last.model, "mC");
    assert.equal(first.shared.data._speedStats.last.out, 300);
    assert.equal(first.shared.data._speedStats.last.durMs, 7000);
    const st1 = store.getSpeedStatsState();
    assert.equal(st1.dirty, false);
    assert.equal(st1.sumOut, 600);
    assert.equal(st1.sumDur, 12000);

    // 删除 A（sweep）：标 dirty，下一次刷新全表重算一次；只剩 B
    fs.rmSync(PATH_A);
    const beforeDeleteSql = spy.count();
    await first.shared.scan(false);
    assert.ok(spy.count() >= beforeDeleteSql + 2, "删除后应全表重算一次（last + agg 两条 SQL）");
    assert.deepEqual(first.shared.data._speedStats, expectedSpeedStats(first.shared.usageFile));
    assert.equal(first.shared.data._speedStats.last.model, "mB");
    assert.equal(store.getSpeedStatsState().dirty, false);

    // 追加 B：只增量
    const beforeAppendSql = spy.count();
    fs.appendFileSync(PATH_B, J({
      type: "message", id: "b-a2", parentId: "b-a1", timestamp: T(12000),
      message: { role: "assistant", model: "mD", provider: "pD", content: "B追加", usage: { input: 30, output: 400, reasoning: 40, totalTokens: 430 } },
    }) + "\n");
    futureMtime(PATH_B, 4);
    await first.shared.scan(false);
    assert.equal(spy.count(), beforeAppendSql, "追加 B 也不触发全表 SQL");
    assert.deepEqual(first.shared.data._speedStats, expectedSpeedStats(first.shared.usageFile));
    assert.equal(first.shared.data._speedStats.last.model, "mD");

    // 强制全量：多个文件也只重算一次（2 条 SQL）
    const beforeForceSql = spy.count();
    await first.shared.scan(true);
    assert.equal(spy.count() - beforeForceSql, 2, "全量重建只重算一次速度汇总");
    assert.deepEqual(first.shared.data._speedStats, expectedSpeedStats(first.shared.usageFile));

    // 持久状态：写一个哨兵 clean 状态，重开引擎应直接读取而不重算
    const sentinel = {
      version: 1, dirty: false,
      last: { at: T(5000), model: "sentinel", provider: "sp", out: 1234, reasoning: 34, durMs: 2000 },
      sumOut: 2468, sumDur: 4000,
    };
    store.setSpeedStatsState(sentinel);
    const expectSentinel = {
      last: { ts: Date.parse(T(5000)), model: "sentinel", provider: "sp", tps: 617, textTps: 600, out: 1234, durMs: 2000 },
      avgTps: 617,
    };
    spy.restore();
    first.dispose();
    const second = await boot(dataDir);
    try {
      assert.deepEqual(second.shared.data._speedStats, expectSentinel, "启动时有 clean meta 就不重算");
      assert.deepEqual(second.shared.usageStore.getSpeedStatsState(), sentinel, "启动不覆盖 clean meta");
    } finally {
      second.dispose();
    }
  } finally {
    try { first.dispose(); } catch {}
  }
});

test("速度汇总增量：filter failed/has_usage/duration 边界与 latest 口径", SKIP, () => {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  const store = openUsageStore({ DatabaseSync: Driver, file, log });
  const key = "speedunit::desktop::::unit.jsonl";
  try {
    store.replaceSession({
      key,
      file: { agent: "speedunit", type: "desktop", filePath: "/x/unit.jsonl", fileName: "unit.jsonl", mtime: 1, size: 1 },
      turns: [], calls: [],
    });
    // 模拟“当前库为空、速度状态已 clean”的基线（replaceSession 必须把状态标 dirty，这里显式重置）。
    store.setSpeedStatsState({ version: 1, dirty: false, last: null, sumOut: 0, sumDur: 0 });
    const mkCall = (callNo, atMs, opts) => ({
      callNo, entryId: `u-c${callNo}`, turnNo: 0, at: T(atMs), day: "2024-03-05", hour: 10,
      agent: "speedunit", type: "desktop", provider: "p", model: "m",
      failed: false, hasUsage: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      total: 10, gapMs: null, durationMs: 1000, ...opts,
    });
    store.appendSession({
      key,
      file: { agent: "speedunit", type: "desktop", filePath: "/x/unit.jsonl", fileName: "unit.jsonl", mtime: 2, size: 2 },
      turns: [],
      calls: [
        mkCall(1, 1000, { durationMs: 99, output: 1000 }),                 // <100 排除
        mkCall(2, 2000, { durationMs: 100, output: 200, reasoning: 20 }), // 下界含
        mkCall(3, 3000, { durationMs: 599999, output: 300, reasoning: 30 }), // 上界含
        mkCall(4, 4000, { durationMs: 600000, output: 400 }),              // >599999 排除
        mkCall(5, 5000, { failed: true, durationMs: 1000, output: 500 }),  // failed 排除
        mkCall(6, 6000, { hasUsage: 0, durationMs: 1000, output: 600 }),   // has_usage=0 排除
        mkCall(7, 7000, { durationMs: null, output: 700 }),                // 无 duration 排除
        mkCall(8, 8000, { durationMs: 1000, output: 50, reasoning: 5 }),   // 最新合格
      ],
    });
    const state = store.getSpeedStatsState();
    assert.equal(state.dirty, false);
    assert.equal(state.sumOut, 200 + 300 + 50);
    assert.equal(state.sumDur, 100 + 599999 + 1000);
    assert.equal(state.last.at, T(8000));
    assert.equal(state.last.out, 50);
    assert.equal(state.last.durationMs, undefined);
    assert.equal(state.last.durMs, 1000);
    assert.equal(state.last.reasoning, 5);

    // 同一 at 的并列：全表 SQL 会取先插入的那行；增量不能把 last 换掉
    store.appendSession({
      key,
      file: { agent: "speedunit", type: "desktop", filePath: "/x/unit.jsonl", fileName: "unit.jsonl", mtime: 4, size: 4 },
      turns: [],
      calls: [mkCall(10, 8000, { durationMs: 1000, output: 999, reasoning: 9 })],
    });
    const tie = store.getSpeedStatsState();
    assert.equal(tie.last.out, 50, "同 at 不替换先出现的 latest");
    assert.equal(tie.sumOut, state.sumOut + 999, "总和仍累加");
    assert.equal(tie.sumDur, state.sumDur + 1000);
    store.appendSession({
      key,
      file: { agent: "speedunit", type: "desktop", filePath: "/x/unit.jsonl", fileName: "unit.jsonl", mtime: 5, size: 5 },
      turns: [],
      calls: [mkCall(11, 9000, { failed: true, durationMs: 1000, output: 9999 })],
    });
    assert.deepEqual(store.getSpeedStatsState(), tie);
  } finally {
    store.close();
  }
});
