// 日志段压缩：把“旧快照 + 日志增量”压成下一代快照，保留历史与新增数据并清理旧段。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { openLogUsageStore } from "../runtime/engine/services/usage-log-store.js";
import { exportStoreToSnapshot, verifySnapshotStore } from "../runtime/engine/services/usage-snapshot-migrate.js";
import { inspectLogCompaction, compactLogSegments } from "../runtime/engine/services/usage-log-compact.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const T0 = Date.parse("2026-12-20T10:00:00.000Z");

const FILE = (key, seq = 1) => ({
  agent: "hanako", type: "desktop", channel: null, filePath: `/x/${key}.jsonl`, fileName: `${key}.jsonl`,
  mtime: seq, size: seq * 10, firstAt: "2026-12-20T10:00:00.000Z", lastAt: "2026-12-20T10:00:01.000Z",
  title: key, messageCount: seq * 2, assistantCount: seq, skippedLines: 0, origin: "scan",
  updatedAt: "2026-12-20T10:00:01.000Z",
});

const TURN = (seq, total, at = "2026-12-20T10:00:00.000Z") => ({
  seq, at, day: "2026-12-20", agent: "hanako", type: "desktop", provider: "p", model: "m",
  total, input: total - 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1, failedCalls: 0,
  upText: 5, upImage: 0, downText: 7, downMedia: 0, elapsedMs: 100, origin: "scan",
});
const CALL = (seq, entryId, at = "2026-12-20T10:00:01.000Z") => ({
  turnNo: seq, callNo: seq, entryId, at, day: "2026-12-20", hour: 10, agent: "hanako", type: "desktop",
  provider: "p", model: "m", failed: false, hasUsage: true, input: 90, output: 10, cacheRead: 0, cacheWrite: 0,
  reasoning: 0, total: 100, upText: 5, upImage: 0, downText: 7, gapMs: 100, durationMs: 1000, cost: 0,
});
const LEDGER = (rid, total) => ({
  rid, at: "2026-12-20T10:00:00.000Z", day: "2026-12-20", hour: 10, agent: "hanako", model: "m", provider: "p",
  kind: "memory", input: total - 10, output: 5, total, cacheRead: 0, cacheWrite: 0, cost: 0, durationMs: 1000,
});

function seedSnapshot(dataDir) {
  const srcDir = tmp("tt-compact-src-");
  const src = openLogUsageStore({ DatabaseSync: Driver, dataDir: srcDir, file: path.join(srcDir, "usage.sqlite"), log });
  try {
    src.transaction(() => {
      src.replaceSession({ key: "s0", file: FILE("s0"), turns: [TURN(1, 20)], calls: [CALL(1, "e0")] });
      assert.equal(src.claimEntry("e0", "s0"), true);
      src.replaceSession({ key: "s1", file: FILE("s1"), turns: [TURN(1, 100)], calls: [CALL(1, "e1")] });
      assert.equal(src.claimEntry("e1", "s1"), true);
      src.insertLedgerEntries([LEDGER("led-1", 15)]);
      src.setMeta("last_scan", "2026-12-20T10:00:00.000Z");
    });
    const exp = exportStoreToSnapshot({ store: src, targetDataDir: dataDir, snapshotId: "snap-1", log, now: () => T0 });
    assert.equal(exp.snapshotId, "snap-1");
    const ver = verifySnapshotStore({ DatabaseSync: Driver, sourceStore: src, targetDataDir: dataDir, log });
    assert.equal(ver.ok, true, JSON.stringify(ver.mismatches));
  } finally { src.close(); }
}

function summary(store) {
  const db = store.reader();
  const facts = db.prepare("SELECT COALESCE(SUM(total),0) AS n FROM usage_facts").get().n;
  const turns = db.prepare("SELECT COUNT(*) AS n FROM turns").get().n;
  const claims = store.listEffectiveClaims();
  const ledger = store.listEffectiveLedgerRows().map((v) => [String(v[0]), Number(v[16])]);
  return { facts, turns, claims, ledger };
}

test("日志段压缩：达到阈值才压，旧快照与日志增量合并成下一代快照，保留扫描状态", SKIP, () => {
  const dataDir = tmp("tt-compact-");
  seedSnapshot(dataDir);
  let store = openLogUsageStore({
    DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log,
    scanStateGrowthBytes: 100, scanStateMinCompressedBytes: 1, now: () => T0 + 1000,
  });
  let before;
  try {
    // 旧快照上的修改 + 新会话 + 新归属 + 新账本
    store.transaction(() => {
      store.appendSession({ key: "s1", file: FILE("s1", 2), turns: [TURN(2, 50, "2026-12-20T10:01:00.000Z")], calls: [CALL(2, "e1b", "2026-12-20T10:01:01.000Z")] });
      assert.equal(store.claimEntry("e1b", "s1"), true);
      store.replaceSession({ key: "s2", file: FILE("s2"), turns: [TURN(1, 70)], calls: [CALL(1, "e2")] });
      assert.equal(store.claimEntry("e2", "s2"), true);
      store.insertLedgerEntries([LEDGER("led-2", 25)]);
      store.setMeta("last_scan", "2026-12-20T10:02:00.000Z");
      store.setMeta("scan_state:s1", { v: 2, savedAt: 5, row: { size: 10, updatedAt: "u", mtime: 1, messageCount: 1, assistantCount: 1 }, gz: "QUFB" });
    });
    // 再建一个随后被释放归属并删除的会话
    store.transaction(() => {
      store.replaceSession({ key: "s3", file: FILE("s3"), turns: [TURN(1, 30)], calls: [CALL(1, "e3")] });
      assert.equal(store.claimEntry("e3", "s3"), true);
      store.releaseClaims("s3");
      store.deleteSession("s3");
    });
    before = summary(store);
    assert.equal(before.claims.some((c) => c.id === "e1"), true, "快照旧归属可导出");
    assert.equal(before.claims.some((c) => c.id === "e2"), true, "日志新归属可导出");
    assert.equal(before.claims.some((c) => c.id === "e3"), false, "释放过的归属不再导出");
    assert.deepEqual(before.ledger.map((x) => x[0]).sort(), ["led-1", "led-2"]);
  } finally { store.close(); }

  const low = inspectLogCompaction({ dataDir, maxBytes: 1e9, maxSegments: 1000, maxAgeDays: 9999, now: () => T0 });
  assert.equal(low.shouldCompact, false);
  assert.equal(low.stats.segments > 0, true);
  const high = inspectLogCompaction({ dataDir, maxBytes: 1, maxSegments: 1, maxAgeDays: 0.0000001, now: () => T0 + 1000 });
  assert.equal(high.shouldCompact, true);

  const res = compactLogSegments({ DatabaseSync: Driver, dataDir, log, maxBytes: 1, maxSegments: 1, maxAgeDays: 9999, now: () => T0 + 5000 });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.compacted, true);
  assert.equal(res.snapshotId, "snap-2");
  assert.equal(res.backupRemoved, true);

  const logDir = path.join(dataDir, "usage-log");
  assert.deepEqual(fs.readdirSync(path.join(logDir, "snapshots")), ["snap-2"], "旧快照随之清理");
  assert.equal(fs.readdirSync(path.join(logDir, "scan-state")).length, 1, "续扫检查点保留");
  assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.startsWith("legacy-log-compaction-")), [], "旧备份已删除");
  const manifest = JSON.parse(fs.readFileSync(path.join(logDir, "manifest.json"), "utf8"));
  assert.equal(manifest.snapshot.id, "snap-2");
  assert.deepEqual(manifest.segments, [], "压缩后从空日志重新开始");

  store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    const after = summary(store);
    assert.deepEqual(after, before, "压缩前后当前生效状态逐项一致");
    assert.equal(store.claimExists("e1"), true, "历史快照归属保留");
    assert.equal(store.claimExists("e0"), true, "未改动会话的历史归属保留");
    assert.equal(store.claimExists("e2"), true, "日志新增归属保留");
    assert.equal(store.claimExists("e3"), false, "已释放归属不复活");
    assert.equal(store.listSessionCalls("s0").length, 1, "未改动会话的调用块直接复用");
    assert.equal(store.listSessionCalls("s1").length, 2, "旧快照调用与新增调用合并");
    assert.equal(store.listSessionCalls("s2").length, 1);
    assert.equal(store.getMeta("last_scan"), "2026-12-20T10:02:00.000Z");
    assert.equal(JSON.parse(store.listMetaByPrefix("scan_state:")[0].value).savedAt, 5, "检查点值仍在");
    assert.equal(store.getMeta("scan_state:s1")?.savedAt, 5, "检查点可读");
  } finally { store.close(); }

  // 没有段时不再触发，二次打开稳定
  const again = compactLogSegments({ DatabaseSync: Driver, dataDir, log, maxBytes: 1, maxSegments: 1, maxAgeDays: 0, now: () => T0 + 6000 });
  assert.equal(again.ok, true);
  assert.equal(again.compacted, false);
});

test("日志段压缩：阈值不足时不触碰原目录和清单", SKIP, () => {
  const dataDir = tmp("tt-compact-fail-");
  seedSnapshot(dataDir);
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    store.replaceSession({ key: "s2", file: FILE("s2"), turns: [TURN(1, 40)], calls: [CALL(1, "e2")] });
  } finally { store.close(); }
  const manifestBefore = fs.readFileSync(path.join(dataDir, "usage-log", "manifest.json"), "utf8");
  const res = compactLogSegments({ DatabaseSync: Driver, dataDir, log, maxBytes: 1e9, maxSegments: 1000, maxAgeDays: 9999 });
  assert.equal(res.ok, true);
  assert.equal(res.compacted, false);
  assert.equal(fs.readFileSync(path.join(dataDir, "usage-log", "manifest.json"), "utf8"), manifestBefore);
  assert.equal(fs.existsSync(path.join(dataDir, "usage-log", "snapshots", "snap-1")), true);
});

function seedWithLog() {
  const dataDir = tmp("tt-compact-fail-");
  seedSnapshot(dataDir);
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    store.replaceSession({ key: "s2", file: FILE("s2"), turns: [TURN(1, 40)], calls: [CALL(1, "e2")] });
  } finally { store.close(); }
  const manifestBefore = fs.readFileSync(path.join(dataDir, "usage-log", "manifest.json"), "utf8");
  return { dataDir, manifestBefore };
}

function assertUntouched(dataDir, manifestBefore) {
  assert.equal(fs.readFileSync(path.join(dataDir, "usage-log", "manifest.json"), "utf8"), manifestBefore, "清单未被改写");
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "usage-log", "snapshots")), ["snap-1"], "旧快照保留");
  assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.startsWith(".log-compact-") || n.startsWith("legacy-log-compaction-")), [], "临时目录和备份都清掉");
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
  try {
    assert.equal(store.listSessionCalls("s1").length, 1);
    assert.equal(store.listSessionCalls("s2").length, 1);
  } finally { store.close(); }
}

test("日志段压缩：校验失败保留原存储，返回失败", SKIP, () => {
  const { dataDir, manifestBefore } = seedWithLog();
  const res = compactLogSegments({
    DatabaseSync: Driver, dataDir, log, force: true, now: () => T0 + 7000,
    verifySnapshot: () => ({ ok: false, mismatches: ["calls(s1): 不一致"] }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /压缩校验失败/);
  assertUntouched(dataDir, manifestBefore);
});

test("日志段压缩：换入阶段失败时回退旧目录，不留半套状态", SKIP, () => {
  const { dataDir, manifestBefore } = seedWithLog();
  const res = compactLogSegments({
    DatabaseSync: Driver, dataDir, log, force: true, now: () => T0 + 8000,
    exportSnapshot: () => ({ counts: { sessionFiles: 2 } }),
    verifySnapshot: () => ({ ok: true, stats: { sessions: 2 } }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /ENOENT|no such file|会话数不一致/i);
  assertUntouched(dataDir, manifestBefore);
});
