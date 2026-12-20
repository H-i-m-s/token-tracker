// 历史快照层：导出、校验、重启懒加载与快照之上继续写增量。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";
import { openLogUsageStore } from "../runtime/engine/services/usage-log-store.js";
import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { exportStoreToSnapshot, verifySnapshotStore, migrateDataDirToSnapshot } from "../runtime/engine/services/usage-snapshot-migrate.js";

const Driver = loadSqliteDriver();
const SKIP = { skip: !Driver };
const log = { info() {}, warn() {}, error() {} };

function tempDir(prefix = "tt-snap-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSourceStore() {
  const dir = tempDir("tt-snap-src-");
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir: dir, file: path.join(dir, "usage.sqlite"), log });
  const key = "agentA::desktop::::s1.jsonl";
  store.transaction(() => {
    store.replaceSession({
      key,
      file: {
        agent: "agentA", type: "desktop", channel: null, filePath: "/x/s1.jsonl", fileName: "s1.jsonl",
        mtime: 1000, size: 100, firstAt: "2024-03-05T10:00:00.000Z", lastAt: "2024-03-05T10:00:02.000Z",
        title: "会话一", messageCount: 2, assistantCount: 1, skippedLines: 0, origin: "scan", updatedAt: "2024-03-05T10:00:02.000Z",
      },
      turns: [{
        seq: 1, at: "2024-03-05T10:00:00.000Z", day: "2024-03-05", agent: "agentA", type: "desktop",
        provider: "provA", model: "mA", total: 120, input: 100, output: 20, cacheRead: 0, cacheWrite: 0,
        reasoning: 0, calls: 1, failedCalls: 0, upText: 10, upImage: 0, downText: 20, downMedia: 0,
        elapsedMs: 2000, origin: "scan",
      }],
      calls: [{
        turnNo: 1, callNo: 1, entryId: "e1", at: "2024-03-05T10:00:02.000Z", day: "2024-03-05", hour: 10,
        agent: "agentA", type: "desktop", provider: "provA", model: "mA", failed: false, hasUsage: 1,
        input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 120,
        upText: 10, upImage: 0, downText: 20, gapMs: 1000, durationMs: 1000, cost: 0.01,
      }],
    });
    store.importClaims?.([["e1", 12345678]]);
    if (typeof store.importClaims !== "function") {
      // 兼容没有批量导入 API 的旧实现：通过会话 claim 写入
      store.claimEntry("e1", key);
    }
    store.insertLedgerEntries([{
      rid: "led-1", at: "2024-03-05T10:00:00.000Z", endedAt: "2024-03-05T10:00:01.000Z",
      agent: "agentA", model: "mA", provider: "provA", kind: "memory", subsystem: "memory",
      input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001, durationMs: 1000,
    }]);
    store.setMeta("last_scan", "2024-03-05T10:00:03.000Z");
  });
  return { dir, store, key };
}

test("快照导出与校验：基础表与调用可还原，重启懒加载 calls，快照上继续写增量", SKIP, async () => {
  const src = makeSourceStore();
  const targetDir = tempDir("tt-snap-dst-");
  try {
    const exp = exportStoreToSnapshot({ store: src.store, targetDataDir: targetDir, log });
    assert.equal(exp.counts.sessionFiles, 1);
    assert.equal(exp.counts.turns, 1);
    assert.equal(exp.counts.calls, 1);
    assert.equal(exp.counts.claims, 1);
    assert.equal(exp.counts.ledger, 1);

    const ver = verifySnapshotStore({ DatabaseSync: Driver, sourceStore: src.store, targetDataDir: targetDir, log });
    assert.equal(ver.ok, true, JSON.stringify(ver.mismatches));
  } finally {
    try { src.store.close(); } catch {}
  }

  // 目标：本次打开是快照基线；调用明细按需从块里读取
  const target = openLogUsageStore({ DatabaseSync: Driver, dataDir: targetDir, file: path.join(targetDir, "usage.sqlite"), log });
  try {
    const db = target.reader();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_files").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM turns").get().n, 1);
    assert.equal(db.prepare("SELECT COALESCE(SUM(total),0) AS n FROM usage_facts").get().n, 120 + 15);
    assert.equal(target.countLedgerEntries(), 1);
    assert.equal(target.claimExists("e1"), true, "快照里的去重归属可查");
    assert.equal(target.listSessionCalls(src.key).length, 1, "调用按会话懒加载");

    // 在快照之上追加一条调用：只写增量帧，并正确更新汇总
    target.transaction(() => {
      target.appendSession({
        key: src.key,
        file: {
          agent: "agentA", type: "desktop", channel: null, filePath: "/x/s1.jsonl", fileName: "s1.jsonl",
          mtime: 2000, size: 200, firstAt: "2024-03-05T10:00:00.000Z", lastAt: "2024-03-05T10:00:05.000Z",
          title: "会话一", messageCount: 4, assistantCount: 2, skippedLines: 0, origin: "scan", updatedAt: "2024-03-05T10:00:05.000Z",
        },
        turns: [{
          seq: 1, at: "2024-03-05T10:00:00.000Z", day: "2024-03-05", agent: "agentA", type: "desktop",
          provider: "provA", model: "mA", total: 240, input: 200, output: 40, cacheRead: 0, cacheWrite: 0,
          reasoning: 0, calls: 2, failedCalls: 0, upText: 20, upImage: 0, downText: 40, downMedia: 0,
          elapsedMs: 4000, origin: "scan",
        }],
        calls: [{
          turnNo: 1, callNo: 2, entryId: "e2", at: "2024-03-05T10:00:05.000Z", day: "2024-03-05", hour: 10,
          agent: "agentA", type: "desktop", provider: "provA", model: "mA", failed: false, hasUsage: 1,
          input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 120,
          upText: 10, upImage: 0, downText: 20, gapMs: 2000, durationMs: 2000, cost: 0.01,
        }],
      });
      assert.equal(target.claimEntry("e2", src.key), true);
    });
    assert.equal(target.listSessionCalls(src.key).length, 2);
  } finally {
    target.close();
  }

  // 重开：快照基线先载入，再回放日志增量；旧归属和新的都还在
  const again = openLogUsageStore({ DatabaseSync: Driver, dataDir: targetDir, file: path.join(targetDir, "usage.sqlite"), log });
  try {
    const db = again.reader();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM turns").get().n, 1);
    assert.equal(again.listSessionCalls(src.key).length, 2);
    assert.equal(again.claimExists("e1"), true, "快照归属仍在");
    assert.equal(again.claimExists("e2"), true, "日志增量里的归属可查");
    assert.equal(Number(db.prepare("SELECT COALESCE(SUM(total),0) AS n FROM usage_facts WHERE bucket <> 'ledger'").get().n), 240);
  } finally {
    again.close();
  }
});


test("迁移目录：校验通过后换入快照并删除旧库，旧归档不再保留", { skip: !Driver }, () => {
  const dir = tempDir("tt-snap-legacy-");
  const legacy = openUsageStore({ DatabaseSync: Driver, file: path.join(dir, "usage.sqlite"), log });
  const key = "agentA::desktop::::legacy.jsonl";
  legacy.transaction(() => {
    legacy.replaceSession({
      key,
      file: { agent: "agentA", type: "desktop", channel: null, filePath: "/x/legacy.jsonl", fileName: "legacy.jsonl", mtime: 10, size: 10, firstAt: "2024-03-05T10:00:00.000Z", lastAt: "2024-03-05T10:00:01.000Z", title: "旧会话", messageCount: 2, assistantCount: 1, skippedLines: 0, origin: "scan" },
      turns: [{ seq: 1, at: "2024-03-05T10:00:00.000Z", day: "2024-03-05", agent: "agentA", type: "desktop", provider: "p", model: "m", total: 10, input: 8, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1, failedCalls: 0, upText: 1, upImage: 0, downText: 2, downMedia: 0, elapsedMs: 100, origin: "scan" }],
      calls: [{ turnNo: 1, callNo: 1, entryId: "le1", at: "2024-03-05T10:00:01.000Z", day: "2024-03-05", hour: 10, agent: "agentA", type: "desktop", provider: "p", model: "m", failed: false, hasUsage: 1, input: 8, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 10, upText: 1, upImage: 0, downText: 2, gapMs: 100, durationMs: 100, cost: 0 }],
    });
  });
  legacy.close();
  const r = migrateDataDirToSnapshot({ DatabaseSync: Driver, dataDir: dir, log });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.migrated, true);
  const remains = fs.readdirSync(dir).filter((n) => n.startsWith("legacy-storage-migrated-"));
  assert.deepEqual(remains, [], "校验通过后旧备份目录已删除");
  const store = openLogUsageStore({ DatabaseSync: Driver, dataDir: dir, file: path.join(dir, "usage.sqlite"), log });
  try {
    assert.equal(store.reader().prepare("SELECT COUNT(*) AS n FROM session_files").get().n, 1);
    assert.equal(store.listSessionCalls(key).length, 1);
  } finally { store.close(); }
});
