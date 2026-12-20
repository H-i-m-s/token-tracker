// 生成速度脱离扫描依赖：仅靠实时 token_usage 采样就能返回当前速度；扫描落库后同 entry_id 不重复计。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-live-speed-home-"));
process.env.HANA_HOME = home;
const log = { info() {}, warn() {}, error() {} };
const sessDir = path.join(home, "agents", "hanako", "sessions");
fs.mkdirSync(sessDir, { recursive: true });
const BASE = Date.parse("2026-11-02T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();
const J = (o) => JSON.stringify(o);

const { default: Engine } = await import("../runtime/engine/index.js");

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-live-speed-data-"));
  const disposers = [];
  const handlers = new Map();
  const subscribers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: () => undefined },
    log,
    bus: {
      async request() { return { agents: [] }; },
      subscribe: (fn) => { subscribers.push(fn); return () => {}; },
      handle: (type, fn) => { handlers.set(type, fn); return () => {}; },
      emit() {},
    },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  await shared.scan(false);
  const emitUsage = (ev, sessionPath) => {
    for (const fn of subscribers) fn(ev, sessionPath);
  };
  const speed = (sessionPath) => handlers.get("token-tracker.speed")({ sessionPath });
  const dispose = () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } };
  return { shared, speed, emitUsage, dispose };
}

function usageEvent({ requestId, model, provider, out, reasoning = 0, durMs, startMs = 0 }) {
  return {
    type: "token_usage",
    requestId,
    startedAt: T(startMs),
    endedAt: T(startMs + durMs),
    durationMs: durMs,
    modelId: model,
    modelProvider: provider,
    usage: { input: 10, output: out, reasoningTokens: reasoning, totalTokens: 10 + out, cacheRead: 0, cost: 0 },
  };
}

test("仅靠 live token_usage（calls 表还没写）就能返回当前会话速度", async () => {
  const { speed, emitUsage, dispose } = await boot();
  try {
    const livePath = path.join(sessDir, "live-only-session.jsonl");
    assert.equal(await speed(livePath), null, "没有 DB 也没有 live 样本时保持 null（global 兜底无数据）");

    emitUsage(usageEvent({ requestId: "req-1", model: "m", provider: "p", out: 400, reasoning: 40, durMs: 6000 }), livePath);
    const res = await speed(livePath);
    assert.ok(res, "live 样本即可算出速度");
    assert.equal(res.scope, "session");
    assert.equal(res.n, 1);
    assert.equal(res.model, "m");
    assert.equal(res.tps, 80, "400 输出 / (6000-1000)ms 固定起跑开销 ≈ 80 tps");
    assert.equal(res.textTps, 60);
  } finally {
    dispose();
  }
});

test("扫描写入同一次调用后不重复计数（真实 ID 不同也认得出）；模型切换与过滤口径保持原语义", async () => {
  const { shared, speed, emitUsage, dispose } = await boot();
  try {
    const fileName = "live-then-scan.jsonl";
    const filePath = path.join(sessDir, fileName);
    // 真实数据里宿主 requestId 与会话 JSONL 的 message id 并不相同（req-* vs msg-*），
    // 扫描落库后要靠时间、模型、输出和推理量认出同一次调用。
    fs.writeFileSync(filePath, [
      J({ type: "message", id: "u-1", timestamp: T(0), message: { role: "user", content: "问1" } }),
      J({ type: "message", id: "msg-1", parentId: "u-1", timestamp: T(6000), message: { role: "assistant", model: "m", provider: "p", content: "答1", usage: { input: 10, output: 400, reasoning: 40, totalTokens: 410 } } }),
      J({ type: "message", id: "u-2", parentId: "msg-1", timestamp: T(7000), message: { role: "user", content: "问2" } }),
      J({ type: "message", id: "msg-2", parentId: "u-2", timestamp: T(16000), message: { role: "assistant", model: "m", provider: "p", content: "答2", usage: { input: 10, output: 600, reasoning: 60, totalTokens: 610 } } }),
    ].join("\n") + "\n");

    emitUsage(usageEvent({ requestId: "req-1", model: "m", provider: "p", out: 400, reasoning: 40, durMs: 6000, startMs: 0 }), filePath);
    emitUsage(usageEvent({ requestId: "req-2", model: "m", provider: "p", out: 600, reasoning: 60, durMs: 9000, startMs: 7000 }), filePath);
    const before = await speed(filePath);
    assert.equal(before.scope, "session");
    assert.equal(before.n, 2, "扫描前只有两条 live 样本");
    assert.equal(before.model, "m");

    // 扫入库：DB 里出现同两次调用的 calls（message id 与 requestId 不同），合并后仍只有 2 条样本
    await shared.scan(false);
    const after = await speed(filePath);
    assert.equal(after.scope, "session");
    assert.equal(after.n, 2, "DB 已扫到的同一次调用不重复计");
    assert.equal(after.model, "m");

    // 模型切换：新模型样本成为当前模型，只用新模型那段
    emitUsage(usageEvent({ requestId: "req-3", model: "m2", provider: "p", out: 800, reasoning: 80, durMs: 10000, startMs: 20000 }), filePath);
    const switched = await speed(filePath);
    assert.equal(switched.model, "m2", "当前模型取最新采样");
    assert.equal(switched.n, 1, "换模型后只用新模型样本");
    assert.equal(switched.tps, 89, "800 / (10000-1000)ms ≈ 89 tps（固定开销口径）");

    // 过滤：窗口过短 / 输出过小的 live 样本不会进入估计
    const filterPath = path.join(sessDir, "live-filter.jsonl");
    emitUsage(usageEvent({ requestId: "f-1", model: "mx", provider: "px", out: 400, durMs: 1000, startMs: 0 }), filterPath);
    emitUsage(usageEvent({ requestId: "f-2", model: "mx", provider: "px", out: 100, durMs: 8000, startMs: 2000 }), filterPath);
    assert.equal(await speed(filterPath), null, "不满足过滤条件的 live 样本不产生速度");
  } finally {
    dispose();
  }
});

test("桌面会话宿主条目缺 durationMs 时，直接读会话文件末尾也能算出速度（不依赖扫描写库）", async () => {
  const { shared, speed, emitUsage, dispose } = await boot();
  try {
    const fileName = "live-tail-only.jsonl";
    const filePath = path.join(sessDir, fileName);
    fs.writeFileSync(filePath, [
      J({ type: "message", id: "u-1", timestamp: T(0), message: { role: "user", content: "问1" } }),
      J({ type: "message", id: "m-1", parentId: "u-1", timestamp: T(6000), message: { role: "assistant", model: "m", provider: "p", content: "答1", usage: { input: 10, output: 400, reasoning: 40, totalTokens: 410 } } }),
    ].join("\n") + "\n");
    // 宿主 llm_usage 没有耗时，live 采样进不来；calls 也尚未扫描。
    emitUsage(usageEvent({ requestId: "req-tail", model: "m", provider: "p", out: 400, reasoning: 40, durMs: 0, startMs: 0 }), filePath);
    assert.equal(shared._liveSpeedSamples.has(fileName), false, "无耗时的 live 样本不入内存表");
    const res = await speed(filePath);
    assert.ok(res, "文件末尾能兜住当前速度");
    assert.equal(res.scope, "session");
    assert.equal(res.n, 1);
    assert.equal(res.tps, 80, "400 输出 / (6000-1000)ms ≈ 80 tps");
  } finally {
    dispose();
  }
});

test("live 采样按会话文件名隔离、每会话有上限，且无不合法值进入", async () => {
  const { shared, speed, emitUsage, dispose } = await boot();
  try {
    const pathA = path.join(sessDir, "live-a.jsonl");
    const pathB = path.join(sessDir, "live-b.jsonl");
    for (let i = 0; i < 20; i += 1) {
      emitUsage(usageEvent({ requestId: `a-${i}`, model: "m", provider: "p", out: 400, reasoning: 40, durMs: 6000, startMs: i * 10000 }), pathA);
    }
    emitUsage(usageEvent({ requestId: "b-1", model: "m2", provider: "p", out: 600, reasoning: 0, durMs: 6000, startMs: 0 }), pathB);
    assert.equal(shared._liveSpeedSamples.get("live-a.jsonl").length, 16, "每会话最多保留 16 条");
    const a = await speed(pathA);
    const b = await speed(pathB);
    assert.equal(a.scope, "session");
    assert.equal(b.scope, "session");
    assert.equal(b.model, "m2", "不同文件名的会话互不串样本");

    // 无效事件：缺 requestId / durationMs<=0 / output=0 不入采样
    const invalidPath = path.join(sessDir, "live-invalid.jsonl");
    emitUsage(usageEvent({ requestId: "", model: "m", provider: "p", out: 400, durMs: 6000 }), invalidPath);
    emitUsage(usageEvent({ requestId: "bad-1", model: "m", provider: "p", out: 400, durMs: 0 }), invalidPath);
    emitUsage(usageEvent({ requestId: "bad-2", model: "m", provider: "p", out: 0, durMs: 6000 }), invalidPath);
    emitUsage({ type: "token_usage", modelId: "m", usage: { input: 1, output: 400, totalTokens: 401 } }, invalidPath);
    assert.equal(shared._liveSpeedSamples.has("live-invalid.jsonl"), false);
    const invalid = await speed(invalidPath);
    assert.equal(invalid?.scope, "global", "无效 live 采样不进入，退回既有 global 兜底口径");
  } finally {
    dispose();
  }
});
