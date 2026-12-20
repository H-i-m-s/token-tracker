// 单会话续扫状态的序列化、traffic 累加器快照恢复、usage.sqlite meta 持久化与启动/卸载生命周期。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

// 引擎顶层按 HANA_HOME 解析 agents 路径，必须先设好环境变量再动态 import 引擎。
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tt-persist-home-"));
process.env.HANA_HOME = HOME;

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { hashSessionKey } from "../runtime/engine/services/usage-schema.js";
import {
  scanSessionStream, scanSessionIncremental,
  serializeScanState, restoreScanState, SCAN_STATE_VERSION,
} from "../runtime/engine/services/session-scan.js";
import {
  createSessionTrafficAccumulator, TRAFFIC_STATE_VERSION,
} from "../runtime/engine/services/traffic.js";

const { default: Engine } = await import("../runtime/engine/index.js");
const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const PREFIX = "scan_state:";

const J = (o) => JSON.stringify(o);
const BASE = Date.parse("2024-03-05T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();
const tempDir = (prefix = "tt-persist-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const usage = (input, output) => ({ input, output, totalTokens: input + output });

function bump(file, n = 1) {
  const t = new Date(Date.now() + n * 60_000);
  fs.utimesSync(file, t, t);
  return t.getTime();
}

function writeSession(agent, fileName, lines, mtimeN = 1) {
  const dir = path.join(HOME, "agents", agent, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName);
  fs.writeFileSync(file, lines.map(J).join("\n") + "\n");
  bump(file, mtimeN);
  return {
    agent, type: "desktop", channel: null,
    fileName, filePath: file, key: `${agent}::desktop::::${fileName}`,
  };
}

function chunkLines(prefix, baseMs, input, parentId = null) {
  return [
    {
      type: "message", id: `${prefix}-u`, parentId, timestamp: T(baseMs),
      message: { role: "user", content: [{ type: "text", text: `问${prefix}` }] },
    },
    {
      type: "message", id: `${prefix}-a`, parentId: `${prefix}-u`, timestamp: T(baseMs + 1000),
      message: {
        role: "assistant", model: "m", provider: "p",
        content: [{ type: "text", text: `答${prefix}` }],
        usage: usage(input, 10),
      },
    },
  ];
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

function disposeOf(disposers) {
  for (const fn of [...disposers].reverse()) { try { fn(); } catch {} }
}

async function boot(dataDir) {
  const { engine, disposers } = makeEngine(dataDir);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  await shared.scan(false);
  return { shared, disposers, dispose: () => disposeOf(disposers) };
}

function rawDb(dbFile, fn) {
  const db = new Driver(dbFile);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    try { db.close(); } catch {}
  }
}

function scanMetaRows(dbFile) {
  return rawDb(dbFile, (db) => db.prepare(
    "SELECT key, value FROM meta WHERE substr(key, 1, length(?)) = ?"
  ).all(PREFIX, PREFIX).map((r) => ({ key: r.key, value: r.value })));
}

function setRawMeta(dbFile, key, value) {
  rawDb(dbFile, (db) => {
    db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(key, typeof value === "string" ? value : J(value));
  });
}

function freshOracle(info) {
  const dir = tempDir("tt-persist-oracle-");
  const file = path.join(dir, "usage.sqlite");
  const store = openUsageStore({ DatabaseSync: Driver, file, log });
  store.transaction(() => {
    const out = scanSessionStream({
      filePath: info.filePath, fileName: info.fileName, key: info.key,
      agent: info.agent, type: info.type, channel: info.channel,
      claim: (id) => store.claimEntry(id, info.key), log,
    });
    if (!out.ok) throw new Error(out.message);
    store.replaceSession({ key: info.key, file: out.file, turns: out.turns, calls: out.calls });
  });
  store.rebuildSummaryAll();
  return { store, file };
}

function dbSnapshot(dbFile, key, agent) {
  return rawDb(dbFile, (db) => {
    const all = (sql, ...params) => db.prepare(sql).all(...params).map((r) => ({ ...r }));
    return {
      file: all(
        "SELECT key, agent, type, channel, file_path, file_name, mtime, size, first_at, last_at, " +
        "title, message_count, assistant_count, skipped_lines, origin FROM session_files WHERE key = ?", key
      ),
      turns: all("SELECT * FROM turns WHERE session_key = ? ORDER BY seq", key),
      calls: all("SELECT * FROM calls WHERE session_key = ? ORDER BY call_no", key),
      claims: all("SELECT entry_id FROM entry_claims WHERE owner = ? ORDER BY entry_id", hashSessionKey(key)),
      facts: all(
        "SELECT * FROM usage_facts WHERE agent = ? ORDER BY day, hour, agent, bucket, model, provider", agent
      ),
      traffic: all(
        "SELECT * FROM traffic_daily WHERE agent = ? ORDER BY day, agent, bucket, model, provider", agent
      ),
    };
  });
}

function assertMatchesOracle(shared, info, agent) {
  const oracle = freshOracle(info);
  try {
    assert.deepEqual(
      dbSnapshot(shared.usageFile, info.key, agent),
      dbSnapshot(oracle.file, info.key, agent),
      "扫描落库结果必须与全量扫描一致"
    );
  } finally {
    oracle.store.close();
  }
}

test("序列化/恢复 roundtrip：Maps 与轮次保留，追加评审与连续扫描完全一致", SKIP, () => {
  const info = writeSession("rtagent", "2024-03-06T10-00-00-000Z_rt.jsonl", [
    { type: "model_change", id: "mc1", parentId: null, timestamp: T(0), provider: "provA", model: "mA" },
    {
      type: "message", id: "sys", parentId: null, timestamp: T(0),
      message: {
        role: "system", content: "",
        sections: { preamble: "系统提示".repeat(20) },
        toolsAdded: [{ name: "t1", description: "工具" }],
      },
    },
    {
      type: "message", id: "u1", parentId: "sys", timestamp: T(1000),
      message: { role: "user", content: [{ type: "text", text: "第一轮问" }] },
    },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: T(2000),
      message: {
        role: "assistant", model: "mA", provider: "provA",
        content: [{ type: "text", text: "第一答" }],
        usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, reasoning: 2, totalTokens: 120, cost: { total: 0.01 } },
      },
    },
  ], 1);
  const mediaFile = path.join(tempDir("tt-persist-media-"), "gen-a.png");
  fs.writeFileSync(mediaFile, Buffer.alloc(2048, 7));
  fs.appendFileSync(info.filePath, J({
    type: "custom", customType: "hana-deferred-result", id: "d1", parentId: "a1", timestamp: T(3000),
    data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: mediaFile }] } },
  }) + "\n");
  bump(info.filePath, 2);

  const out = scanSessionStream({
    filePath: info.filePath, fileName: info.fileName, key: info.key,
    agent: info.agent, type: info.type, channel: info.channel, log,
  });
  assert.equal(out.ok, true);
  assert.ok(out.state.lastByCall instanceof Map && out.state.lastByCall.size >= 1);
  assert.ok(out.state.lastMedia instanceof Map && out.state.lastMedia.size === 1);

  const serialized = serializeScanState(out.state);
  assert.equal(serialized.version, SCAN_STATE_VERSION);
  const jsonRound = JSON.parse(JSON.stringify(serialized));
  // 纯 JSON：没有 Map / undefined 之外的非 JSON 值，Maps 都变成数组对。
  assert.ok(Array.isArray(jsonRound.lastByCall) && jsonRound.lastByCall.length >= 1);
  assert.ok(Array.isArray(jsonRound.lastMedia) && jsonRound.lastMedia[0][0] === "d1");
  assert.ok(Array.isArray(jsonRound.traffic.byId) && jsonRound.traffic.byId.length > 0);

  const restored = restoreScanState(jsonRound);
  assert.ok(restored, "完整状态应能恢复");
  assert.ok(restored.lastByCall instanceof Map);
  assert.ok(restored.lastMedia instanceof Map);
  assert.deepEqual(restored.traffic.finish(), out.state.traffic.finish(), "finish 结果一致");

  // 续扫追加：连续状态与恢复状态各自增量扫同一批新行。
  fs.appendFileSync(info.filePath, [
    ...chunkLines("rt2", 5000, 300, "a1"),
    {
      type: "message", id: "u3", parentId: "rt2-a", timestamp: T(9000),
      message: { role: "user", content: [{ type: "text", text: "第三轮问" }] },
    },
    {
      type: "message", id: "a3", parentId: "u3", timestamp: T(10000),
      message: { role: "assistant", model: "mA", provider: "provA", content: [{ type: "text", text: "第三答" }], usage: usage(400, 50) },
    },
  ].map(J).join("\n") + "\n");
  bump(info.filePath, 3);

  const cont = scanSessionIncremental({
    state: out.state, filePath: info.filePath, fileName: info.fileName, key: info.key,
    agent: info.agent, type: info.type, channel: info.channel, log,
  });
  const resumed = scanSessionIncremental({
    state: restored, filePath: info.filePath, fileName: info.fileName, key: info.key,
    agent: info.agent, type: info.type, channel: info.channel, log,
  });
  assert.equal(cont.ok, true);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.unchanged, false);
  assert.deepEqual(resumed.turns, cont.turns, "新增/变化轮次一致");
  assert.deepEqual(resumed.calls, cont.calls, "新增调用一致");
  assert.equal(resumed.state.offset, cont.state.offset);
  assert.equal(resumed.state.offset, fs.statSync(info.filePath).size);
  assert.equal(resumed.state.tailNoNewline, cont.state.tailNoNewline);
  assert.equal(resumed.state.headHash, cont.state.headHash);
  assert.equal(resumed.state.tailHash, cont.state.tailHash);
  assert.deepEqual([...resumed.state.lastByCall], [...cont.state.lastByCall]);
  assert.deepEqual([...resumed.state.lastMedia], [...cont.state.lastMedia]);
  assert.deepEqual(resumed.state.currentTurn, cont.state.currentTurn);
  assert.deepEqual(resumed.state.lastTurnRow, cont.state.lastTurnRow);
  assert.deepEqual(resumed.state.traffic.finish(), cont.state.traffic.finish());
  assert.deepEqual(resumed.state.traffic.snapshot(), cont.state.traffic.snapshot());

  // 坏数据/版本不符一律 null 且不抛。
  for (const bad of [
    null, undefined, "x", 42, [], {},
    { ...jsonRound, version: 999 },
    { ...jsonRound, lastByCall: "bad" },
    { ...jsonRound, lastMedia: [["d1", "not-number"]] },
    { ...jsonRound, traffic: { ...jsonRound.traffic, version: 999 } },
    { ...jsonRound, currentTurn: { ...jsonRound.currentTurn, seq: -1 } },
    { ...jsonRound, offset: -1 },
    (() => { const c = { ...jsonRound }; delete c.traffic; return c; })(),
  ]) {
    assert.equal(restoreScanState(bad), null);
  }
});

test("traffic 累加器 snapshot/restore：恢复后追加 entry 再 finish 与未重载一致", () => {
  const media = path.join(tempDir("tt-persist-media-"), "gen-b.png");
  fs.writeFileSync(media, Buffer.alloc(1024, 9));
  const base = [
    {
      type: "message", id: "sys", parentId: null, timestamp: T(0),
      message: { role: "system", content: "", sections: { preamble: "提示".repeat(10) }, toolsAdded: [{ name: "t" }] },
    },
    { type: "message", id: "u1", parentId: "sys", timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "问" }] } },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: T(2000),
      message: { role: "assistant", model: "m", content: [{ type: "text", text: "答" }], usage: usage(10, 5) },
    },
    { type: "compaction", id: "cmp", parentId: "a1", timestamp: T(3000), summary: "摘要内容".repeat(4), firstKeptEntryId: "u1" },
    {
      type: "message", id: "a2", parentId: "cmp", timestamp: T(4000),
      message: { role: "assistant", model: "m", content: [{ type: "text", text: "压缩后答" }], usage: usage(20, 8) },
    },
    {
      type: "custom", customType: "hana-deferred-result", id: "d1", parentId: "a2", timestamp: T(5000),
      data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } },
    },
  ];
  const accA = createSessionTrafficAccumulator();
  for (const e of base) accA.add(e);
  const finishA = accA.finish();
  const snap = accA.snapshot();
  assert.equal(snap.version, TRAFFIC_STATE_VERSION);
  const round = JSON.parse(JSON.stringify(snap));

  const accB = createSessionTrafficAccumulator();
  assert.equal(accB.restore(round), true);
  assert.deepEqual(accB.finish(), finishA, "不追加时 finish 重算一致");

  const extra = {
    type: "message", id: "a3", parentId: "a2", timestamp: T(6000),
    message: { role: "assistant", model: "m", content: [{ type: "text", text: "追加答" }], usage: usage(30, 12) },
  };
  accA.add(extra);
  accB.add(extra);
  assert.deepEqual(accB.finish(), accA.finish(), "续扫追加后 finish 一致");

  // 坏快照不改动现有状态。
  const before = accB.snapshot();
  for (const bad of [null, {}, { ...round, version: 999 }, { ...round, calls: "bad" }, { ...round, byId: [["x", { type: "message" }]] }]) {
    assert.equal(accB.restore(bad), false);
  }
  assert.deepEqual(accB.snapshot(), before);
});

test("持久化端到端：引擎 A 卸载保存，引擎 B 重启恢复后只追加不整会话替换", SKIP, async () => {
  const agent = "apersist";
  const info = writeSession(agent, "2024-03-06T11-00-00-000Z_persist-main.jsonl", chunkLines("p1", 1000, 100), 10);
  // 陪衬会话在另一个 agent，用来让 calls 表 rowid 证据更明确。
  writeSession("zcompanion", "2024-03-06T11-00-01-000Z_persist-other.jsonl", chunkLines("o1", 1000, 50), 11);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  let before;
  try {
    assert.equal(A.shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    before = rawDb(dbFile, (db) => db.prepare(
      "SELECT rowid, call_no, entry_id FROM calls WHERE session_key = ? ORDER BY call_no"
    ).all(info.key).map((r) => ({ ...r })));
    assert.equal(before.length, 1);
  } finally {
    A.dispose();
  }

  // 正常卸载：状态已保存进 meta。
  const savedRows = scanMetaRows(dbFile);
  assert.equal(savedRows.filter((r) => r.key === PREFIX + info.key).length, 1, "目标会话状态已持久化");
  const savedWrap = JSON.parse(savedRows.find((r) => r.key === PREFIX + info.key).value);
  assert.equal(savedWrap.v, 1);
  assert.equal(typeof savedWrap.gz, "string");
  assert.ok(Number.isFinite(savedWrap.savedAt));

  // 追加新内容后在同一个 dataDir 重启。
  fs.appendFileSync(info.filePath, [...chunkLines("p2", 5000, 300, "p1-a")].map(J).join("\n") + "\n");
  bump(info.filePath, 12);

  const { engine, disposers } = makeEngine(dataDir);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  const store = shared.usageStore;
  let appendCalls = 0;
  let replaceCalls = 0;
  const origAppend = store.appendSession.bind(store);
  const origReplace = store.replaceSession.bind(store);
  store.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
  store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
  try {
    await shared.scanPromise;
    await shared.scan(false);
    assert.ok(appendCalls >= 1, "恢复状态后应走 appendSession");
    assert.equal(replaceCalls, 0, "不应整会话 replaceSession");

    const states = shared._sessionScanCache;
    assert.ok(states.get(info.key), "缓存里应有恢复并推进后的状态");
    assert.equal(states.get(info.key).offset, fs.statSync(info.filePath).size);

    // 启动时已消费持久化状态（异常崩溃不会重放旧偏移）。
    assert.equal(scanMetaRows(dbFile).length, 0, "启动恢复后 meta 状态应被消费");

    const after = rawDb(dbFile, (db) => db.prepare(
      "SELECT rowid, call_no, entry_id FROM calls WHERE session_key = ? ORDER BY call_no"
    ).all(info.key).map((r) => ({ ...r })));
    assert.equal(after.length, 2);
    assert.deepEqual(after[0], before[0], "旧调用行原样保留（append 而非删重插）");
    assert.equal(Number(after[1].call_no), 2);

    assertMatchesOracle(shared, info, agent);
  } finally {
    disposeOf(disposers);
  }

  // B 正常卸载后又保存了最新状态。
  assert.equal(scanMetaRows(dbFile).filter((r) => r.key === PREFIX + info.key).length, 1);
});

test("重启后文件被截断或改写：安全退回全量替换，结果正确", SKIP, async () => {
  const agent = "bpersist";
  const info = writeSession(agent, "2024-03-06T12-00-00-000Z_persist-trunc.jsonl", chunkLines("t1", 1000, 100), 20);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  A.dispose();
  assert.equal(scanMetaRows(dbFile).filter((r) => r.key === PREFIX + info.key).length, 1);

  // 截断成更短的内容：size < offset，触发校验失败。
  const oldSize = fs.statSync(info.filePath).size;
  const shorter = chunkLines("t2", 7000, 30)[0];
  fs.writeFileSync(info.filePath, J(shorter) + "\n");
  bump(info.filePath, 21);
  assert.ok(fs.statSync(info.filePath).size < oldSize, "截断后文件变小");
  assert.equal(scanMetaRows(dbFile).filter((r) => r.key === PREFIX + info.key).length, 1);

  {
    const { engine, disposers } = makeEngine(dataDir);
    await engine.onload();
    const shared = engine.ctx._tokenCache;
    const store = shared.usageStore;
    let appendCalls = 0;
    let replaceCalls = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
    store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
    try {
      await shared.scanPromise;
      await shared.scan(false);
      assert.equal(appendCalls, 0, "截断不能走增量追加");
      assert.ok(replaceCalls >= 1, "应退回全量 replaceSession");
      assertMatchesOracle(shared, info, agent);
      assert.equal(scanMetaRows(dbFile).length, 0, "启动消费后无残留状态");
      assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    } finally {
      disposeOf(disposers);
    }
    assert.equal(scanMetaRows(dbFile).filter((r) => r.key === PREFIX + info.key).length, 1, "B 卸载保存新状态");
  }

  // 同长度原地改写：头部指纹变化，仍需退回全量。
  const current = fs.readFileSync(info.filePath, "utf8");
  const rewritten = current.replace("问t2", "问x2");
  assert.equal(Buffer.byteLength(rewritten, "utf8"), Buffer.byteLength(current, "utf8"), "保持字节长度相同");
  assert.notEqual(rewritten, current);
  fs.writeFileSync(info.filePath, rewritten);
  bump(info.filePath, 22);

  {
    const { engine, disposers } = makeEngine(dataDir);
    await engine.onload();
    const shared = engine.ctx._tokenCache;
    const store = shared.usageStore;
    let appendCalls = 0;
    let replaceCalls = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
    store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
    try {
      await shared.scanPromise;
      await shared.scan(false);
      assert.equal(appendCalls, 0, "同长度改写不能走增量追加");
      assert.ok(replaceCalls >= 1, "指纹不符应退回全量");
      assertMatchesOracle(shared, info, agent);
    } finally {
      disposeOf(disposers);
    }
  }
});

test("损坏/缺省持久化状态不影响启动与扫描，损坏退回全量", SKIP, async () => {
  const agent = "cpersist";
  const info = writeSession(agent, "2024-03-06T13-00-00-000Z_persist-corrupt.jsonl", chunkLines("k1", 1000, 100), 30);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  A.dispose();
  // 把原有状态覆盖成坏 gzip，再加几条非 JSON / 版本不符的垃圾。
  setRawMeta(dbFile, PREFIX + info.key, { v: 1, savedAt: Date.now(), gz: "!!!!" });
  setRawMeta(dbFile, PREFIX + "garbage", "not json at all");
  setRawMeta(dbFile, PREFIX + "bad-version", { v: 999, savedAt: Date.now(), gz: "" });

  const B = await boot(dataDir);
  try {
    assert.equal(B.shared._sessionScanCache.get(info.key), null, "损坏状态不得进入缓存");
    assert.equal(scanMetaRows(dbFile).length, 0, "垃圾状态在启动时被清掉");
    assertMatchesOracle(B.shared, info, agent);
  } finally {
    B.dispose();
  }

  // 追加后扫描：无可用状态，安全走全量替换且结果正确。
  fs.appendFileSync(info.filePath, chunkLines("k2", 5000, 300, "k1-a").map(J).join("\n") + "\n");
  bump(info.filePath, 31);
  const C = await boot(dataDir);
  try {
    assertMatchesOracle(C.shared, info, agent);
  } finally {
    C.dispose();
  }
});

test("卸载顺序：先写 meta 再关 store；写入失败只 warn 不影响卸载", SKIP, async () => {
  {
    const agent = "dpersist";
    const info = writeSession(agent, "2024-03-06T14-00-00-000Z_persist-order.jsonl", chunkLines("d1", 1000, 100), 40);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { engine, disposers } = makeEngine(dataDir);
    await engine.onload();
    const shared = engine.ctx._tokenCache;
    await shared.scanPromise;
    await shared.scan(false);
    const store = shared.usageStore;
    const order = [];
    const origSetMeta = store.setMeta.bind(store);
    store.setMeta = (k, v) => {
      if (String(k).startsWith(PREFIX)) order.push("persist");
      return origSetMeta(k, v);
    };
    const origClose = store.close.bind(store);
    store.close = () => { order.push("close"); return origClose(); };
    disposeOf(disposers);
    assert.ok(order.includes("persist"), "卸载时应有状态写入");
    assert.equal(order[order.length - 1], "close", "保存必须发生在 store.close 之前");
    assert.ok(order.indexOf("persist") < order.indexOf("close"));
    assert.equal(scanMetaRows(dbFile).filter((r) => r.key === PREFIX + info.key).length, 1, "保存后再关闭，状态可读");
    assert.ok(info.key);
  }

  {
    const agent = "epresist";
    const info = writeSession(agent, "2024-03-06T14-00-01-000Z_persist-writefail.jsonl", chunkLines("e1", 1000, 100), 41);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { engine, disposers } = makeEngine(dataDir);
    await engine.onload();
    const shared = engine.ctx._tokenCache;
    await shared.scanPromise;
    await shared.scan(false);
    const store = shared.usageStore;
    const order = [];
    const origSetMeta = store.setMeta.bind(store);
    store.setMeta = (k, v) => {
      if (String(k).startsWith(PREFIX)) {
        order.push("persist-fail");
        throw new Error("injected meta write failure");
      }
      return origSetMeta(k, v);
    };
    const origClose = store.close.bind(store);
    store.close = () => { order.push("close"); return origClose(); };
    disposeOf(disposers);
    assert.ok(order.includes("persist-fail"));
    assert.equal(order[order.length - 1], "close");
    assert.equal(scanMetaRows(dbFile).filter((r) => r.key.startsWith(PREFIX)).length, 0, "写失败不留下半截状态");
    assert.ok(info.key);
    // 数据本身不受影响
    const db = new Driver(dbFile, { readOnly: true });
    try {
      const n = Number(db.prepare("SELECT COUNT(*) AS n FROM calls WHERE session_key = ?").get(info.key).n);
      assert.equal(n, 1);
    } finally { try { db.close(); } catch {} }
  }
});

test("失效清理：增量校验失败、文件消失、全量重建都清掉对应持久化状态", SKIP, async () => {
  // 1) 增量校验失败：cache.delete 触发持久化清理
  {
    const agent = "fpersist";
    const info = writeSession(agent, "2024-03-06T15-00-00-000Z_persist-mismatch.jsonl", chunkLines("f1", 1000, 100), 50);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      store.setMeta(PREFIX + info.key, { v: 1, savedAt: Date.now(), gz: "stale" });
      assert.equal(scanMetaRows(dbFile).length, 1);
      // 截断触发校验失败
      fs.writeFileSync(info.filePath, J(chunkLines("f2", 7000, 30)[0]) + "\n");
      bump(info.filePath, 51);
      let replaceCalls = 0;
      const origReplace = store.replaceSession.bind(store);
      store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
      await shared.scan(false);
      assert.ok(replaceCalls >= 1);
      assert.equal(scanMetaRows(dbFile).length, 0, "增量校验失败后旧持久化状态被清掉");
    } finally {
      dispose();
    }
  }

  // 2) 文件消失：scanAll 清理会话时同步清持久化状态
  {
    const agent = "gpersist";
    const infoA = writeSession(agent, "2024-03-06T15-00-01-000Z_persist-keep.jsonl", chunkLines("g1", 1000, 100), 52);
    const infoB = writeSession(agent, "2024-03-06T15-00-02-000Z_persist-gone.jsonl", chunkLines("g2", 2000, 100), 53);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      assert.ok(shared._sessionScanCache.get(infoB.key));
      store.setMeta(PREFIX + infoB.key, { v: 1, savedAt: Date.now(), gz: "stale" });
      store.setMeta(PREFIX + infoA.key, { v: 1, savedAt: Date.now(), gz: "keep-stale" });
      fs.unlinkSync(infoB.filePath);
      await shared.scan(false);
      assert.equal(shared._sessionScanCache.get(infoB.key), null);
      assert.equal(store.getSessionFile(infoB.key), null, "消失会话的登记被删");
      const rows = scanMetaRows(dbFile);
      assert.equal(rows.filter((r) => r.key === PREFIX + infoB.key).length, 0, "消失会话的持久化状态被清掉");
      // A 没消失，状态保留原样（直到下一次保存/清理）
      assert.ok(shared._sessionScanCache.get(infoA.key));
    } finally {
      dispose();
    }
  }

  // 3) 全量重建：clear cache 清掉所有 scan_state 持久化行
  {
    const agent = "hpersist";
    const info = writeSession(agent, "2024-03-06T15-00-03-000Z_persist-full.jsonl", chunkLines("h1", 1000, 100), 54);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      store.setMeta(PREFIX + "stale-one", { v: 1, savedAt: 1, gz: "x" });
      store.setMeta(PREFIX + "stale-two", { v: 1, savedAt: 2, gz: "y" });
      await shared.scan(true);
      assert.equal(scanMetaRows(dbFile).length, 0, "全量重建清空全部持久化状态");
      assert.ok(shared._sessionScanCache.get(info.key), "全量重建后内存里有新状态");
      assertMatchesOracle(shared, info, agent);
    } finally {
      dispose();
    }
  }
});

test("持久化清理失败不影响扫描：deleteMeta 抛错时仍退回全量并扫完", SKIP, async () => {
  const agent = "ipersist";
  const info = writeSession(agent, "2024-03-06T16-00-00-000Z_persist-cleanfail.jsonl", chunkLines("i1", 1000, 100), 60);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");
  const { shared, dispose } = await boot(dataDir);
  const store = shared.usageStore;
  try {
    // 让下一次增量校验失败并触发 cache.delete / deleteMeta 抛错
    const origDeleteMeta = store.deleteMeta.bind(store);
    store.deleteMeta = () => { throw new Error("injected deleteMeta failure"); };
    fs.writeFileSync(info.filePath, J(chunkLines("i2", 7000, 40)[0]) + "\n");
    bump(info.filePath, 61);
    await shared.scan(false);
    assertMatchesOracle(shared, info, agent);
    assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    store.deleteMeta = origDeleteMeta;
    assert.equal(scanMetaRows(dbFile).length, 0);
  } finally {
    dispose();
  }
});

test("启动恢复：只取有效且匹配 key/config 的状态，按 savedAt 新的优先最多 16 个", SKIP, async () => {
  const agent = "jpersist";
  const infos = [];
  for (let i = 1; i <= 17; i += 1) {
    infos.push(writeSession(
      agent, `2024-03-06T17-00-${String(i).padStart(2, "0")}-000Z_persist-lru-${i}.jsonl`,
      chunkLines(`j${i}`, 1000 + i * 100, 100), 100 + i
    ));
  }
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");
  const first = await boot(dataDir);
  first.dispose();

  // 清掉本次运行可能落下的状态，手工写入 17 份合法 wrapper（i=17 最新，i=1 最旧）。
  rawDb(dbFile, (db) => db.prepare("DELETE FROM meta WHERE substr(key, 1, length(?)) = ?").run(PREFIX, PREFIX));
  for (let i = 0; i < infos.length; i += 1) {
    const info = infos[i];
    const out = scanSessionStream({
      filePath: info.filePath, fileName: info.fileName, key: info.key,
      agent: info.agent, type: info.type, channel: info.channel, log,
    });
    assert.equal(out.ok, true);
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(serializeScanState(out.state)), "utf8")).toString("base64");
    setRawMeta(dbFile, PREFIX + info.key, { v: 1, savedAt: 1000 + i + 1, gz });
  }
  assert.equal(scanMetaRows(dbFile).length, 17);

  const second = await boot(dataDir);
  try {
    const cache = second.shared._sessionScanCache;
    assert.equal(cache.size(), 16, "最多恢复 16 个状态");
    const keys = new Set(cache.keys());
    assert.equal(keys.has(infos[0].key), false, "最旧状态被挤掉");
    for (let i = 1; i < infos.length; i += 1) {
      assert.ok(keys.has(infos[i].key), "较新的状态应恢复：" + i);
      assert.equal(cache.get(infos[i].key).key, infos[i].key);
    }
    assert.equal(scanMetaRows(dbFile).length, 0, "恢复后 meta 一次性消费完（包括超限未恢复的那份）");
  } finally {
    second.dispose();
  }
});
