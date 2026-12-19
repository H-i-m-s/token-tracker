// 旧 token-cache.json 快照（及其边车）已不在引擎的消费路径上：
// 新库 usage.sqlite 接管后，启动不再读它、也不会误删它。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

// 必须在 import 引擎前指定 HOME（引擎顶层据此解析 agents / usage-ledger 路径）。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-home-"));
fs.mkdirSync(path.join(home, "agents"), { recursive: true });
process.env.HANA_HOME = home;

const { default: Engine } = await import("../runtime/engine/index.js");
const hasSqlite = !!loadSqliteDriver();

function makeEngine(log, disposers, dataDir) {
  const engine = new Engine();
  const bus = {
    async request() { return { agents: [] }; },
    subscribe() { return () => {}; },
    handle() { return () => {}; },
    emit() {},
  };
  engine.ctx = { dataDir, config: { get: () => undefined }, log, bus };
  engine.register = (fn) => disposers.push(fn);
  return engine;
}

const log = { info() {}, warn() {}, error() {} };

test("旧 token-cache.json 不再被引擎消费：新库正常建起，旧快照与边车原样保留", { skip: !hasSqlite }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-data-"));
  const cachePath = path.join(dataDir, "token-cache.json");
  const snapshot = JSON.stringify({ version: 21, lastScan: "legacy", sessions: { a: { mtime: 1, size: 1 } } });
  fs.writeFileSync(cachePath, snapshot);
  fs.writeFileSync(cachePath + ".journal", JSON.stringify({ k: "b", m: 2, s: 2, v: { mtime: 2, size: 2 } }) + "\n");
  fs.writeFileSync(cachePath + ".meta", JSON.stringify({ lastScan: "stale-meta", persist: { writes: 99 } }));

  const disposers = [];
  const engine = makeEngine(log, disposers, dataDir);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  try {
    await shared.scanPromise;
    assert.ok(fs.existsSync(path.join(dataDir, "usage.sqlite")), "新库已建起");
    assert.equal(fs.readFileSync(cachePath, "utf8"), snapshot, "旧 JSON 快照原样保留，不被消费也不被删除");
    assert.ok(fs.existsSync(cachePath + ".journal"), "旧 journal 边车原样保留");
    assert.ok(fs.existsSync(cachePath + ".meta"), "旧 meta 边车原样保留");
  } finally {
    for (const fn of disposers.reverse()) { try { fn(); } catch {} }
  }
});

test("重启：已有 usage.sqlite 时直接复用，不重新迁移", { skip: !hasSqlite }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-data-"));
  const d1 = [];
  const e1 = makeEngine(log, d1, dataDir);
  await e1.onload();
  const s1 = e1.ctx._tokenCache;
  await s1.scanPromise;
  const versionBefore = s1.usageStore.getMeta("scan_version", null);
  for (const fn of d1.reverse()) { try { fn(); } catch {} }

  const d2 = [];
  const e2 = makeEngine(log, d2, dataDir);
  await e2.onload();
  const s2 = e2.ctx._tokenCache;
  try {
    await s2.scanPromise;
    assert.equal(s2.usageStore.getMeta("scan_version", null), versionBefore, "重启后元信息沿用原库");
    assert.equal(fs.readdirSync(dataDir).filter((n) => n.startsWith("legacy-storage-")).length, 0, "没有旧文件可迁，不产生留底目录");
  } finally {
    for (const fn of d2.reverse()) { try { fn(); } catch {} }
  }
});
