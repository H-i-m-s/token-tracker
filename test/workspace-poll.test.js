import test from "node:test";
import assert from "node:assert/strict";
import { WorkspaceApp } from "../ui/workspace.mjs";

// 看板只在「扫描写库」后重拉，不跟实时流时间戳走。
test("refreshDashboardForScanChange：lastScan 没变时 updatedAt 变了也不重拉看板", async () => {
  const ctx = {
    snapshot: { lastScan: "2026-11-02T10:00:00.000Z", updatedAt: "实时流-每拍都变" },
    lastDashboardScan: "2026-11-02T10:00:00.000Z",
    dashboardLoads: 0,
    async loadDashboard(force, opts) {
      this.dashboardLoads += 1;
      this.lastForce = force;
      this.lastOpts = opts;
      this.dashboard = {};
    },
  };
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.dashboardLoads, 0, "只有实时时间戳变化不该重拉看板");

  ctx.snapshot = { lastScan: "2026-11-02T10:00:05.000Z", updatedAt: "实时流-每拍都变" };
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.dashboardLoads, 1, "新扫描写库后重拉一次");
  assert.equal(ctx.lastForce, true);
  assert.deepEqual(ctx.lastOpts, { silent: true });
  assert.equal(ctx.lastDashboardScan, "2026-11-02T10:00:05.000Z");
});

test("loadSnapshot：首次加载把 lastDashboardScan 基线对到快照 lastScan，避免首轮重复", async () => {
  let snapshot = { lastScan: "scan-1", updatedAt: "realtime-1", realtime: null };
  const ctx = {
    mock: true,
    disposed: false,
    snapshot: null,
    lastDashboardScan: undefined,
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
  await WorkspaceApp.prototype.refreshDashboardForScanChange.call(ctx);
  assert.equal(ctx.dashboardLoads, 1);
  assert.equal(ctx.lastDashboardScan, "scan-2");
});
