// 旧历史流量拆账回填：只重扫仍在盘上的 scan 会话，缺文件/legacy/ledger 旧行保留；
// 完成后写 done 标记与 .compact-next-boot，下次引擎启动强制压缩成 v2 快照。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 引擎模块顶层就要求这两个环境变量，必须先设好再 import。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-backfill-home-"));
const bootDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-backfill-bootdata-"));
process.env.HANA_HOME = home;
process.env.TOKEN_TRACKER_DATA_DIR = bootDataDir;

const { default: Engine } = await import("../runtime/engine/index.js");
const { default: registerDashboard } = await import("../runtime/engine/routes/dashboard.js");
const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");
const { openLogUsageStore } = await import("../runtime/engine/services/usage-log-store.js");
const { computeSessionTraffic } = await import("../runtime/engine/services/traffic.js");
const { SnapshotReader } = await import("../runtime/engine/services/usage-snapshot.js");
const { buildUsageReport } = await import("../runtime/engine/services/usage-report.js");
const {
  needsTrafficBackfill, isTrafficBackfillDone, backfillTrafficBreakdown,
  TRAFFIC_BACKFILL_META_KEY, trafficBackfillCompactMarkerPath,
} = await import("../runtime/engine/services/traffic-backfill.js");

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const DAY = "2026-12-01";
const T = (min, sec = 0) => `${DAY}T10:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;
const SESSION_FILE = (name) => path.join(tmp("tt-backfill-files-"), name);

function sessionEntries(prefix) {
  return [
    {
      type: "message", id: `${prefix}-sys`, parentId: null, timestamp: T(0),
      message: { role: "system", content: "", sections: { preamble: "你是助手" }, toolsAdded: [{ name: "read", description: "读文件" }] },
    },
    {
      type: "message", id: `${prefix}-u1`, parentId: `${prefix}-sys`, timestamp: T(0, 5),
      message: { role: "user", timestamp: T(0, 5), content: [{ type: "text", text: "问题" }] },
    },
    {
      type: "message", id: `${prefix}-a1`, parentId: `${prefix}-u1`, timestamp: T(1),
      message: {
        role: "assistant", model: "mA", provider: "p1", timestamp: T(1),
        content: [{ type: "text", text: "回答" }],
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
      },
    },
  ];
}

function writeSessionFile(filePath, entries) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return filePath;
}

function fileRowFor(key, filePath, { origin = "scan", type = "desktop", real = true } = {}) {
  const name = path.basename(filePath);
  const agent = key.split("::")[0];
  let mtime = 1;
  let size = 10;
  if (real) {
    const st = fs.statSync(filePath);
    mtime = st.mtimeMs;
    size = st.size;
  }
  return {
    agent, type, channel: null, filePath, fileName: name,
    mtime, size, firstAt: T(0), lastAt: T(1), title: "t",
    messageCount: 3, assistantCount: 1, skippedLines: 0, origin, updatedAt: "2026-12-01T10:00:01.000Z",
  };
}

function oldTurnRow(traffic, { agent = "hanako", type = "desktop", origin = "scan" } = {}) {
  return {
    seq: 1, at: T(0), day: DAY, agent, type, provider: "p1", model: "mA",
    total: 120, input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    calls: 1, failedCalls: 0,
    upText: traffic.upText, upImage: traffic.upImage, downText: traffic.downText, downMedia: 0,
    elapsedMs: 1000, origin,
  };
}

function oldCallRow(entryId, traffic, { agent = "hanako", type = "desktop" } = {}) {
  return {
    turnNo: 1, callNo: 1, entryId, at: T(1), day: DAY, hour: 10, agent, type,
    provider: "p1", model: "mA", failed: false, hasUsage: true,
    input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 120,
    upText: traffic.upText, upImage: traffic.upImage, downText: traffic.downText,
    gapMs: 5000, durationMs: 5000, cost: 0,
  };
}

function openStore(dataDir) {
  return openLogUsageStore({ DatabaseSync, dataDir, file: path.join(dataDir, "usage.sqlite"), log });
}

function seedOldSession(store, key, filePath, traffic, extra = {}) {
  const entryId = extra.entryId || `${key}-a1`;
  store.transaction(() => {
    store.replaceSession({
      key,
      file: fileRowFor(key, filePath, extra),
      turns: [oldTurnRow(traffic, extra)],
      calls: extra.calls === false ? [] : [oldCallRow(entryId, traffic, extra)],
    });
  });
  return entryId;
}

function turnOf(store, key) {
  return store.reader().prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY seq ASC").get(key);
}

function dayTrafficOf(store, agent = "hanako", type = "desktop", model = "mA", provider = "p1") {
  const bucket = type === "sub" ? "sub" : type === "ledger" ? "ledger" : type === "bridge" ? "bridge" : type === "background" ? "background" : type === "desktop" ? "desktop" : "channel";
  return store.reader().prepare(
    "SELECT * FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ?"
  ).get(DAY, agent, bucket, model, provider);
}

test("回填服务：源文件全量重扫补齐拆账与 requests，旧总量一致，traffic_daily / trafficBreakdown 更新", SKIP, async () => {
  const dataDir = tmp("tt-backfill-direct-");
  const fp = SESSION_FILE("direct.jsonl");
  const entries = sessionEntries("d1");
  writeSessionFile(fp, entries);
  const key = "hanako::desktop::::direct.jsonl";
  const exp = computeSessionTraffic(entries).byCall.get("d1-a1");
  const store = openStore(dataDir);
  const cache = {
    states: new Map(),
    set(k, v) { this.states.set(k, v); },
    delete(k) { this.states.delete(k); },
  };
  let metaWrites = 0;
  try {
    seedOldSession(store, key, fp, exp);
    const before = turnOf(store, key);
    assert.equal(before.up_text, exp.upText, "旧行上传总量与源文件一致");
    assert.equal(before.up_system, 0, "旧行拆账列为 0（未测量）");
    assert.equal(before.up_requests, 0);
    assert.equal(needsTrafficBackfill(store), true);
    assert.equal(isTrafficBackfillDone(store), false);

    const emitted = [];
    const res = await backfillTrafficBreakdown({
      store, dataDir, log, scanCache: cache,
      writeScanStateMeta: () => { metaWrites += 1; },
      emit: (s) => emitted.push(s),
      now: () => Date.parse("2026-12-20T12:00:00.000Z"),
    });
    assert.equal(res.ok, true);
    assert.equal(res.scanned, 1);
    assert.equal(res.failed, 0);
    assert.equal(res.skipped, 0);
    assert.equal(metaWrites, 1, "成功回填后写续扫状态 meta");
    assert.equal(cache.states.has(key), true, "更新 scan-state 缓存");
    assert.equal(emitted.length, 1, "最后 emit 一次");
    assert.equal(emitted[0].scanned, 1);

    const after = turnOf(store, key);
    assert.equal(after.up_text, exp.upText, "同一文件：up_text 与旧总量相等");
    assert.equal(after.up_image, exp.upImage);
    assert.equal(after.down_text, exp.downText);
    assert.equal(after.down_media, 0);
    assert.equal(after.up_system, exp.upSystem);
    assert.equal(after.up_tools, exp.upTools);
    assert.equal(after.up_conversation, exp.upConversation);
    assert.equal(after.up_system + after.up_tools + after.up_conversation, after.up_text, "拆账三项之和恒等于 up_text");
    assert.equal(after.up_requests, 1, "一次有上传的调用 = 一次请求");

    const calls = store.listSessionCalls(key);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].up_system, exp.upSystem);
    assert.equal(calls[0].up_tools, exp.upTools);
    assert.equal(calls[0].up_conversation, exp.upConversation);
    assert.equal(calls[0].up_text, exp.upText);

    const td = dayTrafficOf(store);
    assert.equal(td.up_text, exp.upText);
    assert.equal(td.up_system, exp.upSystem);
    assert.equal(td.up_tools, exp.upTools);
    assert.equal(td.up_conversation, exp.upConversation);
    assert.equal(td.up_requests, 1);

    const rep = buildUsageReport({ store, dataDir: "", agentNames: {}, range: "all", filters: {} });
    assert.equal(rep.trafficBreakdown.requests, 1);
    assert.equal(rep.trafficBreakdown.parts.system, exp.upSystem);
    assert.equal(rep.trafficBreakdown.parts.tools, exp.upTools);
    assert.equal(rep.trafficBreakdown.parts.conversation, exp.upConversation);
    assert.equal(rep.trafficBreakdown.parts.unmeasured, 0);
    assert.equal(rep.trafficBreakdown.parts.images, exp.upImage);

    // done 标记兼容对象；needs 变 false；标记文件已写；二次调用直接跳过
    assert.equal(needsTrafficBackfill(store), false);
    assert.equal(isTrafficBackfillDone(store), true);
    const meta = store.getMeta(TRAFFIC_BACKFILL_META_KEY, null);
    assert.equal(meta.version, 2);
    assert.equal(meta.scanned, 1);
    assert.equal(meta.at, "2026-12-20T12:00:00.000Z");
    assert.equal(fs.existsSync(trafficBackfillCompactMarkerPath(dataDir)), true);
    const again = await backfillTrafficBreakdown({ store, dataDir, log });
    assert.equal(again.scanned, 0);
    assert.equal(again.done, true);
    assert.equal(emitted.length, 1, "第二次不再重写、不再 emit");
  } finally {
    store.close();
  }
});

test("回填服务：缺文件 / legacy / ledger 旧行保留且保持未测量，不被删除", SKIP, async () => {
  const dataDir = tmp("tt-backfill-skip-");
  const presentPath = SESSION_FILE("present.jsonl");
  writeSessionFile(presentPath, sessionEntries("p1"));
  const legacyFilePath = SESSION_FILE("legacy-src.jsonl");
  writeSessionFile(legacyFilePath, sessionEntries("lg"));
  const ledgerFilePath = SESSION_FILE("ledger-src.jsonl");
  writeSessionFile(ledgerFilePath, sessionEntries("ld"));
  const missingPath = path.join(path.dirname(presentPath), "gone-does-not-exist.jsonl");

  const presentKey = "hanako::desktop::::present.jsonl";
  const missingKey = "hanako::desktop::::gone.jsonl";
  const legacyKey = "hanako::desktop::::legacy.jsonl";
  const ledgerKey = "__ledger__hanako::memory::2026-12-01";

  const expPresent = computeSessionTraffic(sessionEntries("p1")).byCall.get("p1-a1");
  const store = openStore(dataDir);
  try {
    seedOldSession(store, presentKey, presentPath, expPresent, { entryId: "p1-a1" });
    // 缺文件：探针用的旧行（确保扫描路径真的重建过才会出现文件）
    seedOldSession(store, missingKey, missingPath, { upText: 777, upImage: 7, downText: 17 }, {
      entryId: "missing-a1", real: false,
    });
    // legacy：源文件存在也必须只按 origin 跳过
    seedOldSession(store, legacyKey, legacyFilePath, { upText: 888, upImage: 0, downText: 18 }, {
      entryId: "lg-a1", origin: "legacy",
    });
    // ledger：即使 type=ledger 且源文件存在也必须跳过
    seedOldSession(store, ledgerKey, ledgerFilePath, { upText: 999, upImage: 0, downText: 19 }, {
      entryId: "ld-a1", type: "ledger",
    });

    const res = await backfillTrafficBreakdown({ store, dataDir, log });
    assert.equal(res.scanned, 1);
    assert.equal(res.failed, 0);
    assert.equal(res.skipped, 3);
    assert.equal(res.markerWritten, true);

    // 缺文件旧行还在，仍是未测量
    const missingTurn = turnOf(store, missingKey);
    assert.ok(missingTurn, "缺文件会话行未被删除");
    assert.equal(missingTurn.up_text, 777);
    assert.equal(missingTurn.up_system, 0);
    assert.equal(missingTurn.up_requests, 0);
    assert.ok(store.getSessionFile(missingKey), "缺文件会话登记未被删除");
    assert.equal(store.listSessionCalls(missingKey).length, 1);

    // legacy / ledger 行原样保留
    const legacyTurn = turnOf(store, legacyKey);
    assert.ok(legacyTurn);
    assert.equal(legacyTurn.up_text, 888);
    assert.equal(legacyTurn.up_system, 0);
    assert.equal(turnOf(store, ledgerKey).up_text, 999);
    assert.equal(turnOf(store, ledgerKey).up_system, 0);
    assert.ok(store.getSessionFile(legacyKey));
    assert.ok(store.getSessionFile(ledgerKey));

    // 有源文件的 scan 会话已补齐
    const present = turnOf(store, presentKey);
    assert.equal(present.up_system, expPresent.upSystem);
    assert.equal(present.up_requests, 1);
  } finally {
    store.close();
  }
});

test("回填服务：事务失败不产生半套数据，旧行仍在、claims 回滚、继续处理其他会话", SKIP, async () => {
  const dataDir = tmp("tt-backfill-fail-");
  const goodPath = SESSION_FILE("good.jsonl");
  const badPath = SESSION_FILE("bad.jsonl");
  writeSessionFile(goodPath, sessionEntries("g1"));
  writeSessionFile(badPath, sessionEntries("b1"));
  const goodKey = "hanako::desktop::::good.jsonl";
  const badKey = "hanako::desktop::::bad.jsonl";
  const expGood = computeSessionTraffic(sessionEntries("g1")).byCall.get("g1-a1");
  const expBad = computeSessionTraffic(sessionEntries("b1")).byCall.get("b1-a1");
  const store = openStore(dataDir);
  try {
    seedOldSession(store, goodKey, goodPath, expGood, { entryId: "g1-a1" });
    seedOldSession(store, badKey, badPath, expBad, { entryId: "b1-a1" });

    const realReplace = store.replaceSession.bind(store);
    store.replaceSession = (args = {}) => {
      if (args.key === badKey) throw new Error("simulated replace failure");
      return realReplace(args);
    };

    const warns = [];
    const cap = { info() {}, warn: (...a) => warns.push(a.join(" ")), error() {} };
    const res = await backfillTrafficBreakdown({ store, dataDir, log: cap });
    assert.equal(res.scanned, 1, "另一个会话继续成功");
    assert.equal(res.failed, 1);
    assert.equal(res.skipped, 1);
    assert.ok(warns.some((w) => w.includes("历史流量拆账回填失败")), "失败留 warning");

    // 失败会话的旧行仍在、未测量；事务里的 claims 回滚（b1-a1 未留下归属）
    const badTurn = turnOf(store, badKey);
    assert.equal(badTurn.up_text, expBad.upText);
    assert.equal(badTurn.up_system, 0);
    assert.equal(badTurn.up_requests, 0);
    assert.equal(store.claimExists("b1-a1"), false, "失败事务的 claim 已回滚");
    assert.equal(store.listSessionCalls(badKey).length, 1, "失败会话旧调用仍在");

    const goodTurn = turnOf(store, goodKey);
    assert.equal(goodTurn.up_system, expGood.upSystem);
    assert.equal(goodTurn.up_requests, 1);
    assert.equal(store.claimExists("g1-a1"), true);

    const meta = store.getMeta(TRAFFIC_BACKFILL_META_KEY, null);
    assert.equal(meta.failed, 1);
    assert.equal(meta.scanned, 1);
  } finally {
    store.close();
  }
});

// ───────────────────────────── 引擎启动集成 ─────────────────────────────

const AGENTS = path.join(home, "agents");
const sessDir = path.join(AGENTS, "hanako", "sessions");

function resetHomeSessions() {
  fs.mkdirSync(AGENTS, { recursive: true });
  for (const a of fs.readdirSync(AGENTS)) fs.rmSync(path.join(AGENTS, a), { recursive: true, force: true });
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(AGENTS, "hanako", "identity.md"), "# Hanako\n");
}

async function bootEngine(dataDir) {
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: () => undefined },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  registerDashboard({ get() {}, post() {} }, engine.ctx);
  const shared = engine.ctx._tokenCache;
  if (shared.scanPromise) await shared.scanPromise;
  // 等队列尾部可能被补上的任务（回填完成后的兜底链）走完
  while (shared.scanPromise) await shared.scanPromise;
  return {
    shared,
    ctx: engine.ctx,
    dispose: () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } },
  };
}

test("引擎启动：初始扫描后队列空档执行回填，写 done 与 .compact-next-boot；二次启动强制压成 v2 快照", SKIP, async () => {
  resetHomeSessions();
  const dataDir = tmp("tt-backfill-engine-");
  const fileName = "2026-12-01T10-00-00-000Z_backfill.jsonl";
  const filePath = path.join(sessDir, fileName);
  const entries = sessionEntries("eng");
  writeSessionFile(filePath, entries);
  const key = `hanako::desktop::::${fileName}`;
  const exp = computeSessionTraffic(entries).byCall.get("eng-a1");

  // 预置旧库：未测量行 + scan_version=1（让启动走增量扫描，命中 mtime 不变跳过，把改写留给回填）
  {
    const store = openStore(dataDir);
    try {
      seedOldSession(store, key, filePath, exp, { entryId: "eng-a1" });
      store.setMeta("scan_version", 1);
    } finally {
      store.close();
    }
  }

  let first;
  try {
    first = await bootEngine(dataDir);
    const store = first.shared.usageStore;
    assert.equal(isTrafficBackfillDone(store), true, "启动队列完成后已写 done 标记");
    const meta = store.getMeta(TRAFFIC_BACKFILL_META_KEY, null);
    assert.equal(meta.version, 2);
    assert.ok(meta.scanned >= 1);
    assert.equal(fs.existsSync(trafficBackfillCompactMarkerPath(dataDir)), true, "下一次启动强压标记已写");

    const turn = turnOf(store, key);
    assert.equal(turn.up_text, exp.upText);
    assert.equal(turn.up_system, exp.upSystem);
    assert.equal(turn.up_tools, exp.upTools);
    assert.equal(turn.up_conversation, exp.upConversation);
    assert.equal(turn.up_system + turn.up_tools + turn.up_conversation, turn.up_text);
    assert.ok(turn.up_requests > 0);
    assert.ok(store.getMeta(`scan_state:${key}`, null), "回填后写入了续扫状态 meta");
    assert.equal(needsTrafficBackfill(store), false);

    const dash = await first.ctx._buildDashboardData({ range: "all" }, { skipBalances: true, fxRate: 1 });
    assert.equal(dash.trafficBreakdown.parts.system, exp.upSystem);
    assert.equal(dash.trafficBreakdown.parts.unmeasured, 0);
    assert.ok(dash.trafficBreakdown.requests >= 1);
  } finally {
    try { first?.dispose?.(); } catch {}
  }

  // 二次启动：.compact-next-boot 存在 → 打开 store 前强制压缩成 v2 快照，标记随旧 usage-log 替换消失
  let second;
  try {
    second = await bootEngine(dataDir);
    const store = second.shared.usageStore;
    assert.equal(fs.existsSync(trafficBackfillCompactMarkerPath(dataDir)), false, "压缩后标记消失");
    const manifest = JSON.parse(fs.readFileSync(path.join(dataDir, "usage-log", "manifest.json"), "utf8"));
    assert.ok(manifest.snapshot, "清单里已有新快照");
    assert.equal(manifest.snapshot.version, 2, "新快照版本为 v2");
    const snapDir = path.join(dataDir, "usage-log", "snapshots", manifest.snapshot.id);
    const reader = new SnapshotReader(snapDir, { log });
    try {
      assert.equal(reader.version, 2);
      const base = reader.readBase();
      const turnIdx = base.turns.findIndex((r) => r[0] === key);
      assert.ok(turnIdx >= 0, "快照里保留该会话轮次");
      const turnRow = base.turns[turnIdx];
      assert.equal(turnRow.length, 26, "v2 快照行宽完整");
      assert.deepEqual(turnRow.slice(-4), [exp.upSystem, exp.upTools, exp.upConversation, 1], "新字段保留");
      const tdRow = base.traffic_daily.find((r) => r[0] === DAY && r[1] === "hanako" && r[2] === "desktop");
      assert.ok(tdRow, "快照里保留当天流量");
      assert.equal(tdRow.length, 13);
      assert.equal(tdRow[9], exp.upSystem);
      assert.equal(tdRow[12], 1);
    } finally {
      reader.close();
    }
    // 压缩后重新打开 store：新字段仍在，回填标记仍为 done且不重复改写
    const turn = turnOf(store, key);
    assert.equal(turn.up_system, exp.upSystem);
    assert.equal(turn.up_requests, 1);
    assert.equal(needsTrafficBackfill(store), false);
    assert.equal(isTrafficBackfillDone(store), true);
    assert.equal(store.getMeta(TRAFFIC_BACKFILL_META_KEY, null).scanned, 1, "二次启动不重复回写");
    // 之后用户再手动全量扫描：resetForFullScan 会清 meta，完成态要保留，不能重新回到待回填
    await second.shared.scan(true);
    assert.equal(isTrafficBackfillDone(store), true);
    assert.equal(store.getMeta(TRAFFIC_BACKFILL_META_KEY, null).scanned, 1);
    assert.equal(fs.existsSync(trafficBackfillCompactMarkerPath(dataDir)), false);
  } finally {
    try { second?.dispose?.(); } catch {}
  }
});

test("引擎启动：空库直接标记 done，不扫描也不写强压标记", SKIP, async () => {
  resetHomeSessions();
  const dataDir = tmp("tt-backfill-empty-");
  let booted;
  try {
    booted = await bootEngine(dataDir);
    const store = booted.shared.usageStore;
    assert.equal(isTrafficBackfillDone(store), true);
    assert.equal(needsTrafficBackfill(store), false);
    const meta = store.getMeta(TRAFFIC_BACKFILL_META_KEY, null);
    assert.equal(meta.version, 2);
    assert.equal(meta.scanned, 0);
    assert.equal(fs.existsSync(trafficBackfillCompactMarkerPath(dataDir)), false);
  } finally {
    try { booted?.dispose?.(); } catch {}
  }
});
