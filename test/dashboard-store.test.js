import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// dashboard.js 在模块顶层就要求这两个环境变量，必须先设好再 import。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-dstore-home-"));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-dstore-data-"));
process.env.HANA_HOME = home;
process.env.TOKEN_TRACKER_DATA_DIR = dataDir;

const dashMod = await import("../runtime/engine/routes/dashboard.js");
const registerDashboard = dashMod.default;
const { ROW_COLS: DASH_ROW_COLS, _setFxRateForTests } = dashMod;
const { openUsageStore } = await import("../runtime/engine/services/usage-store.js");
const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

// 汇率预填：走新库的 _buildDetailsRows 会真的调 fetchFxRate，离线时不该去打网络。
_setFxRateForTests(7.1);

const CN_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" });
const TODAY = CN_DAY.format(new Date());

const KEY_A = "hanako::desktop::::a.jsonl";
const KEY_B = "hanako::sub::direct::b.jsonl";
const KEY_C = "paper-writer::desktop::::c.jsonl";
const AGENT_NAMES = { hanako: "小花" };
const SPEED = { last: { ts: 1 }, avg: 12 };

// ─────────────────────────────────────────────────────────────────────────────
// 一份合成语料：
//   A：有 calls 的会话（desktop / hanako / mA）——今天 2 次有效调用 + 1 次失败调用；
//      另有一天 1 次有效调用 + 1 次 has_usage=0 的调用。事实层只认前者。
//   B：legacy 会话（sub / hanako / mB，无 calls 行 → turns 兜底）
//   C：legacy 会话（desktop / paper-writer / mC，无 calls 行 → turns 兜底）
//   账本：L1（今天 hanako memory）、L2（03-05 hanako utility）、L3（kind=session，不计入统计）、
//         L4（03-06 paper-writer memory）、L5（今天 paper-writer memory）、
//         L6（今天 hanako utility，带 cache_read>0：输入要按旧 scanLedger 口径减 cache_read）
// ─────────────────────────────────────────────────────────────────────────────

function seedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-dstore-db-"));
  const file = path.join(dir, "usage.sqlite");
  const store = openUsageStore({ DatabaseSync, file, log });
  const sessionFile = path.join(dir, "a.jsonl");
  fs.writeFileSync(sessionFile, "{}\n");

  store.replaceSession({
    key: KEY_A,
    file: {
      agent: "hanako", type: "desktop", channel: null, filePath: sessionFile, fileName: "a.jsonl",
      mtime: 100, size: 1234, firstAt: `${TODAY}T12:00:00`, lastAt: "2024-03-05T14:30:00",
      title: "a", messageCount: 4, assistantCount: 3, skippedLines: 0,
    },
    turns: [
      {
        seq: 1, at: `${TODAY}T12:00:00`, day: TODAY, agent: "hanako", type: "desktop", provider: "provA", model: "mA",
        total: 1000, input: 800, output: 200, cacheRead: 600, cacheWrite: 50, reasoning: 10,
        calls: 2, failedCalls: 0, upText: 100, upImage: 10, downText: 50, downMedia: 5, elapsedMs: 1500,
      },
      {
        seq: 2, at: "2024-03-05T14:30:00", day: "2024-03-05", agent: "hanako", type: "desktop", provider: "provA", model: "mA",
        total: 500, input: 400, output: 100, cacheRead: 300, cacheWrite: 0, reasoning: 0,
        calls: 1, failedCalls: 0, upText: 20, upImage: 0, downText: 10, downMedia: 0, elapsedMs: 800,
      },
    ],
    calls: [
      { turnNo: 1, callNo: 1, entryId: "e1", at: `${TODAY}T12:00:00`, day: TODAY, agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 80, cacheRead: 420, cacheWrite: 50, reasoning: 10, total: 600, upText: 60, upImage: 5, downText: 30, gapMs: 100, durationMs: 900 },
      { turnNo: 1, callNo: 2, entryId: "e2", at: `${TODAY}T12:00:10`, day: TODAY, agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 20, cacheRead: 180, cacheWrite: 0, reasoning: 0, total: 300, upText: 40, upImage: 5, downText: 20 },
      { turnNo: 1, callNo: 3, entryId: "e-fail", at: `${TODAY}T12:00:20`, day: TODAY, agent: "hanako", type: "desktop", provider: "", model: "", failed: 1, hasUsage: 1, input: 50, output: 0, total: 50 },
      { turnNo: 2, callNo: 4, entryId: "e4", at: "2024-03-05T14:30:00", day: "2024-03-05", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 100, cacheRead: 300, cacheWrite: 0, reasoning: 0, total: 500, upText: 10, downText: 5, durationMs: 800 },
      { turnNo: 2, callNo: 5, entryId: "e5", at: "2024-03-05T14:50:00", day: "2024-03-05", agent: "hanako", type: "desktop", provider: "provA", model: "mA", failed: 0, hasUsage: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ],
  });

  store.replaceSession({
    key: KEY_B,
    file: { agent: "hanako", type: "sub", filePath: "/nonexistent/b.jsonl", fileName: "b.jsonl", mtime: 200, size: 2048, origin: "legacy" },
    turns: [
      { seq: 1, at: "2024-03-05T10:15:00", day: "2024-03-05", agent: "hanako", type: "sub", provider: "provB", model: "mB", total: 2000, input: 1500, output: 500, cacheRead: 1200, cacheWrite: 0, calls: 3, failedCalls: 0, upText: 200, upImage: 0, downText: 100, downMedia: 0, origin: "legacy" },
    ],
    calls: [],
  });

  store.replaceSession({
    key: KEY_C,
    file: { agent: "paper-writer", type: "desktop", filePath: "/nonexistent/c.jsonl", fileName: "c.jsonl", mtime: 300, size: 512, origin: "legacy" },
    turns: [
      { seq: 1, at: "2024-03-06T11:00:00", day: "2024-03-06", agent: "paper-writer", type: "desktop", provider: "provA", model: "mC", total: 400, input: 300, output: 100, cacheRead: 200, cacheWrite: 0, calls: 1, failedCalls: 0, origin: "legacy" },
    ],
    calls: [],
  });

  store.insertLedgerEntries([
    { rid: "L1", at: `${TODAY}T12:05:00`, day: TODAY, hour: 12, agent: "hanako", model: "mA", provider: "provA", kind: "memory", input: 100, output: 40, cacheRead: 0, cacheWrite: 0, total: 140 },
    { rid: "L2", at: "2024-03-05T23:30:00", day: "2024-03-05", hour: 23, agent: "hanako", model: "mA", provider: "provA", kind: "utility", input: 60, output: 10, cacheRead: 40, cacheWrite: 0, total: 110 },
    { rid: "L3", at: "2024-03-05T12:00:00", day: "2024-03-05", hour: 12, agent: "hanako", model: "mA", provider: "provA", kind: "session", input: 0, output: 0, total: 99999 },
    { rid: "L4", at: "2024-03-06T08:00:00", day: "2024-03-06", hour: 8, agent: "paper-writer", model: "mC", provider: "provA", kind: "memory", input: 50, output: 10, cacheRead: 0, total: 60 },
    { rid: "L5", at: `${TODAY}T12:30:00`, day: TODAY, hour: 12, agent: "paper-writer", model: "mC", provider: "provA", kind: "memory", input: 10, output: 5, cacheRead: 0, total: 15 },
    { rid: "L6", at: `${TODAY}T12:40:00`, day: TODAY, hour: 12, agent: "hanako", model: "mA", provider: "provA", kind: "utility", input: 70, output: 10, cacheRead: 50, total: 130 },
  ]);

  return { store, file, dir };
}

// ctx 按下一单的形态搭：_tokenCache 上挂 usageStore / usageFile，data 是只有 agentNames 等的小对象，
// 没有 data.sessions；也没有 turnsStore / cachePath（新路不该再碰它们）。
function makeCtx({ store, usageFile, data } = {}) {
  const routes = {};
  const app = { get(p, h) { routes[p] = h; }, post() {} };
  const ctx = {
    _tokenCache: {
      data: data === undefined
        ? { agentNames: AGENT_NAMES, lastScan: "2026-12-19T01:00:00.000Z", version: 26, _speedStats: SPEED }
        : data,
      dataDir, ready: true, usageStore: store, usageFile,
      realtime: { agentId: "hanako", lastInput: 10, balanceUpdatedAt: null },
    },
    bus: { async request(name) { return { agents: name === "agent:list" ? [{ id: "hanako", name: "小花" }] : [] }; } },
    log,
  };
  registerDashboard(app, ctx);
  return { ctx, routes };
}

// ───────────────────────────── _buildDashboardData ─────────────────────────────

test("新库：_buildDashboardData 不再要求 data.sessions，summary / agents / models / daily / details 数值对得上", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file });

  const dash = await ctx._buildDashboardData({ range: "all" }, { skipBalances: true });

  assert.ok(!dash.notReady, "有 usageStore 时不该回报未就绪");
  // summary：calls（1400）+ legacy turns（B 2000 + C 400）+ 账本（L1 140 + L2 110 + L4 60 + L5 15 + L6 130；L3 kind=session 不计）
  assert.equal(dash.summary.totalInput, 900, "calls.input + legacy MAX(input-cacheRead,0) + 账本减 cache_read 后的 input（L6: 70-50=20）");
  assert.equal(dash.summary.totalOutput, 875);
  assert.equal(dash.summary.totalTokens, 4255);
  assert.equal(dash.summary.totalCacheRead, 2390);
  assert.equal(dash.summary.totalAssistant, 12);
  assert.equal(dash.summary.totalDesktop, 1800);
  assert.equal(dash.summary.totalSub, 2000);
  assert.equal(dash.summary.totalLedger, 455);
  assert.equal(dash.summary.totalChannel, 0);
  assert.equal(dash.summary.totalBridge, 0);
  assert.equal(dash.summary.totalBackground, 0);
  assert.equal(dash.summary.cacheHitRate, 72.6);
  assert.equal(dash.summary.fxRate, 7.1);
  assert.equal(dash.summary.excludedTokens, 355, "summary.totalTokens(4255) - details.sumTokens(3900)");
  assert.equal(dash.summary.excludedLedgerTokens, 455);
  assert.ok(Number.isFinite(dash.summary.estimatedCost));
  assert.equal(dash.summary.traffic.total, 495, "流量只来自 turns：330 上行 + 165 下行");

  assert.equal(dash.analytics.sessionCount, 8, "3 个有量的 turns.session_key + 5 个 (agent,kind,day) 账本组合");
  assert.deepEqual(dash.daily.map((d) => [d.date, d.totalTokens, d.assistantCount]), [
    ["2024-03-05", 2610, 5],
    ["2024-03-06", 460, 2],
    [TODAY, 1185, 5],
  ]);

  assert.deepEqual(dash.agents, [
    {
      id: "hanako", input: 740, output: 760, totalTokens: 3780, cacheRead: 2190, assistantCount: 9,
      desktopTotal: 1400, channelTotal: 0, bridgeTotal: 0, backgroundTotal: 0, subTotal: 2000, ledgerTotal: 380,
      models: {
        mA: { input: 440, output: 260, cacheRead: 990, cacheWrite: 50, totalTokens: 1780 },
        mB: { input: 300, output: 500, cacheRead: 1200, cacheWrite: 0, totalTokens: 2000 },
      },
    },
    {
      id: "paper-writer", input: 160, output: 115, totalTokens: 475, cacheRead: 200, assistantCount: 3,
      desktopTotal: 400, channelTotal: 0, bridgeTotal: 0, backgroundTotal: 0, subTotal: 0, ledgerTotal: 75,
      models: { mC: { input: 160, output: 115, cacheRead: 200, cacheWrite: 0, totalTokens: 475 } },
      // agent:list 只有 hanako：没回来的 agent 要打上 deleted 标记
      deleted: true,
    },
  ]);
  assert.equal(dash.agents[0].deleted, undefined);
  assert.deepEqual(dash.agentNames, { hanako: "小花" }, "agentNames 仍由 agent:list 覆盖");

  assert.deepEqual(dash.models.map((m) => m.id), ["mB", "mA", "mC"]);
  assert.ok(Array.isArray(dash.providers) && dash.providers.length > 0, "providers 非空");
  assert.ok(dash.modelOptions.some((m) => m.id === "mA"));
  const provB = dash.providers.find((p) => p.provider === "provB" && p.model === "mB");
  assert.ok(provB && provB.totalTokens === 2000 && provB.count === 3, "legacy turns 的供应商也进 providers");

  // 明细：4 轮，时间倒序；agentName 来自 cache.data.agentNames（cache.agentNames 没设）
  assert.equal(dash.details.total, 4);
  assert.equal(dash.details.sumTokens, 3900);
  assert.equal(dash.details.page, 1);
  assert.equal(dash.details.totalPages, 1);
  assert.deepEqual(dash.details.rowCols, DASH_ROW_COLS, "新库的 rowCols 与 dashboard.js 的 ROW_COLS 必须一致");
  assert.deepEqual(dash.details.rows, [
    [`${TODAY}T12:00:00`, "hanako", "小花", "provA", "mA", 1000, 800, 200, 600, 2, KEY_A, 1],
    ["2024-03-06T11:00:00", "paper-writer", "paper-writer", "provA", "mC", 400, 300, 100, 200, 1, KEY_C, 1],
    ["2024-03-05T14:30:00", "hanako", "小花", "provA", "mA", 500, 400, 100, 300, 1, KEY_A, 2],
    ["2024-03-05T10:15:00", "hanako", "小花", "provB", "mB", 2000, 1500, 500, 1200, 3, KEY_B, 1],
  ]);

  store.close();
});

test("新库：尾部赋值照旧（_speedStats / _fxRate / _balances），skipBalances 时不走余额段", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file });

  const full = await ctx._buildDashboardData({ range: "all" }, { fxRate: 7.2 });
  assert.deepEqual(full._speedStats, SPEED, "_speedStats 取自 cache.data._speedStats");
  assert.equal(full._fxRate, 7.2);
  assert.ok(Array.isArray(full._balances), "余额段照旧执行（临时 HOME 无 key → 全部 none/no-key）");
  assert.ok(Array.isArray(full._subscriptionQuotas));
  assert.equal(full.summary.fxRate, 7.2);

  const skipped = await ctx._buildDashboardData({ range: "all" }, { skipBalances: true, fxRate: 7.2 });
  assert.equal(skipped._speedStats, undefined, "skipBalances 提前返回：尾部赋值不做（沿用旧行为）");
  assert.equal(skipped._balances, undefined);

  store.close();
});

test("新库：cache.data 整个没有时（只有 usageStore）仍能出数据，agentNames 退回空对象", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file, data: null });
  ctx.bus = { async request() { return { agents: [] }; } };

  const dash = await ctx._buildDashboardData({ range: "all" }, { skipBalances: true });
  assert.ok(!dash.notReady);
  assert.equal(dash.summary.totalTokens, 4255);
  assert.equal(dash.details.total, 4);
  assert.equal(dash.details.rows[0][2], "hanako", "没有 agentNames 时 agentName 退回 agent id");
  assert.deepEqual(dash.agentNames, {});
  assert.ok(dash.agents.every((a) => a.deleted === true), "agent:list 为空 → 全部标 deleted");
  assert.equal(dash._speedStats, undefined, "可选链兜底：cache.data 不存在时不抛");

  // 明细两个入口同样不依赖 cache.data
  const only = await ctx._buildDetailsOnly({ range: "all" });
  assert.equal(only.details.total, 4);
  const rows = await ctx._buildDetailsRows({ range: "all" });
  assert.equal(rows.rows.length, 4);
  assert.equal(rows.fxRate, 7.1);

  store.close();
});

// ───────────────────────────── _buildDetailsOnly / _buildDetailsRows ─────────────────────────────

test("新库：_buildDetailsOnly 只回 details，与整份看板的 details 深相等；分页/排序/越界夹页照旧", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file });

  const full = await ctx._buildDashboardData({ range: "all" }, { skipBalances: true, fxRate: 7.1 });
  const only = await ctx._buildDetailsOnly({ range: "all" });
  assert.deepEqual(Object.keys(only), ["details"]);
  assert.deepEqual(only.details, full.details);

  const paged = await ctx._buildDetailsOnly({ range: "all", pageSize: 2, sortKey: "tokens", order: "desc" });
  assert.equal(paged.details.total, 4);
  assert.equal(paged.details.pageSize, 2);
  assert.equal(paged.details.totalPages, 2);
  assert.equal(paged.details.page, 1);
  assert.deepEqual(paged.details.rows, [
    ["2024-03-05T10:15:00", "hanako", "小花", "provB", "mB", 2000, 1500, 500, 1200, 3, KEY_B, 1],
    [`${TODAY}T12:00:00`, "hanako", "小花", "provA", "mA", 1000, 800, 200, 600, 2, KEY_A, 1],
  ]);

  const clamped = await ctx._buildDetailsOnly({ range: "all", pageSize: 2, sortKey: "tokens", order: "desc", page: 9999 });
  assert.equal(clamped.details.page, 2, "越界页夹回最后一页");
  assert.deepEqual(clamped.details.rows, [
    ["2024-03-05T14:30:00", "hanako", "小花", "provA", "mA", 500, 400, 100, 300, 1, KEY_A, 2],
    ["2024-03-06T11:00:00", "paper-writer", "paper-writer", "provA", "mC", 400, 300, 100, 200, 1, KEY_C, 1],
  ]);

  // 筛选：只留 paper-writer（账本行的 agent 也筛）
  const filtered = await ctx._buildDetailsOnly({ range: "all", agent: "paper-writer" });
  assert.equal(filtered.details.total, 1);
  assert.equal(filtered.details.rows[0][1], "paper-writer");

  store.close();
});

test("新库：_buildDetailsRows 返回未编码的对象行（全量不分页）与本次汇率", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file });

  const out = await ctx._buildDetailsRows({ range: "all" });
  // csv/对象行的 fxRate：这次没手动预填（上面 _setFxRateForTests 已把内存缓存填成 7.1），走本地缓存不再请求网络。
  assert.equal(out.fxRate, 7.1);
  assert.equal(out.rows.length, 4);
  assert.deepEqual(out.rows[0], {
    sessionKey: KEY_A, seq: 1, time: `${TODAY}T12:00:00`, agent: "hanako", agentName: "小花",
    provider: "provA", model: "mA", totalTokens: 1000, inputTokens: 800, outputTokens: 200, cacheRead: 600, calls: 2,
  });
  assert.deepEqual(out.rows[3], {
    sessionKey: KEY_B, seq: 1, time: "2024-03-05T10:15:00", agent: "hanako", agentName: "小花",
    provider: "provB", model: "mB", totalTokens: 2000, inputTokens: 1500, outputTokens: 500, cacheRead: 1200, calls: 3,
  });
  // 对象行的键与 encodeRows 用的列一一对应（前端按 ROW_COLS 解）
  assert.deepEqual(Object.keys(out.rows[0]).sort(), [...DASH_ROW_COLS].sort());

  const filtered = await ctx._buildDetailsRows({ range: "all", model: "mB" });
  assert.equal(filtered.rows.length, 1);
  assert.equal(filtered.rows[0].sessionKey, KEY_B);

  store.close();
});

// ───────────────────────────── _readTurnCalls ─────────────────────────────

test("新库：_readTurnCalls 走 readTurnCallsFromStore，返回形状与旧一致（会话 / legacy / 越界 / 缺参）", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file });

  const t1 = await ctx._readTurnCalls(KEY_A, 1);
  assert.equal(t1.ok, true);
  assert.equal(t1.sessionKey, KEY_A);
  assert.equal(t1.seq, 1);
  assert.equal(t1.kind, "session");
  assert.equal(t1.time, `${TODAY}T12:00:00`);
  assert.equal(t1.model, "mA");
  assert.equal(t1.provider, "provA");
  assert.equal(t1.filePath, path.join(path.dirname(file), "a.jsonl"));
  assert.equal(t1.fileExists, true);
  assert.equal(t1.totalTokens, 1000);
  assert.equal(t1.input, 800);
  assert.equal(t1.output, 200);
  assert.equal(t1.cacheRead, 600);
  assert.equal(t1.cacheWrite, 50);
  assert.equal(t1.reasoning, 10);
  assert.equal(t1.calls, 2);
  assert.equal(t1.failedCalls, 0);
  assert.equal(t1.elapsedMs, 1500);
  assert.equal(t1.turnCount, 2);
  assert.equal(t1.truncated, false);
  assert.deepEqual(t1.traffic, {
    upText: 100, upImage: 10, downText: 50, downMedia: 5, upload: 110, download: 55, total: 165,
    upSystem: 0, upTools: 0, upConversation: 0, upRequests: 0,
  });
  assert.equal(t1.callList.length, 3);
  assert.deepEqual(t1.callList[0], {
    time: `${TODAY}T12:00:00`, model: "mA", provider: "provA",
    input: 100, output: 80, cacheRead: 420, cacheWrite: 50, reasoning: 10, totalTokens: 600,
    failed: false, gapMs: 100,
    traffic: { upText: 60, upSystem: 0, upTools: 0, upConversation: 0, upImage: 5, downText: 30, upload: 65, download: 30 },
  });
  assert.equal(t1.callList[2].failed, true, "失败调用仍在逐次列表里（带 failed 标记）");

  // legacy 会话（无 calls 行）：ok + callList 空，文件不在盘上
  const tb = await ctx._readTurnCalls(KEY_B, 1);
  assert.equal(tb.ok, true);
  assert.equal(tb.sessionKey, KEY_B);
  assert.equal(tb.filePath, "/nonexistent/b.jsonl");
  assert.equal(tb.fileExists, false);
  assert.equal(tb.totalTokens, 2000);
  assert.equal(tb.calls, 3);
  assert.deepEqual(tb.callList, []);
  assert.equal(tb.turnCount, 1);

  // 越界轮次 / 不存在的会话
  const missingTurn = await ctx._readTurnCalls(KEY_A, 99);
  assert.equal(missingTurn.ok, false);
  assert.equal(missingTurn.code, "TURN_NOT_FOUND");
  assert.equal(missingTurn.sessionKey, KEY_A);
  assert.equal(missingTurn.seq, 99);
  const missingSession = await ctx._readTurnCalls("no-such-session", 1);
  assert.equal(missingSession.ok, false);
  assert.equal(missingSession.code, "NO_SESSION_FILE");
  assert.equal(missingSession.message, "找不到该会话：no-such-session", "NO_SESSION_FILE 文案映射回旧路");
  assert.equal(missingSession.sessionKey, "no-such-session");
  assert.equal(missingSession.seq, 1);
  assert.equal(missingTurn.message, "该会话没有第 99 轮（共 2 轮）", "其它 code 的 message 保持查询层原文");

  // 参数校验与旧完全一致
  assert.deepEqual(await ctx._readTurnCalls("", 1), { ok: false, code: "BAD_REQUEST", message: "需要 sessionKey 与 seq（≥1）" });
  assert.deepEqual(await ctx._readTurnCalls(KEY_A, 0), { ok: false, code: "BAD_REQUEST", message: "需要 sessionKey 与 seq（≥1）" });
  assert.deepEqual(await ctx._readTurnCalls(KEY_A, "x"), { ok: false, code: "BAD_REQUEST", message: "需要 sessionKey 与 seq（≥1）" });

  store.close();
});

// ───────────────────────────── _buildDiagnostics ─────────────────────────────

test("新库：_buildDiagnostics 从 usage.sqlite 数表行数 / 分组账本 / 库文件，persist 给 null", SKIP, async () => {
  const { store, file } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: file });
  ctx._tokenCache.persist = { stats: { writes: 1 } };

  const d = await ctx._buildDiagnostics({});

  assert.equal(d.tables.sessions, 3, "session_files 行数");
  assert.equal(d.tables.turns, 4, "turns 行数");
  assert.equal(d.tables.ledger, 5, "ledger_entries 里 memory/utility 按 (agent,kind,day) 的分组数");
  assert.equal(d.ledger.rows, 5);
  assert.equal(d.ledger.entries, 6, "ledger_entries 总条数（含 kind=session 的 L3）");
  assert.equal(d.ledger.file, "usage-ledger.sqlite");

  assert.equal(d.db.file, file);
  assert.equal(d.db.bytes, fs.statSync(file).size);
  assert.equal(d.db.walBytes, fs.existsSync(file + "-wal") ? fs.statSync(file + "-wal").size : 0);

  assert.equal(d.store, "usage");
  assert.deepEqual(d.cache, { version: 5, lastScan: "2026-12-19T01:00:00.000Z", ready: true });
  assert.deepEqual(d.scanLog, { count: 0 }, "新库体检报扫描日志行数");
  assert.equal(d.persist, null, "新路 persist 给 null（旧持久化统计不属于新库）");
  assert.equal(d.payload, null, "不点「量一次」就不重算整份看板");

  // bytes=true：仍调 _buildDashboardData 拆载荷（新库路径），只算过桥的键
  const withBytes = await ctx._buildDiagnostics({ bytes: true, range: "all" });
  assert.ok(withBytes.payload, "要有载荷分解");
  assert.ok(withBytes.payload.totalBytes > 0);
  assert.ok(withBytes.payload.parts.some((p) => p.key === "details"));
  assert.ok(withBytes.payload.parts.every((p) => !p.key.startsWith("_")));
  assert.equal(withBytes.payloadError, undefined);

  store.close();
});

test("新库：_buildDiagnostics 在 cache.usageFile 缺失时 db 字段保持 null，不抛", SKIP, async () => {
  const { store } = seedStore();
  const { ctx } = makeCtx({ store, usageFile: undefined });
  const d = await ctx._buildDiagnostics({});
  assert.deepEqual(d.db, { bytes: null, walBytes: null, file: null });
  assert.equal(d.tables.sessions, 3, "表计数仍来自 usageStore");

  store.close();
});

// ───────────────────────────── /widget/data ─────────────────────────────

test("新库：/widget/data 的 today / todayAgentCount 从 usage.sqlite 算，其余字段照旧", SKIP, async () => {
  const { store, file } = seedStore();
  const balances = [{ provider: "provA", type: "none", display: "未配置" }];
  const quotas = [{ provider: "provQ", label: "provQ", type: "no-token", display: "未配置" }];
  const { ctx, routes } = makeCtx({
    store, usageFile: file,
    data: { agentNames: AGENT_NAMES, _balances: balances, _subscriptionQuotas: quotas },
  });
  const handler = routes["/widget/data"];
  assert.equal(typeof handler, "function", "registerDashboard 应注册 /widget/data");

  const snap = handler({ json: (body) => body });

  // 今日 valid calls：c1(100/80/420/600) + c2(100/20/180/300)；失败与 has_usage=0 的不算
  // 今日账本（memory/utility）：L1(100/40/0/140) + L5(10/5/0/15) + L6(70-50=20 /10/50/130)；L3 kind=session 不算
  assert.deepEqual(snap.today, { input: 330, output: 155, cacheRead: 650, totalTokens: 1185, assistantCount: 5 });
  assert.equal(snap.todayAgentCount, 2, "今天的 agent：calls 里的 hanako + 账本里的 hanako / paper-writer");
  assert.deepEqual(snap.balances, balances);
  assert.deepEqual(snap.quotas, quotas);
  assert.equal(snap.agentId, "hanako", "realtime 原有字段照旧带出");
  assert.equal(snap.updatedAt, undefined);

  // 账本 input 与看板 / 旧 scanLedger 同口径：带 cache_read>0 的当天账本（L6）要减 cache_read，
  // 所以 widget 的 today 与 range=today 的 summary 五项逐项相等。
  const dashToday = await ctx._buildDashboardData({ range: "today" }, { skipBalances: true });
  assert.equal(snap.today.input, dashToday.summary.totalInput, "账本 input 同口径（L6: 70-50=20）");
  assert.equal(snap.today.output, dashToday.summary.totalOutput);
  assert.equal(snap.today.cacheRead, dashToday.summary.totalCacheRead);
  assert.equal(snap.today.totalTokens, dashToday.summary.totalTokens);
  assert.equal(snap.today.assistantCount, dashToday.summary.totalAssistant);

  store.close();
});

test("新库：/widget/data 在 cache.data 缺失时只靠 usageStore 也能给出 today", SKIP, async () => {
  const { store, file } = seedStore();
  const { routes } = makeCtx({ store, usageFile: file, data: null });
  const snap = routes["/widget/data"]({ json: (body) => body });
  assert.deepEqual(snap.today, { input: 330, output: 155, cacheRead: 650, totalTokens: 1185, assistantCount: 5 });
  assert.equal(snap.todayAgentCount, 2);

  store.close();
});
