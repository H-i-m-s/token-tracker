// 单会话扫描请求的批次窗口：窗口内不写库，重复请求合并，窗口结束统一扫最新内容。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-throttle-home-"));
process.env.HANA_HOME = home;
const log = { info() {}, warn() {}, error() {} };
const sessDir = path.join(home, "agents", "hanako", "sessions");
fs.mkdirSync(sessDir, { recursive: true });
const FILE = "2026-11-02T10-00-00-000Z_01a16961-throttle.jsonl";
const SID = "01a16961-throttle";
const fp = path.join(sessDir, FILE);

const line = (ts, message) => JSON.stringify({ type: "message", timestamp: ts, message });
const content = (input) => [
  line("2026-11-02T10:00:00.000Z", { role: "user", content: "问" }),
  line("2026-11-02T10:00:05.000Z", { role: "assistant", model: "m", provider: "p", usage: { input, output: 10, totalTokens: input + 10 } }),
].join("\n") + "\n";
const bump = (n) => {
  const t = new Date(Date.now() + n * 1000);
  fs.utimesSync(fp, t, t);
};
fs.writeFileSync(fp, content(100));

const { default: Engine } = await import("../runtime/engine/index.js");

async function boot(batchMs = 60) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-throttle-data-"));
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: (k) => (k === "scanBatchMs" ? batchMs : undefined) },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  return {
    shared,
    dispose: () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const totalOf = (shared) => Number(
  shared.usageStore.open().prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?")
    .get(`hanako::desktop::::${FILE}`).n,
) || 0;

test("scanSession：窗口内不立即写库，重复请求合并，窗口后扫到最新内容", async () => {
  const { shared, dispose } = await boot(60);
  const store = shared.usageStore;
  const origAppend = store.appendSession.bind(store);
  const origReplace = store.replaceSession.bind(store);
  let writes = 0;
  store.appendSession = (args) => { writes += 1; return origAppend(args); };
  store.replaceSession = (args) => { writes += 1; return origReplace(args); };
  try {
    assert.equal(totalOf(shared), 110, "首轮全量已铺初始内容");

    // 窗口内连发三次：都不该立刻写库，只留一个批次窗口
    fs.writeFileSync(fp, content(300));
    bump(10);
    const p1 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    const p2 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    const p3 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    await sleep(20);
    assert.equal(writes, 0, "窗口内不立即写库");
    assert.equal(totalOf(shared), 110, "窗口内内容还没被扫");

    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, [true, true, true], "统一批次完成后所有 waiter 一起结束");
    assert.equal(writes, 1, "三次请求合并成一次批次扫描");
    assert.equal(totalOf(shared), 310, "批次扫到最新内容");

    // 第二个窗口：重复请求仍合并，不沿用上一个窗口的 timer
    fs.writeFileSync(fp, content(500));
    bump(20);
    const q1 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    const q2 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    await sleep(20);
    assert.equal(writes, 1, "第二个窗口内同样不写");
    assert.equal(totalOf(shared), 310);
    await Promise.all([q1, q2]);
    assert.equal(writes, 2, "第二个窗口只补扫一次");
    assert.equal(totalOf(shared), 510, "扫到第二批最新内容");
  } finally {
    dispose();
  }
});

test("无法定位的连续 scanSession：窗口后合并只触发一次较晚的增量全扫", async () => {
  const { shared, dispose } = await boot(60);
  const store = shared.usageStore;
  const origSetMeta = store.setMeta;
  let lastScanWrites = 0;
  store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
  try {
    const ps = ["a", "b", "c", "d"].map((id) =>
      shared.scanSession({ agentId: "nobody", sessionId: `missing-${id}` }));
    await Promise.all(ps);
    assert.equal(lastScanWrites, 0, "认不出目标时不能立即整轮全扫");

    await sleep(5200);
    await shared.scanPromise;
    assert.equal(lastScanWrites, 1, "多次失败合并成一次较晚的增量全扫");
  } finally {
    dispose();
  }
});

test("显式 scan 立即执行，不被失败兜底 timer 延迟，且会取消那个 timer", async () => {
  const { shared, dispose } = await boot(60);
  const store = shared.usageStore;
  const origSetMeta = store.setMeta;
  let lastScanWrites = 0;
  store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
  try {
    await shared.scanSession({ agentId: "nobody", sessionId: "missing-explicit" });
    assert.equal(lastScanWrites, 0, "先排上兜底 timer");
    await shared.scan(false);
    assert.equal(lastScanWrites, 1, "显式 scan 应当立刻执行");
    await sleep(5200);
    assert.equal(lastScanWrites, 1, "原兜底 timer 已取消，不再多扫一轮");
  } finally {
    dispose();
  }
});
