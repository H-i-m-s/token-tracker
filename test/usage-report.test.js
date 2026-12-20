import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildUsageReport,
  buildUsageDetails,
  readTurnCallsFromStore,
  toList,
  resolveDateRange,
  encodeRows,
  ROW_COLS,
  DETAIL_PAGE_DEFAULT,
  DETAIL_PAGE_MAX,
} from "../runtime/engine/services/usage-report.js";
import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { summarizeTurns } from "../runtime/engine/services/visual-analytics.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

function tempDir(prefix = "tt-ureport-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  return { store: openUsageStore({ DatabaseSync, file, log }), dir, file };
}

const TODAY_STR = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
const KEY_A = "hanako::desktop::::a.jsonl";
const KEY_B = "hanako::sub::direct::b.jsonl";
const KEY_C = "paper-writer::desktop::::c.jsonl";
const AGENT_NAMES = { hanako: "小花" };

// ─────────────────────────────────────────────────────────────────────────────
// 一份合成语料（2024-03-05 / 03-06，本地时间字符串，不随宿主时区漂）：
//   A：有 calls 的会话（desktop，hanako，mA）；含一个 turn_no=0 的调用、一次失败尝试、一次 has_usage=0 的调用。
//      它的用量/次数/小时全部来自 calls（turns 行只用于明细、流量、turnSize）
//   B：legacy 会话（sub，hanako，mB，无 calls 行 → 走事实层的 legacy 兜底：turns 行补，assistantCount 用 turns.calls，hour 用 turns.at）
//   C：legacy 会话（desktop，paper-writer，mC）
//   账本：L1/L2（memory/utility，mA）、L3（kind=session，不参与统计）、L4（memory，mC）、L5（memory，mB）
// ─────────────────────────────────────────────────────────────────────────────

const PRICE_TABLE = {
  "provA/mA": { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 4 },
  "mB": { input: 10, output: 20, cacheRead: 1, cacheWrite: 0 },
  "mC": { input: 3, output: 3, cacheRead: 3, cacheWrite: 3 },
};

function seedMainStore() {
  const { store, dir, file } = newStore();
  const sessionFile = path.join(dir, "a.jsonl");
  fs.writeFileSync(sessionFile, "{}\n");

  store.replaceSession({
    key: KEY_A,
    file: {
      agent: "hanako", type: "desktop", channel: null, filePath: sessionFile, fileName: "a.jsonl",
      mtime: 100, size: 1234, firstAt: "2024-03-05T09:30:00", lastAt: "2024-03-05T14:30:00",
      title: "a", messageCount: 4, assistantCount: 3, skippedLines: 0,
    },
    turns: [
      {
        seq: 1, at: "2024-03-05T09:30:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA",
        total: 1000, input: 800, output: 200, cacheRead: 600, cacheWrite: 50, reasoning: 10,
        calls: 2, failedCalls: 1, upText: 100, upImage: 10, downText: 50, downMedia: 5, elapsedMs: 1500,
      },
      {
        seq: 2, at: "2024-03-05T14:30:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA",
        total: 500, input: 400, output: 100, cacheRead: 300, cacheWrite: 0, reasoning: 0,
        calls: 1, failedCalls: 0, upText: 20, upImage: 0, downText: 10, downMedia: 0, elapsedMs: 800,
      },
    ],
    calls: [
      { turnNo: 0, callNo: 1, entryId: "e0", at: "2024-03-05T09:00:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 50, output: 20, cacheRead: 10, cacheWrite: 5, reasoning: 2, total: 80, upText: 30, upImage: 1, downText: 15 },
      { turnNo: 1, callNo: 2, entryId: "e1", at: "2024-03-05T09:30:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 80, cacheRead: 420, cacheWrite: 50, reasoning: 10, total: 600, upText: 60, upImage: 5, downText: 30, gapMs: 100, durationMs: 900, cost: 0.01 },
      { turnNo: 1, callNo: 3, entryId: "e2", at: "2024-03-05T09:40:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 20, cacheRead: 180, cacheWrite: 0, reasoning: 0, total: 300, upText: 40, upImage: 5, downText: 20, gapMs: 200, durationMs: 500, cost: 0.005 },
      { turnNo: 1, callNo: 4, entryId: "e-fail", at: "2024-03-05T09:41:00", agent: "hanako", type: "desktop", provider: "", model: "", failed: 1, hasUsage: 1, input: 50, output: 0, total: 50 },
      { turnNo: 2, callNo: 5, entryId: "e3", at: "2024-03-05T14:30:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 100, cacheRead: 300, cacheWrite: 0, reasoning: 0, total: 500, upText: 10, downText: 5, durationMs: 800 },
      { turnNo: 2, callNo: 6, entryId: "e4", at: "2024-03-05T14:50:00", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ],
  });

  store.replaceSession({
    key: KEY_B,
    file: { agent: "hanako", type: "sub", filePath: "/nonexistent/b.jsonl", fileName: "b.jsonl", mtime: 200, size: 2048, origin: "legacy" },
    turns: [
      { seq: 1, at: "2024-03-05T10:15:00", agent: "hanako", type: "sub", provider: "provB", model: "mB", total: 2000, input: 1500, output: 500, cacheRead: 1200, cacheWrite: 0, calls: 3, failedCalls: 0, upText: 200, upImage: 0, downText: 100, downMedia: 0, origin: "legacy" },
    ],
    calls: [],
  });

  store.replaceSession({
    key: KEY_C,
    file: { agent: "paper-writer", type: "desktop", filePath: "/nonexistent/c.jsonl", fileName: "c.jsonl", mtime: 300, size: 512, origin: "legacy" },
    turns: [
      { seq: 1, at: "2024-03-06T11:00:00", agent: "paper-writer", type: "desktop", provider: "provA", model: "mC", total: 400, input: 300, output: 100, cacheRead: 200, cacheWrite: 0, calls: 1, failedCalls: 0, origin: "legacy" },
    ],
    calls: [],
  });

  store.insertLedgerEntries([
    { rid: "L1", at: "2024-03-05T10:05:00", endedAt: "2024-03-05T10:05:02", day: "2024-03-05", hour: 10, agent: "hanako", model: "mA", provider: "provA", kind: "memory", subsystem: "memory", surface: "system", input: 100, output: 40, cacheRead: 0, cacheWrite: 0, total: 140, durationMs: 2000 },
    { rid: "L2", at: "2024-03-05T23:30:00", day: "2024-03-05", hour: 23, agent: "hanako", model: "mA", provider: "provA", kind: "utility", input: 60, output: 10, cacheRead: 40, cacheWrite: 0, total: 110, durationMs: 500 },
    { rid: "L3", at: "2024-03-05T12:00:00", day: "2024-03-05", hour: 12, agent: "hanako", model: "mA", provider: "provA", kind: "session", input: 0, output: 0, total: 99999 },
    { rid: "L4", at: "2024-03-06T08:00:00", day: "2024-03-06", hour: 8, agent: "paper-writer", model: "mC", provider: "provA", kind: "memory", input: 50, output: 10, cacheRead: 0, total: 60 },
    { rid: "L5", at: "2024-03-05T11:00:00", day: "2024-03-05", hour: 11, agent: "hanako", model: "mB", provider: "provB", kind: "memory", input: 30, output: 20, cacheRead: 0, total: 50 },
  ]);

  return { store, dir, file, sessionFile };
}

function report(store, extra = {}) {
  return buildUsageReport({
    store, dataDir: "", agentNames: AGENT_NAMES, range: "all", filters: {}, fxRate: 1, priceTable: PRICE_TABLE,
    ...extra,
  });
}

// ───────────────────────────── 参数函数 ─────────────────────────────

test("toList：数组 / 逗号串 / URI 编码 / 空值归一", () => {
  assert.deepEqual(toList(""), []);
  assert.deepEqual(toList("   "), []);
  assert.deepEqual(toList(null), []);
  assert.deepEqual(toList(undefined), []);
  assert.deepEqual(toList(123), []);
  assert.deepEqual(toList("a,b"), ["a", "b"]);
  assert.deepEqual(toList(" a , b "), ["a", "b"]);
  assert.deepEqual(toList(["x", "y"]), ["x", "y"]);
  assert.deepEqual(toList("a%2Cb,c"), ["a,b", "c"]);
  assert.deepEqual(toList("a,,b"), ["a", "b"]);
});

test("resolveDateRange：与旧实现一致（all / today / last7 / from+to / 只有 to 不生效）", () => {
  assert.deepEqual(resolveDateRange("all", {}), { dateFilter: null, from: "", to: "" });

  const today = resolveDateRange("today", {});
  assert.equal(today.from, TODAY_STR);
  assert.equal(today.to, TODAY_STR);
  assert.equal(today.dateFilter(TODAY_STR), true);
  assert.equal(today.dateFilter("2000-01-01"), false);

  const l7 = resolveDateRange("last7", {});
  const start = new Date(TODAY_STR + "T00:00:00+08:00");
  start.setUTCDate(start.getUTCDate() - 7 + 1);
  const expectFrom = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(start);
  assert.equal(l7.from, expectFrom);
  assert.equal(l7.to, TODAY_STR);

  const custom = resolveDateRange("all", { from: "2024-01-02", to: "2024-01-05" });
  assert.equal(custom.from, "2024-01-02");
  assert.equal(custom.to, "2024-01-05");
  assert.equal(custom.dateFilter("2024-01-03"), true);
  assert.equal(custom.dateFilter("2024-01-06"), false);

  // 旧实现的小怪癖：没有 from 时 to 不生效
  assert.deepEqual(resolveDateRange("all", { to: "2024-01-05" }), { dateFilter: null, from: "", to: "" });
});

// ───────────────────────────── 看板主路径 ─────────────────────────────

test("buildUsageReport：返回形状与旧 build() 一致，summary / agents / models / providers / daily 数值对得上", SKIP, () => {
  const { store } = seedMainStore();
  const rep = report(store);

  assert.deepEqual(Object.keys(rep).sort(), [
    "agentNames", "agents", "analytics", "daily", "details", "hourly", "modelOptions", "models", "providers", "summary",
    "trafficBreakdown",
  ]);
  assert.deepEqual(rep.agentNames, AGENT_NAMES);
  assert.equal(rep.hourly, null, "range=all 不产出 hourly（旧 build 同）");

  // summary：calls（A 的 4 次有效调用 = 1480 token）+ legacy turns 兜底（B 2000 + C 400）+ 账本 360；L3 不计
  assert.equal(rep.summary.totalInput, 950, "未命中输入 = calls.input + legacy MAX(turns.input-cacheRead,0) + ledger 调整后 input");
  assert.equal(rep.summary.totalOutput, 900);
  assert.equal(rep.summary.totalTokens, 4240);
  assert.equal(rep.summary.totalCacheRead, 2350);
  assert.equal(rep.summary.totalAssistant, 12, "A 的 4 次有效调用 + B 3(legacy turns.calls) + C 1 + ledger 4");
  assert.equal(rep.summary.totalDesktop, 1880);
  assert.equal(rep.summary.totalChannel, 0);
  assert.equal(rep.summary.totalBridge, 0);
  assert.equal(rep.summary.totalBackground, 0);
  assert.equal(rep.summary.totalSub, 2000);
  assert.equal(rep.summary.totalLedger, 360);
  assert.equal(rep.summary.cacheHitRate, 71.2);
  assert.equal(rep.summary.fxRate, 1);
  assert.equal(rep.summary.excludedTokens, 340, "summary.totalTokens - details.sumTokens = 4240 - 3900");
  assert.equal(rep.summary.excludedLedgerTokens, 360);
  assert.ok(Math.abs(rep.summary.estimatedCost - 0.017985) < 1e-12, "estimatedCost 实际 " + rep.summary.estimatedCost);
  assert.deepEqual(
    { ...rep.summary.traffic, today: undefined },
    { upText: 320, upImage: 10, downText: 160, downMedia: 5, upload: 330, download: 165, total: 495, today: undefined },
  );
  // today 不在数据里 → 全 0（若恰好在今天跑，则等于当天 daily 的流量）
  const todayRow = rep.daily.find((d) => d.date === TODAY_STR);
  assert.deepEqual(rep.summary.traffic.today, todayRow ? todayRow.traffic : { upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0, total: 0 });

  assert.deepEqual(rep.agents, [
    {
      id: "hanako", input: 800, output: 790, totalTokens: 3780, cacheRead: 2150, assistantCount: 10,
      desktopTotal: 1480, channelTotal: 0, bridgeTotal: 0, backgroundTotal: 0, subTotal: 2000, ledgerTotal: 300,
      models: {
        mA: { input: 470, output: 270, cacheRead: 950, cacheWrite: 55, totalTokens: 1730 },
        mB: { input: 330, output: 520, cacheRead: 1200, cacheWrite: 0, totalTokens: 2050 },
      },
    },
    {
      id: "paper-writer", input: 150, output: 110, totalTokens: 460, cacheRead: 200, assistantCount: 2,
      desktopTotal: 400, channelTotal: 0, bridgeTotal: 0, backgroundTotal: 0, subTotal: 0, ledgerTotal: 60,
      models: { mC: { input: 150, output: 110, cacheRead: 200, cacheWrite: 0, totalTokens: 460 } },
    },
  ]);

  assert.deepEqual(rep.models, [
    { id: "mB", input: 330, output: 520, cacheRead: 1200, cacheWrite: 0, assistantCount: 4, totalTokens: 2050 },
    { id: "mA", input: 470, output: 270, cacheRead: 950, cacheWrite: 55, assistantCount: 6, totalTokens: 1730 },
    { id: "mC", input: 150, output: 110, cacheRead: 200, cacheWrite: 0, assistantCount: 2, totalTokens: 460 },
  ]);
  assert.deepEqual(rep.modelOptions, [{ id: "mB" }, { id: "mA" }, { id: "mC" }]);
  assert.deepEqual(rep.providers, [
    { provider: "provB", model: "mB", totalTokens: 2050, count: 4 },
    { provider: "provA", model: "mA", totalTokens: 1730, count: 6 },
    { provider: "provA", model: "mC", totalTokens: 460, count: 2 },
  ]);

  assert.deepEqual(rep.daily, [
    {
      date: "2024-03-05", totalTokens: 3780, desktop: 1480, channel: 0, bridge: 0, background: 0, sub: 2000, ledger: 300,
      cacheRead: 2150, assistantCount: 10,
      traffic: { upText: 320, upImage: 10, downText: 160, downMedia: 5, upload: 330, download: 165, total: 495 },
    },
    {
      date: "2024-03-06", totalTokens: 460, desktop: 400, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 60,
      cacheRead: 200, assistantCount: 2,
      traffic: { upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0, total: 0 },
    },
  ]);

  // 明细（默认第 1 页 50 条，time desc）
  assert.deepEqual(rep.details, {
    total: 4, sumTokens: 3900, page: 1, pageSize: 50, totalPages: 1, sortKey: "time", order: "desc", minTokens: 0,
    rows: [
      ["2024-03-06T11:00:00", "paper-writer", "paper-writer", "provA", "mC", 400, 300, 100, 200, 1, KEY_C, 1],
      ["2024-03-05T14:30:00", "hanako", "小花", "provA", "mA", 500, 400, 100, 300, 1, KEY_A, 2],
      ["2024-03-05T10:15:00", "hanako", "小花", "provB", "mB", 2000, 1500, 500, 1200, 3, KEY_B, 1],
      ["2024-03-05T09:30:00", "hanako", "小花", "provA", "mA", 1000, 800, 200, 600, 2, KEY_A, 1],
    ],
    rowCols: ROW_COLS,
  });
  store.close();
});

test("buildUsageReport analytics：日表/热图/agents/modelHours/turnSize/sessionCount（含 canSplit）", SKIP, () => {
  const { store } = seedMainStore();
  const rep = report(store);
  const an = rep.analytics;

  assert.equal(an.granularity, "hour");
  assert.equal(an.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(an.canSplit, true);
  assert.equal(an.sessionCount, 6, "3 个会话 + 3 个 (agent,kind,day) 账本组");

  assert.deepEqual(an.daily, [
    { date: "2024-03-05", totalTokens: 3780, models: { mA: 1730, mB: 2050 }, kinds: { desktop: 1480, sub: 2000, ledger: 300 }, agents: { hanako: 3780 }, calls: 10 },
    { date: "2024-03-06", totalTokens: 460, models: { mC: 460 }, kinds: { desktop: 400, ledger: 60 }, agents: { "paper-writer": 460 }, calls: 2 },
  ]);
  assert.deepEqual(an.agents, [
    { id: "hanako", totalTokens: 3780, days: { "2024-03-05": 3780 } },
    { id: "paper-writer", totalTokens: 460, days: { "2024-03-06": 460 } },
  ]);

  assert.deepEqual(an.heatmap, [
    { date: "2024-03-05", hour: 9, totalTokens: 980, models: { mA: 980 }, kinds: { desktop: 980 }, agents: { hanako: 980 }, calls: 3 },
    { date: "2024-03-05", hour: 10, totalTokens: 2140, models: { mB: 2000, mA: 140 }, kinds: { sub: 2000, ledger: 140 }, agents: { hanako: 2140 }, calls: 4 },
    { date: "2024-03-05", hour: 11, totalTokens: 50, models: { mB: 50 }, kinds: { ledger: 50 }, agents: { hanako: 50 }, calls: 1 },
    { date: "2024-03-05", hour: 14, totalTokens: 500, models: { mA: 500 }, kinds: { desktop: 500 }, agents: { hanako: 500 }, calls: 1 },
    { date: "2024-03-05", hour: 23, totalTokens: 110, models: { mA: 110 }, kinds: { ledger: 110 }, agents: { hanako: 110 }, calls: 1 },
    { date: "2024-03-06", hour: 8, totalTokens: 60, models: { mC: 60 }, kinds: { ledger: 60 }, agents: { "paper-writer": 60 }, calls: 1 },
    { date: "2024-03-06", hour: 11, totalTokens: 400, models: { mC: 400 }, kinds: { desktop: 400 }, agents: { "paper-writer": 400 }, calls: 1 },
  ]);
  assert.equal(an.hourlyTotal, 4240, "calls + legacy turns(at 小时) + ledger");
  assert.equal(an.dailyTotal, 4240, "事实集里所有小时都有效时 hourlyTotal == dailyTotal == summary.totalTokens");

  const expectHours = (pairs) => {
    const hours = Array(24).fill(0);
    for (const [h, v] of pairs) hours[h] = v;
    return hours;
  };
  assert.deepEqual(an.modelHours, [
    { id: "mB", totalTokens: 2050, hours: expectHours([[10, 2000], [11, 50]]) },
    { id: "mA", totalTokens: 1730, hours: expectHours([[9, 980], [10, 140], [14, 500], [23, 110]]) },
    { id: "mC", totalTokens: 460, hours: expectHours([[8, 60], [11, 400]]) },
  ]);

  // turnSize 走 summarizeTurns：同筛选的全部 turns（不吃 minTokens）
  const pairs = [
    { model: "mA", totalTokens: 1000 }, { model: "mA", totalTokens: 500 },
    { model: "mB", totalTokens: 2000 }, { model: "mC", totalTokens: 400 },
  ];
  assert.equal(an.turnSize.turnCount, 4);
  assert.deepEqual(an.turnSize.overall, summarizeTurns(pairs).overall);
  assert.equal(an.turnSize.overall.count, 4);
  assert.equal(an.turnSize.overall.totalTokens, 3900);
  assert.equal(an.turnSize.overall.p50, 750);
  assert.ok(Math.abs(an.turnSize.overall.p90 - 1700) < 1e-9, "p90 值 " + an.turnSize.overall.p90);
  const byId = Object.fromEntries(an.turnSize.models.map((m) => [m.id, m]));
  assert.equal(byId.mA.count, 2);
  assert.equal(byId.mA.p50, 750);
  assert.equal(byId.mA.p90, 950);
  assert.equal(byId.mB.count, 1);
  store.close();
});

test("事实层 calls 优先：逐日/逐时按每次调用自己的 day/hour 落桶（跨午夜不再整轮归起始日/起始小时）；有 calls 的会话不再用 turns 兜底", SKIP, () => {
  const { store } = newStore();
  store.replaceSession({
    key: "d",
    file: { agent: "hanako", type: "desktop", filePath: "/x/d.jsonl", fileName: "d.jsonl", mtime: 1, size: 1, origin: "legacy" },
    turns: [
      { seq: 1, at: "2024-03-05T23:50:00", day: "2024-03-05", agent: "hanako", type: "desktop", provider: "p", model: "m", total: 999, input: 900, output: 99, cacheRead: 0, cacheWrite: 0, calls: 9, origin: "legacy" },
    ],
    calls: [
      { turnNo: 1, callNo: 1, entryId: "d1", at: "2024-03-05T23:50:00", day: "2024-03-05", hour: 23, agent: "hanako", type: "desktop", provider: "p", model: "m", failed: 0, hasUsage: 1, input: 10, output: 10, total: 20 },
      { turnNo: 1, callNo: 2, entryId: "d2", at: "2024-03-06T00:10:00", day: "2024-03-06", hour: 0, agent: "hanako", type: "desktop", provider: "p", model: "m", failed: 0, hasUsage: 1, input: 30, output: 20, cacheRead: 5, total: 50 },
    ],
  });
  const rep = report(store, { priceTable: {} });

  // 会话 origin=legacy 但 calls 表有行 → 判定只用 NOT EXISTS（有行就不兜底）：turns 的 999 / 9 次不进事实
  assert.equal(rep.summary.totalTokens, 70);
  assert.equal(rep.summary.totalAssistant, 2, "calls 2 次，不用 turns.calls=9");
  assert.equal(rep.summary.totalInput, 40);
  assert.equal(rep.summary.totalOutput, 30);
  assert.equal(rep.summary.totalCacheRead, 5);

  // 逐日按每次调用的 day：03-05 只 20，03-06 50（不再整轮 70 落到 03-05）
  assert.deepEqual(rep.daily.map((d) => [d.date, d.totalTokens, d.assistantCount]), [["2024-03-05", 20, 1], ["2024-03-06", 50, 1]]);

  // analytics 日表 / 热图也按每次调用的 day/hour
  assert.deepEqual(rep.analytics.daily.map((d) => [d.date, d.totalTokens, d.calls]), [["2024-03-05", 20, 1], ["2024-03-06", 50, 1]]);
  assert.deepEqual(rep.analytics.heatmap.map((c) => [c.date, c.hour, c.totalTokens, c.calls]), [["2024-03-05", 23, 20, 1], ["2024-03-06", 0, 50, 1]]);
  assert.equal(rep.analytics.hourlyTotal, 70);
  assert.equal(rep.analytics.dailyTotal, 70);

  // 单日 hourly：03-06 的 0 点桶有 50，23 点桶没有
  const h = report(store, { priceTable: {}, filters: { from: "2024-03-06", to: "2024-03-06" } });
  assert.equal(h.summary.totalTokens, 50);
  assert.equal(h.hourly.find((x) => x.hour === "00").totalTokens, 50);
  assert.equal(h.hourly.find((x) => x.hour === "00").assistantCount, 1);
  assert.equal(h.hourly.find((x) => x.hour === "23").totalTokens, 0);

  // 明细仍走 turns（这一轮 999 token 照常列）
  assert.equal(rep.details.total, 1);
  assert.equal(rep.details.sumTokens, 999);
  store.close();
});

test("buildUsageReport 筛选：agent / model / provider / type（账本仅 type 含 ledger 时纳入）/ 逗号串", SKIP, () => {
  const { store } = seedMainStore();

  // agent
  const byAgent = report(store, { filters: { agent: ["hanako"] } });
  assert.equal(byAgent.summary.totalTokens, 3780);
  assert.equal(byAgent.summary.totalInput, 800);
  assert.equal(byAgent.summary.totalAssistant, 10);
  assert.equal(byAgent.agents.length, 1);
  assert.equal(byAgent.agents[0].id, "hanako");
  assert.deepEqual(byAgent.daily.map((d) => d.date), ["2024-03-05"]);
  assert.equal(byAgent.details.total, 3, "A 两轮 + B 一轮");
  assert.deepEqual(byAgent.analytics.daily.map((d) => d.date), ["2024-03-05"]);

  // model：canSplit=false（明细 types 仍含 ledger 归属，但 kinds/agents 退成空对象）
  const byModel = report(store, { filters: { model: ["mB"] } });
  assert.equal(byModel.summary.totalTokens, 2050);
  assert.equal(byModel.summary.totalInput, 330);
  assert.equal(byModel.summary.totalOutput, 520);
  assert.equal(byModel.summary.totalCacheRead, 1200);
  assert.equal(byModel.summary.totalAssistant, 4);
  assert.equal(byModel.summary.totalSub, 2000);
  assert.equal(byModel.summary.totalLedger, 50);
  assert.equal(byModel.summary.excludedTokens, 50);
  assert.equal(byModel.details.total, 1);
  assert.equal(byModel.details.sumTokens, 2000);
  assert.deepEqual(byModel.models.map((m) => m.id), ["mB"]);
  assert.equal(byModel.analytics.canSplit, false);
  assert.deepEqual(byModel.analytics.daily, [
    { date: "2024-03-05", totalTokens: 2050, models: { mB: 2050 }, kinds: {}, agents: {}, calls: 4 },
  ]);
  assert.deepEqual(byModel.analytics.heatmap, [
    { date: "2024-03-05", hour: 10, totalTokens: 2000, models: { mB: 2000 }, kinds: {}, agents: {}, calls: 3 },
    { date: "2024-03-05", hour: 11, totalTokens: 50, models: { mB: 50 }, kinds: {}, agents: {}, calls: 1 },
  ]);
  assert.equal(byModel.analytics.sessionCount, 2, "1 个会话 + 1 个账本组");
  assert.deepEqual(byModel.modelOptions, [{ id: "mB" }, { id: "mA" }, { id: "mC" }], "modelOptions 不吃模型筛选");
  assert.equal(byModel.providers.length, 3, "providers 不吃任何筛选");

  // provider
  const byProvider = report(store, { filters: { provider: ["provA"] } });
  assert.equal(byProvider.summary.totalTokens, 2190);
  assert.equal(byProvider.summary.totalInput, 620);
  assert.equal(byProvider.summary.totalOutput, 380);
  assert.equal(byProvider.summary.totalCacheRead, 1150);
  assert.equal(byProvider.summary.totalAssistant, 8);
  assert.equal(byProvider.summary.totalDesktop, 1880);
  assert.equal(byProvider.summary.totalSub, 0);
  assert.equal(byProvider.summary.totalLedger, 310);
  assert.equal(byProvider.details.total, 3);
  assert.deepEqual(byProvider.models.map((m) => m.id), ["mA", "mC"]);
  assert.equal(byProvider.analytics.canSplit, false);
  assert.equal(byProvider.analytics.sessionCount, 5, "A/C 两个会话 + 3 个账本组（provA 的 L1/L2/L4）");

  // type=desktop：账本被排除
  const byType = report(store, { filters: { type: ["desktop"] } });
  assert.equal(byType.summary.totalTokens, 1880);
  assert.equal(byType.summary.totalLedger, 0, "type 不含 ledger 时排除账本");
  assert.equal(byType.summary.totalAssistant, 5);
  assert.equal(byType.summary.excludedTokens, 0);
  assert.equal(byType.details.total, 3);
  assert.equal(byType.analytics.sessionCount, 2);
  assert.deepEqual(byType.analytics.heatmap.map((c) => `${c.date}/${c.hour}`), ["2024-03-05/9", "2024-03-05/14", "2024-03-06/11"]);
  assert.equal(byType.analytics.hourlyTotal, 1880);

  // type 含 ledger（逗号串形式）：两侧都纳入
  const withLedger = report(store, { filters: { type: "desktop,ledger" } });
  assert.equal(withLedger.summary.totalTokens, 2240);
  assert.equal(withLedger.summary.totalLedger, 360);
  assert.equal(withLedger.summary.totalDesktop, 1880);
  assert.equal(withLedger.summary.totalAssistant, 9);
  assert.equal(withLedger.details.total, 3, "明细只来自 turns");
  assert.equal(withLedger.summary.excludedTokens, 340);

  // agent 逗号串（含空格）等价于两值数组
  const both = report(store, { filters: { agent: "hanako, paper-writer" } });
  assert.equal(both.summary.totalTokens, 4240);
  assert.equal(both.agents.length, 2);
  store.close();
});

test("buildUsageReport hourly：单日（from===to）产出 24 小时桶，calls 优先、legacy 退回 turns.at、ledger 用 hour", SKIP, () => {
  const { store } = seedMainStore();
  const rep = report(store, { filters: { from: "2024-03-05", to: "2024-03-05" } });

  assert.equal(rep.summary.totalTokens, 3780);
  assert.ok(Array.isArray(rep.hourly));
  assert.equal(rep.hourly.length, 24);
  assert.deepEqual(rep.hourly.map((h) => h.hour), Array.from({ length: 24 }, (_, h) => String(h).padStart(2, "0")));

  const at = (hh) => rep.hourly.find((h) => h.hour === hh);
  const est = rep.summary.estimatedCost; // 只含 03-05：provA/mA 0.001705 + provB/mB 0.0149
  assert.ok(Math.abs(est - 0.016605) < 1e-12, "estimatedCost 实际 " + est);
  const hTotal = 3780; // 03-05 的小时桶合计（calls 1480 + legacy B 2000 + ledger 300）= 当日 summary.totalTokens
  const cost = (tok) => +((tok / hTotal) * est).toFixed(4);

  assert.deepEqual(at("09"), {
    hour: "09", totalTokens: 980, desktop: 980, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0,
    cacheRead: 610, assistantCount: 3, models: { mA: { totalTokens: 980, cacheRead: 610 } }, cost: cost(980),
  });
  assert.deepEqual(at("10"), {
    hour: "10", totalTokens: 2140, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 2000, ledger: 140,
    cacheRead: 1200, assistantCount: 4, models: { mB: { totalTokens: 2000, cacheRead: 1200 }, mA: { totalTokens: 140, cacheRead: 0 } }, cost: cost(2140),
  });
  assert.deepEqual(at("11"), {
    hour: "11", totalTokens: 50, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 50,
    cacheRead: 0, assistantCount: 1, models: { mB: { totalTokens: 50, cacheRead: 0 } }, cost: cost(50),
  });
  assert.deepEqual(at("14"), {
    hour: "14", totalTokens: 500, desktop: 500, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0,
    cacheRead: 300, assistantCount: 1, models: { mA: { totalTokens: 500, cacheRead: 300 } }, cost: cost(500),
  });
  assert.deepEqual(at("23"), {
    hour: "23", totalTokens: 110, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 110,
    cacheRead: 40, assistantCount: 1, models: { mA: { totalTokens: 110, cacheRead: 40 } }, cost: cost(110),
  });
  // 失败尝试（call 4，hour 9）与 has_usage=0（call 6，hour 14）都不计入统计，但都出现在 callList（见 readTurnCalls 用例）
  assert.equal(at("09").totalTokens, 80 + 600 + 300, "call 4（failed）不计");
  assert.equal(at("14").totalTokens, 500, "call 6（has_usage=0）不计");

  // 有数据的小时之外：全 0、cost 0
  const h08 = at("08");
  assert.equal(h08.totalTokens, 0);
  assert.equal(h08.cost, 0);
  assert.deepEqual(h08.models, {});
  store.close();
});

test("buildUsageReport estimatedCost：分时价按小时（calls / ledger / legacy turns.at）结算，无小时数据退回日合计；dataDir 读用户价格表", SKIP, () => {
  const { store, dir } = newStore();
  const tier = [{ from: "09:00", to: "12:00", days: [1, 2, 3, 4, 5], input: 2, output: 2 }];
  const priceTable = {
    "p/m": { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, timeTiers: tier },
    "p/m2": { input: 1, output: 1, timeTiers: tier },
    "p/m3": { input: 1, output: 1, timeTiers: tier },
    "p/m4": { input: 1, output: 1, timeTiers: tier },
  };
  // 2024-03-05 是周二（weekday=2，命中时间段）
  store.replaceSession({
    key: "t1",
    file: { agent: "a", type: "desktop", filePath: "/x/t1.jsonl", fileName: "t1.jsonl", mtime: 1, size: 1 },
    turns: [
      { seq: 1, at: "2024-03-05T08:30:00", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "m", total: 600, input: 300, output: 300, cacheRead: 0, cacheWrite: 0, calls: 1 },
      { seq: 2, at: "2024-03-05T10:30:00", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "m", total: 1200, input: 600, output: 600, cacheRead: 0, cacheWrite: 0, calls: 1 },
    ],
    calls: [
      { turnNo: 1, callNo: 1, at: "2024-03-05T08:30:00", day: "2024-03-05", hour: 8, agent: "a", type: "desktop", provider: "p", model: "m", failed: 0, hasUsage: 1, input: 300, output: 300, total: 600 },
      { turnNo: 2, callNo: 2, at: "2024-03-05T10:30:00", day: "2024-03-05", hour: 10, agent: "a", type: "desktop", provider: "p", model: "m", failed: 0, hasUsage: 1, input: 600, output: 600, total: 1200 },
    ],
  });
  // legacy 会话：没有 calls 行 → 小时降级用 turns.at 的本地小时（10:30 → 忙时）
  store.replaceSession({
    key: "l1",
    file: { agent: "a", type: "desktop", filePath: "/x/l1.jsonl", fileName: "l1.jsonl", mtime: 1, size: 1, origin: "legacy" },
    turns: [
      { seq: 1, at: "2024-03-05T10:30:00", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "m2", total: 2000, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, calls: 1, origin: "legacy" },
    ],
    calls: [],
  });
  // at 无效、一个有效小时桶都没有的 legacy 行 → 退回日合计（基础四价）
  store.replaceSession({
    key: "l4",
    file: { agent: "a", type: "desktop", filePath: "/x/l4.jsonl", fileName: "l4.jsonl", mtime: 1, size: 1, origin: "legacy" },
    turns: [
      { seq: 1, at: "not-a-date", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "m4", total: 2000, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, calls: 1, origin: "legacy" },
    ],
    calls: [],
  });
  // 账本条目自带 hour → 也按时段价结算
  store.insertLedgerEntries([
    { rid: "LM", at: "2024-03-05T10:15:00", day: "2024-03-05", hour: 10, agent: "a", model: "m3", provider: "p", kind: "memory", input: 1000, output: 1000, cacheRead: 0, total: 2000 },
  ]);

  const rep = buildUsageReport({ store, dataDir: dir, agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable });
  // p/m：calls h8 基础价 (300+300)/1e6 = 0.0006；h10 忙时 (600+600)*2/1e6 = 0.0024（按日合计会误算成 0.0024）→ 合计 0.003
  // p/m2：无 calls → turns.at 小时 10 忙时 (1000+1000)*2/1e6 = 0.004
  // p/m3：账本 hour=10 → 忙时 (1000+1000)*2/1e6 = 0.004
  // p/m4：at 无效、无任何小时桶 → 日合计基础价 (1000+1000)/1e6 = 0.002
  assert.ok(Math.abs(rep.summary.estimatedCost - 0.013) < 1e-12, "estimatedCost 实际 " + rep.summary.estimatedCost);

  // dataDir 兜底：priceTable=null 时读 dataDir/price-table.json（用户表按项覆盖默认表）
  const { store: s2, dir: d2 } = newStore();
  s2.replaceSession({
    key: "u1",
    file: { agent: "a", type: "desktop", filePath: "/x/u.jsonl", fileName: "u.jsonl", mtime: 1, size: 1 },
    turns: [
      { seq: 1, at: "2024-03-05T10:00:00", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "mX", total: 2000, input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0, calls: 1 },
    ],
    calls: [],
  });
  fs.writeFileSync(path.join(d2, "price-table.json"), JSON.stringify({ "p/mX": { input: 3, output: 5 } }));
  const fromFile = buildUsageReport({ store: s2, dataDir: d2, agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable: null });
  assert.ok(Math.abs(fromFile.summary.estimatedCost - 0.008) < 1e-12, "用户价：1000*3/1e6 + 1000*5/1e6 = 0.008，实际 " + fromFile.summary.estimatedCost);
  const noDir = buildUsageReport({ store: s2, dataDir: "", agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable: null });
  assert.equal(noDir.summary.estimatedCost, 0, "默认表里没有 p/mX → 未定价记 0");
  s2.close();
  store.close();
});

test("buildUsageReport type 分桶：desktop/bridge/background/sub/ledger 原样，其余（channel 等）归 channel", SKIP, () => {
  const { store } = newStore();
  const types = ["desktop", "channel", "bridge", "background", "sub", "weird"];
  for (const t of types) {
    store.replaceSession({
      key: "k-" + t,
      file: { agent: "a", type: t, filePath: "/x/" + t, fileName: t, mtime: 1, size: 1 },
      turns: [{ seq: 1, at: "2024-03-05T09:00:00", day: "2024-03-05", agent: "a", type: t, provider: "p", model: "m", total: 10, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, calls: 1 }],
      calls: [],
    });
  }
  store.insertLedgerEntries([
    { rid: "lg1", at: "2024-03-05T09:05:00", day: "2024-03-05", hour: 9, agent: "a", model: "m", provider: "p", kind: "memory", input: 5, output: 0, total: 5 },
  ]);
  const rep = buildUsageReport({ store, dataDir: "", agentNames: {}, range: "all", filters: {}, fxRate: 1, priceTable: {} });
  assert.equal(rep.summary.totalDesktop, 10);
  assert.equal(rep.summary.totalChannel, 20, "channel + weird");
  assert.equal(rep.summary.totalBridge, 10);
  assert.equal(rep.summary.totalBackground, 10);
  assert.equal(rep.summary.totalSub, 10);
  assert.equal(rep.summary.totalLedger, 5);
  assert.equal(rep.summary.totalTokens, 65);
  assert.deepEqual(rep.analytics.daily[0].kinds, { desktop: 10, channel: 20, bridge: 10, background: 10, sub: 10, ledger: 5 });
  store.close();
});

// ───────────────────────────── 明细 ─────────────────────────────

test("buildUsageDetails：分页 / 排序（time|tokens|uncached|hit）/ minTokens / 非法值回退 / pageSize 上限 200", SKIP, () => {
  const { store } = seedMainStore();
  const params = (extra = {}) => ({ range: "all", ...extra });

  // 默认：time desc
  const d0 = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params() });
  assert.equal(d0.details.pageSize, DETAIL_PAGE_DEFAULT);
  assert.equal(d0.details.total, 4);
  assert.equal(d0.details.sumTokens, 3900);
  assert.equal(d0.details.totalPages, 1);
  assert.equal(d0.rows.length, 4);
  assert.deepEqual(d0.rows.map((r) => [r.model, r.seq]), [["mC", 1], ["mA", 2], ["mB", 1], ["mA", 1]]);
  assert.deepEqual(d0.rows[0], {
    sessionKey: KEY_C, seq: 1, time: "2024-03-06T11:00:00",
    agent: "paper-writer", agentName: "paper-writer", provider: "provA", model: "mC",
    totalTokens: 400, inputTokens: 300, outputTokens: 100, cacheRead: 200, calls: 1,
  });
  assert.deepEqual(d0.details.rows[0], encodeRows([d0.rows[0]])[0]);

  // 分页：pageSize 2，越界页夹到最后一页
  const p1 = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ pageSize: 2, page: 1 }) });
  assert.equal(p1.details.totalPages, 2);
  assert.equal(p1.details.page, 1);
  assert.deepEqual(p1.rows.map((r) => [r.model, r.seq]), [["mC", 1], ["mA", 2]]);
  const p2 = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ pageSize: 2, page: 2 }) });
  assert.deepEqual(p2.rows.map((r) => [r.model, r.seq]), [["mB", 1], ["mA", 1]]);
  const p9 = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ pageSize: 2, page: 9 }) });
  assert.equal(p9.details.page, 2);
  assert.deepEqual(p9.rows.map((r) => [r.model, r.seq]), [["mB", 1], ["mA", 1]]);

  // tokens asc
  const tokens = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ sortKey: "tokens", order: "asc" }) });
  assert.deepEqual(tokens.rows.map((r) => r.totalTokens), [400, 500, 1000, 2000]);
  // uncached desc：B 300, A1 200, 并列 100 里 at DESC（C 03-06T11:00 先于 A2 03-05T14:30）
  const uncached = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ sortKey: "uncached", order: "desc" }) });
  assert.deepEqual(uncached.rows.map((r) => [r.model, r.seq]), [["mB", 1], ["mA", 1], ["mC", 1], ["mA", 2]]);
  // hit desc：B 1200/1500=0.8，A1/A2 并列 0.75（at DESC → A2 先），C 200/300
  const hit = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ sortKey: "hit", order: "desc" }) });
  assert.deepEqual(hit.rows.map((r) => [r.model, r.seq]), [["mB", 1], ["mA", 2], ["mA", 1], ["mC", 1]]);
  assert.equal(hit.details.sortKey, "hit");

  // minTokens：只作用于明细行（total/sumTokens 随之变化，summary 不变）
  const min = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ minTokens: 600 }) });
  assert.equal(min.details.minTokens, 600);
  assert.equal(min.details.total, 2);
  assert.equal(min.details.sumTokens, 3000);
  assert.deepEqual(min.rows.map((r) => [r.model, r.seq]), [["mB", 1], ["mA", 1]]);
  const repMin = report(store, { filters: { minTokens: 600 } });
  assert.equal(repMin.summary.totalTokens, 4240, "summary 不吃 minTokens");
  assert.equal(repMin.summary.excludedTokens, 1240, "4240 - 3000");

  // 非法排序键 / 方向回退；pageSize 超上限夹到 200（看板明细按旧 collectDetails 的外层上限）
  assert.equal(DETAIL_PAGE_MAX, 200);
  const fallback = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: params({ sortKey: "bogus", order: "sideways", pageSize: 5000, page: 0 }) });
  assert.equal(fallback.details.sortKey, "time");
  assert.equal(fallback.details.order, "desc");
  assert.equal(fallback.details.pageSize, DETAIL_PAGE_MAX);
  assert.equal(fallback.details.page, 1);
  assert.equal(fallback.details.rows.length, 4);
  store.close();
});

test("buildUsageDetails allRows：不分页、details.rows 空、rows 为未编码对象行（与旧 _buildDetailsRows 约定一致）", SKIP, () => {
  const { store } = seedMainStore();
  const all = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: { range: "all" }, allRows: true });
  assert.deepEqual(all.details.rows, []);
  assert.equal(all.details.total, 4);
  assert.equal(all.details.sumTokens, 3900);
  assert.equal(all.details.page, 1);
  assert.equal(all.details.totalPages, 1);
  assert.equal(all.rows.length, 4);
  assert.deepEqual(Object.keys(all.rows[0]), [
    "sessionKey", "seq", "time", "agent", "agentName", "provider", "model", "totalTokens", "inputTokens", "outputTokens", "cacheRead", "calls",
  ]);
  assert.deepEqual(all.details.rowCols, ROW_COLS);

  const onlyB = buildUsageDetails({ store, agentNames: AGENT_NAMES, params: { range: "all", model: "mB" }, allRows: true });
  assert.equal(onlyB.details.total, 1);
  assert.deepEqual(onlyB.details.rows, []);
  assert.deepEqual(onlyB.rows.map((r) => [r.sessionKey, r.totalTokens]), [[KEY_B, 2000]]);
  store.close();
});

test("明细排序：hit 无口径（input 为空或 0）排最后，同值按 at DESC / session_key ASC / seq ASC", SKIP, () => {
  const { store } = newStore();
  store.replaceSession({
    key: "s1",
    file: { agent: "a", type: "desktop", filePath: "/x/s1.jsonl", fileName: "s1.jsonl", mtime: 1, size: 1 },
    turns: [
      { seq: 1, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p", model: "m", total: 10, input: 100, output: 0, cacheRead: 50, calls: 1 },
      { seq: 2, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p", model: "m", total: 10, input: 100, output: 0, cacheRead: 50, calls: 1 },
      { seq: 3, at: "2024-03-01T11:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p", model: "m", total: 10, input: 0, output: 0, cacheRead: 0, calls: 1 },
    ],
    calls: [],
  });
  store.replaceSession({
    key: "s2",
    file: { agent: "a", type: "desktop", filePath: "/x/s2.jsonl", fileName: "s2.jsonl", mtime: 1, size: 1 },
    turns: [
      { seq: 1, at: "2024-03-01T10:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p", model: "m", total: 10, input: null, output: null, cacheRead: null, calls: null },
      { seq: 5, at: "2024-03-01T12:00:00", day: "2024-03-01", agent: "a", type: "desktop", provider: "p", model: "m", total: 10, input: 100, output: 0, cacheRead: 25, calls: 1 },
    ],
    calls: [],
  });
  const hit = buildUsageDetails({ store, agentNames: {}, params: { range: "all", sortKey: "hit", order: "desc" } });
  // 0.5 的 s1#1/s1#2 并列（at 同、session_key 同 → seq ASC）；然后 0.25 的 s2#5；null 的 s2#1（at 10:00）、s1#3（at 11:00）排最后按 at DESC → s1#3 先于 s2#1
  assert.deepEqual(hit.rows.map((r) => `${r.sessionKey}#${r.seq}`), ["s1#1", "s1#2", "s2#5", "s1#3", "s2#1"]);
  const hitAsc = buildUsageDetails({ store, agentNames: {}, params: { range: "all", sortKey: "hit", order: "asc" } });
  // 升序：0.25, 0.5, 0.5, 再 null（null 永远在最后，方向不影响）
  assert.deepEqual(hitAsc.rows.map((r) => `${r.sessionKey}#${r.seq}`), ["s2#5", "s1#1", "s1#2", "s1#3", "s2#1"]);
  store.close();
});

// ───────────────────────────── 逐次调用 ─────────────────────────────

test("readTurnCallsFromStore：turns 行 + calls 表拼出旧 turn-calls 形状（含 traffic 派生、failed、gapMs）", SKIP, () => {
  const { store, sessionFile } = seedMainStore();

  const t1 = readTurnCallsFromStore({ store, sessionKey: KEY_A, seq: 1, log });
  assert.deepEqual(t1, {
    ok: true, seq: 1, kind: "session",
    time: "2024-03-05T09:30:00", model: "mA", provider: "provA",
    filePath: sessionFile, fileExists: true,
    totalTokens: 1000, input: 800, output: 200, cacheRead: 600, cacheWrite: 50, reasoning: 10,
    calls: 2, failedCalls: 1, elapsedMs: 1500, truncated: false,
    traffic: {
      upText: 100, upImage: 10, downText: 50, downMedia: 5, upload: 110, download: 55, total: 165,
      upSystem: 0, upTools: 0, upConversation: 0, upRequests: 0,
    },
    callList: [
      {
        time: "2024-03-05T09:30:00", model: "mA", provider: "provA", input: 100, output: 80, cacheRead: 420, cacheWrite: 50, reasoning: 10,
        totalTokens: 600, failed: false, gapMs: 100,
        traffic: { upText: 60, upSystem: 0, upTools: 0, upConversation: 0, upImage: 5, downText: 30, upload: 65, download: 30 },
      },
      {
        time: "2024-03-05T09:40:00", model: "mA", provider: "provA", input: 100, output: 20, cacheRead: 180, cacheWrite: 0, reasoning: 0,
        totalTokens: 300, failed: false, gapMs: 200,
        traffic: { upText: 40, upSystem: 0, upTools: 0, upConversation: 0, upImage: 5, downText: 20, upload: 45, download: 20 },
      },
      {
        time: "2024-03-05T09:41:00", model: null, provider: null, input: 50, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
        totalTokens: 50, failed: true, gapMs: null,
        traffic: { upText: 0, upSystem: 0, upTools: 0, upConversation: 0, upImage: 0, downText: 0, upload: 0, download: 0 },
      },
    ],
    fileSize: 1234, turnCount: 2,
  });

  // 第 2 轮：call 5（有效）+ call 6（has_usage=0：明细照列、不算 failed）
  const t2 = readTurnCallsFromStore({ store, sessionKey: KEY_A, seq: 2, log });
  assert.equal(t2.ok, true);
  assert.equal(t2.callList.length, 2);
  assert.equal(t2.callList[1].failed, false);
  assert.equal(t2.callList[1].totalTokens, 0);
  assert.equal(t2.elapsedMs, 800);
  assert.deepEqual(t2.traffic, {
    upText: 20, upImage: 0, downText: 10, downMedia: 0, upload: 20, download: 10, total: 30,
    upSystem: 0, upTools: 0, upConversation: 0, upRequests: 0,
  });

  // legacy 行没有 calls：ok:true + callList 空；文件不存在 → fileExists:false；fileSize / turnCount 从登记表与 turns 行数来
  const tb = readTurnCallsFromStore({ store, sessionKey: KEY_B, seq: 1, log });
  assert.deepEqual(tb, {
    ok: true, seq: 1, kind: "session",
    time: "2024-03-05T10:15:00", model: "mB", provider: "provB",
    filePath: "/nonexistent/b.jsonl", fileExists: false,
    totalTokens: 2000, input: 1500, output: 500, cacheRead: 1200, cacheWrite: 0, reasoning: 0,
    calls: 3, failedCalls: 0, elapsedMs: null, truncated: false,
    traffic: {
      upText: 200, upImage: 0, downText: 100, downMedia: 0, upload: 200, download: 100, total: 300,
      upSystem: 0, upTools: 0, upConversation: 0, upRequests: 0,
    },
    callList: [],
    fileSize: 2048, turnCount: 1,
  });

  // 轮次不存在 / 会话不存在
  assert.deepEqual(readTurnCallsFromStore({ store, sessionKey: KEY_B, seq: 2, log }), {
    ok: false, code: "TURN_NOT_FOUND", message: "该会话没有第 2 轮（共 1 轮）",
  });
  assert.deepEqual(readTurnCallsFromStore({ store, sessionKey: "no-such-session", seq: 1, log }), {
    ok: false, code: "NO_SESSION_FILE", message: "会话不存在",
  });
  assert.equal(readTurnCallsFromStore({ store, sessionKey: "", seq: 1, log }).code, "NO_SESSION_FILE");

  // 账本伪会话：空壳
  const tl = readTurnCallsFromStore({ store, sessionKey: "__ledger__hanako::memory::2024-03-05", seq: 1, log });
  assert.deepEqual(tl, {
    ok: true, seq: 1, kind: "ledger", time: null, model: null, provider: null,
    filePath: null, fileExists: false,
    totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    calls: 0, failedCalls: 0, elapsedMs: null, truncated: false,
    traffic: {
      upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0,
      upSystem: 0, upTools: 0, upConversation: 0, upRequests: 0,
    },
    callList: [], fileSize: null, turnCount: null,
  });
  store.close();
});

test("readTurnCallsFromStore：调用超过 400 条截断（truncated:true，callList 只留前 400）", SKIP, () => {
  const { store } = newStore();
  const calls = [];
  for (let i = 1; i <= 405; i += 1) {
    calls.push({ turnNo: 1, callNo: i, entryId: "c" + i, at: "2024-03-05T09:00:00", day: "2024-03-05", hour: 9, agent: "a", type: "desktop", provider: "p", model: "m", failed: 0, hasUsage: 1, input: 1, output: 1, total: 2 });
  }
  store.replaceSession({
    key: "big",
    file: { agent: "a", type: "desktop", filePath: "/x/big.jsonl", fileName: "big.jsonl", mtime: 1, size: 99 },
    turns: [{ seq: 1, at: "2024-03-05T09:00:00", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "m", total: 810, input: 405, output: 405, cacheRead: 0, cacheWrite: 0, calls: 405 }],
    calls,
  });
  const res = readTurnCallsFromStore({ store, sessionKey: "big", seq: 1, log });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.equal(res.callList.length, 400);
  assert.equal(res.callList[0].totalTokens, 2);
  assert.equal(res.callList[399].time, "2024-03-05T09:00:00");
  store.close();
});

test("readTurnCallsFromStore：账本在 session_files 里标了 type=ledger 也按空壳返回 filePath", SKIP, () => {
  const { store } = newStore();
  // 手工造一个 type=ledger 的登记行（正常迁移不会写入，但接口要按旧约定处理）
  const w = store.open();
  w.prepare("INSERT INTO session_files (key, agent, type, file_path, file_name, mtime, size) VALUES (?,?,?,?,?,?,?)")
    .run("k-ledger", "hanako", "ledger", "/home/usage-ledger.sqlite", "usage-ledger.sqlite", 0, 0);
  const res = readTurnCallsFromStore({ store, sessionKey: "k-ledger", seq: 1, log });
  assert.equal(res.ok, true);
  assert.equal(res.kind, "ledger");
  assert.equal(res.filePath, "/home/usage-ledger.sqlite");
  assert.equal(res.fileExists, false);
  assert.deepEqual(res.callList, []);
  assert.equal(res.turnCount, null);
  store.close();
});
