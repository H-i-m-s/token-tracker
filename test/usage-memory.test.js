// 快照模式内存边界：调用不常驻内存 SQLite，读取按会话临时重建；trimMemory 清临时装载；
// 新快照把轮次写成逐行文件，启动不再整块解析。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { openLogUsageStore } from "../runtime/engine/services/usage-log-store.js";
import { exportStoreToSnapshot } from "../runtime/engine/services/usage-snapshot-migrate.js";
import { SnapshotReader } from "../runtime/engine/services/usage-snapshot.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const KEY = "agentM::desktop::::m.jsonl";
const FILE = {
  agent: "agentM", type: "desktop", channel: null, filePath: "/x/m.jsonl", fileName: "m.jsonl",
  mtime: 100, size: 100, firstAt: "2026-12-20T10:00:00.000Z", lastAt: "2026-12-20T10:00:02.000Z",
  title: "内存测试", messageCount: 2, assistantCount: 1, skippedLines: 0, origin: "scan",
  updatedAt: "2026-12-20T10:00:02.000Z",
};
const TURN = (seq, total, at) => ({
  seq, at, day: "2026-12-20", agent: "agentM", type: "desktop", provider: "p", model: "m",
  total, input: total - 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0,
  calls: 1, failedCalls: 0, upText: 10, upImage: 0, downText: 5, downMedia: 0,
  elapsedMs: 1000, origin: "scan",
});
const CALL = (turnNo, callNo, total, at) => ({
  turnNo, callNo, entryId: `e-${callNo}`, at, day: "2026-12-20", hour: 10,
  agent: "agentM", type: "desktop", provider: "p", model: "m", failed: false, hasUsage: true,
  input: total - 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, total,
  upText: 10, upImage: 0, downText: 5, gapMs: 100, durationMs: 1000, cost: 0,
});

function makeSnapshot() {
  const srcDir = tmp("tt-mem-src-");
  const src = openLogUsageStore({ DatabaseSync: Driver, dataDir: srcDir, file: path.join(srcDir, "usage.sqlite"), log });
  src.transaction(() => {
    src.replaceSession({
      key: KEY, file: FILE,
      turns: [TURN(1, 100, "2026-12-20T10:00:00.000Z"), TURN(2, 200, "2026-12-20T10:00:01.000Z")],
      calls: [
        CALL(1, 1, 100, "2026-12-20T10:00:01.000Z"),
        CALL(1, 2, 100, "2026-12-20T10:00:02.000Z"),
        CALL(2, 3, 200, "2026-12-20T10:00:03.000Z"),
      ],
    });
  });
  const dstDir = tmp("tt-mem-dst-");
  const exp = exportStoreToSnapshot({ store: src, targetDataDir: dstDir, log });
  src.close();
  return { dstDir, exp };
}

test("快照轮次分文件写：新读端用逐行文件，旧完整 base 仍在", SKIP, () => {
  const { dstDir, exp } = makeSnapshot();
  const snapDir = path.join(dstDir, "usage-log", "snapshots", "snap-1");
  assert.ok(fs.existsSync(path.join(snapDir, "base.header.json.gz")), "极小的 base.header 存在");
  assert.ok(fs.existsSync(path.join(snapDir, "base.tables.jsonl.gz")), "逐行基础表文件存在");
  assert.ok(fs.existsSync(path.join(snapDir, "turns.jsonl.gz")), "逐行 turns 文件存在");
  assert.ok(fs.existsSync(path.join(snapDir, "base.json.gz")), "完整旧 base 仍保留给回退读端");
  const legacy = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(snapDir, "base.json.gz"))).toString("utf8"));
  assert.equal(legacy.turns.length, 2, "完整 base 仍带轮次");
  const head = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(snapDir, "base.header.json.gz"))).toString("utf8"));
  assert.equal(head.v, 2, "base.header 只有版本");
  assert.equal(head.turns, undefined, "base.header 不含轮次");
  const reader = new SnapshotReader(snapDir, { log });
  try {
    assert.equal(reader.hasStreamedBase(), true);
    assert.equal(reader.readBase().turns.length, 2, "readBase 兼容合并");
    let streamed = 0;
    reader.forEachTurn(() => { streamed += 1; });
    assert.equal(streamed, 2);
    let baseRows = 0;
    reader.forEachBaseRow(() => { baseRows += 1; });
    assert.ok(baseRows >= 4, "基础表行流可读");
  } finally { reader.close(); }
  assert.equal(exp.counts.turns, 2);
});

test("快照读取与增量写入不把调用常驻内存表；trimMemory 释放显式装载", SKIP, () => {
  const { dstDir } = makeSnapshot();
  const target = openLogUsageStore({ DatabaseSync: Driver, dataDir: dstDir, file: path.join(dstDir, "usage.sqlite"), log });
  try {
    const db = target.reader();
    const countCalls = () => Number(db.prepare("SELECT COUNT(*) AS n FROM calls").get().n);
    assert.equal(countCalls(), 0, "打开快照后 calls 内存表为空");
    assert.equal(target.listSessionCalls(KEY).length, 3, "按会话临时读取调用");
    assert.equal(target.listTurnCalls(KEY, 1, 10).length, 2, "按轮次过滤");
    assert.equal(countCalls(), 0, "读取不写内存 calls 表");

    assert.equal(target.ensureSessionCallsLoaded(KEY), true);
    assert.equal(countCalls(), 3, "显式装载才进入内存 SQL 表");
    const tr = target.trimMemory();
    assert.equal(tr.callsDropped, 3, "trimMemory 清掉内存里的调用行");
    assert.equal(countCalls(), 0);
    assert.equal(target.listSessionCalls(KEY).length, 3, "清理后仍可按会话重建");

    target.transaction(() => {
      target.appendSession({
        key: KEY, file: { ...FILE, size: 200, mtime: 200 },
        turns: [TURN(2, 250, "2026-12-20T10:00:01.000Z")],
        calls: [CALL(2, 4, 50, "2026-12-20T10:00:04.000Z")],
      });
    });
    assert.equal(countCalls(), 0, "快照增量写入也不把调用放进内存表");
    assert.equal(target.listSessionCalls(KEY).length, 4, "快照块 + 日志帧合并出最新调用");
    assert.equal(target.listTurnCalls(KEY, 2, 10).length, 2, "替换后的轮次调用");
    assert.equal(Number(db.prepare("SELECT COALESCE(SUM(total),0) AS n FROM usage_facts WHERE bucket <> 'ledger'").get().n), 450);
  } finally {
    target.close();
  }
});

test("快照写入替换/删除后，调用仍从快照块与日志帧还原且不回落内存表", SKIP, () => {
  const { dstDir } = makeSnapshot();
  const target = openLogUsageStore({ DatabaseSync: Driver, dataDir: dstDir, file: path.join(dstDir, "usage.sqlite"), log });
  try {
    const db = target.reader();
    const countCalls = () => Number(db.prepare("SELECT COUNT(*) AS n FROM calls").get().n);
    target.replaceSession({
      key: KEY, file: { ...FILE, size: 300, mtime: 300 },
      turns: [TURN(1, 400, "2026-12-20T10:00:10.000Z")],
      calls: [CALL(1, 9, 400, "2026-12-20T10:00:11.000Z")],
    });
    assert.equal(countCalls(), 0);
    assert.equal(target.listSessionCalls(KEY).length, 1);
    assert.equal(target.listSessionCalls(KEY)[0].total, 400);
    target.deleteSession(KEY);
    assert.equal(countCalls(), 0);
    assert.equal(target.listSessionCalls(KEY).length, 0);
  } finally {
    target.close();
  }
});
