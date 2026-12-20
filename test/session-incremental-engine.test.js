import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 引擎模块顶层按 HANA_HOME 计算 agents 路径，必须先设好环境变量再 import。
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tt-inc-home-"));
process.env.HANA_HOME = HOME;

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { hashSessionKey } from "../runtime/engine/services/usage-schema.js";
import { scanSessionStream, scanSessionIncremental } from "../runtime/engine/services/session-scan.js";
import { buildUsageReport } from "../runtime/engine/services/usage-report.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const J = (o) => JSON.stringify(o);
const BASE = Date.parse("2024-03-05T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();

const { default: Engine } = await import("../runtime/engine/index.js");

function tempDir(prefix = "tt-inc-data-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeEngine(dataDir) {
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: (k) => (k === "scanBatchMs" ? 30 : undefined) },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  return { engine, disposers };
}

async function boot(dataDir) {
  const { engine, disposers } = makeEngine(dataDir);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  await shared.scan(false);
  return { shared, disposers, dispose: () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } } };
}

function futureMtime(file, n = 1) {
  const t = new Date(Date.now() + n * 60_000);
  fs.utimesSync(file, t, t);
  return t.getTime();
}

function rows(source, sql, ...params) {
  if (source && typeof source.open === "function") {
    if (/\bFROM calls\b/i.test(sql) && typeof source.ensureSessionCallsLoaded === "function") {
      for (const v of params) if (typeof v === "string" && v.includes("::")) source.ensureSessionCallsLoaded(v);
    }
    return source.open().prepare(sql).all(...params).map((r) => ({ ...r }));
  }
  const db = new Driver(source, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    try { db.close(); } catch {}
  }
}

function reportOf(store, key, agent) {
  return buildUsageReport({
    store, dataDir: "", agentNames: { [agent]: agent }, range: "all", filters: { agent: [agent] },
    fxRate: 1, priceTable: {},
  });
}

// 从当前文件内容重新建一个全新库（只扫这一个会话），作为“删库后全量扫描”的对照。
function freshOracle(fileInfo) {
  const dir = tempDir("tt-inc-oracle-");
  const file = path.join(dir, "usage.sqlite");
  const store = openUsageStore({ DatabaseSync: Driver, file, log });
  store.transaction(() => {
    const out = scanSessionStream({
      filePath: fileInfo.filePath, fileName: fileInfo.fileName, key: fileInfo.key,
      agent: fileInfo.agent, type: fileInfo.type, channel: fileInfo.channel || null,
      claim: (id) => store.claimEntry(id, fileInfo.key), log,
    });
    if (!out.ok) throw new Error(out.message);
    store.replaceSession({ key: fileInfo.key, file: out.file, turns: out.turns, calls: out.calls });
  });
  store.rebuildSummaryAll();
  return { store, file };
}

function assertStoreEquals(engineStore, oracleFile) {
  const tables = [
    ["session_files", "SELECT * FROM session_files ORDER BY key"],
    ["turns", "SELECT * FROM turns ORDER BY session_key, seq"],
    ["calls", "SELECT * FROM calls ORDER BY session_key, call_no"],
    ["entry_claims", "SELECT * FROM entry_claims ORDER BY entry_id"],
    ["usage_facts", "SELECT * FROM usage_facts ORDER BY day, hour, agent, bucket, model, provider"],
    ["traffic_daily", "SELECT * FROM traffic_daily ORDER BY day, agent, bucket, model, provider"],
    ["summary_pending", "SELECT * FROM summary_pending ORDER BY day"],
  ];
  for (const [name, sql] of tables) {
    if (/\bFROM calls\b/i.test(sql) && engineStore && typeof engineStore.ensureSessionCallsLoaded === "function") engineStore.ensureSessionCallsLoaded(INC_KEY);
    let a = rows(engineStore, sql);
    let b = rows(oracleFile, sql);
    if (name === "session_files") {
      a = a.map(({ updated_at, ...rest }) => rest);
      b = b.map(({ updated_at, ...rest }) => rest);
    }
    assert.deepEqual(a, b, name + " 必须与全量重扫一致");
  }
}

const INC_AGENT = "incagent";
const INC_UUID = "01a16961-aaaa-4bbb-8ccc-0000000000a1";
const INC_FILE = `2024-03-05T10-00-00-000Z_${INC_UUID}.jsonl`;
const INC_PATH = path.join(HOME, "agents", INC_AGENT, "sessions", INC_FILE);
const INC_KEY = `${INC_AGENT}::desktop::::${INC_FILE}`;

function initialSession() {
  fs.mkdirSync(path.dirname(INC_PATH), { recursive: true });
  const lines = [
    { type: "model_change", id: "mc1", parentId: null, timestamp: T(0), provider: "provA", model: "mA" },
    { type: "message", id: "sys", parentId: null, timestamp: T(0), message: { role: "system", content: "", sections: { preamble: "系统提示".repeat(20) }, toolsAdded: [{ name: "t1", description: "工具" }] } },
    { type: "message", id: "u1", parentId: "sys", timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "第一轮问" + "内容".repeat(30) }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: T(2000), message: { role: "assistant", model: "mA", provider: "provA", content: [{ type: "text", text: "第一轮回答".repeat(20) }], usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, reasoning: 2, totalTokens: 120, cost: { total: 0.01 } } } },
  ];
  fs.writeFileSync(INC_PATH, lines.map(J).join("\n") + "\n");
  return futureMtime(INC_PATH, 1);
}

test("引擎增量：追加扫描只走 appendSession，落库与全量逐字段一致（raw/claims/summary/report）", SKIP, async () => {
  initialSession();
  const { shared, dispose } = await boot(tempDir());
  const store = shared.usageStore;
  const media = path.join(tempDir("tt-inc-media-"), "gen.png");
  fs.writeFileSync(media, Buffer.alloc(2048, 5));
  try {
    let appendCalls = 0, replaceCalls = 0, releaseCalls = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    const origRelease = store.releaseClaims.bind(store);
    store.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
    store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
    store.releaseClaims = (key) => { releaseCalls += 1; return origRelease(key); };

    // 追加：同轮 assistant（model/provider 切换）+ toolResult + 延迟媒体回执 + 新 user/model_change/assistant/失败调用 + 坏行
    const chunk = [
      { type: "message", id: "a2", parentId: "a1", timestamp: T(5000), message: { role: "assistant", model: "mB", provider: "provB", content: [{ type: "text", text: "同轮第二答".repeat(10) }], usage: { input: 200, output: 30, cacheRead: 50, cacheWrite: 0, reasoning: 4, totalTokens: 230 } } },
      { type: "message", id: "tr1", parentId: "a2", timestamp: T(5500), message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "工具结果" }] } },
      { type: "custom", customType: "hana-deferred-result", id: "d1", parentId: "tr1", timestamp: T(6000), data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } } },
      { type: "message", id: "u2", parentId: "d1", timestamp: T(8000), message: { role: "user", content: [{ type: "text", text: "第二轮问" }] } },
      { type: "model_change", id: "mc2", parentId: "u2", timestamp: T(9000), provider: "provC", model: "mC" },
      { type: "message", id: "a3", parentId: "mc2", timestamp: T(10000), message: { role: "assistant", model: "mC", provider: "provC", content: [{ type: "text", text: "第二轮回答" }], usage: { input: 300, output: 40, cacheRead: 200, cacheWrite: 10, reasoning: 5, totalTokens: 340 } } },
      { type: "message", id: "f1", parentId: "a3", timestamp: T(11000), message: { role: "assistant", model: "mC", provider: "provC", stopReason: "error", content: [{ type: "text", text: "失败" }], usage: { input: 11, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 14 } } },
    ];
    fs.appendFileSync(INC_PATH, chunk.map(J).join("\n") + "\n{坏行\n\n");
    futureMtime(INC_PATH, 2);
    await shared.scan(false);

    assert.ok(appendCalls >= 1, "应走 appendSession");
    assert.equal(replaceCalls, 0, "增量路径不应整会话 replaceSession");
    assert.equal(releaseCalls, 0, "增量路径不应 releaseClaims");
    assert.equal(shared.usageStore.getSessionFile(INC_KEY).messageCount, 8, "messageCount 累加（含 toolResult）");

    // 再次追加：改写最后一轮 + 新轮
    const chunk2 = [
      { type: "message", id: "a4", parentId: "f1", timestamp: T(12000), message: { role: "assistant", model: "provC", provider: "provC", content: [{ type: "text", text: "最后一轮再来一段" }], usage: { input: 50, output: 8, cacheRead: 10, cacheWrite: 0, totalTokens: 58 } } },
      { type: "message", id: "u3", parentId: "a4", timestamp: T(14000), message: { role: "user", content: [{ type: "text", text: "第三轮" }] } },
      { type: "message", id: "a5", parentId: "u3", timestamp: T(15000), message: { role: "assistant", model: "mA", provider: "provA", content: [{ type: "text", text: "第三轮答" }], usage: { input: 70, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 82 } } },
    ];
    fs.appendFileSync(INC_PATH, chunk2.map(J).join("\n") + "\n");
    futureMtime(INC_PATH, 3);
    await shared.scan(false);
    assert.equal(replaceCalls, 0, "第二次追加也不应全量替换");
    assert.equal(releaseCalls, 0);

    // 与全新库全量扫描逐表对比
    const oracle = freshOracle({ filePath: INC_PATH, fileName: INC_FILE, key: INC_KEY, agent: INC_AGENT, type: "desktop", channel: null });
    try {
      assertStoreEquals(shared.usageStore, oracle.file);
      const got = reportOf(store, INC_KEY, INC_AGENT);
      const exp = reportOf(oracle.store, INC_KEY, INC_AGENT);
      assert.deepEqual(got, exp, "看板报告逐字段一致");
      assert.ok(got.summary.totalTokens > 0);
      assert.ok(got.summary.traffic.total > 0, "流量合计非 0");
    } finally {
      oracle.store.close();
    }
  } finally {
    dispose();
  }
});

test("增量 delta：最后一轮从失败调用升至有模型、流量键迁移，旧轮不变时不重复产出", SKIP, () => {
  const dir = tempDir("tt-inc-delta-");
  const fileName = "2024-03-07T10-00-00-000Z_delta.jsonl";
  const filePath = path.join(dir, fileName);
  const key = `deltaagent::desktop::::${fileName}`;
  const fileInfo = { filePath, fileName, key, agent: "deltaagent", type: "desktop", channel: null };
  const usage = (i, o) => ({ input: i, output: o, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: i + o });
  const initial = [
    { type: "message", id: "u1", parentId: null, timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "问" }] } },
    { type: "message", id: "f1", parentId: "u1", timestamp: T(2000), message: { role: "assistant", model: "mF", provider: "pF", stopReason: "error", content: [{ type: "text", text: "失败输出" }], usage: usage(20, 5) } },
  ];
  fs.writeFileSync(filePath, initial.map(J).join("\n") + "\n");
  futureMtime(filePath, 50);

  const dbFile = path.join(dir, "usage.sqlite");
  const store = openUsageStore({ DatabaseSync: Driver, file: dbFile, log });
  try {
    const full = store.transaction(() => {
      const out = scanSessionStream({
        ...fileInfo,
        claim: (id) => store.claimEntry(id, key),
        log,
      });
      if (!out.ok) throw new Error(out.message);
      store.replaceSession({ key, file: out.file, turns: out.turns, calls: out.calls });
      return out;
    });
    store.rebuildSummaryAll();
    const state = full.state;
    assert.equal(rows(dbFile, "SELECT COUNT(*) AS n FROM calls")[0].n, 1, "失败调用也算 calls 行");
    assert.equal(rows(dbFile, "SELECT COUNT(*) AS n FROM usage_facts")[0].n, 0, "失败调用不进事实层");
    const t0 = rows(dbFile, "SELECT * FROM traffic_daily");
    assert.equal(t0.length, 1);
    assert.equal(t0[0].model, "", "只看失败调用时轮模型为空");
    assert.ok(t0[0].up_text > 0);

    // 追加成功 assistant：轮 model/provider 从未知变 mA/pA；旧流量键要减掉、新键加上
    const a1 = { type: "message", id: "a1", parentId: "f1", timestamp: T(3000), message: { role: "assistant", model: "mA", provider: "pA", content: [{ type: "text", text: "成功输出" }], usage: usage(100, 20) } };
    fs.appendFileSync(filePath, J(a1) + "\n");
    futureMtime(filePath, 51);
    const inc1 = store.transaction(() => {
      const out = scanSessionIncremental({ state, ...fileInfo, claim: (id) => store.claimEntry(id, key), log });
      assert.equal(out.ok, true);
      store.appendSession({ key, file: out.file, turns: out.turns, calls: out.calls });
      return out;
    });
    assert.equal(store.hasPendingSummary(), false, "已有 calls 的会话走直接 delta，不标 pending");
    assert.deepEqual(inc1.turns.map((t) => t.seq), [1]);
    assert.equal(inc1.turns[0].model, "mA");
    assert.equal(inc1.turns[0].provider, "pA");
    const t1 = rows(dbFile, "SELECT * FROM traffic_daily");
    assert.equal(t1.length, 1, "旧空模型键归零被删，只留新键");
    assert.equal(t1[0].model, "mA");
    assert.equal(t1[0].provider, "pA");
    assert.ok(t1[0].up_text > t0[0].up_text, "成功加调用后上传字节增加");
    const facts1 = rows(dbFile, "SELECT * FROM usage_facts");
    assert.equal(facts1.length, 1);
    assert.equal(facts1[0].total, 120);
    assert.equal(facts1[0].assistant, 1);

    const oracle1 = freshOracle(fileInfo);
    try { assertStoreEquals(dbFile, oracle1.file); } finally { oracle1.store.close(); }

    // 再开新轮：旧轮（seq1）不再产出，只产 seq2 + 新 call
    const chunk2 = [
      { type: "message", id: "u2", parentId: "a1", timestamp: T(4000), message: { role: "user", content: [{ type: "text", text: "第二问" }] } },
      { type: "message", id: "a2", parentId: "u2", timestamp: T(5000), message: { role: "assistant", model: "mA", provider: "pA", content: [{ type: "text", text: "第二答" }], usage: usage(30, 6) } },
    ];
    fs.appendFileSync(filePath, chunk2.map(J).join("\n") + "\n");
    futureMtime(filePath, 52);
    const inc2 = store.transaction(() => {
      const out = scanSessionIncremental({ state, ...fileInfo, claim: (id) => store.claimEntry(id, key), log });
      assert.equal(out.ok, true);
      store.appendSession({ key, file: out.file, turns: out.turns, calls: out.calls });
      return out;
    });
    assert.deepEqual(inc2.turns.map((t) => t.seq), [2], "旧轮没变不应产出");
    assert.equal(inc2.calls.length, 1);
    const oracle2 = freshOracle(fileInfo);
    try { assertStoreEquals(dbFile, oracle2.file); } finally { oracle2.store.close(); }
  } finally {
    store.close();
  }
});

test("legacy→calls 切换：appendSession 把相关天标 pending，一次日重建后不双算不漏算", SKIP, () => {
  const dir = tempDir("tt-inc-legacy-");
  const file = path.join(dir, "usage.sqlite");
  const store = openUsageStore({ DatabaseSync: Driver, file, log });
  const key = "legacyagent::desktop::::legacy.jsonl";
  try {
    store.transaction(() => {
      store.replaceSession({
        key,
        file: { agent: "legacyagent", type: "desktop", filePath: "/x/legacy.jsonl", fileName: "legacy.jsonl", mtime: 1, size: 10 },
        turns: [{
          seq: 1, at: "2024-03-05T09:00:00", day: "2024-03-05", agent: "legacyagent", type: "desktop",
          provider: "", model: "", total: 1000, input: 800, output: 200, cacheRead: 100, cacheWrite: 0, reasoning: 0,
          calls: 0, failedCalls: 0, upText: 0, upImage: 0, downText: 0, downMedia: 0, elapsedMs: 100, origin: "legacy",
        }],
        calls: [],
      });
    });
    store.rebuildSummaryAll();
    const legacyFacts = rows(file, "SELECT * FROM usage_facts ORDER BY day, hour");
    assert.equal(legacyFacts.length, 1);
    assert.equal(legacyFacts[0].total, 1000, "无 calls 时 legacy turns 计入事实层");
    assert.equal(legacyFacts[0].bucket, "desktop");
    assert.equal(store.hasPendingSummary(), false);

    // 文件开始出现 calls：同一轮被 assistant 追加（turn 更新）+ 新 call
    store.appendSession({
      key,
      file: { agent: "legacyagent", type: "desktop", filePath: "/x/legacy.jsonl", fileName: "legacy.jsonl", mtime: 2, size: 20 },
      turns: [{
        seq: 1, at: "2024-03-05T09:00:00", day: "2024-03-05", agent: "legacyagent", type: "desktop",
        provider: "provA", model: "mA", total: 1500, input: 1000, output: 300, cacheRead: 200, cacheWrite: 0, reasoning: 0,
        calls: 1, failedCalls: 0, upText: 10, upImage: 0, downText: 5, downMedia: 0, elapsedMs: 200, origin: "scan",
      }],
      calls: [{
        turnNo: 1, callNo: 1, entryId: "c1", at: "2024-03-05T09:05:00", day: "2024-03-05", hour: 9,
        agent: "legacyagent", type: "desktop", provider: "provA", model: "mA", failed: false, hasUsage: 1,
        input: 200, output: 100, cacheRead: 100, cacheWrite: 0, reasoning: 0, total: 300,
      }],
    });
    assert.equal(store.hasPendingSummary(), true, "legacy→calls 切换必须标 pending");
    assert.deepEqual(store.open().prepare("SELECT day FROM summary_pending").all().map((r) => r.day), ["2024-03-05"]);
    // flush 前仍是旧的 legacy 汇总
    assert.equal(rows(file, "SELECT total FROM usage_facts")[0].total, 1000);

    store.flushPendingSummary();
    assert.equal(store.hasPendingSummary(), false);
    const facts = rows(file, "SELECT * FROM usage_facts ORDER BY day, hour");
    assert.equal(facts.length, 1, "旧 legacy 行被清掉，只剩 calls 事实");
    assert.equal(facts[0].bucket, "desktop");
    assert.equal(facts[0].model, "mA");
    assert.equal(facts[0].provider, "provA");
    assert.equal(facts[0].total, 300, "只算 calls 合格用量，不叠加 legacy 的 1000");
    assert.equal(facts[0].assistant, 1);
    const traffic = rows(file, "SELECT * FROM traffic_daily");
    assert.equal(traffic.length, 1);
    assert.equal(traffic[0].down_text, 5);
    assert.equal(store.open().prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ?").get(key).n, 1);
  } finally {
    store.close();
  }
});

test("失败回滚：append 抛错时 DB 不变、状态被丢弃；下一次自动回退全量恢复", SKIP, async () => {
  // 先用全新引擎把现有 incagent 会话装进去
  const { shared, dispose } = await boot(tempDir());
  const store = shared.usageStore;
  try {
    const beforeReport = reportOf(store, INC_KEY, INC_AGENT);
    const beforeTurns = rows(shared.usageStore, "SELECT * FROM turns WHERE session_key = ? ORDER BY seq", INC_KEY);
    const beforeCalls = rows(shared.usageStore, "SELECT * FROM calls WHERE session_key = ? ORDER BY call_no", INC_KEY);
    const beforeClaims = rows(shared.usageStore, "SELECT * FROM entry_claims WHERE owner = ? ORDER BY entry_id", hashSessionKey(INC_KEY));

    // 追加一条新调用，注入 appendSession 抛错
    fs.appendFileSync(INC_PATH, J({
      type: "message", id: "a6", parentId: "a5", timestamp: T(16000),
      message: { role: "assistant", model: "mA", provider: "provA", content: [{ type: "text", text: "失败回滚" }], usage: { input: 5, output: 1, totalTokens: 6 } },
    }) + "\n");
    futureMtime(INC_PATH, 4);
    const origAppend = store.appendSession.bind(store);
    store.appendSession = () => { throw new Error("injected append fail"); };
    await assert.rejects(() => shared.scan(false), /injected append fail/);
    assert.equal(shared._sessionScanCache.get(INC_KEY), null, "失败后状态缓存必须清掉");

    assert.deepEqual(rows(shared.usageStore, "SELECT * FROM turns WHERE session_key = ? ORDER BY seq", INC_KEY), beforeTurns, "turns 回滚原样");
    assert.deepEqual(rows(shared.usageStore, "SELECT * FROM calls WHERE session_key = ? ORDER BY call_no", INC_KEY), beforeCalls, "calls 回滚原样");
    assert.deepEqual(rows(shared.usageStore, "SELECT * FROM entry_claims WHERE owner = ? ORDER BY entry_id", hashSessionKey(INC_KEY)), beforeClaims, "claims 回滚原样");
    assert.deepEqual(reportOf(store, INC_KEY, INC_AGENT), beforeReport, "汇总与看板不变");

    // 恢复正常：状态 miss 自动走全量，结果与全新全量一致
    store.appendSession = origAppend;
    let replaced = 0;
    const origReplace = store.replaceSession.bind(store);
    store.replaceSession = (arg) => { replaced += 1; return origReplace(arg); };
    await shared.scan(false);
    assert.ok(replaced >= 1, "缓存清掉后应回退 replaceSession 全量");
    const oracle = freshOracle({ filePath: INC_PATH, fileName: INC_FILE, key: INC_KEY, agent: INC_AGENT, type: "desktop", channel: null });
    try {
      assert.deepEqual(
        rows(shared.usageStore, "SELECT * FROM calls WHERE session_key = ? ORDER BY call_no", INC_KEY),
        rows(oracle.file, "SELECT * FROM calls ORDER BY call_no"),
      );
      assert.deepEqual(reportOf(store, INC_KEY, INC_AGENT), reportOf(oracle.store, INC_KEY, INC_AGENT));
    } finally { oracle.store.close(); }
  } finally {
    dispose();
  }
});

test("touch 只变 mtime：不写行、不推进 lastScan；强制全量会重建并换掉状态", SKIP, async () => {
  const { shared, dispose } = await boot(tempDir());
  const store = shared.usageStore;
  try {
    const beforeMeta = store.getMeta("last_scan", null);
    const beforeRow = store.getSessionFile(INC_KEY);
    const beforeTurns = rows(shared.usageStore, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ?", INC_KEY)[0].n;
    const beforeCalls = rows(shared.usageStore, "SELECT COUNT(*) AS n FROM calls WHERE session_key = ?", INC_KEY)[0].n;
    const beforeState = shared._sessionScanCache.get(INC_KEY);
    assert.ok(beforeState, "全量/增量后应缓存状态");

    futureMtime(INC_PATH, 5);
    await shared.scanSession({ agentId: INC_AGENT, sessionId: INC_UUID });
    assert.equal(store.getMeta("last_scan", null), beforeMeta, "touch 不推进 lastScan");
    const afterRow = store.getSessionFile(INC_KEY);
    assert.equal(afterRow.mtime, beforeRow.mtime, "touch 不写 mtime");
    assert.equal(afterRow.updatedAt, beforeRow.updatedAt, "touch 不写 session_files");
    assert.equal(rows(shared.usageStore, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ?", INC_KEY)[0].n, beforeTurns);
    assert.equal(rows(shared.usageStore, "SELECT COUNT(*) AS n FROM calls WHERE session_key = ?", INC_KEY)[0].n, beforeCalls);

    // 强制全量：清空状态并全部 replaceSession 重建，状态对象换新但结果一致
    const beforeReport = reportOf(store, INC_KEY, INC_AGENT);
    let replaced = 0;
    const origReplace = store.replaceSession.bind(store);
    store.replaceSession = (arg) => { replaced += 1; return origReplace(arg); };
    await shared.scan(true);
    assert.ok(replaced >= 1, "force 全量必须 replaceSession");
    const afterState = shared._sessionScanCache.get(INC_KEY);
    assert.ok(afterState && afterState !== beforeState, "强制全量应清空并重建状态");
    assert.deepEqual(reportOf(store, INC_KEY, INC_AGENT), beforeReport);
  } finally {
    dispose();
  }
});

test("状态 LRU 上限：超过 16 个会话淘汰后，改淘汰会话会回退全量 replaceSession", SKIP, async () => {
  const agent = "lruagent";
  const dir = path.join(HOME, "agents", agent, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (let i = 0; i < 17; i += 1) {
    const uuid = `01a16961-bbbb-4ccc-8ddd-${String(i).padStart(12, "0")}`;
    const fn = `2024-03-06T10-00-00-000Z_${uuid}.jsonl`;
    const fp = path.join(dir, fn);
    fs.writeFileSync(fp, [
      J({ type: "message", id: `lru-u-${i}`, parentId: null, timestamp: T(1000 + i), message: { role: "user", content: "问" } }),
      J({ type: "message", id: `lru-a-${i}`, parentId: `lru-u-${i}`, timestamp: T(2000 + i), message: { role: "assistant", model: "m", provider: "p", content: "答", usage: { input: 10, output: 2, totalTokens: 12 } } }),
    ].join("\n") + "\n");
    futureMtime(fp, 200 + i);
    files.push({ fp, fn, key: `${agent}::desktop::::${fn}` });
  }
  const { shared, dispose } = await boot(tempDir());
  const store = shared.usageStore;
  try {
    const cache = shared._sessionScanCache;
    assert.ok(cache.size() <= 16, "缓存不能超过 16");
    const cached = new Set(cache.keys());
    const evicted = files.find((f) => !cached.has(f.key));
    assert.ok(evicted, "17 个会话里至少一个被 LRU 淘汰");

    let append = 0, replace = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (arg) => { append += 1; return origAppend(arg); };
    store.replaceSession = (arg) => { replace += 1; return origReplace(arg); };

    fs.appendFileSync(evicted.fp, J({ type: "message", id: `lru-u2-${evicted.fn}`, parentId: `lru-a`, timestamp: T(9000), message: { role: "user", content: "追加" } }) + "\n");
    futureMtime(evicted.fp, 500);
    await shared.scan(false);
    assert.equal(append, 0, "被淘汰状态不能走增量");
    assert.ok(replace >= 1, "应回退全量 replaceSession");
    assert.ok(cache.get(evicted.key), "全量后重新建立状态");
  } finally {
    dispose();
  }
});
