// 追加日志存储核心：归档提升、写入差量、回放等价、崩溃尾帧、检查点节流。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { openLogUsageStore } from "../runtime/engine/services/usage-log-store.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const TURN = (key, seq, total, at, model = "m") => ({
  sessionKey: key, seq, at, day: at.slice(0, 10), agent: "hanako", type: "desktop",
  provider: "p", model, total, input: Math.max(0, total - 10), output: 10, cacheRead: 0, cacheWrite: 0,
  reasoning: 0, calls: 1, failedCalls: 0, upText: 5, upImage: 0, downText: 7, downMedia: 0,
  elapsedMs: 100, origin: "scan",
});
const CALL = (key, no, total, at, opts = {}) => ({
  sessionKey: key, turnNo: no, callNo: no, entryId: `e-${key}-${no}`, at, day: at.slice(0, 10), hour: 10,
  agent: "hanako", type: "desktop", provider: "p", model: "m", failed: false, hasUsage: true,
  input: Math.max(0, total - 10), output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, total,
  upText: 5, upImage: 0, downText: 7, gapMs: 100, durationMs: 1000, cost: 0, ...opts,
});
const FILE = (name, size, mtime = 1) => ({
  agent: "hanako", type: "desktop", channel: null, filePath: `C:/sessions/${name}`, fileName: name,
  mtime, size, firstAt: "2026-12-20T10:00:00.000Z", lastAt: "2026-12-20T10:00:01.000Z",
  title: "t", messageCount: 2, assistantCount: 1, skippedLines: 0, origin: "scan",
});

function seedArchive(dataDir) {
  const file = path.join(dataDir, "usage.sqlite");
  const s = openUsageStore({ DatabaseSync: Driver, file, log });
  const key = "hanako::desktop::::a.jsonl";
  s.transaction(() => {
    s.claimEntry("ea1", key);
    s.replaceSession({
      key, file: FILE("a.jsonl", 10),
      turns: [TURN(key, 1, 100, "2026-12-20T10:00:00.000Z")],
      calls: [CALL(key, 1, 100, "2026-12-20T10:00:01.000Z")],
    });
    s.insertLedgerEntries([{
      rid: "legacy-mem", at: "2026-12-19T10:00:00.000Z", day: "2026-12-19", hour: 10, agent: "hanako",
      model: "m", provider: "p", kind: "memory", input: 100, output: 20, total: 120, cacheRead: 0, cacheWrite: 0,
      cost: 0, durationMs: 1000,
    }]);
  });
  s.rebuildSummaryAll();
  s.close();
  return file;
}

function readerSummary(store) {
  const db = store.reader();
  const facts = db.prepare("SELECT day,hour,agent,bucket,model,provider,total,input,output,cache_read,cache_write,assistant FROM usage_facts ORDER BY day,hour,agent,bucket,model,provider").all().map((r) => ({ ...r }));
  const traffic = db.prepare("SELECT day,agent,bucket,model,provider,up_text,up_image,down_text,down_media FROM traffic_daily ORDER BY day,agent,bucket,model,provider").all().map((r) => ({ ...r }));
  const ledger = db.prepare("SELECT day,agent,kind,model,provider,total FROM ledger_daily ORDER BY day,agent,kind,model,provider").all().map((r) => ({ ...r }));
  const turns = db.prepare("SELECT session_key,seq,total,up_text,down_text,model FROM turns ORDER BY session_key,seq").all().map((r) => ({ ...r }));
  if (typeof store.ensureSessionCallsLoaded === "function") {
    for (const k of new Set(turns.map((r) => r.session_key))) {
      try { store.ensureSessionCallsLoaded(k); } catch {}
    }
  }
  const calls = db.prepare("SELECT session_key,call_no,total,model FROM calls ORDER BY session_key,call_no").all().map((r) => ({ ...r }));
  return { facts, traffic, ledger, turns, calls };
}

test("日志存储：归档会话提升后追加/替换/删除，汇总差量与回放一致", SKIP, () => {
  const dataDir = tmp("tt-log-core-");
  const file = seedArchive(dataDir);
  let store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log, now: () => Date.parse("2026-12-20T12:00:00Z") });
  try {
    const keyA = "hanako::desktop::::a.jsonl";
    assert.equal(readerSummary(store).facts.find((r) => r.day === "2026-12-20").total, 100);
    // 追加到归档会话：其旧轮次/调用先提升到近期，再按新增差量更新汇总
    store.transaction(() => {
      assert.equal(store.claimEntry("ea2", keyA), true);
      store.appendSession({
        key: keyA, file: FILE("a.jsonl", 20, 2),
        turns: [TURN(keyA, 2, 200, "2026-12-20T10:00:02.000Z")],
        calls: [CALL(keyA, 2, 200, "2026-12-20T10:00:03.000Z")],
      });
    });
    let sum = readerSummary(store);
    assert.equal(sum.turns.length, 2, "归档加新增两轮");
    assert.equal(sum.calls.length, 2, "归档加新增两次调用");
    assert.equal(sum.facts.filter((r) => r.day === "2026-12-20").reduce((s, r) => s + r.total, 0), 300);
    assert.equal(sum.traffic.find((r) => r.day === "2026-12-20").up_text, 10);
    // 替换：把归档会话整体换成新的一轮 250
    store.replaceSession({
      key: keyA, file: FILE("a.jsonl", 30, 3),
      turns: [TURN(keyA, 1, 250, "2026-12-20T10:00:05.000Z")],
      calls: [CALL(keyA, 1, 250, "2026-12-20T10:00:06.000Z")],
    });
    sum = readerSummary(store);
    assert.equal(sum.turns.length, 1);
    assert.equal(sum.calls.length, 1);
    assert.equal(sum.facts.filter((r) => r.day === "2026-12-20").reduce((s, r) => s + r.total, 0), 250);
    // 新会话独立写入
    const keyB = "hanako::desktop::::b.jsonl";
    store.transaction(() => {
      store.claimEntry("eb1", keyB);
      store.replaceSession({
        key: keyB, file: FILE("b.jsonl", 10),
        turns: [TURN(keyB, 1, 50, "2026-12-20T11:00:00.000Z")],
        calls: [CALL(keyB, 1, 50, "2026-12-20T11:00:01.000Z")],
      });
    });
    // 新账本只进汇总，不落明细表
    assert.equal(store.insertLedgerEntries([{
      rid: "new-util", at: "2026-12-20T11:00:00.000Z", day: "2026-12-20", hour: 11, agent: "hanako",
      model: "m", provider: "p", kind: "utility", input: 10, output: 5, total: 15, cacheRead: 0, cacheWrite: 0,
      cost: 0, durationMs: 1000,
    }]), 1);
    assert.equal(store.insertLedgerEntries([{
      rid: "new-util", at: "2026-12-20T11:00:00.000Z", day: "2026-12-20", hour: 11, agent: "hanako",
      model: "m", provider: "p", kind: "utility", input: 10, output: 5, total: 15, cacheRead: 0, cacheWrite: 0,
      cost: 0, durationMs: 1000,
    }]), 0, "重复 rid 忽略");
    // 删除第二个会话，归档里同 key 也不会冒出来
    store.transaction(() => {
      store.releaseClaims(keyB);
      store.deleteSession(keyB);
    });
    const before = readerSummary(store);
    assert.equal(before.turns.length, 1);
    assert.equal(before.turns[0].total, 250);
    assert.equal(before.calls.length, 1);
    assert.equal(before.ledger.find((r) => r.day === "2026-12-20" && r.kind === "utility").total, 15);
    const seqBefore = store.getLastSeq();
    store.close();
    store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
    const after = readerSummary(store);
    assert.deepEqual(after, before, "回放后读视图与关闭前逐项一致");
    assert.equal(store.getLastSeq(), seqBefore);
  } finally {
    try { store.close(); } catch {}
  }
});

test("日志存储：段轮换写轻量侧车，重启不重放整段原帧也能恢复并懒加载 calls", SKIP, () => {
  const dataDir = tmp("tt-log-sidecar-");
  const file = seedArchive(dataDir);
  let store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log, maxSegmentBytes: 600 });
  const key = "hanako::desktop::::side.jsonl";
  try {
    for (let i = 1; i <= 8; i += 1) {
      store.appendSession({
        key, file: FILE("side.jsonl", i * 10, i),
        turns: [TURN(key, i, 100 + i, `2026-12-20T10:0${i}:00.000Z`)],
        calls: [CALL(key, i, 100 + i, `2026-12-20T10:0${i}:01.000Z`)],
      });
    }
    const before = readerSummary(store);
    const segRoot = path.join(dataDir, "usage-log", "segments");
    const genName = fs.readdirSync(segRoot)[0];
    assert.ok(fs.readdirSync(path.join(segRoot, genName)).filter((n) => n.endsWith(".ttl")).length >= 2, "达到阈值后轮换了新段");
    store.close();
    store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
    const after = readerSummary(store);
    assert.deepEqual(after, before, "侧车回放与原状态一致");
    const segmentDirs = fs.readdirSync(path.join(dataDir, "usage-log", "segments"));
    const genDir = path.join(dataDir, "usage-log", "segments", segmentDirs[0]);
    assert.ok(fs.readdirSync(genDir).some((n) => n.endsWith(".light.json.gz")), "封段写出了轻量侧车");
    // 新追加走懒加载后仍只增量更新，且通过索引读到旧调用
    store.appendSession({
      key, file: FILE("side.jsonl", 90, 9),
      turns: [TURN(key, 9, 109, "2026-12-20T10:09:00.000Z")],
      calls: [CALL(key, 9, 109, "2026-12-20T10:09:01.000Z")],
    });
    assert.equal(readerSummary(store).calls.filter((r) => r.session_key === key).length, 9, "懒加载旧 calls 后继续追加不丢");
  } finally { try { store.close(); } catch {} }
});

test("日志存储：崩溃留下的半截尾帧被忽略，续写后前面的数据仍完整", SKIP, () => {
  const dataDir = tmp("tt-log-tail-");
  const file = seedArchive(dataDir);
  let store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
  const key = "hanako::desktop::::b.jsonl";
  store.replaceSession({
    key, file: FILE("b.jsonl", 10),
    turns: [TURN(key, 1, 70, "2026-12-20T11:00:00.000Z")],
    calls: [CALL(key, 1, 70, "2026-12-20T11:00:01.000Z")],
  });
  store.close();
  const segDir = path.join(dataDir, "usage-log", "segments");
  const gen = fs.readdirSync(segDir)[0];
  const seg = fs.readdirSync(path.join(segDir, gen))[0];
  const fp = path.join(segDir, gen, seg);
  const goodSize = fs.statSync(fp).size;
  fs.appendFileSync(fp, Buffer.from("TTLF-partial-garbage"));
  store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
  try {
    assert.equal(fs.statSync(fp).size, goodSize, "打开时截掉半截尾帧");
    assert.equal(readerSummary(store).turns.length, 2);
    store.appendSession({
      key, file: FILE("b.jsonl", 20, 2),
      turns: [TURN(key, 2, 30, "2026-12-20T11:00:02.000Z")],
      calls: [CALL(key, 2, 30, "2026-12-20T11:00:03.000Z")],
    });
  } finally { store.close(); }
  store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
  try {
    assert.equal(readerSummary(store).turns.length, 3);
  } finally { store.close(); }
});

test("日志存储：检查点不进日志帧，按增长节流写盘，重启可读", SKIP, () => {
  const dataDir = tmp("tt-log-ckpt-");
  const file = seedArchive(dataDir);
  let store = openLogUsageStore({
    dataDir, file, DatabaseSync: Driver, log,
    scanStateGrowthBytes: 100, scanStateMinCompressedBytes: 1,
  });
  const key = "scan_state:hanako::desktop::::a.jsonl";
  const mk = (size, savedAt) => ({ v: 2, savedAt, row: { size, updatedAt: "u", mtime: 1, messageCount: 1, assistantCount: 1 }, gz: "QUFB" });
  const seq0 = store.getLastSeq();
  store.setMeta(key, mk(1000, 1));
  assert.equal(store.getLastSeq(), seq0, "放检查点不产生日志帧");
  const ssDir = path.join(dataDir, "usage-log", "scan-state");
  assert.equal(fs.readdirSync(ssDir).length, 1, "首次达到最小体积即写盘");
  store.setMeta(key, mk(1050, 2));
  const saved = JSON.parse(fs.readFileSync(path.join(ssDir, fs.readdirSync(ssDir)[0]), "utf8"));
  assert.equal(saved.value.savedAt, 1, "未达到增长阈值不覆盖文件");
  store.setMeta(key, mk(1120, 3));
  const saved2 = JSON.parse(fs.readFileSync(path.join(ssDir, fs.readdirSync(ssDir)[0]), "utf8"));
  assert.equal(saved2.value.savedAt, 3, "达到增长阈值后写盘");
  store.close();
  store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
  assert.equal(JSON.parse(store.listMetaByPrefix("scan_state:")[0].value).savedAt, 3);
  store.deleteMeta(key);
  assert.equal(fs.readdirSync(ssDir).length, 0, "删除检查点同步删文件");
  store.close();
});

test("日志存储：外层事务失败不留日志帧，内存投影回滚", SKIP, () => {
  const dataDir = tmp("tt-log-tx-");
  const file = seedArchive(dataDir);
  const store = openLogUsageStore({ dataDir, file, DatabaseSync: Driver, log });
  try {
    const key = "hanako::desktop::::fail.jsonl";
    const seq0 = store.getLastSeq();
    assert.throws(() => {
      store.transaction(() => {
        store.replaceSession({
          key, file: FILE("fail.jsonl", 10),
          turns: [TURN(key, 1, 40, "2026-12-20T12:00:00.000Z")],
          calls: [CALL(key, 1, 40, "2026-12-20T12:00:01.000Z")],
        });
        throw new Error("boom");
      });
    }, /boom/);
    assert.equal(store.getLastSeq(), seq0, "失败事务不推进帧序号");
    assert.equal(readerSummary(store).turns.filter((r) => r.session_key === key).length, 0, "内存投影回滚");
  } finally { store.close(); }
});
