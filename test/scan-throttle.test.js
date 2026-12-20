// 单会话扫描事件的节流与兜底合并：连续 token 事件不能每次变成一次扫描。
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
fs.writeFileSync(fp, content(100));

const { default: Engine } = await import("../runtime/engine/index.js");

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-throttle-data-"));
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: () => undefined },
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

const totalOf = (shared) => Number(
  shared.usageStore.open().prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?")
    .get(`hanako::desktop::::${FILE}`).n,
) || 0;

test("scanSession：同一目标 5 秒内不立刻入队，重复请求合并成一个 trailing 补扫", async () => {
  const { shared, dispose } = await boot();
  const store = shared.usageStore;
  const origReplace = store.replaceSession;
  let writes = 0;
  store.replaceSession = (args) => { writes += 1; return origReplace(args); };
  try {
    // 首次窗口外：立即扫（内容必须真有变化，纯 touch/同内容按新语义走 unchanged）
    fs.writeFileSync(fp, content(101));
    await shared.scanSession({ agentId: "hanako", sessionId: SID });
    assert.equal(writes, 1, "首次请求应立刻扫描");
    assert.equal(totalOf(shared), 111);

    // 5 秒内连发三次：都不该立刻扫，只留一个 trailing timer
    fs.writeFileSync(fp, content(300));
    const p1 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    const p2 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    const p3 = shared.scanSession({ agentId: "hanako", sessionId: SID });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(writes, 1, "窗口内不立即入队");
    assert.equal(totalOf(shared), 111, "窗口内内容还没被扫");

    await Promise.all([p1, p2, p3]);
    assert.equal(writes, 2, "三次请求只合并成一次 trailing 补扫");
    assert.equal(totalOf(shared), 310, "补扫读到最新内容");
  } finally {
    dispose();
  }
});

test("无法定位的连续 scanSession：不立即全扫，5 秒后合并只触发一次增量全扫", async () => {
  const { shared, dispose } = await boot();
  const store = shared.usageStore;
  const origSetMeta = store.setMeta;
  let lastScanWrites = 0;
  store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
  try {
    const ps = ["a", "b", "c", "d"].map((id) =>
      shared.scanSession({ agentId: "nobody", sessionId: `missing-${id}` }));
    await Promise.all(ps);
    assert.equal(lastScanWrites, 0, "认不出目标时不能立即整轮全扫");

    await new Promise((r) => setTimeout(r, 5200));
    await shared.scanPromise;
    assert.equal(lastScanWrites, 1, "多次失败合并成一次较晚的增量全扫");
  } finally {
    dispose();
  }
});

test("显式 scan 立即执行，不被失败兜底 timer 延迟，且会取消那个 timer", async () => {
  const { shared, dispose } = await boot();
  const store = shared.usageStore;
  const origSetMeta = store.setMeta;
  let lastScanWrites = 0;
  store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
  try {
    await shared.scanSession({ agentId: "nobody", sessionId: "missing-explicit" });
    assert.equal(lastScanWrites, 0, "先排上兜底 timer");
    await shared.scan(false);
    assert.equal(lastScanWrites, 1, "显式 scan 应当立刻执行");
    await new Promise((r) => setTimeout(r, 5200));
    assert.equal(lastScanWrites, 1, "原兜底 timer 已取消，不再多扫一轮");
  } finally {
    dispose();
  }
});
