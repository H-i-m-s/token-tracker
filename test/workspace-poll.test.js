import test from "node:test";
import assert from "node:assert/strict";
import { WorkspaceApp, DASHBOARD_AUTO_REFRESH_MS } from "../ui/workspace.mjs";

const BASE = 1_000_000_000;

// 只用 refreshDashboardForScanChange / loadSnapshot 的轻量上下文：可注入时钟，不真的等 30 秒。
function scanCtx(overrides = {}) {
  return {
    visible: true,
    disposed: false,
    snapshot: { lastScan: "scan-0", updatedAt: "realtime-0" },
    lastDashboardScan: "scan-0",
    lastDashboardLoadAt: BASE,
    now: BASE,
    nowMs() { return this.now; },
    loads: [],
    async loadDashboard(force, opts) {
      this.loads.push({ force, opts, scan: this.snapshot?.lastScan ?? null });
      this.dashboard = {};
    },
    ...overrides,
  };
}

// 真实 loadDashboard / loadAll 的最小上下文（不建 DOM，只验证加载时间与基线）。
function makeApp(now = BASE) {
  const app = Object.create(WorkspaceApp.prototype);
  Object.assign(app, {
    visible: true,
    disposed: false,
    mock: false,
    notReady: false,
    dashboard: null,
    dashboardRequest: 0,
    detailsRequest: 0,
    detailsPage: 1,
    agentNames: new Map(),
    state: {
      get: () => ({ range: "all", from: "", to: "", agent: [], model: [], provider: [], type: [], view: "overview" }),
    },
    api: {
      getDashboard: async () => ({
        agents: [], agentNames: {}, analytics: {}, summary: {}, daily: [], hourly: null,
        details: { rows: [], rowCols: [] },
      }),
    },
    setLoading() {},
    renderFilterStatus() {},
    renderOverview() {},
    renderDetails() {},
    renderTraffic() {},
    now,
    nowMs() { return this.now; },
    snapshot: { lastScan: "scan-0", updatedAt: "realtime-0" },
    lastDashboardScan: "scan-0",
    lastDashboardLoadAt: now,
  });
  const realLoadDashboard = app.loadDashboard.bind(app);
  app.loadedFor = [];
  app.loadDashboard = async (force, opts) => {
    app.loadedFor.push(app.snapshot?.lastScan ?? null);
    return realLoadDashboard(force, opts);
  };
  return app;
}

test("自动刷新节流：30s 内 lastScan 多次变化都不拉，到期后只拉最新一次", async () => {
  assert.equal(DASHBOARD_AUTO_REFRESH_MS, 30000);
  const ctx = scanCtx({ lastDashboardLoadAt: BASE });
  // 只有 updatedAt 变化不算扫描变化
  ctx.now = BASE + 5000;
  ctx.snapshot = { lastScan: "scan-0", updatedAt: "realtime-x" };
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.loads.length, 0);

  for (const [dt, scan] of [[10000, "scan-1"], [20000, "scan-2"], [29999, "scan-3"]]) {
    ctx.now = BASE + dt;
    ctx.snapshot.lastScan = scan;
    await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
    assert.equal(ctx.loads.length, 0, `窗口内 ${scan} 不拉`);
    assert.equal(ctx.lastDashboardScan, "scan-0", "等待期间不提前推进扫描基线");
    assert.equal(ctx.lastDashboardLoadAt, BASE, "等待期间不推进上次加载时间");
  }

  ctx.now = BASE + DASHBOARD_AUTO_REFRESH_MS;
  ctx.snapshot.lastScan = "scan-4";
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.deepEqual(ctx.loads, [{ force: true, opts: { silent: true }, scan: "scan-4" }], "到期后只按最新 scan 拉一次");
  assert.equal(ctx.lastDashboardScan, "scan-4");
  assert.equal(ctx.lastDashboardLoadAt, BASE + DASHBOARD_AUTO_REFRESH_MS);

  // 下一次轮询没有新扫描：不再拉
  ctx.now += 5000;
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.loads.length, 1);
});

test("自动刷新节流：扫描恰好间隔 30s 时允许拉取（>= 阈值）", async () => {
  const ctx = scanCtx({ lastDashboardLoadAt: BASE });
  ctx.now = BASE + DASHBOARD_AUTO_REFRESH_MS;
  ctx.snapshot.lastScan = "scan-1";
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.loads.length, 1);
});

test("自动刷新节流：页面不可见 / 已销毁时不拉", async () => {
  const hidden = scanCtx({ visible: false });
  hidden.snapshot.lastScan = "scan-1";
  hidden.now = BASE + DASHBOARD_AUTO_REFRESH_MS * 2;
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(hidden);
  assert.equal(hidden.loads.length, 0, "不可见时即使扫描变化且窗口已过也不拉");

  const gone = scanCtx({ disposed: true });
  gone.snapshot.lastScan = "scan-1";
  gone.now = BASE + DASHBOARD_AUTO_REFRESH_MS * 2;
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(gone);
  assert.equal(gone.loads.length, 0, "销毁后不拉");
});

test("自动刷新节流：显式 loadDashboard 会重置窗口，之后 30s 内不自动拉", async () => {
  const app = makeApp(BASE);
  // 首次显式加载（首屏/筛选切换同路径）
  app.now = BASE + 5000;
  app.snapshot = { lastScan: "scan-1" };
  await app.loadDashboard(true, { silent: true });
  assert.equal(app.lastDashboardLoadAt, BASE + 5000);
  assert.equal(app.loadedFor.length, 1);

  // 10s 后扫描变化：距显式加载只有 10s，不自动拉
  app.now = BASE + 15000;
  app.snapshot = { lastScan: "scan-2" };
  await app.refreshDashboardForScanChange();
  assert.equal(app.loadedFor.length, 1);
  assert.equal(app.lastDashboardScan, "scan-0", "节流等待中基线不推进");

  // 到显式加载后的 30s 才拉最新 scan
  app.now = BASE + 35000;
  app.snapshot = { lastScan: "scan-3" };
  await app.refreshDashboardForScanChange();
  assert.equal(app.loadedFor.length, 2);
  assert.equal(app.loadedFor[1], "scan-3");
  assert.equal(app.lastDashboardScan, "scan-3");
  assert.equal(app.lastDashboardLoadAt, BASE + 35000);
});

test("自动刷新节流：loadAll 也计入加载时间并把扫描基线对齐到同一拍", async () => {
  const app = makeApp(BASE);
  app.clearError = () => {};
  app.dashboard = {};
  app.loadSnapshot = async () => {
    app.snapshot = { lastScan: "scan-5", updatedAt: "realtime-5" };
  };
  app.loadBalances = async () => {};
  app.loadDsUsage = async () => {};

  app.now = BASE + 40000;
  await app.loadAll(true, { silent: true });
  assert.equal(app.lastDashboardLoadAt, BASE + 40000);
  assert.equal(app.lastDashboardScan, "scan-5");
  assert.equal(app.loadedFor.length, 1);

  app.now = BASE + 50000;
  app.snapshot = { lastScan: "scan-6" };
  await app.refreshDashboardForScanChange();
  assert.equal(app.loadedFor.length, 1, "loadAll 后 30s 内不自动拉");

  app.now = BASE + 70000;
  await app.refreshDashboardForScanChange();
  assert.equal(app.loadedFor.length, 2);
  assert.equal(app.loadedFor[1], "scan-6");
});

test("loadSnapshot：首次加载把 lastDashboardScan 基线对到快照 lastScan，避免首轮重复", async () => {
  let snapshot = { lastScan: "scan-1", updatedAt: "realtime-1", realtime: null };
  const ctx = {
    mock: true,
    disposed: false,
    snapshot: null,
    lastDashboardScan: undefined,
    lastDashboardLoadAt: 0,
    now: BASE,
    nowMs() { return this.now; },
    sparkHistory: [],
    api: { getSnapshot: async () => snapshot },
    setLoading() {},
    setError() {},
    syncCurrencyFromSnapshot() { return false; },
    renderRealtime() {},
    clearBusyTimer() {},
    syncStatus() {},
  };
  await WorkspaceApp.prototype.loadSnapshot.call(ctx, false, { silent: true });
  assert.equal(ctx.lastDashboardScan, "scan-1", "首次快照加载后初始化扫描基线");

  // 后续 snapshot 重新加载不覆盖旧基线：这样轮询才能发现新扫描并拉一次看板。
  snapshot = { lastScan: "scan-2", updatedAt: "realtime-2", realtime: null };
  await WorkspaceApp.prototype.loadSnapshot.call(ctx, false, { silent: true });
  assert.equal(ctx.lastDashboardScan, "scan-1", "后续加载保留基线，交给轮询比较");

  ctx.dashboardLoads = 0;
  ctx.loadDashboard = async () => { ctx.dashboardLoads += 1; };
  ctx.now = BASE + DASHBOARD_AUTO_REFRESH_MS; // 窗口已过：基线未定义时 lastDashboardLoadAt=0，也允许拉
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.dashboardLoads, 1);
  assert.equal(ctx.lastDashboardScan, "scan-2");
});
