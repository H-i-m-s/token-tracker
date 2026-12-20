// 工作台可见性租约驱动的扫描节奏：前台短窗口 / 后台长窗口 / 打开补扫 / 租约过期 / 周期兜底 / dispose。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-presence-home-"));
process.env.HANA_HOME = home;
const log = { info() {}, warn() {}, error() {} };
const sessDir = path.join(home, "agents", "hanako", "sessions");
fs.mkdirSync(sessDir, { recursive: true });

const line = (id, ts, message) => JSON.stringify({ type: "message", id, timestamp: ts, message });
const usage = (input) => ({ input, output: 10, totalTokens: input + 10 });
function sessionContent(p, input) {
  return [
    line(`${p}-u1`, "2026-11-02T10:00:00.000Z", { role: "user", content: "问" }),
    line(`${p}-a1`, "2026-11-02T10:00:05.000Z", { role: "assistant", model: "m", provider: "p", usage: usage(input) }),
  ].join("\n") + "\n";
}
function appendedTurn(p, input) {
  return [
    line(`${p}-u2`, "2026-11-02T10:00:08.000Z", { role: "user", content: "再问" }),
    line(`${p}-a2`, "2026-11-02T10:00:09.000Z", { role: "assistant", model: "m", provider: "p", usage: usage(input) }),
  ].join("\n") + "\n";
}
function bump(file, n) {
  const t = new Date(Date.now() + n * 60_000);
  fs.utimesSync(file, t, t);
}
function writeNew(p, input, n) {
  const file = path.join(sessDir, `${p}.jsonl`);
  fs.writeFileSync(file, sessionContent(p, input));
  bump(file, n);
  return file;
}

const { default: Engine } = await import("../runtime/engine/index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(timing = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-presence-data-"));
  const disposers = [];
  const handlers = new Map();
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: (k) => (k === "scanTiming" ? timing : undefined) },
    log,
    bus: {
      async request() { return { agents: [] }; },
      subscribe: () => () => {},
      handle: (type, fn) => { handlers.set(type, fn); return () => {}; },
      emit() {},
    },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  const presence = (payload) => handlers.get("token-tracker.presence")(payload);
  const dispose = () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } };
  return { shared, store: shared.usageStore, presence, handlers, dispose };
}

const totalOf = (shared, p) => Number(
  shared.usageStore.open().prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?")
    .get(`hanako::desktop::::${p}.jsonl`).n,
) || 0;

function watchWrites(shared) {
  const store = shared.usageStore;
  let writes = 0;
  const origAppend = store.appendSession.bind(store);
  const origReplace = store.replaceSession.bind(store);
  store.appendSession = (a) => { writes += 1; return origAppend(a); };
  store.replaceSession = (a) => { writes += 1; return origReplace(a); };
  return { get writes() { return writes; } };
}

test("后台事件不按短窗口写；出现前台租约后等待中的批次按前台窗口扫", async () => {
  const p = "presence-mode";
  writeNew(p, 100, 1);
  const { shared, presence, dispose } = await boot({
    foregroundBatchMs: 30, backgroundBatchMs: 400, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  try {
    const w = watchWrites(shared);
    const file = path.join(sessDir, `${p}.jsonl`);
    fs.appendFileSync(file, appendedTurn(p, 300));
    bump(file, 10);

    const pending = shared.scanSession({ agentId: "hanako", sessionId: p });
    await sleep(110);
    assert.equal(w.writes, 0, "后台默认长窗口（400ms），30ms 内不写库");

    const res = await presence({ visible: true, leaseId: "lease-1" });
    assert.equal(res.foreground, true, "有效租约进入前台");
    assert.equal(res.ensured, false, "刚扫过未超过补扫阈值，不重复扫");

    const value = await Promise.race([pending, sleep(300).then(() => "timeout")]);
    assert.equal(value, true, "等待中的批次在切到前台后按前台窗口执行");
    assert.equal(w.writes, 1, "只写一次");
    assert.equal(totalOf(shared, p), 110 + 310, "内容已扫到");
  } finally {
    dispose();
  }
});

test("前台心跳只续期不重复触发补扫", async () => {
  const p = "presence-heartbeat";
  writeNew(p, 100, 1);
  const { shared, presence, dispose } = await boot({
    foregroundBatchMs: 30, backgroundBatchMs: 400, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 1,
  });
  try {
    await sleep(60);
    const first = await presence({ visible: true, leaseId: "lease-hb" });
    assert.equal(first.foreground, true);
    assert.equal(first.ensured, true, "首次进入前台时距上次扫描已超过阈值，补扫一轮");
    const lastAfterFirst = shared.data.lastScan;
    assert.ok(lastAfterFirst, "补扫后 last_scan 存在");
    const store = shared.usageStore;
    const origSetMeta = store.setMeta.bind(store);
    let lastScanWrites = 0;
    store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
    await sleep(10);
    const again = await presence({ visible: true, leaseId: "lease-hb" });
    assert.equal(again.foreground, true);
    assert.equal(again.ensured, false, "已有前台租约时心跳不触发补扫");
    assert.equal(lastScanWrites, 0, "不重复写 last_scan");
  } finally {
    dispose();
  }
});

test("打开工作台时距 last_scan 超阈值立即补扫，未超不重复扫", async () => {
  writeNew("presence-stale", 100, 1);
  const { shared, store, presence, dispose } = await boot({
    foregroundBatchMs: 30, backgroundBatchMs: 400, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  try {
    const fresh = await presence({ visible: true, leaseId: "lease-fresh" });
    assert.equal(fresh.ensured, false, "刚扫过不补扫");
    const lastFresh = shared.data.lastScan;

    await presence({ visible: false, leaseId: "lease-fresh" });
    const oldIso = new Date(Date.now() - 3600_000).toISOString();
    store.setMeta("last_scan", oldIso);
    shared.data.lastScan = oldIso;

    const stale = await presence({ visible: true, leaseId: "lease-stale" });
    assert.equal(stale.foreground, true);
    assert.equal(stale.ensured, true, "距上次扫描超过阈值，进入前台时立即补扫");
    assert.notEqual(shared.data.lastScan, oldIso, "补扫后 last_scan 已更新");
    assert.equal(stale.lastScan, shared.data.lastScan);
    assert.notEqual(lastFresh, shared.data.lastScan);
  } finally {
    dispose();
  }
});

test("撤租立即回后台：等待中的批次改按后台窗口执行", async () => {
  const p = "presence-withdraw";
  writeNew(p, 100, 1);
  const { shared, presence, dispose } = await boot({
    foregroundBatchMs: 60, backgroundBatchMs: 500, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  try {
    const w = watchWrites(shared);
    await presence({ visible: true, leaseId: "lease-w" });
    const file = path.join(sessDir, `${p}.jsonl`);
    fs.appendFileSync(file, appendedTurn(p, 300));
    bump(file, 10);
    const pending = shared.scanSession({ agentId: "hanako", sessionId: p });
    await sleep(10);
    const off = await presence({ visible: false, leaseId: "lease-w" });
    assert.equal(off.foreground, false, "撤租后回到后台");
    await sleep(120);
    assert.equal(w.writes, 0, "原 60ms 前台窗口不再触发，改按 500ms 后台窗口");
    const value = await Promise.race([pending, sleep(900).then(() => "timeout")]);
    assert.equal(value, true, "后台窗口到期后仍会扫");
    assert.equal(w.writes, 1);
  } finally {
    dispose();
  }
});

test("租约过期自动清除并回后台重排等待中的批次", async () => {
  const p = "presence-expire";
  writeNew(p, 100, 1);
  const { shared, presence, dispose } = await boot({
    foregroundBatchMs: 150, backgroundBatchMs: 400, presenceTtlMs: 80,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  try {
    const w = watchWrites(shared);
    await presence({ visible: true, leaseId: "lease-exp" });
    const file = path.join(sessDir, `${p}.jsonl`);
    fs.appendFileSync(file, appendedTurn(p, 300));
    bump(file, 10);
    const pending = shared.scanSession({ agentId: "hanako", sessionId: p });
    await sleep(210);
    assert.equal(w.writes, 0, "租约 80ms 过期后回后台，原 150ms 前台窗口不再触发");
    const quiet = await presence({ visible: false, leaseId: "no-such-lease" });
    assert.equal(quiet.foreground, false, "过期后任意查询都显示后台");
    const value = await Promise.race([pending, sleep(800).then(() => "timeout")]);
    assert.equal(value, true, "回后台后按 400ms 窗口到期执行");
    assert.equal(w.writes, 1);
  } finally {
    dispose();
  }
});

test("非法 presence payload 安全忽略/拒绝", async () => {
  const { presence, dispose } = await boot({
    foregroundBatchMs: 30, backgroundBatchMs: 400, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  try {
    const badPayloads = [
      null, undefined, "x", 42, {}, { visible: true }, { visible: true, leaseId: "" },
      { visible: true, leaseId: "   " }, { visible: true, leaseId: "x".repeat(500) },
      { visible: true, leaseId: 123 },
    ];
    for (const payload of badPayloads) {
      const res = await Promise.race([presence(payload), sleep(200).then(() => "hang")]);
      assert.notEqual(res, "hang", "非法 payload 不能挂住");
      assert.equal(res.foreground, false, "非法 payload 不会进入前台");
      assert.equal(res.ensured, false);
    }
    const ok = await presence({ visible: true, leaseId: "valid-lease" });
    assert.equal(ok.foreground, true, "合法租约仍可进入前台");
  } finally {
    dispose();
  }
});

test("周期兜底：后台跳过直到 backgroundIntervalMs，前台按 scanInterval 回调执行", async () => {
  writeNew("presence-periodic", 100, 1);
  const realSetInterval = globalThis.setInterval;
  const intervals = [];
  globalThis.setInterval = (cb, ms) => {
    // 真实 timer 不用来触发（用 captured cb 手动驱动），但保留可用 handle，dispose 能正常 clearInterval。
    const handle = realSetInterval(() => {}, 0x7fffffff);
    const entry = { cb, ms, handle, cleared: false };
    intervals.push(entry);
    return handle;
  };
  let booted;
  try {
    booted = await boot({
      foregroundBatchMs: 30, backgroundBatchMs: 400, presenceTtlMs: 5000,
      backgroundIntervalMs: 300, ensureScanAgeMs: 60000,
    });
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  const { shared, presence, dispose } = booted;
  try {
    const scanTimer = intervals.find((i) => i.ms === 60000);
    assert.ok(scanTimer, "scanInterval 默认 60 秒建了周期 timer");
    let scanCalls = 0;
    const origScan = shared.scan;
    shared.scan = (force) => { scanCalls += 1; return origScan(force); };

    // 后台：last_scan 很近 → 跳过
    scanTimer.cb();
    await sleep(30);
    assert.equal(scanCalls, 0, "后台距上次扫描不足背景间隔，周期兜底跳过");

    // 后台：last_scan 超过背景间隔 → 执行一次整轮增量
    shared.data.lastScan = new Date(Date.now() - 1000).toISOString();
    scanTimer.cb();
    await sleep(60);
    await shared.scanPromise;
    assert.equal(scanCalls, 1, "后台到期执行一次整轮增量");
    assert.ok(Date.now() - Date.parse(shared.data.lastScan) < 1000, "扫描完成后 last_scan 更新");

    // 前台：同一 timer 回调按 scanInterval 直接执行，不受背景间隔限制
    await presence({ visible: true, leaseId: "lease-periodic" });
    scanTimer.cb();
    await sleep(60);
    await shared.scanPromise;
    assert.equal(scanCalls, 2, "前台按 scanInterval 执行周期增量");

    // 已有扫描进行时不重复排队
    scanTimer.cb();
    scanTimer.cb();
    await sleep(30);
    await shared.scanPromise;
    assert.equal(scanCalls, 3, "上一轮扫描未结束时 cycle 只合并、不额外排队");
  } finally {
    dispose();
  }
});

test("切回后台后自动释放临时内存，回到前台不再触发", async () => {
  writeNew("presence-mem", 100, 1);
  const { shared, presence, dispose } = await boot({
    foregroundBatchMs: 30, backgroundBatchMs: 400, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  try {
    const store = shared.usageStore;
    const cache = shared._sessionScanCache;
    let trimmed = 0, cleared = 0;
    const origTrim = store.trimMemory.bind(store);
    store.trimMemory = () => { trimmed += 1; return origTrim(); };
    const origClear = cache.clearMemory.bind(cache);
    cache.clearMemory = () => { cleared += 1; return origClear(); };

    await presence({ visible: true, leaseId: "lease-mem" });
    await sleep(20);
    assert.equal(trimmed, 0, "前台不释放");
    await presence({ visible: false, leaseId: "lease-mem" });
    await sleep(80);
    assert.equal(trimmed, 1, "撤租回到后台时清理调用临时缓存");
    assert.equal(cleared, 1, "撤租回到后台时清理续扫状态缓存");
    assert.equal(shared._backgroundTrimCount, 1);
  } finally {
    dispose();
  }
});

test("dispose 清理存在性租约与批次 timer，未完成 waiter 返回 false 且不再扫描", async () => {
  const p = "presence-dispose";
  writeNew(p, 100, 1);
  const { shared, presence, dispose } = await boot({
    foregroundBatchMs: 40, backgroundBatchMs: 400, presenceTtlMs: 5000,
    backgroundIntervalMs: 100000, ensureScanAgeMs: 60000,
  });
  const w = watchWrites(shared);
  await presence({ visible: true, leaseId: "lease-d" });
  const file = path.join(sessDir, `${p}.jsonl`);
  fs.appendFileSync(file, appendedTurn(p, 250));
  bump(file, 10);
  const pending = shared.scanSession({ agentId: "hanako", sessionId: p });
  dispose();
  const value = await Promise.race([pending, sleep(500).then(() => "timeout")]);
  assert.equal(value, false, "dispose 时未完成 waiter 被 resolve(false)");
  await sleep(500);
  assert.equal(w.writes, 0, "dispose 后不再扫描写库");
});
