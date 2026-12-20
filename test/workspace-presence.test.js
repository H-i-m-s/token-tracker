// 工作台可见性租约：初始化先上报再加载、心跳/隐藏/dispose 撤租、恢复可见先上报。
import test from "node:test";
import assert from "node:assert/strict";
import { WorkspaceApp } from "../ui/workspace.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withCapturedInterval(fn) {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timer = { cb: null, ms: null };
  globalThis.setInterval = (cb, ms) => { timer.cb = cb; timer.ms = ms; return 1; };
  globalThis.clearInterval = () => {};
  try {
    return fn(timer);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
}

function baseState() {
  return { range: "all", from: "", to: "", agent: [], model: [], provider: [], type: [], view: "overview", autoRefresh: true };
}

function makePresenceApp({ reportPresence, mock = false } = {}) {
  const events = [];
  const api = {
    getInputStatusPrefs: async () => ({ card: true, cache: true, speed: true, ttft: true }),
  };
  if (reportPresence !== undefined) api.reportPresence = reportPresence;
  let state = baseState();
  const app = Object.create(WorkspaceApp.prototype);
  Object.assign(app, {
    api,
    mock,
    hana: {},
    visible: true,
    disposed: false,
    leaseId: "lease-test",
    presenceTimer: null,
    pollTimer: null,
    disposers: [],
    error: "",
    notReady: false,
    loading: 0,
    foregroundLoads: 0,
    dashboardRequest: 0,
    detailsRequest: 0,
    container: { querySelectorAll: () => [] },
    state: {
      get: () => ({ ...state }),
      subscribe: () => () => {},
      dispose: () => {},
    },
    renderShell: () => { events.push("shell"); },
    loadInputStatusPrefs: async () => { events.push("prefs"); },
    initialLoad: async () => { events.push("initialLoad"); },
    startPolling: () => { events.push("polling"); },
    stopPolling: () => { events.push("stopPolling"); },
    loadAll: async () => { events.push("loadAll"); },
    startPresenceHeartbeat() { events.push("heartbeatStart"); return WorkspaceApp.prototype.startPresenceHeartbeat.call(this); },
    stopPresenceHeartbeat() { events.push("heartbeatStop"); return WorkspaceApp.prototype.stopPresenceHeartbeat.call(this); },
  });
  return { app, events, api };
}

test("每个 Workspace 实例生成唯一 leaseId", () => {
  const a = new WorkspaceApp({ hana: {}, api: {}, state: {}, container: {} });
  const b = new WorkspaceApp({ hana: {}, api: {}, state: {}, container: {} });
  assert.ok(typeof a.leaseId === "string" && a.leaseId.length > 0);
  assert.ok(typeof b.leaseId === "string" && b.leaseId.length > 0);
  assert.notEqual(a.leaseId, b.leaseId, "不同实例 leaseId 不重复");
});

test("初始化先上报 presence 并等待完成，再加载首屏数据", async () => {
  const order = [];
  let releasePresence;
  const { app, events } = makePresenceApp({
    reportPresence: async (payload) => {
      order.push(`presence:${payload.visible}`);
      await new Promise((resolve) => { releasePresence = resolve; });
      order.push("presence:resolved");
    },
  });
  // 记录加载事件的真实顺序
  app.loadInputStatusPrefs = async () => { order.push("prefs"); };
  app.initialLoad = async () => { order.push("initialLoad"); };
  app.startPolling = () => { order.push("polling"); };

  const doc = { addEventListener() {}, querySelectorAll: () => [] };
  const realDocument = globalThis.document;
  globalThis.document = doc;
  let initPromise;
  try {
    await withCapturedInterval(async () => {
      initPromise = app.init();
      await sleep(10);
      assert.deepEqual(order, ["presence:true"], "presence 请求未完成前不加载首屏");
      releasePresence();
      await initPromise;
    });
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
  assert.deepEqual(order, ["presence:true", "presence:resolved", "prefs", "initialLoad", "polling"]);
  assert.ok(events.includes("heartbeatStart"), "初始化开启心跳");
});

test("可见时每 10 秒心跳一次续期同一 leaseId", async () => {
  const calls = [];
  const { app } = makePresenceApp({
    reportPresence: async (payload) => { calls.push(payload); return { foreground: true, ensured: false }; },
  });
  await withCapturedInterval(async (timer) => {
    app.startPresenceHeartbeat();
    assert.equal(timer.ms, 10000, "心跳间隔 10 秒");
    assert.equal(typeof timer.cb, "function");
    await timer.cb();
    await timer.cb();
    await sleep(0);
    assert.equal(calls.length, 2, "每次心跳都上报");
    assert.deepEqual(calls[0], { visible: true, leaseId: "lease-test" });
    app.stopPresenceHeartbeat();
    assert.equal(app.presenceTimer, null);
  });
});

test("隐藏时上报 false 并停心跳；恢复可见先上报等待再 loadAll/startPolling", async () => {
  const calls = [];
  let presenceCount = 0;
  let releaseResume;
  const lifecycle = [];
  const { app } = makePresenceApp({
    reportPresence: async (payload) => {
      presenceCount += 1;
      calls.push(payload);
      if (payload.visible && presenceCount >= 3) {
        await new Promise((resolve) => { releaseResume = resolve; });
      }
      return { foreground: payload.visible, ensured: false };
    },
  });
  app.hana = { lifecycle: { subscribe: (cb) => { lifecycle.push(cb); return () => {}; } } };
  app.loadAll = async () => { calls.push({ loadAll: true }); };
  app.startPolling = () => { calls.push({ startPolling: true }); };
  app.stopPolling = () => { calls.push({ stopPolling: true }); };
  app.subscribeLifecycle();
  assert.equal(lifecycle.length, 1);

  await app.reportPresence(true);
  calls.length = 0;
  await withCapturedInterval(async (timer) => {
    app.startPresenceHeartbeat();
    lifecycle[0]({ state: "hidden" });
    await sleep(0);
    assert.deepEqual(calls.find((c) => c.visible !== undefined), { visible: false, leaseId: "lease-test" }, "隐藏立即撤租");
    assert.ok(calls.some((c) => c.stopPolling), "隐藏仍停止轮询");
    assert.ok(app.presenceTimer === null, "隐藏后心跳已停");
    assert.equal(app.visible, false);

    calls.length = 0;
    lifecycle[0]({ state: "visible" });
    await sleep(10);
    assert.deepEqual(calls, [{ visible: true, leaseId: "lease-test" }], "恢复可见先上报，等待完成前不加载");
    assert.equal(typeof releaseResume, "function");
    releaseResume();
    await sleep(10);
    assert.deepEqual(calls.map((c) => Object.keys(c)[0]), ["visible", "loadAll", "startPolling"], "上报完成后再 loadAll 与 startPolling");
    assert.ok(app.presenceTimer !== null, "恢复可见后心跳重新开启");
    assert.equal(timer.ms, 10000);
  });
});

test("dispose 上报 false 并清理心跳", async () => {
  const calls = [];
  const { app } = makePresenceApp({
    reportPresence: async (payload) => { calls.push(payload); return {}; },
  });
  await withCapturedInterval(async () => {
    app.startPresenceHeartbeat();
    assert.ok(app.presenceTimer !== null);
    app.dispose();
    await sleep(0);
    assert.equal(app.presenceTimer, null, "dispose 清掉心跳定时器");
    assert.deepEqual(calls, [{ visible: false, leaseId: "lease-test" }], "dispose 撤租");
  });
});

test("mock 或 API 无 reportPresence 时保持兼容不崩", async () => {
  // API 没有该方法
  const { app, events } = makePresenceApp();
  const realDocument = globalThis.document;
  globalThis.document = { addEventListener() {}, querySelectorAll: () => [] };
  try {
    await withCapturedInterval(async () => {
      await app.init();
    });
  } finally {
    if (realDocument === undefined) delete globalThis.document;
    else globalThis.document = realDocument;
  }
  assert.deepEqual(events.filter((e) => e === "initialLoad" || e === "polling"), ["initialLoad", "polling"]);
  assert.equal(await app.reportPresence(false), null, "无方法时安全返回 null");

  // mock 模式即使有方法也不发请求
  const mockCalls = [];
  const { app: mockApp } = makePresenceApp({
    mock: true,
    reportPresence: async (p) => { mockCalls.push(p); return {}; },
  });
  assert.equal(await mockApp.reportPresence(true), null);
  assert.equal(mockCalls.length, 0, "mock 不向后端发 presence");
});
