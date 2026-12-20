// 单会话续扫状态的序列化、traffic 累加器快照恢复、usage.sqlite meta 持久化与扫描提交/重载生命周期。
import test, { afterEach } from "node:test";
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
const WRAP_VERSION = 2;

const J = (o) => JSON.stringify(o);
const BASE = Date.parse("2024-03-05T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();
const tempDir = (prefix = "tt-persist-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const usage = (input, output) => ({ input, output, totalTokens: input + output });

const createdSessionFiles = [];
afterEach(() => {
  for (const fp of createdSessionFiles.splice(0)) {
    try { fs.unlinkSync(fp); } catch {}
  }
});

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
  createdSessionFiles.push(file);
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

// 模拟进程被直接替换/杀掉：不跑 disposer（不清缓存、不关 store 注册清理），只关掉底层连接避免测试进程泄漏 fd。
function abandonEngine(shared) {
  try { shared.usageStore.close(); } catch {}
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

function sessionRow(dbFile, key) {
  const row = rawDb(dbFile, (db) => db.prepare(
    "SELECT key, agent, type, channel, file_path AS filePath, file_name AS fileName, mtime, size, " +
    "first_at AS firstAt, last_at AS lastAt, title, message_count AS messageCount, " +
    "assistant_count AS assistantCount, skipped_lines AS skippedLines, origin, updated_at AS updatedAt " +
    "FROM session_files WHERE key = ?"
  ).get(key));
  return row ? { ...row } : null;
}

function markerOf(row) {
  return {
    updatedAt: row.updatedAt,
    size: Number(row.size),
    mtime: Number(row.mtime),
    messageCount: Number(row.messageCount),
    assistantCount: Number(row.assistantCount),
  };
}

function metaRowFor(dbFile, info) {
  return scanMetaRows(dbFile).find((r) => r.key === PREFIX + info.key) || null;
}

function wrapperFor(dbFile, info) {
  const row = metaRowFor(dbFile, info);
  return row ? JSON.parse(row.value) : null;
}

function assertMetaValidForRow(dbFile, info) {
  const rows = scanMetaRows(dbFile).filter((r) => r.key === PREFIX + info.key);
  assert.equal(rows.length, 1, "目标会话应有唯一持久化状态");
  const wrap = JSON.parse(rows[0].value);
  assert.equal(wrap.v, WRAP_VERSION);
  assert.equal(typeof wrap.gz, "string");
  assert.ok(Number.isFinite(wrap.savedAt));
  const row = sessionRow(dbFile, info.key);
  assert.ok(row, "session_files 行应存在");
  assert.deepEqual(wrap.row, markerOf(row), "状态 marker 必须与当前 session_files 行一致");
  return wrap;
}

function makeStateWrapper(dbFile, info, savedAt) {
  const out = scanSessionStream({
    filePath: info.filePath, fileName: info.fileName, key: info.key,
    agent: info.agent, type: info.type, channel: info.channel, log,
  });
  assert.equal(out.ok, true);
  const row = sessionRow(dbFile, info.key);
  assert.ok(row);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(serializeScanState(out.state)), "utf8")).toString("base64");
  return { v: WRAP_VERSION, savedAt, row: markerOf(row), gz };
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

function countTx(store) {
  const db = store.open();
  const rawExec = db.exec.bind(db);
  let begins = 0;
  let commits = 0;
  db.exec = (sql) => {
    const s = String(sql).trim().toUpperCase();
    if (s === "BEGIN") begins += 1;
    else if (s === "COMMIT") commits += 1;
    return rawExec(sql);
  };
  return { get begins() { return begins; }, get commits() { return commits; } };
}

function queryOf(info) {
  return { filePath: info.filePath, agentId: info.agent };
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

test("扫描提交即写 meta：重启恢复后只追加不整会话替换", SKIP, async () => {
  const agent = "apersist";
  const info = writeSession(agent, "2024-03-06T11-00-00-000Z_persist-main.jsonl", chunkLines("p1", 1000, 100), 10);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  let baselineMeta;
  try {
    baselineMeta = assertMetaValidForRow(dbFile, info);
    assert.equal(A.shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
  } finally {
    A.dispose();
  }
  // dispose 不再写状态，已有 meta 原样保留。
  assert.deepEqual(wrapperFor(dbFile, info), baselineMeta, "dispose 不改写已有状态");

  // 追加新内容后在同一个 dataDir 重启。
  fs.appendFileSync(info.filePath, chunkLines("p2", 5000, 300, "p1-a").map(J).join("\n") + "\n");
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
    assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    assertMatchesOracle(shared, info, agent);
    const updated = assertMetaValidForRow(dbFile, info);
    assert.notDeepEqual(updated.row, baselineMeta.row, "提交后 meta marker 应推进到最新登记行");
  } finally {
    disposeOf(disposers);
  }
  assertMetaValidForRow(dbFile, info);
});

test("硬杀不调用 dispose：扫描提交后的 meta 仍可恢复并增量扫", SKIP, async () => {
  const agent = "hpersist";
  const info = writeSession(agent, "2024-03-06T11-10-00-000Z_persist-hards.jsonl", chunkLines("h1", 1000, 100), 14);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  assertMetaValidForRow(dbFile, info);
  abandonEngine(A.shared); // 不调用 A.dispose，也不保留内存 cache

  fs.appendFileSync(info.filePath, chunkLines("h2", 5000, 300, "h1-a").map(J).join("\n") + "\n");
  bump(info.filePath, 15);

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
    assert.ok(appendCalls >= 1, "硬杀重启后应走增量追加");
    assert.equal(replaceCalls, 0, "硬杀重启不应整会话替换");
    assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    assertMatchesOracle(shared, info, agent);
    assertMetaValidForRow(dbFile, info);
  } finally {
    disposeOf(disposers);
  }
});

test("连续两次无扫描重载：meta 不消费，状态不丢，随后仍能增量扫", SKIP, async () => {
  const agent = "reloadpersist";
  const info = writeSession(agent, "2024-03-06T11-20-00-000Z_persist-reload.jsonl", chunkLines("r1", 1000, 100), 16);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  const v1 = assertMetaValidForRow(dbFile, info);
  const rawV1 = metaRowFor(dbFile, info).value;
  abandonEngine(A.shared);

  const B = await boot(dataDir);
  try {
    assert.ok(B.shared._sessionScanCache.get(info.key), "第一次重载应恢复状态");
    assert.equal(B.shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    assert.equal(metaRowFor(dbFile, info).value, rawV1, "无扫描重载不改写/不删除 meta");
  } finally {
    abandonEngine(B.shared);
  }

  const C = await boot(dataDir);
  try {
    assert.ok(C.shared._sessionScanCache.get(info.key), "第二次重载仍能恢复状态");
    assert.equal(metaRowFor(dbFile, info).value, rawV1, "连续重载后 meta 仍保留");
    assert.equal(assertMetaValidForRow(dbFile, info).savedAt, v1.savedAt);

    // 之后追加内容应基于恢复状态走增量追加。
    fs.appendFileSync(info.filePath, chunkLines("r2", 5000, 300, "r1-a").map(J).join("\n") + "\n");
    bump(info.filePath, 17);
    let appendCalls = 0;
    let replaceCalls = 0;
    const store = C.shared.usageStore;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
    store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
    await C.shared.scan(false);
    assert.ok(appendCalls >= 1);
    assert.equal(replaceCalls, 0);
    assertMatchesOracle(C.shared, info, agent);
    assertMetaValidForRow(dbFile, info);
  } finally {
    C.dispose();
  }
});

test("重启后文件被截断或改写：安全退回全量替换，结果正确", SKIP, async () => {
  const agent = "bpersist";
  const info = writeSession(agent, "2024-03-06T12-00-00-000Z_persist-trunc.jsonl", chunkLines("t1", 1000, 100), 20);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  A.dispose();
  assertMetaValidForRow(dbFile, info);

  // 截断成更短的内容：size < offset，触发校验失败。
  const oldSize = fs.statSync(info.filePath).size;
  const shorter = chunkLines("t2", 7000, 30)[0];
  fs.writeFileSync(info.filePath, J(shorter) + "\n");
  bump(info.filePath, 21);
  assert.ok(fs.statSync(info.filePath).size < oldSize, "截断后文件变小");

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
      assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
      assertMetaValidForRow(dbFile, info);
    } finally {
      disposeOf(disposers);
    }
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
      assertMetaValidForRow(dbFile, info);
    } finally {
      disposeOf(disposers);
    }
  }
});

test("损坏/版本不符状态被清理并退回全量；缺省状态不影响启动", SKIP, async () => {
  const agent = "cpersist";
  const info = writeSession(agent, "2024-03-06T13-00-00-000Z_persist-corrupt.jsonl", chunkLines("k1", 1000, 100), 30);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  A.dispose();
  assertMetaValidForRow(dbFile, info);
  setRawMeta(dbFile, PREFIX + info.key, { v: 1, savedAt: Date.now(), gz: "!!!!" });
  setRawMeta(dbFile, PREFIX + "garbage", "not json at all");
  setRawMeta(dbFile, PREFIX + "bad-version", { v: 999, savedAt: Date.now(), gz: "" });

  const B = await boot(dataDir);
  try {
    assert.equal(B.shared._sessionScanCache.get(info.key), null, "损坏状态不得进入缓存");
    assert.equal(scanMetaRows(dbFile).length, 0, "损坏/垃圾状态在启动时被清掉");
    assertMatchesOracle(B.shared, info, agent);
  } finally {
    B.dispose();
  }

  // 追加后扫描：无可用状态，安全走全量替换且结果正确。
  fs.appendFileSync(info.filePath, chunkLines("k2", 5000, 300, "k1-a").map(J).join("\n") + "\n");
  bump(info.filePath, 31);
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
      assert.equal(appendCalls, 0, "缺少可用状态不能走增量");
      assert.ok(replaceCalls >= 1, "应全量 replaceSession");
      assertMatchesOracle(shared, info, agent);
      assertMetaValidForRow(dbFile, info);
    } finally {
      disposeOf(disposers);
    }
  }
});

test("dispose 只清内存并关 store，不再补写状态", SKIP, async () => {
  const agent = "dpersist";
  const info = writeSession(agent, "2024-03-06T14-00-00-000Z_persist-dispose.jsonl", chunkLines("d1", 1000, 100), 40);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");
  const { engine, disposers } = makeEngine(dataDir);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  await shared.scan(false);
  const baseline = assertMetaValidForRow(dbFile, info);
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
  assert.equal(order.includes("persist"), false, "dispose 不应再补写状态");
  assert.equal(order[order.length - 1], "close");
  assert.deepEqual(wrapperFor(dbFile, info), baseline, "meta 原样保留可读");
});

test("状态写入失败不阻断 scanAll 与单会话批次扫描", SKIP, async () => {
  // 1) scanAll 路径
  {
    const agent = "spersist";
    const info = writeSession(agent, "2024-03-06T14-10-00-000Z_persist-writefail.jsonl", chunkLines("s1", 1000, 100), 42);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      const baseline = assertMetaValidForRow(dbFile, info);
      fs.appendFileSync(info.filePath, chunkLines("s2", 5000, 300, "s1-a").map(J).join("\n") + "\n");
      bump(info.filePath, 43);
      const origSetMeta = store.setMeta.bind(store);
      store.setMeta = (k, v) => {
        if (String(k).startsWith(PREFIX)) throw new Error("injected scan_state write failure");
        return origSetMeta(k, v);
      };
      await shared.scan(false);
      assertMatchesOracle(shared, info, agent);
      assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
      const wrap = wrapperFor(dbFile, info);
      assert.deepEqual(wrap, baseline, "写入失败时不更新 meta，旧状态保持原样");
      assert.notDeepEqual(wrap.row, markerOf(sessionRow(dbFile, info.key)), "旧 marker 已落后于 DB");
      store.setMeta = origSetMeta;
    } finally {
      dispose();
    }
  }

  // 2) 单会话批次路径
  {
    const agent = "tpersist";
    const info = writeSession(agent, "2024-03-06T14-11-00-000Z_persist-writefail-batch.jsonl", chunkLines("sb1", 1000, 100), 44);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      const baseline = assertMetaValidForRow(dbFile, info);
      fs.appendFileSync(info.filePath, chunkLines("sb2", 5000, 300, "sb1-a").map(J).join("\n") + "\n");
      bump(info.filePath, 45);
      const origSetMeta = store.setMeta.bind(store);
      store.setMeta = (k, v) => {
        if (String(k).startsWith(PREFIX)) throw new Error("injected scan_state write failure");
        return origSetMeta(k, v);
      };
      const ok = await shared.scanSession(queryOf(info));
      assert.equal(ok, true, "状态写入失败不阻断批次扫描");
      assertMatchesOracle(shared, info, agent);
      assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
      assert.deepEqual(wrapperFor(dbFile, info), baseline, "旧 meta 保持原样");
      store.setMeta = origSetMeta;
    } finally {
      dispose();
    }
  }
});

test("批次提交失败时 DB、meta 与内存状态都不推进", SKIP, async () => {
  const agent = "upersist";
  const info = writeSession(agent, "2024-03-06T14-20-00-000Z_persist-commitfail.jsonl", chunkLines("u1", 1000, 100), 46);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");
  const { shared, dispose } = await boot(dataDir);
  const store = shared.usageStore;
  try {
    assertMetaValidForRow(dbFile, info);
    const beforeTotal = rawDb(dbFile, (db) => Number(
      db.prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?").get(info.key).n
    ));
    fs.appendFileSync(info.filePath, chunkLines("u2", 5000, 300, "u1-a").map(J).join("\n") + "\n");
    bump(info.filePath, 47);
    const origSetMeta = store.setMeta.bind(store);
    store.setMeta = (k, v) => {
      if (k === "last_scan") throw new Error("injected batch outer failure");
      return origSetMeta(k, v);
    };
    const ok = await shared.scanSession(queryOf(info));
    assert.equal(ok, false, "外层失败 waiter 返回 false");
    const afterTotal = rawDb(dbFile, (db) => Number(
      db.prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?").get(info.key).n
    ));
    assert.equal(afterTotal, beforeTotal, "数据库写入随外层事务回滚");
    assert.equal(shared._sessionScanCache.get(info.key), null, "失败后内存续扫状态被清掉");
    store.setMeta = origSetMeta;
    assert.equal(scanMetaRows(dbFile).length, 0, "失败回滚且清缓存后不留下推进后的 meta");
  } finally {
    dispose();
  }
});

test("单会话批次只开一次 BEGIN/COMMIT：状态写入不额外多一次 commit", SKIP, async () => {
  const agent = "vpersist";
  const info = writeSession(agent, "2024-03-06T14-30-00-000Z_persist-txcount.jsonl", chunkLines("v1", 1000, 100), 48);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");
  const { shared, dispose } = await boot(dataDir);
  const store = shared.usageStore;
  try {
    const baseline = assertMetaValidForRow(dbFile, info);
    fs.appendFileSync(info.filePath, chunkLines("v2", 5000, 300, "v1-a").map(J).join("\n") + "\n");
    bump(info.filePath, 49);
    let appendCalls = 0;
    const origAppend = store.appendSession.bind(store);
    store.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
    const tx = countTx(store);
    const ok = await shared.scanSession(queryOf(info));
    assert.equal(ok, true);
    assert.equal(appendCalls, 1, "走增量追加");
    assert.equal(tx.begins, 1, "整个单会话批次只开一个外层事务");
    assert.equal(tx.commits, 1, "只提交一次，状态写入不额外开事务");
    assertMatchesOracle(shared, info, agent);
    const updated = assertMetaValidForRow(dbFile, info);
    assert.notDeepEqual(updated.row, baseline.row);
  } finally {
    dispose();
  }
});

test("DB 已推进但 meta 仍是旧偏移：重启按 marker 丢弃旧状态并安全全量", SKIP, async () => {
  const agent = "wpersist";
  const info = writeSession(agent, "2024-03-06T15-00-00-000Z_persist-marker.jsonl", chunkLines("w1", 1000, 100), 50);
  const dataDir = tempDir();
  const dbFile = path.join(dataDir, "usage.sqlite");

  const A = await boot(dataDir);
  const baseline = assertMetaValidForRow(dbFile, info);
  const storeA = A.shared.usageStore;
  fs.appendFileSync(info.filePath, chunkLines("w2", 5000, 300, "w1-a").map(J).join("\n") + "\n");
  bump(info.filePath, 51);
  const origSetMeta = storeA.setMeta.bind(storeA);
  storeA.setMeta = (k, v) => {
    if (String(k).startsWith(PREFIX)) throw new Error("injected meta lag");
    return origSetMeta(k, v);
  };
  await A.shared.scan(false); // DB 推进到 w2，但 meta 写失败仍是 w1 的旧 marker
  assertMatchesOracle(A.shared, info, agent);
  assert.deepEqual(wrapperFor(dbFile, info), baseline, "meta 保持在旧提交");
  assert.notDeepEqual(baseline.row, markerOf(sessionRow(dbFile, info.key)), "DB 行已经比 meta 新");
  storeA.setMeta = origSetMeta;
  A.dispose();

  // 用旧 meta 重启：marker 不匹配，丢弃状态（不拿旧偏移对已推进的 DB 重放）。
  const B = await boot(dataDir);
  try {
    assert.equal(B.shared._sessionScanCache.get(info.key), null, "旧 marker 状态不得恢复");
    assert.equal(metaRowFor(dbFile, info), null, "不匹配的旧状态被清掉");
    // 文件再次增长：没有状态 → 全量替换，结果正确，并写入新 meta。
    fs.appendFileSync(info.filePath, chunkLines("w3", 9000, 400, "w2-a").map(J).join("\n") + "\n");
    bump(info.filePath, 52);
    let appendCalls = 0;
    let replaceCalls = 0;
    const storeB = B.shared.usageStore;
    const origAppend = storeB.appendSession.bind(storeB);
    const origReplace = storeB.replaceSession.bind(storeB);
    storeB.appendSession = (arg) => { appendCalls += 1; return origAppend(arg); };
    storeB.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
    await B.shared.scan(false);
    assert.equal(appendCalls, 0, "丢弃旧状态后不能再走增量");
    assert.ok(replaceCalls >= 1, "应退回全量");
    assertMatchesOracle(B.shared, info, agent);
    assertMetaValidForRow(dbFile, info);
  } finally {
    B.dispose();
  }
});

test("失效清理：增量校验失败、文件消失、全量重建都清掉对应旧状态", SKIP, async () => {
  // 1) 增量校验失败：cache.delete 清旧状态，随后全量写入新状态
  {
    const agent = "fpersist";
    const info = writeSession(agent, "2024-03-06T15-10-00-000Z_persist-mismatch.jsonl", chunkLines("f1", 1000, 100), 52);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      const before = assertMetaValidForRow(dbFile, info);
      fs.writeFileSync(info.filePath, J(chunkLines("f2", 7000, 30)[0]) + "\n");
      bump(info.filePath, 53);
      let replaceCalls = 0;
      const origReplace = store.replaceSession.bind(store);
      store.replaceSession = (arg) => { replaceCalls += 1; return origReplace(arg); };
      await shared.scan(false);
      assert.ok(replaceCalls >= 1);
      assertMatchesOracle(shared, info, agent);
      const after = assertMetaValidForRow(dbFile, info);
      assert.notDeepEqual(after.row, before.row, "全量后 meta 必须是新状态而不是旧偏移");
    } finally {
      dispose();
    }
  }

  // 2) 文件消失：scanAll 清理会话时同步清持久化状态
  {
    const agent = "gpersist";
    const infoA = writeSession(agent, "2024-03-06T15-11-00-000Z_persist-keep.jsonl", chunkLines("g1", 1000, 100), 54);
    const infoB = writeSession(agent, "2024-03-06T15-12-00-000Z_persist-gone.jsonl", chunkLines("g2", 2000, 100), 55);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      assertMetaValidForRow(dbFile, infoA);
      assertMetaValidForRow(dbFile, infoB);
      fs.unlinkSync(infoB.filePath);
      await shared.scan(false);
      assert.equal(shared._sessionScanCache.get(infoB.key), null);
      assert.equal(store.getSessionFile(infoB.key), null, "消失会话的登记被删");
      assert.equal(metaRowFor(dbFile, infoB), null, "消失会话的持久化状态被清掉");
      assertMetaValidForRow(dbFile, infoA);
    } finally {
      dispose();
    }
  }

  // 3) 全量重建：clear cache 清空旧行，随后为扫到的文件写入新状态
  {
    const agent = "hpersist";
    const info = writeSession(agent, "2024-03-06T15-13-00-000Z_persist-full.jsonl", chunkLines("h1", 1000, 100), 56);
    const dataDir = tempDir();
    const dbFile = path.join(dataDir, "usage.sqlite");
    const { shared, dispose } = await boot(dataDir);
    const store = shared.usageStore;
    try {
      assertMetaValidForRow(dbFile, info);
      store.setMeta(PREFIX + "stale-one", { v: 1, savedAt: 1, gz: "x" });
      store.setMeta(PREFIX + "stale-two", { v: 1, savedAt: 2, gz: "y" });
      await shared.scan(true);
      assert.equal(metaRowFor(dbFile, { key: "stale-one" }), null, "全量重建清掉陈旧状态");
      assert.equal(metaRowFor(dbFile, { key: "stale-two" }), null, "全量重建清掉陈旧状态 2");
      assert.ok(shared._sessionScanCache.get(info.key), "全量重建后内存里有新状态");
      assertMatchesOracle(shared, info, agent);
      assertMetaValidForRow(dbFile, info);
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
    assertMetaValidForRow(dbFile, info);
    const origDeleteMeta = store.deleteMeta.bind(store);
    store.deleteMeta = () => { throw new Error("injected deleteMeta failure"); };
    fs.writeFileSync(info.filePath, J(chunkLines("i2", 7000, 40)[0]) + "\n");
    bump(info.filePath, 61);
    await shared.scan(false);
    assertMatchesOracle(shared, info, agent);
    assert.equal(shared._sessionScanCache.get(info.key).offset, fs.statSync(info.filePath).size);
    store.deleteMeta = origDeleteMeta;
    assertMetaValidForRow(dbFile, info);
  } finally {
    dispose();
  }
});

test("启动恢复：只取有效且匹配 key/config/marker 的状态，按 savedAt 新的优先最多 16 个", SKIP, async () => {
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

  // 清掉本次运行落下的状态，手工写入 17 份合法 wrapper（i=17 最新，i=1 最旧）。
  rawDb(dbFile, (db) => db.prepare("DELETE FROM meta WHERE substr(key, 1, length(?)) = ?").run(PREFIX, PREFIX));
  for (let i = 0; i < infos.length; i += 1) {
    const info = infos[i];
    setRawMeta(dbFile, PREFIX + info.key, makeStateWrapper(dbFile, info, 1000 + i + 1));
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
    const rows = scanMetaRows(dbFile);
    assert.equal(rows.length, 16, "有效且恢复的 16 行 meta 保留");
    assert.ok(rows.some((r) => r.key === PREFIX + infos[1].key));
    assert.equal(rows.some((r) => r.key === PREFIX + infos[0].key), false, "超出上限的旧行被清理");
  } finally {
    second.dispose();
  }
});
