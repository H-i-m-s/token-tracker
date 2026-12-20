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

function stateJsonOf(shared, key) {
  try { return shared.usageStore.getMeta(PREFIX + key, null); } catch { return null; }
}
function totalTurns(shared, key) {
  return Number(shared.usageStore.open().prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?").get(key).n) || 0;
}
function turnCount(shared, key) {
  return Number(shared.usageStore.open().prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ?").get(key).n) || 0;
}

let seqFile = 0;
const uniqName = (tag) => `2024-03-0${(seqFile % 8) + 1}T10-00-00-000Z_${tag}-${process.pid}-${++seqFile}.jsonl`;

test("扫描状态随日志提交：硬重载后追加不整会话替换", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("reload");
  const info = writeSession("persistagent", fileName, chunkLines("r1", 1000, 100));
  const one = await boot(dataDir);
  const key = info.key;
  try {
    assert.ok(stateJsonOf(one.shared, key), "扫描提交后状态已写入日志");
    assert.equal(totalTurns(one.shared, key), 110);
  } finally { abandonEngine(one.shared); }

  const two = await boot(dataDir);
  try {
    let appends = 0, replaces = 0;
    const store = two.shared.usageStore;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (a) => { appends += 1; return origAppend(a); };
    store.replaceSession = (a) => { replaces += 1; return origReplace(a); };
    fs.appendFileSync(info.filePath, chunkLines("r2", 6000, 200, "r1-a").map(J).join("\n") + "\n");
    bump(info.filePath, 2);
    await two.shared.scan(false);
    assert.ok(appends >= 1, "重载后追加走增量");
    assert.equal(replaces, 0, "重载后追加不整会话替换");
    assert.equal(totalTurns(two.shared, key), 110 + 210);
  } finally { two.dispose(); }
});

test("连续两次无扫描重载：日志里的状态不丢，随后仍可增量", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("reload2");
  const info = writeSession("persistagent", fileName, chunkLines("q1", 1000, 50));
  const one = await boot(dataDir);
  const key = info.key;
  assert.ok(stateJsonOf(one.shared, key));
  abandonEngine(one.shared);
  const { engine, disposers } = makeEngine(dataDir);
  await engine.onload();
  const shared2 = engine.ctx._tokenCache;
  await shared2.scanPromise;
  assert.ok(stateJsonOf(shared2, key), "第二次启动仍恢复状态");
  abandonEngine(shared2);
  disposeOf(disposers);
  const three = await boot(dataDir);
  try {
    assert.ok(stateJsonOf(three.shared, key), "第三次启动状态仍在");
    assert.equal(totalTurns(three.shared, key), 60);
  } finally { three.dispose(); }
});

test("文件被截断或改写：校验失败退回全量且不重复、不残留旧行", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("rewrite");
  const info = writeSession("persistagent", fileName, chunkLines("t1", 1000, 100));
  const one = await boot(dataDir);
  try {
    const key = info.key;
    assert.equal(totalTurns(one.shared, key), 110);
    fs.writeFileSync(info.filePath, chunkLines("t2", 8000, 300).map(J).join("\n") + "\n");
    bump(info.filePath, 3);
    await one.shared.scan(false);
    assert.equal(totalTurns(one.shared, key), 310, "改写后只保留新内容");
    assert.equal(turnCount(one.shared, key), 1, "旧轮次被替换而不是叠加");
  } finally { one.dispose(); }
});

test("损坏的状态被丢弃：重启不崩溃，全量扫描恢复正确", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("corrupt");
  const info = writeSession("persistagent", fileName, chunkLines("c1", 1000, 120));
  const one = await boot(dataDir);
  const key = info.key;
  try {
    abandonEngine(one.shared);
    const ssDir = path.join(dataDir, "usage-log", "scan-state");
    const files = fs.readdirSync(ssDir).filter((n) => n.endsWith(".json"));
    assert.ok(files.length >= 1, "应有续扫检查点");
    for (const n of files) fs.writeFileSync(path.join(ssDir, n), "{broken");
    const two = await boot(dataDir);
    try {
      assert.equal(totalTurns(two.shared, key), 130, "损坏状态后仍从日志恢复数据");
      fs.appendFileSync(info.filePath, chunkLines("c2", 8000, 30, "c1-a").map(J).join("\n") + "\n");
      bump(info.filePath, 2);
      await two.shared.scan(false);
      assert.equal(totalTurns(two.shared, key), 130 + 40, "文件变化后重新全量扫描正确");
      assert.ok(stateJsonOf(two.shared, key), "扫描后重新生成有效状态");
    } finally { two.dispose(); }
  } catch (e) {
    try { one.dispose(); } catch {}
    throw e;
  }
});

test("dispose 只关连接：日志状态保留，下次启动仍能续扫", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("dispose");
  const info = writeSession("persistagent", fileName, chunkLines("d1", 1000, 10));
  const one = await boot(dataDir);
  const key = info.key;
  one.dispose();
  const two = await boot(dataDir);
  try {
    assert.ok(stateJsonOf(two.shared, key), "dispose 后状态仍可恢复");
  } finally { two.dispose(); }
});

test("单会话增量只开一次事务：状态日志随同一事务提交", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("tx");
  const info = writeSession("persistagent", fileName, chunkLines("x1", 1000, 10));
  const one = await boot(dataDir);
  try {
    const store = one.shared.usageStore;
    const before = store.getTransactionStats();
    fs.appendFileSync(info.filePath, chunkLines("x2", 5000, 20, "x1-a").map(J).join("\n") + "\n");
    bump(info.filePath, 2);
    const ok = await one.shared.scanSession({ agentId: info.agent, filePath: info.filePath });
    assert.equal(ok, true);
    const after = store.getTransactionStats();
    assert.equal(after.begins - before.begins, 1, "只开一次事务");
    assert.equal(after.commits - before.commits, 1, "只提交一次");
    assert.equal(totalTurns(one.shared, info.key), 50);
  } finally { one.dispose(); }
});

test("检查点落后于日志：重启按库内大小追赶，后续仍走增量", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("stale");
  const info = writeSession("persistagent", fileName, chunkLines("s1", 1000, 10));
  const one = await boot(dataDir);
  const key = info.key;
  try {
    fs.appendFileSync(info.filePath, chunkLines("s2", 5000, 20, "s1-a").map(J).join("\n") + "\n");
    bump(info.filePath, 2);
    await one.shared.scan(false);
    assert.equal(totalTurns(one.shared, key), 50);
  } finally { abandonEngine(one.shared); }

  const two = await boot(dataDir);
  try {
    assert.equal(totalTurns(two.shared, key), 50, "重启从日志恢复已提交数据");
    let appends = 0, replaces = 0;
    const store = two.shared.usageStore;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (a) => { appends += 1; return origAppend(a); };
    store.replaceSession = (a) => { replaces += 1; return origReplace(a); };
    fs.appendFileSync(info.filePath, chunkLines("s3", 9000, 30, "s2-a").map(J).join("\n") + "\n");
    bump(info.filePath, 3);
    await two.shared.scan(false);
    assert.ok(appends >= 1, "追赶后的下一次增量继续 append");
    assert.equal(replaces, 0, "不退回整会话替换");
    assert.equal(totalTurns(two.shared, key), 50 + 40);
  } finally { two.dispose(); }
});

test("会话文件消失：对应状态随删除清理", SKIP, async () => {
  const dataDir = tempDir();
  const fileName = uniqName("gone");
  const info = writeSession("persistagent", fileName, chunkLines("g1", 1000, 10));
  const one = await boot(dataDir);
  try {
    const key = info.key;
    assert.ok(stateJsonOf(one.shared, key));
    fs.rmSync(info.filePath);
    await one.shared.scan(false);
    assert.equal(stateJsonOf(one.shared, key), null, "会话删除后旧状态清理");
    assert.equal(turnCount(one.shared, key), 0);
  } finally { one.dispose(); }
});
