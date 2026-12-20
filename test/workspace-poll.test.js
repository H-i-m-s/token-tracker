// 工作区轮询与用户动作加载：
//   · 轮询只刷新快照/实时数据/余额，不再因 lastScan 变化自动重算整份看板；
//   · 打开页面、手动刷新、改日期/范围/筛选、明细排序/分页、切页签等用户动作仍即时加载。
import test from "node:test";
import assert from "node:assert/strict";
import * as workspaceModule from "../ui/workspace.mjs";

const { WorkspaceApp } = workspaceModule;

function emptyDashboard() {
  return {
    agents: [], agentNames: {}, analytics: {}, summary: {}, daily: [], hourly: null,
    details: { rows: [], rowCols: [], page: 1, pageSize: 50, totalPages: 1, total: 0, sumTokens: 0 },
  };
}

function makeApp() {
  const app = Object.create(WorkspaceApp.prototype);
  let current = { range: "all", from: "", to: "", agent: [], model: [], provider: [], type: [], view: "overview", autoRefresh: true };
  const counts = { dashboard: 0, details: 0, refresh: 0, snapshot: 0, balances: 0, dsUsage: 0 };
  const appApi = {
    getDashboard: async () => {
      counts.dashboard += 1;
      return emptyDashboard();
    },
    getDetails: async () => {
      counts.details += 1;
      return { details: { rows: [], rowCols: [], page: 2, pageSize: 50, totalPages: 3, total: 0, sumTokens: 0 } };
    },
    getSnapshot: async () => {
      counts.snapshot += 1;
      return { lastScan: "scan-1", updatedAt: "realtime-1", realtime: null };
    },
    getBalances: async () => {
      counts.balances += 1;
      return [];
    },
    getDsUsage: async () => {
      counts.dsUsage += 1;
      return { range: null };
    },
    refresh: async () => {
      counts.refresh += 1;
      return { ok: true };
    },
  };
  Object.assign(app, {
    visible: true,
    disposed: false,
    mock: false,
    notReady: false,
    dashboard: null,
    dashboardRequest: 0,
    detailsRequest: 0,
    detailsPage: 1,
    detailsSort: "time",
    detailsMin: 0,
    agentNames: new Map(),
    loading: 0,
    foregroundLoads: 0,
    error: "",
    balanceFetchedAt: 0,
    dsKey: "",
    inputStatusPrefs: { card: true, cache: true, speed: true, ttft: true },
    container: { querySelectorAll: () => [] },
    state: {
      get: () => ({ ...current }),
      patch: async (patch) => {
        current = { ...current, ...patch };
        return { ...current };
      },
    },
    api: appApi,
    setLoading() {},
    syncStatus() {},
    setError() {},
    clearError() {},
    renderFilterStatus() {},
    renderOverview() {},
    renderDetails() {},
    renderTraffic() {},
    renderBalance() {},
    renderRealtime() {},
    repaintForDisplay() {},
    syncCurrencyFromSnapshot() { return false; },
  });
  const realLoadDashboard = app.loadDashboard.bind(app);
  app.dashboardCalls = [];
  app.loadDashboard = async (force, opts) => {
    app.dashboardCalls.push({ force, opts });
    return realLoadDashboard(force, opts);
  };
  return { app, counts, current: () => current };
}

// 模拟 startPolling 里的 setInterval 捕获回调，不真的等 5 秒。
async function withCapturedInterval(fn) {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let tick = null;
  let ms = null;
  globalThis.setInterval = (cb, delay) => {
    tick = cb;
    ms = delay;
    return 1;
  };
  globalThis.clearInterval = () => {};
  try {
    return await fn(() => tick, () => ms);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
}

test("自动看板重算已移除：不再导出 DASHBOARD_AUTO_REFRESH_MS，也没有 refreshDashboardForScanChange", () => {
  assert.equal("DASHBOARD_AUTO_REFRESH_MS" in workspaceModule, false);
  assert.equal(typeof WorkspaceApp.prototype.refreshDashboardForScanChange, "undefined");
});

test("轮询只刷新快照与余额：lastScan 连续变化也不拉 /dashboard", async () => {
  const calls = { snapshot: 0, balances: 0, dashboard: 0 };
  const app = Object.create(WorkspaceApp.prototype);
  Object.assign(app, {
    visible: true,
    disposed: false,
    mock: true,
    loading: 0,
    pollTimer: null,
    snapshot: { lastScan: "scan-0", updatedAt: "rt-0", realtime: null, ready: true },
    sparkHistory: [],
    balanceFetchedAt: 0,
    diagData: null,
    diagLoading: false,
    api: {},
    state: { get: () => ({ autoRefresh: true }) },
    async loadSnapshot() {
      calls.snapshot += 1;
      this.snapshot = { lastScan: "scan-" + calls.snapshot, updatedAt: "rt-" + calls.snapshot, realtime: null, ready: true };
    },
    async loadBalances() {
      calls.balances += 1;
    },
    async loadDashboard() {
      calls.dashboard += 1;
    },
  });

  await withCapturedInterval(async (getTick, getMs) => {
    app.startPolling();
    assert.equal(getMs(), 5000, "轮询间隔仍是 5 秒");
    for (let i = 0; i < 3; i += 1) await getTick()();
    assert.equal(calls.snapshot, 3, "每拍都刷新快照");
    assert.ok(calls.balances >= 1, "余额刷新逻辑保留");
    assert.equal(calls.dashboard, 0, "扫描变化不自动拉 /dashboard");
    assert.equal(app.snapshot.lastScan, "scan-3", "轮询看到最新扫描仍然写进快照");

    // 加载中跳过本轮（原逻辑保留）
    app.loading = 1;
    await getTick()();
    assert.equal(calls.snapshot, 3);
    app.loading = 0;

    // 不可见时不启动轮询（可见性逻辑保留）
    app.visible = false;
    app.startPolling();
    assert.equal(app.pollTimer, null, "不可见时不设置定时器");
  });
});

test("轮询仍更新快照与实时数据，但不触发看板加载", async () => {
  let snapshot = { lastScan: "scan-1", updatedAt: "realtime-1", realtime: { tps: 5 }, ready: true };
  let realtimeRenders = 0;
  let dashboardLoads = 0;
  const ctx = {
    mock: true,
    disposed: false,
    snapshot: null,
    sparkHistory: [],
    api: { getSnapshot: async () => snapshot },
    setLoading() {},
    setError() {},
    syncCurrencyFromSnapshot() { return false; },
    renderRealtime() { realtimeRenders += 1; },
    clearBusyTimer() {},
    syncStatus() {},
    async loadDashboard() { dashboardLoads += 1; },
  };
  await WorkspaceApp.prototype.loadSnapshot.call(ctx, false, { silent: true });
  assert.equal(ctx.snapshot.lastScan, "scan-1");
  assert.equal(realtimeRenders, 1);
  assert.equal(ctx.lastDashboardScan, undefined, "轮询不再维护扫描基线");

  snapshot = { lastScan: "scan-2", updatedAt: "realtime-2", realtime: { tps: 7 }, ready: true };
  await WorkspaceApp.prototype.loadSnapshot.call(ctx, false, { silent: true });
  assert.equal(ctx.snapshot.lastScan, "scan-2");
  assert.equal(ctx.sparkHistory.length, 2, "实时趋势采样仍累加");
  assert.equal(realtimeRenders, 2);
  assert.equal(dashboardLoads, 0, "仅更新快照不拉看板");
});

test("打开页面（loadAll）仍一并加载看板", async () => {
  const { app, counts } = makeApp();
  app.loadSnapshot = async () => { counts.snapshot += 1; app.snapshot = { lastScan: "scan-1", updatedAt: "rt-1", realtime: null }; };
  app.loadBalances = async () => { counts.balances += 1; };
  app.loadDsUsage = async () => { counts.dsUsage += 1; };
  await app.loadAll(true, { silent: true });
  assert.equal(counts.dashboard, 1);
  assert.deepEqual(app.dashboardCalls, [{ force: true, opts: { silent: true } }]);
  assert.ok(app.dashboard);
});

test("手动刷新按钮（onRefresh）仍会拉看板", async () => {
  const { app, counts } = makeApp();
  app.loadSnapshot = async () => { counts.snapshot += 1; app.snapshot = { lastScan: "scan-2", updatedAt: "rt-2", realtime: null }; };
  app.loadBalances = async () => { counts.balances += 1; };
  app.loadDsUsage = async () => { counts.dsUsage += 1; };
  await app.onRefresh();
  assert.equal(counts.refresh, 1);
  assert.equal(counts.dashboard, 1, "手动刷新立即重取看板");
  assert.equal(app.dashboardCalls[0].force, true);
});

test("改日期 / 范围 / 筛选（onStateChange）仍立即调用 loadDashboard(true)", async () => {
  const { app } = makeApp();
  const baseState = app.state.get();
  app.filterKey = JSON.stringify([baseState.range, baseState.from, baseState.to, "", "", "", ""]);
  app.startPolling = () => {};
  app.loadDsUsage = async () => {};
  app.renderBoardControls = () => {};
  app.dashboardCalls = [];
  app.loadDashboard = async (force, opts) => { app.dashboardCalls.push({ force, opts }); };

  app.onStateChange({ ...baseState, range: "last7" });
  assert.deepEqual(app.dashboardCalls, [{ force: true, opts: { keepScroll: true } }], "范围变化立即拉整份看板");

  app.dashboardCalls = [];
  app.onStateChange({ ...baseState, from: "2026-12-01", to: "2026-12-07" });
  assert.deepEqual(app.dashboardCalls, [{ force: true, opts: { keepScroll: true } }], "日期变化立即拉整份看板");

  app.dashboardCalls = [];
  app.onStateChange({ ...baseState, agent: ["hanako"] });
  assert.deepEqual(app.dashboardCalls, [{ force: true, opts: { keepScroll: true } }], "筛选变化立即拉整份看板");

  // 同样的筛选再通知一次不重复拉
  app.dashboardCalls = [];
  app.onStateChange({ ...baseState, agent: ["hanako"] });
  assert.equal(app.dashboardCalls.length, 0);
});

test("明细排序 / 翻页（loadDetails）仍立即请求 /details，不拉整份看板", async () => {
  const { app, counts } = makeApp();
  app.dashboard = { details: { rows: [], rowCols: [] } };
  app.detailsPage = 2;
  app.detailsSort = "tokens";
  app.detailsMin = 100;
  let received = null;
  app.api.getDetails = async (filters) => {
    received = filters;
    counts.details += 1;
    return { details: { rows: [], rowCols: [], page: 2, pageSize: 50, totalPages: 3, total: 0, sumTokens: 0 } };
  };
  await app.loadDetails();
  assert.equal(counts.details, 1);
  assert.equal(counts.dashboard, 0, "明细局部刷新不拉整份看板");
  assert.equal(received.page, 2);
  assert.equal(received.sortKey, "tokens");
  assert.equal(received.minTokens, 100);
  assert.equal(app.dashboard.details.page, 2, "返回的明细写回当前看板");
});

test("切换页签（selectView）仍即时渲染/加载对应页签内容", () => {
  const { app, counts } = makeApp();
  const tabs = ["overview", "traffic", "balance", "details", "realtime"].map((v) => ({
    dataset: { view: v },
    attrs: {},
    tabIndex: 0,
    setAttribute(k, val) { this.attrs[k] = val; },
  }));
  app.viewTabs = { children: tabs, querySelector: () => null };
  app.trackEl = {
    style: {},
    offsetWidth: 1,
    classList: { add() {}, remove() {} },
  };
  app.mainEl = { dataset: {}, querySelectorAll: () => [] };
  app.view = "overview";
  app.diagData = null;
  app.diagLoading = false;
  app.renderTraffic = () => { counts.trafficRender = (counts.trafficRender || 0) + 1; };
  app.loadDiagnostics = () => { counts.diagnostics = (counts.diagnostics || 0) + 1; };
  app.renderDiagnostics = () => {};
  app.state = { get: () => ({ view: app.view }), patch: async () => ({}) };
  const realDocument = globalThis.document;
  globalThis.document = { activeElement: null };
  try {
    app.selectView("traffic", { persist: false, animate: false });
    assert.equal(counts.trafficRender, 1, "切到流量页立即重画");
    app.selectView("realtime", { persist: false, animate: false });
    assert.equal(counts.diagnostics, 1, "切到实时页立即加载体检");
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
  assert.equal(counts.dashboard, 0, "切页签不额外重拉整份看板");
});
