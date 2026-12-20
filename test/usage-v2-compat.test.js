// v1 快照 / v1 日志帧向后兼容，以及 v2 写读 round-trip、压缩保留新字段。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { openLogUsageStore } from "../runtime/engine/services/usage-log-store.js";
import {
  SESSION_FILE_COLS, TURN_COLS, CALL_COLS, sessionFileValues, turnValues, callValues,
} from "../runtime/engine/services/usage-schema.js";
import { SnapshotReader, SNAPSHOT_VERSION } from "../runtime/engine/services/usage-snapshot.js";
import { exportStoreToSnapshot, verifySnapshotStore } from "../runtime/engine/services/usage-snapshot-migrate.js";
import { compactLogSegments } from "../runtime/engine/services/usage-log-compact.js";
import {
  encodeLogFrame, decodeLogFrame, LOG_FRAME_MAGIC, LOG_FRAME_HEADER_SIZE, LOG_FRAME_VERSION, crc32Buffer,
} from "../runtime/engine/services/usage-log-file.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const KEY_OLD = "hanako::desktop::::old.jsonl";
const KEY_NEW = "hanako::desktop::::new.jsonl";
const DAY = "2026-12-01";

const FILE = (name) => ({
  agent: "hanako", type: "desktop", channel: null, filePath: `C:/sessions/${name}`, fileName: name,
  mtime: 1000, size: 100, firstAt: "2026-12-01T10:00:00.000Z", lastAt: "2026-12-01T10:00:01.000Z",
  title: "t", messageCount: 2, assistantCount: 1, skippedLines: 0, origin: "scan", updatedAt: "2026-12-01T10:00:01.000Z",
});

const OLD_TURN = {
  seq: 1, at: "2026-12-01T10:00:00.000Z", day: DAY, agent: "hanako", type: "desktop",
  provider: "p", model: "m", total: 100, input: 80, output: 20, cacheRead: 0, cacheWrite: 0,
  reasoning: 0, calls: 1, failedCalls: 0, upText: 10, upImage: 0, downText: 20, downMedia: 0,
  elapsedMs: 100, origin: "scan",
};
const OLD_CALL = {
  turnNo: 1, callNo: 1, entryId: "e-old", at: "2026-12-01T10:00:01.000Z", day: DAY, hour: 10,
  agent: "hanako", type: "desktop", provider: "p", model: "m", failed: false, hasUsage: true,
  input: 80, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 100,
  upText: 10, upImage: 0, downText: 20, gapMs: 100, durationMs: 100, cost: 0,
};

const oldTurnRow = (turn, key = KEY_OLD, idx = 0) => turnValues(turn, key, idx).slice(0, 22);
const oldCallRow = (call, key = KEY_OLD, idx = 0) => callValues(call, key, idx).slice(0, 25);

// 手工造一个 v1 快照目录：旧列宽的 base + 旧列宽 calls 块 + v1 manifest。
function makeV1Snapshot(dataDir) {
  const logDir = path.join(dataDir, "usage-log");
  const snapDir = path.join(logDir, "snapshots", "snap-1");
  fs.mkdirSync(path.join(snapDir, "calls"), { recursive: true });
  const base = {
    v: 1,
    session_files: [sessionFileValues(KEY_OLD, FILE("old.jsonl"))],
    turns: [oldTurnRow(OLD_TURN)],
    usage_facts: [],
    traffic_daily: [[DAY, "hanako", "desktop", "m", "p", 10, 0, 20, 0]],
    ledger_daily: [],
    meta: [],
  };
  fs.writeFileSync(path.join(snapDir, "base.json.gz"), zlib.gzipSync(Buffer.from(JSON.stringify(base), "utf8")));
  const callBlock = zlib.gzipSync(Buffer.from(JSON.stringify([oldCallRow(OLD_CALL)]), "utf8"));
  fs.writeFileSync(path.join(snapDir, "calls", "blocks.bin"), callBlock);
  fs.writeFileSync(path.join(snapDir, "calls", "index.json"), JSON.stringify({ [KEY_OLD]: [0, callBlock.length, 1] }));
  fs.writeFileSync(path.join(snapDir, "meta.json"), JSON.stringify({
    v: 1, id: "snap-1", createdAt: "2026-12-01T00:00:00.000Z",
    counts: { sessionFiles: 1, turns: 1, calls: 1, claims: 0, ledger: 0, meta: 0 }, files: {},
  }));
  fs.writeFileSync(path.join(logDir, "manifest.json"), JSON.stringify({
    v: 1, generation: "gen-v1", createdAt: "2026-12-01T00:00:00.000Z",
    archiveIncluded: false, archiveFile: "usage.sqlite", segments: [], nextSegment: 1,
    snapshot: { id: "snap-1", path: "snapshots/snap-1", version: 1, createdAt: "2026-12-01T00:00:00.000Z" },
  }));
  return snapDir;
}

function makeV1LogDataDir(dataDir) {
  const logDir = path.join(dataDir, "usage-log");
  const segRel = path.join("segments", "gen-v1", "seg-000001-1000.ttl");
  const segPath = path.join(logDir, segRel);
  fs.mkdirSync(path.dirname(segPath), { recursive: true });
  fs.writeFileSync(path.join(logDir, "manifest.json"), JSON.stringify({
    v: 1, generation: "gen-v1", createdAt: "2026-12-01T00:00:00.000Z",
    archiveIncluded: false, archiveFile: "usage.sqlite", nextSegment: 2,
    segments: [{ id: 1, file: segRel, day: DAY, createdAt: "2026-12-01T00:00:00.000Z", bytes: 0, frames: 0, sealed: true }],
  }));
  return { logDir, segPath, segRel };
}

function v1Frame(seq, ops) {
  const payload = zlib.deflateRawSync(Buffer.from(JSON.stringify({ ops }), "utf8"));
  const header = Buffer.alloc(LOG_FRAME_HEADER_SIZE);
  LOG_FRAME_MAGIC.copy(header, 0);
  header.writeUInt32LE(1, 4); // v1 帧
  header.writeUInt32LE(0, 8);
  header.writeUInt32LE(seq, 12);
  header.writeUInt32LE(payload.length, 16);
  header.writeUInt32LE(crc32Buffer(payload), 20);
  return Buffer.concat([header, payload]);
}

test("v1 快照 → 读取 → 压缩写 v2：旧行尾部补 0，不丢字段，新数据完整保留", SKIP, () => {
  const dataDir = tmp("tt-v1-snap-");
  makeV1Snapshot(dataDir);

  // 1) 直接读 v1 快照：旧行补齐到当前列宽，新列为 0（未测量）。
  let store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    assert.equal(store.getSchemaVersion(), 5);
    const turn = store.reader().prepare("SELECT * FROM turns WHERE session_key = ?").get(KEY_OLD);
    assert.equal(turn.up_text, 10);
    assert.equal(turn.up_system, 0);
    assert.equal(turn.up_tools, 0);
    assert.equal(turn.up_conversation, 0);
    assert.equal(turn.up_requests, 0);
    const td = store.reader().prepare("SELECT * FROM traffic_daily").get();
    assert.equal(td.up_text, 10);
    assert.equal(td.up_system, 0);
    assert.equal(td.up_requests, 0);
    const calls = store.listSessionCalls(KEY_OLD);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].up_text, 10);
    assert.equal(calls[0].up_system, 0);
    assert.equal(calls[0].up_tools, 0);
    assert.equal(calls[0].up_conversation, 0);

    // 2) 在 v1 快照之上追加新会话（带拆账与请求次数），写出的日志帧是 v2。
    store.transaction(() => {
      store.replaceSession({
        key: KEY_NEW,
        file: FILE("new.jsonl"),
        turns: [{
          seq: 1, at: "2026-12-01T11:00:00.000Z", day: DAY, agent: "hanako", type: "desktop",
          provider: "p", model: "m", total: 50, input: 40, output: 10, calls: 2, failedCalls: 0,
          upText: 1000, upImage: 100, downText: 200, downMedia: 0,
          upSystem: 400, upTools: 300, upConversation: 250, upRequests: 2,
        }],
        calls: [
          {
            turnNo: 1, callNo: 1, entryId: "e-n1", at: "2026-12-01T11:00:01.000Z", day: DAY, hour: 11,
            agent: "hanako", type: "desktop", provider: "p", model: "m", failed: false, hasUsage: true,
            input: 40, output: 10, total: 50, upText: 1000, upImage: 100, downText: 200,
            upSystem: 400, upTools: 300, upConversation: 250,
          },
        ],
      });
    });
    const segDir = path.join(dataDir, "usage-log", "segments", "gen-v1");
    const segFile = fs.readdirSync(segDir).find((n) => n.endsWith(".ttl"));
    assert.ok(segFile, "写出了新日志段");
    const frameBuf = fs.readFileSync(path.join(segDir, segFile));
    assert.equal(frameBuf.readUInt32LE(4), LOG_FRAME_VERSION, "新写入的帧版本是 2");
    assert.equal(LOG_FRAME_VERSION, 2);
  } finally {
    store.close();
  }

  // 3) 压缩：v1 快照 + 日志增量 → v2 快照（不直接复用 v1 calls 块，按当前列宽重写）。
  const res = compactLogSegments({ DatabaseSync: Driver, dataDir, log, force: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.compacted, true);
  assert.equal(res.snapshotId, "snap-2");

  const snapDir = path.join(dataDir, "usage-log", "snapshots", "snap-2");
  const reader = new SnapshotReader(snapDir, { log });
  try {
    assert.equal(SNAPSHOT_VERSION, 2);
    assert.equal(reader.version, 2);
    const base = reader.readBase();
    assert.equal(base.v, 2);
    const oldTurn = base.turns.find((r) => r[0] === KEY_OLD);
    const newTurn = base.turns.find((r) => r[0] === KEY_NEW);
    assert.equal(oldTurn.length, TURN_COLS.length, "旧轮次行补齐到 v2 列宽");
    assert.deepEqual(oldTurn.slice(-4), [0, 0, 0, 0]);
    assert.equal(newTurn.length, TURN_COLS.length);
    assert.deepEqual(newTurn.slice(-4), [400, 300, 250, 2], "新轮次的拆账与请求次数保留");
    for (const row of base.traffic_daily) assert.equal(row.length, 13, "traffic_daily 行是 v2 列宽");

    const oldCalls = reader.readSessionCalls(KEY_OLD);
    assert.equal(oldCalls[0].length, CALL_COLS.length, "旧调用行补齐到 v2 列宽");
    assert.equal(oldCalls[0][2], 1);
    assert.equal(oldCalls[0][19], 10, "旧 up_text 保留");
    assert.deepEqual(oldCalls[0].slice(-3), [0, 0, 0]);
    const newCalls = reader.readSessionCalls(KEY_NEW);
    assert.equal(newCalls[0].length, CALL_COLS.length);
    assert.deepEqual(newCalls[0].slice(-3), [400, 300, 250], "新调用拆账保留");
  } finally {
    reader.close();
  }

  // 4) 重新打开:旧快照归属与新增数据都在，v2 快照的 calls 按列宽读回一致。
  store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    assert.equal(store.listSessionCalls(KEY_OLD).length, 1);
    const nc = store.listSessionCalls(KEY_NEW)[0];
    assert.equal(nc.up_system, 400);
    assert.equal(nc.up_tools, 300);
    assert.equal(nc.up_conversation, 250);
    const tr = store.reader().prepare(
      "SELECT * FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ?"
    ).get(DAY, "hanako", "desktop", "m", "p");
    assert.equal(tr.up_system, 400);
    assert.equal(tr.up_tools, 300);
    assert.equal(tr.up_conversation, 250);
    assert.equal(tr.up_requests, 2);
    assert.equal(tr.up_text, 1010, "旧 10 + 新 1000");
  } finally {
    store.close();
  }
});

test("v1 快照导出与校验：verifySnapshotStore 逐项一致（v1 源不被误判）", SKIP, () => {
  const dataDir = tmp("tt-v1-snap-verify-");
  makeV1Snapshot(dataDir);
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  const targetDir = tmp("tt-v1-snap-export-");
  try {
    const exp = exportStoreToSnapshot({ store, targetDataDir: targetDir, snapshotId: "snap-2", log });
    assert.equal(exp.counts.turns, 1);
    assert.equal(exp.counts.calls, 1);
    const ver = verifySnapshotStore({ DatabaseSync: Driver, sourceStore: store, targetDataDir: targetDir, log });
    assert.equal(ver.ok, true, JSON.stringify(ver.mismatches));
    const reader = new SnapshotReader(path.join(targetDir, "usage-log", "snapshots", "snap-2"), { log });
    try {
      assert.equal(reader.version, 2);
      const calls = reader.readSessionCalls(KEY_OLD);
      assert.equal(calls[0].length, CALL_COLS.length);
      assert.deepEqual(calls[0].slice(-3), [0, 0, 0]);
    } finally { reader.close(); }
  } finally {
    store.close();
  }
});

test("v1 日志帧：短 turns/calls 行读取时按列数补 0，回放不判坏；v2 写读 round-trip 保留新字段", SKIP, () => {
  // 帧编解码：手工 v1 帧里的旧行被补齐；新写的 v2 帧保持新字段。
  const v1 = v1Frame(1, [{
    o: "replace",
    key: KEY_OLD,
    file: sessionFileValues(KEY_OLD, FILE("old.jsonl")),
    turns: [oldTurnRow(OLD_TURN)],
    calls: [oldCallRow(OLD_CALL)],
    d: { facts: [], traffic: [{ day: DAY, agent: "hanako", bucket: "desktop", model: "m", provider: "p", upText: 10, upImage: 0, downText: 20, downMedia: 0 }] },
  }]);
  const decoded = decodeLogFrame(v1, 0);
  assert.equal(decoded.ok, true, decoded.reason);
  assert.equal(decoded.ops[0].turns[0].length, TURN_COLS.length);
  assert.deepEqual(decoded.ops[0].turns[0].slice(-4), [0, 0, 0, 0]);
  assert.equal(decoded.ops[0].calls[0].length, CALL_COLS.length);
  assert.deepEqual(decoded.ops[0].calls[0].slice(-3), [0, 0, 0]);

  const fullTurn = turnValues({ ...OLD_TURN, upSystem: 4, upTools: 3, upConversation: 2, upRequests: 1 }, KEY_OLD, 0);
  const fullCall = callValues({ ...OLD_CALL, upSystem: 4, upTools: 3, upConversation: 2 }, KEY_OLD, 0);
  const v2 = encodeLogFrame(7, [{ o: "replace", key: KEY_OLD, turns: [fullTurn], calls: [fullCall] }]);
  assert.equal(v2.readUInt32LE(4), LOG_FRAME_VERSION);
  const decoded2 = decodeLogFrame(v2, 0);
  assert.equal(decoded2.ok, true);
  assert.equal(decoded2.seq, 7);
  assert.deepEqual(decoded2.ops[0].turns[0], fullTurn);
  assert.deepEqual(decoded2.ops[0].calls[0], fullCall);

  // 旧日志段回放：v1 帧里的短行经解码补齐后可正常入库与懒加载 calls。
  const dataDir = tmp("tt-v1-log-");
  const { segPath } = makeV1LogDataDir(dataDir);
  fs.writeFileSync(segPath, v1);
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    assert.equal(store.getLastSeq(), 1);
    const turn = store.reader().prepare("SELECT * FROM turns WHERE session_key = ?").get(KEY_OLD);
    assert.ok(turn, "旧帧的轮次已回放");
    assert.equal(turn.up_text, 10);
    assert.equal(turn.up_system, 0);
    assert.equal(turn.up_requests, 0);
    const calls = store.listSessionCalls(KEY_OLD);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].up_text, 10);
    assert.equal(calls[0].up_system, 0);
    assert.equal(calls[0].up_tools, 0);
    assert.equal(calls[0].up_conversation, 0);
    const td = store.reader().prepare(
      "SELECT * FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ?"
    ).get(DAY, "hanako", "desktop", "m", "p");
    assert.equal(td.up_text, 10);
    assert.equal(td.up_requests, 0);
  } finally {
    store.close();
  }
});
