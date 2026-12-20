import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 引擎与 dashboard.js 在模块顶层就要求这两个环境变量，必须先设好再 import。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-traffic-home-"));
const baseDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-traffic-data-"));
process.env.HANA_HOME = home;
process.env.TOKEN_TRACKER_DATA_DIR = baseDataDir;

const { default: Engine } = await import("../runtime/engine/index.js");
const { default: registerDashboard } = await import("../runtime/engine/routes/dashboard.js");
const { createSqliteTurnsStore } = await import("../runtime/engine/services/turns-store.js");
const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");
const { readTurnCalls } = await import("../runtime/engine/services/turn-calls.js");
const { computeSessionTraffic } = await import("../runtime/engine/services/traffic.js");
const { shapeDashboard } = await import("../lib/snapshot-service.mjs");
const { mockDashboard } = await import("../lib/mock-data.mjs");

const DatabaseSync = loadSqliteDriver();
const log = { info() {}, warn() {}, error() {} };
const OPTS = { skipBalances: true, fxRate: 7.1 };

const AGENTS = path.join(home, "agents");
const sessDir = path.join(AGENTS, "hanako", "sessions");

// 本文件自己的临时家目录：每个用例开始前清掉上一条用例写进去的会话文件。
function resetSessions() {
  fs.mkdirSync(AGENTS, { recursive: true });
  for (const a of fs.readdirSync(AGENTS)) fs.rmSync(path.join(AGENTS, a), { recursive: true, force: true });
  fs.mkdirSync(sessDir, { recursive: true });
  fs.mkdirSync(path.join(AGENTS, "other", "subagent-sessions"), { recursive: true });
  fs.writeFileSync(path.join(AGENTS, "hanako", "identity.md"), "# Hanako\n");
  fs.writeFileSync(path.join(AGENTS, "other", "identity.md"), "# Other\n");
}

async function boot(dataDir = null) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), "tt-traffic-data-"));
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir: dir,
    config: { get: () => undefined },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  registerDashboard({ get() {}, post() {} }, engine.ctx);
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  await shared.scan(false);   // 首轮版本不匹配 → 全量
  return {
    shared,
    ctx: engine.ctx,
    dir,
    dispose: () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } },
  };
}

function setMtime(file, sec) {
  const t = new Date(Date.now() + sec * 1000);
  fs.utimesSync(file, t, t);
  return t.getTime();
}

// ── 新库查询助手 ──
const turnsOf = (shared, key) => shared.usageStore.open()
  .prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY seq ASC").all(key);
const callsOf = (shared, key) => shared.usageStore.open()
  .prepare("SELECT * FROM calls WHERE session_key = ? ORDER BY call_no ASC").all(key);
const trafficOfRow = (r) => ({
  upText: Number(r.up_text) || 0, upImage: Number(r.up_image) || 0,
  downText: Number(r.down_text) || 0, downMedia: Number(r.down_media) || 0,
});
function dayTraffic(shared, day, key = null) {
  const db = shared.usageStore.open();
  const cols = "COALESCE(SUM(up_text),0) AS upText, COALESCE(SUM(up_image),0) AS upImage, " +
    "COALESCE(SUM(down_text),0) AS downText, COALESCE(SUM(down_media),0) AS downMedia";
  const row = key
    ? db.prepare(`SELECT ${cols} FROM turns WHERE day = ? AND session_key = ?`).get(day, key)
    : db.prepare(`SELECT ${cols} FROM turns WHERE day = ?`).get(day);
  return {
    upText: Number(row.upText) || 0, upImage: Number(row.upImage) || 0,
    downText: Number(row.downText) || 0, downMedia: Number(row.downMedia) || 0,
  };
}
function sumTurns(shared, sql, ...params) {
  return Number(shared.usageStore.open().prepare(sql).get(...params)?.n) || 0;
}

// ── 合成 entry 的构造器（字段与真实会话文件一致：id + parentId 链） ──
const bytes = (s) => Buffer.byteLength(s, "utf8");
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const UNLOGGED_SYSTEM_BYTES = 85 * 1024;
const SSE_ENVELOPE_BYTES_PER_TOKEN = 120;
// 请求体里一条 message 的代表对象字节（与 traffic.js 同形）。
const upBytes = (role, content) => jsonBytes({ role, content });
// 下载：正文内容字节 + max(output, reasoning) 个 token 的 SSE 外壳。
const downBytes = (contentText, usage) => contentText + Math.max(usage?.output || 0, usage?.reasoning || 0) * SSE_ENVELOPE_BYTES_PER_TOKEN;
const DAY = "2026-12-01";
const T = (min, sec = 0) => `${DAY}T10:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.000Z`;

function sysEntry(id, sections, toolsAdded, ts = T(0)) {
  return { type: "message", id, parentId: null, timestamp: ts, message: { role: "system", content: "", sections, toolsAdded } };
}
function userEntry(id, parentId, ts, text) {
  return { type: "message", id, parentId, timestamp: ts, message: { role: "user", timestamp: ts, content: [{ type: "text", text }] } };
}
function callEntry(id, parentId, ts, content, extra = {}) {
  return {
    type: "message", id, parentId, timestamp: ts,
    message: {
      role: "assistant", model: "mA", provider: "p1", timestamp: ts, content,
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
      ...extra,
    },
  };
}
function deferredEntry(id, parentId, ts, data) {
  return { type: "custom", customType: "hana-deferred-result", id, parentId, timestamp: ts, data };
}

function writeJsonl(dir, name, entries) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
}

function sumCalls(byCall, ids) {
  const acc = { upText: 0, upImage: 0, downText: 0 };
  for (const id of ids) {
    const t = byCall.get(id);
    if (!t) continue;
    acc.upText += t.upText; acc.upImage += t.upImage; acc.downText += t.downText;
  }
  return acc;
}

// 一份普通会话：system + 两轮三调。返回 entries 与文件名。
function normalSession(prefix) {
  const ids = {
    sys: `${prefix}-sys`, u1: `${prefix}-u1`, a1: `${prefix}-a1`, a2: `${prefix}-a2`,
    u2: `${prefix}-u2`, a3: `${prefix}-a3`,
  };
  const entries = [
    sysEntry(ids.sys, { preamble: "你是助手" }, [{ name: "read", description: "读文件" }]),
    userEntry(ids.u1, ids.sys, T(0, 5), "第一轮的问题"),
    callEntry(ids.a1, ids.u1, T(1), [
      { type: "thinking", thinking: "先想一下" },
      { type: "text", text: "调用工具" },
      { type: "toolCall", id: "call_1", name: "read", arguments: { path: "D:/Agent/a.md" } },
    ]),
    callEntry(ids.a2, ids.a1, T(2), [{ type: "text", text: "第一轮的回答" }]),
    userEntry(ids.u2, ids.a2, T(3), "第二轮的问题"),
    callEntry(ids.a3, ids.u2, T(4), [{ type: "text", text: "第二轮的回答" }]),
  ];
  return { ids, entries };
}

// ───────────────────────────── 1. 正常会话 ─────────────────────────────

test("正常会话：流量按 traffic.js 口径累加到轮次、turns 行与当日合计", async () => {
  resetSessions();
  const { ids, entries } = normalSession("s1");
  const fn = "2026-12-01T10-00-00-000Z_normal.jsonl";
  writeJsonl(sessDir, fn, entries);

  const { shared, ctx, dispose } = await boot();
  try {
    const key = `hanako::desktop::::${fn}`;
    const rows = turnsOf(shared, key);
    assert.equal(rows.length, 2, "会话被扫到（两轮两行）");

    const exp = computeSessionTraffic(entries).byCall;
    const t1 = sumCalls(exp, [ids.a1, ids.a2]);
    const t2 = sumCalls(exp, [ids.a3]);
    assert.ok(t1.upText > 0 && t1.downText > 0, "预期值必须非零（否则下面的断言没意义）");

    // 轮次（turns 行）上四个流量字段
    const [c1, c2] = rows;
    assert.deepEqual(trafficOfRow(c1), { upText: t1.upText, upImage: t1.upImage, downText: t1.downText, downMedia: 0 });
    assert.deepEqual(trafficOfRow(c2), { upText: t2.upText, upImage: t2.upImage, downText: t2.downText, downMedia: 0 });

    // 同日合计同步（三个调用都在同一天）
    const day = dayTraffic(shared, DAY);
    assert.equal(day.upText, t1.upText + t2.upText);
    assert.equal(day.upImage, t1.upImage + t2.upImage);
    assert.equal(day.downText, t1.downText + t2.downText);
    assert.equal(day.downMedia, 0);

    // 逐次调用行带着同样的流量
    const calls = callsOf(shared, key);
    assert.equal(calls.length, 3);
    assert.equal(calls.reduce((s, c) => s + c.up_text, 0), t1.upText + t2.upText);
    assert.equal(calls.reduce((s, c) => s + c.down_text, 0), t1.downText + t2.downText);

    // /dashboard：summary.traffic 与 daily[].traffic 对得上
    const d = await ctx._buildDashboardData({ range: "all" }, OPTS);
    const totalUp = t1.upText + t2.upText, totalDown = t1.downText + t2.downText;
    assert.deepEqual(
      { upText: d.summary.traffic.upText, upImage: d.summary.traffic.upImage, downText: d.summary.traffic.downText, downMedia: d.summary.traffic.downMedia,
        upload: d.summary.traffic.upload, download: d.summary.traffic.download, total: d.summary.traffic.total },
      { upText: totalUp, upImage: t1.upImage + t2.upImage, downText: totalDown, downMedia: 0,
        upload: totalUp + t1.upImage + t2.upImage, download: totalDown, total: totalUp + t1.upImage + t2.upImage + totalDown },
    );
    const row = d.daily.find((x) => x.date === DAY);
    assert.ok(row, "daily 里有这一天");
    assert.equal(row.traffic.upText, totalUp);
    assert.equal(row.traffic.downText, totalDown);
    assert.equal(row.traffic.total, d.summary.traffic.total, "单日时 daily 合计 == summary 合计");
    assert.equal(d.summary.traffic.today.total, 0, "今天没有流量 → 0，不是 null");
    assert.ok(d.summary.traffic.today && typeof d.summary.traffic.today.total === "number");
  } finally { dispose(); }
});

// ───────────────────────────── 2. 分叉去重 + 生成媒体去重 ─────────────────────────────

test("分叉去重：复制来的调用流量只算一次；分叉新增的调用把祖先字节计入自己的上传", async () => {
  resetSessions();
  const mediaFile = path.join(home, "gen-media.png");
  fs.writeFileSync(mediaFile, Buffer.alloc(4096, 1));
  const missingFile = path.join(home, "gone.png");

  const sys = sysEntry("f-sys", { preamble: "系统" }, [{ name: "read" }]);
  const u1 = userEntry("f-u1", "f-sys", T(0, 5), "父会话的问题");
  const a1 = callEntry("f-a1", "f-u1", T(1), [{ type: "text", text: "父会话的回答" }]);
  const d1 = deferredEntry("f-d1", "f-a1", T(1, 30), {
    status: "success", type: "image-generation",
    result: { sessionFiles: [{ filePath: mediaFile }, { filePath: missingFile }] },
  });
  // 父会话：一轮一次调用 + 一条媒体回执
  writeJsonl(sessDir, "2026-12-01T10-00-00-000Z_parent.jsonl", [sys, u1, a1, d1]);

  // 分叉：整段复制父的历史（id 原样），末尾多一轮
  const u2 = userEntry("f-u2", "f-a1", T(3), "子会话的新问题");
  const a2 = callEntry("f-a2", "f-u2", T(4), [{ type: "text", text: "子会话的新回答" }]);
  const forkEntries = [sys, u1, a1, d1, u2, a2];
  const fork = writeJsonl(sessDir, "2026-12-01T10-05-00-000Z_fork.jsonl", forkEntries);
  setMtime(fork, 5);

  const { shared, dispose } = await boot();
  try {
    const pKey = "hanako::desktop::::2026-12-01T10-00-00-000Z_parent.jsonl";
    const fKey = "hanako::desktop::::2026-12-01T10-05-00-000Z_fork.jsonl";
    const parent = turnsOf(shared, pKey);
    const child = turnsOf(shared, fKey);
    assert.equal(parent.length, 1, "父会话一轮");
    assert.equal(child.length, 1, "分叉文件也在");

    const expParent = computeSessionTraffic([sys, u1, a1, d1]);
    const expFork = computeSessionTraffic(forkEntries);
    assert.equal(expParent.media.get("f-d1"), 4096, "媒体字节只算读得到的那个文件");

    // 父会话：自己的调用流量 + 媒体字节
    assert.equal(parent[0].up_text, expParent.byCall.get("f-a1").upText);
    assert.equal(parent[0].down_text, expParent.byCall.get("f-a1").downText);
    assert.equal(parent[0].down_media, 4096);

    // 分叉：复制来的那一轮整行被跳过，只留它自己的新轮
    const fc = child[0];
    assert.equal(fc.at, T(3), "分叉留下的是它自己新增的那一轮");
    // 新增调用的上传包含从父会话复制来的祖先字节
    const expA2 = expFork.byCall.get("f-a2");
    assert.equal(fc.up_text, expA2.upText);
    assert.ok(expA2.upText > expParent.byCall.get("f-a1").upText, "祖先字节确实进了分叉新调用的上传");
    assert.equal(fc.down_media, 0, "复制的媒体回执不能再算一遍");
    assert.equal(dayTraffic(shared, DAY, fKey).downMedia, 0);

    // 全库合计：每个调用、每条媒体都只出现一次
    const downText = sumTurns(shared, "SELECT COALESCE(SUM(down_text), 0) AS n FROM turns");
    assert.equal(downText, expParent.byCall.get("f-a1").downText + expA2.downText);
    assert.equal(sumTurns(shared, "SELECT COALESCE(SUM(down_media), 0) AS n FROM turns"), 4096);

    // 再扫一次（mtime 没变）与强制全量：都不翻倍
    await shared.scan(false);
    await shared.scan(true);
    assert.equal(sumTurns(shared, "SELECT COALESCE(SUM(down_media), 0) AS n FROM turns"), 4096, "重扫不翻倍");

    // 增量：分叉继续长一问一答
    const u3 = userEntry("f-u3", "f-a2", T(6), "分叉追加的问题");
    const a3 = callEntry("f-a3", "f-u3", T(7), [{ type: "text", text: "分叉追加的回答" }]);
    fs.appendFileSync(fork, [u3, a3].map((e) => JSON.stringify(e)).join("\n") + "\n");
    setMtime(fork, 30);
    await shared.scan(false);

    const child2 = turnsOf(shared, fKey);
    assert.equal(child2.length, 2, "增量扫描后分叉有两个自己的轮");
    const expFork2 = computeSessionTraffic([...forkEntries, u3, a3]);
    const lastConv = child2[1];
    assert.equal(lastConv.up_text, expFork2.byCall.get("f-a3").upText, "新调用的上传含全部祖先字节");
    assert.equal(lastConv.down_media, 0);
    assert.equal(sumTurns(shared, "SELECT COALESCE(SUM(down_media), 0) AS n FROM turns"), 4096, "增量后媒体字节仍只计一次");
  } finally { dispose(); }
});

// ───────────────────────────── 3. 压缩 ─────────────────────────────

test("压缩：压缩点前后的上传字节符合 traffic.js 口径（summary + 保留尾部，不回看被压掉的历史）", async () => {
  resetSessions();
  const sys = sysEntry("c-sys", { preamble: "系统" }, [{ name: "read" }]);
  const h1 = userEntry("c-h1", "c-sys", T(0, 1), "被压缩掉的历史");
  const a1 = callEntry("c-a1", "c-h1", T(1), [{ type: "text", text: "被压缩掉的回答" }]);
  const c1 = { type: "custom", customType: "note", id: "c-c1", parentId: "c-a1", timestamp: T(1, 30), data: { text: "保留起点" } };
  const h2 = userEntry("c-h2", "c-c1", T(2), "保留尾部一");
  const h3 = userEntry("c-h3", "c-h2", T(2, 10), "保留尾部二");
  const summary = "压缩摘要：之前讨论了甲和乙";
  const comp = { type: "compaction", id: "c-comp", parentId: "c-h3", timestamp: T(2, 20), summary, firstKeptEntryId: "c-c1" };
  const u4 = userEntry("c-u4", "c-comp", T(3), "压缩后的问题");
  const a4 = callEntry("c-a4", "c-u4", T(4), [{ type: "text", text: "压缩后的回答" }]);
  const entries = [sys, h1, a1, c1, h2, h3, comp, u4, a4];
  const fn = "2026-12-01T10-00-00-000Z_compact.jsonl";
  writeJsonl(sessDir, fn, entries);

  const { shared, dispose } = await boot();
  try {
    const key = `hanako::desktop::::${fn}`;
    const rows = turnsOf(shared, key);
    const sysBytes = jsonBytes(sys.message.sections) + jsonBytes(sys.message.toolsAdded) + UNLOGGED_SYSTEM_BYTES;
    const DEFAULT_USAGE = { output: 20, reasoning: 0 };

    // 压缩前那次调用：system（含基线）+ 它之前的 user 文本（序列化字节）
    const convA1 = rows.find((c) => c.at === T(0, 1));
    assert.equal(convA1.up_text, sysBytes + upBytes("user", [{ type: "text", text: "被压缩掉的历史" }]));
    assert.equal(convA1.down_text, downBytes(bytes("被压缩掉的回答"), DEFAULT_USAGE));

    // 压缩后那次调用：system + 基线 + summary + 保留尾部（c-c1 之后到 h3）+ 压缩后的问题
    const convA4 = rows.find((c) => c.at === T(3));
    const expA4 = sysBytes + bytes(summary) +
      upBytes("user", [{ type: "text", text: "保留尾部一" }]) +
      upBytes("user", [{ type: "text", text: "保留尾部二" }]) +
      upBytes("user", [{ type: "text", text: "压缩后的问题" }]);
    assert.equal(convA4.up_text, expA4);
    assert.ok(convA4.up_text < sysBytes + upBytes("user", [{ type: "text", text: "被压缩掉的历史" }]) + upBytes("assistant", [{ type: "text", text: "被压缩掉的回答" }]) + expA4, "被压掉的历史不再上传");

    // 与 traffic.js 直接算的一致
    const exp = computeSessionTraffic(entries).byCall;
    assert.equal(convA4.up_text, exp.get("c-a4").upText);
    assert.equal(convA1.up_text, exp.get("c-a1").upText);

    // 当日合计同步（没有多余字节混进当天合计）
    assert.equal(dayTraffic(shared, DAY).upText, exp.get("c-a1").upText + expA4, "没有多余字节混进当天合计");
  } finally { dispose(); }
});

// ───────────────────────────── 4. 筛选 ─────────────────────────────

test("筛选：/dashboard 带 agent / model / provider / type 时，traffic 与同一响应里的 token 同口径", async () => {
  resetSessions();

  // s1：hanako / desktop / p1 / mA（一轮一次调用）
  const s1 = normalSession("m1");
  writeJsonl(sessDir, "2026-12-01T10-00-00-000Z_s1.jsonl", s1.entries);

  // s2：hanako / desktop / p2 / mB
  const mk = (prefix, model, provider) => {
    const entries = [
      sysEntry(`${prefix}-sys`, { preamble: "系统" }, []),
      userEntry(`${prefix}-u1`, `${prefix}-sys`, T(0, 5), "问题"),
      callEntry(`${prefix}-a1`, `${prefix}-u1`, T(1), [{ type: "text", text: "回答" }], { model, provider }),
    ];
    return { ids: { a1: `${prefix}-a1` }, entries };
  };
  const s2 = mk("m2", "mB", "p2");
  writeJsonl(sessDir, "2026-12-01T10-01-00-000Z_s2.jsonl", s2.entries);

  // s3：other / sub / p1 / mA
  const s3 = mk("m3", "mA", "p1");
  writeJsonl(path.join(AGENTS, "other", "subagent-sessions"), "2026-12-01T10-02-00-000Z_s3.jsonl", s3.entries);

  const { shared, ctx, dispose } = await boot();
  try {
    const expS1 = computeSessionTraffic(s1.entries).byCall;
    const expS2 = computeSessionTraffic(s2.entries).byCall;
    const expS3 = computeSessionTraffic(s3.entries).byCall;
    const aIds = (prefix) => [`${prefix}-a1`, `${prefix}-a2`, `${prefix}-a3`];

    const dash = (params) => ctx._buildDashboardData({ range: "all", ...params }, OPTS);

    // 不筛：三个会话全部
    const all = await dash({});
    const totalOf = (byCall, ids) => {
      const t = sumCalls(byCall, ids);
      return t.upText + t.upImage + t.downText;
    };
    assert.equal(all.summary.traffic.total, totalOf(expS1, [...expS1.keys()]) + totalOf(expS2, [...expS2.keys()]) + totalOf(expS3, [...expS3.keys()]), "不筛时是三个会话之和");

    // 按 model：mA 只含 s1 + s3
    const byModel = await dash({ model: "mA" });
    const mAExpected = sumCalls(expS1, aIds("m1")).upText + sumCalls(expS1, aIds("m1")).downText
      + sumCalls(expS3, aIds("m3")).upText + sumCalls(expS3, aIds("m3")).downText;
    assert.equal(byModel.summary.traffic.total, mAExpected, "model 筛选后 traffic 只含 mA 的轮次");
    assert.equal(byModel.details.sumTokens, byModel.summary.totalTokens, "token 合计同样只含 mA（口径对齐的凭据）");
    assert.equal(byModel.summary.traffic.total, byModel.daily.reduce((s, r) => s + r.traffic.total, 0), "daily 合计 == summary");
    assert.ok(byModel.summary.traffic.total < all.summary.traffic.total, "模型筛选确实滤掉了一部分");

    // 按 agent：other 只有 s3
    const byAgent = await dash({ agent: "other" });
    assert.equal(byAgent.summary.traffic.total, sumCalls(expS3, aIds("m3")).upText + sumCalls(expS3, aIds("m3")).downText);
    assert.ok(byAgent.summary.totalTokens > 0, "token 合计也非零（同一个筛选生效）");

    // 按 provider：p2 只有 s2
    const byProvider = await dash({ provider: "p2" });
    assert.equal(byProvider.summary.traffic.total, sumCalls(expS2, aIds("m2")).upText + sumCalls(expS2, aIds("m2")).downText);
    assert.ok(byProvider.summary.totalTokens > 0);

    // 按 type：sub 只有 s3
    const byType = await dash({ type: "sub" });
    assert.equal(byType.summary.traffic.total, sumCalls(expS3, aIds("m3")).upText + sumCalls(expS3, aIds("m3")).downText);
    assert.ok(byType.summary.totalTokens > 0);

    // 组合：agent=hanako + model=mB → 只有 s2
    const combined = await dash({ agent: "hanako", model: "mB" });
    assert.equal(combined.summary.traffic.total, byProvider.summary.traffic.total);

    // 与 turns 表 SQL 直接聚合的结果一致
    const tableTraffic = sumTurns(shared, "SELECT COALESCE(SUM(up_text + down_text), 0) AS n FROM turns WHERE model = ?", "mA");
    assert.equal(tableTraffic, mAExpected);

    // range 筛不到任何天时给 0
    const outOfRange = await dash({ range: "today" });
    assert.equal(outOfRange.summary.traffic.total, 0);
    assert.equal(outOfRange.summary.traffic.today.total, 0);
    assert.equal(outOfRange.daily.length, 0);
  } finally { dispose(); }
});

test("今日流量：当天日期的调用进 summary.traffic.today", async () => {
  resetSessions();
  const now = new Date();
  const ts = new Date(Math.floor(now.getTime() / 1000) * 1000 - 2000).toISOString();
  const entries = [
    { type: "message", id: "t-sys", parentId: null, timestamp: ts, message: { role: "system", content: "", sections: { preamble: "系统" }, toolsAdded: [] } },
    { type: "message", id: "t-u1", parentId: "t-sys", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "今天的问题" }], timestamp: ts } },
    { type: "message", id: "t-a1", parentId: "t-u1", timestamp: new Date(new Date(ts).getTime() + 1000).toISOString(), message: {
      role: "assistant", model: "mA", provider: "p1", timestamp: ts, content: [{ type: "text", text: "今天的回答" }],
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
    } },
  ];
  writeJsonl(sessDir, "2026-12-01T10-00-00-000Z_today.jsonl", entries);

  const { shared, ctx, dispose } = await boot();
  try {
    const exp = computeSessionTraffic(entries).byCall.get("t-a1");
    const d = await ctx._buildDashboardData({ range: "all" }, OPTS);
    assert.equal(d.summary.traffic.today.upText, exp.upText);
    assert.equal(d.summary.traffic.today.downText, exp.downText);
    assert.equal(d.summary.traffic.today.upload, exp.upText);
    assert.equal(d.summary.traffic.today.total, exp.upText + exp.downText);
    assert.equal(d.summary.traffic.total, d.summary.traffic.today.total, "只有今天这一天");
  } finally { dispose(); }
});

// ───────────────────────────── 5. 生成媒体 ─────────────────────────────

test("生成媒体：回执落在首条 user 之前时补进下一轮；读不到文件时为 0；不造轮次", async () => {
  resetSessions();
  const mediaFile = path.join(home, "pending-media.png");
  fs.writeFileSync(mediaFile, Buffer.alloc(3000, 2));
  const missing = path.join(home, "does-not-exist.mp3");

  // 会话 A：回执在第一条 user 之前（没有当前轮）→ 等轮建出来补进去
  const dPre = deferredEntry("p-d1", null, T(0, 1), { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: mediaFile }] } });
  const u1 = userEntry("p-u1", null, T(0, 5), "生成完了吗");
  const a1 = callEntry("p-a1", "p-u1", T(1), [{ type: "text", text: "好了" }]);
  writeJsonl(sessDir, "2026-12-01T11-00-00-000Z_mediaPending.jsonl", [dPre, u1, a1]);

  // 会话 B：只有查不到文件的回执 + 一条调用 → downMedia 为 0
  const uB = userEntry("z-u1", null, T(0, 5), "问");
  const aB = callEntry("z-a1", "z-u1", T(1), [{ type: "text", text: "答" }]);
  const dGone = deferredEntry("z-d1", aB.id, T(2), { status: "success", type: "audio-generation", result: { sessionFiles: [{ filePath: missing }] } });
  writeJsonl(sessDir, "2026-12-01T11-05-00-000Z_mediaGone.jsonl", [uB, aB, dGone]);

  // 会话 C：只有一条回执、没有任何轮 → 丢弃，不为它造轮次
  const dOnly = deferredEntry("o-d1", null, T(0, 1), { status: "success", type: "video-generation", result: { sessionFiles: [{ filePath: mediaFile }] } });
  writeJsonl(sessDir, "2026-12-01T11-10-00-000Z_mediaOnly.jsonl", [dOnly]);

  const { shared, ctx, dispose } = await boot();
  try {
    const aKey = "hanako::desktop::::2026-12-01T11-00-00-000Z_mediaPending.jsonl";
    const bKey = "hanako::desktop::::2026-12-01T11-05-00-000Z_mediaGone.jsonl";
    const cKey = "hanako::desktop::::2026-12-01T11-10-00-000Z_mediaOnly.jsonl";

    const a = turnsOf(shared, aKey);
    assert.equal(a.length, 1);
    assert.equal(a[0].down_media, 3000, "pending 的媒体字节补进了下一轮");
    assert.equal(dayTraffic(shared, DAY, aKey).downMedia, 3000, "当天桶跟着记（回执自己的时间）");

    const b = turnsOf(shared, bKey);
    assert.equal(b.length, 1);
    assert.equal(b[0].down_media, 0, "读不到文件算 0");

    const c = turnsOf(shared, cKey);
    assert.equal(c.length, 0, "没有轮次就不造");
    assert.equal(dayTraffic(shared, DAY, cKey).downMedia, 0, "也不落进天桶");

    // 只有两个真正的轮次成行
    const allRows = shared.usageStore.open().prepare("SELECT * FROM turns").all();
    assert.equal(allRows.length, 2, "只有两个真正的轮次成行");
    const pendingRow = allRows.find((r) => r.session_key.includes("mediaPending"));
    assert.equal(pendingRow.down_media, 3000);

    // dashboard：downMedia 计入 download / total
    const d = await ctx._buildDashboardData({ range: "all" }, OPTS);
    assert.equal(d.summary.traffic.downMedia, 3000);
    assert.equal(d.summary.traffic.download, d.summary.traffic.downText + 3000);
    assert.equal(d.summary.traffic.total, d.summary.traffic.upload + d.summary.traffic.download);

    // 轮次详情（从新库读）：同一轮 downMedia 一致
    const tp = await ctx._readTurnCalls(aKey, 1);
    assert.equal(tp.traffic.downMedia, 3000);
    assert.equal(tp.traffic.download, tp.traffic.downText + 3000);
  } finally { dispose(); }
});

// ───────────────────────────── 6. 旧库升级 ─────────────────────────────

test("旧库升级：没有流量列的 turns 表能打开、补列、全量重建后读出非零流量", { skip: !DatabaseSync }, async () => {
  resetSessions();
  const { entries } = normalSession("up");
  const fn = "2026-12-01T10-00-00-000Z_upgrade.jsonl";
  writeJsonl(sessDir, fn, entries);

  // 造一个旧版 cache.sqlite：turns 表只有 13 列，带着一行旧数据
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-traffic-old-"));
  const file = path.join(dir, "cache.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE turns (
    session_key TEXT NOT NULL, seq INTEGER NOT NULL,
    at TEXT NOT NULL, day TEXT NOT NULL,
    agent TEXT NOT NULL, type TEXT NOT NULL,
    provider TEXT NOT NULL, model TEXT NOT NULL,
    total INTEGER NOT NULL, input INTEGER, output INTEGER,
    cache_read INTEGER, calls INTEGER,
    PRIMARY KEY (session_key, seq)
  )`);
  old.prepare("INSERT INTO turns (session_key, seq, at, day, agent, type, provider, model, total, input, output, cache_read, calls) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("stale-key", 1, "2026-11-30T10:00:00.000Z", "2026-11-30", "hanako", "desktop", "p1", "mA", 999, 10, 10, 0, 1);
  old.close();

  // 不开扫描先看打开后的状态：能读旧行（流量列补出来后是 0）
  const probe = createSqliteTurnsStore({ DatabaseSync, file, log });
  try {
    assert.equal(probe.count(), 1, "旧行还在");
    const cols = probe.open().prepare("PRAGMA table_info(turns)").all().map((r) => r.name);
    for (const c of ["up_text", "up_image", "down_text", "down_media"]) assert.ok(cols.includes(c), "补上了列 " + c);
    const q = probe.query({});
    assert.equal(q.rows[0].upText, 0, "旧行没有流量口径 → 0（不是 null）");
    assert.equal(q.rows[0].downMedia, 0);
  } finally { probe.close(); }

  // 引擎在这个库上启动：旧 turns 迁成 legacy 行（缺失文件保留），升级会话全量重扫后读出非零流量
  const { shared, dispose } = await boot(dir);
  try {
    const key = `hanako::desktop::::${fn}`;
    const exp = computeSessionTraffic(entries).byCall;
    const rows = turnsOf(shared, key);
    assert.equal(rows.length, 2, "升级会话两轮 → 两行");
    assert.ok(rows.every((r) => r.up_text > 0), "两行都有非零上传字节");
    assert.equal(rows[0].up_text, exp.get("up-a1").upText + exp.get("up-a2").upText);
    assert.equal(rows[1].up_text, exp.get("up-a3").upText);
    const stale = shared.usageStore.open().prepare("SELECT * FROM turns WHERE session_key = 'stale-key'").get();
    assert.ok(stale, "缺失文件的 legacy 行保留");
    assert.equal(stale.origin, "legacy");
    assert.equal(stale.up_text, 0, "legacy 行没有流量口径 → 0");
  } finally { dispose(); }
});

// ───────────────────────────── 7. 轮次详情 /turn ─────────────────────────────

test("轮次详情：/turn 从新库读，callList 带 traffic，汇总与 turns 行一致", async () => {
  resetSessions();
  const mediaFile = path.join(home, "turn-media.png");
  fs.writeFileSync(mediaFile, Buffer.alloc(2048, 3));

  const { ids, entries } = normalSession("tc");
  // 第一轮里插一条媒体回执，并插一个失败调用（失败尝试也有流量，按 traffic.js 口径算）
  const d1 = deferredEntry("tc-d1", ids.a1, T(1, 30), { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: mediaFile }] } });
  const bad = callEntry("tc-bad", ids.a1, T(1, 40), [{ type: "text", text: "失败输出" }], { stopReason: "error" });
  // 重排成链：u1 → a1 → bad(失败) → d1 → a2 …（失败调用不进统计，但 a2 的上下文仍沿链）
  const entries2 = [entries[0], entries[1], entries[2], bad, d1, entries[3], entries[4], entries[5]];
  const fn = "2026-12-01T10-00-00-000Z_turnDetail.jsonl";
  writeJsonl(sessDir, fn, entries2);

  const { shared, ctx, dispose } = await boot();
  try {
    const key = `hanako::desktop::::${fn}`;
    const rows = turnsOf(shared, key);
    assert.equal(rows.length, 2, "两轮两行");

    const turns = { 1: await ctx._readTurnCalls(key, 1), 2: await ctx._readTurnCalls(key, 2) };
    for (const seq of [1, 2]) {
      const t = turns[seq], r = rows[seq - 1];
      assert.equal(t.ok, true);
      assert.deepEqual(
        { upText: t.traffic.upText, upImage: t.traffic.upImage, downText: t.traffic.downText, downMedia: t.traffic.downMedia },
        { upText: r.up_text, upImage: r.up_image, downText: r.down_text, downMedia: r.down_media },
        `第 ${seq} 轮：/turn 的交通量与 turns 行一致`,
      );
      assert.equal(t.traffic.upload, t.traffic.upText + t.traffic.upImage);
      assert.equal(t.traffic.download, t.traffic.downText + t.traffic.downMedia);
      // callList 各项之和 == 轮合计
      const clUp = t.callList.reduce((s, c) => s + c.traffic.upText, 0);
      const clDown = t.callList.reduce((s, c) => s + c.traffic.downText, 0);
      assert.equal(clUp, t.traffic.upText);
      assert.equal(clDown, t.traffic.downText);
      for (const c of t.callList) assert.equal(c.traffic.upload, c.traffic.upText + c.traffic.upImage);
      for (const c of t.callList) assert.equal(c.traffic.download, c.traffic.downText);
    }
    assert.equal(turns[1].traffic.downMedia, 2048, "第一轮的媒体回执计入该轮");
    assert.equal(turns[2].traffic.downMedia, 0);

    // 失败调用：仍在 callList，traffic 按 byCall（非零）给，与轮合计一起算
    const failed = turns[1].callList.find((c) => c.failed);
    assert.ok(failed, "失败调用在 callList 里");

    // 与 traffic.js 逐调用一致
    const exp = computeSessionTraffic(entries2).byCall;
    const expFailed = exp.get("tc-bad");
    assert.equal(expFailed.failed, true, "byCall 里失败尝试带 failed 标记");
    assert.ok(expFailed.upText > 0 && expFailed.downText > 0, "失败尝试的流量非零");
    assert.deepEqual(failed.traffic, {
      upText: expFailed.upText, upSystem: expFailed.upSystem, upTools: expFailed.upTools, upConversation: expFailed.upConversation,
      upImage: expFailed.upImage, downText: expFailed.downText,
      upload: expFailed.upText + expFailed.upImage, download: expFailed.downText,
    });
    const okCalls = turns[1].callList.filter((c) => !c.failed);
    assert.equal(okCalls.length, 2);
    assert.equal(
      okCalls[0].traffic.upText + okCalls[1].traffic.upText + failed.traffic.upText,
      exp.get(ids.a1).upText + exp.get(ids.a2).upText + expFailed.upText,
    );
    assert.equal(okCalls[1].traffic.downText, exp.get(ids.a2).downText);

    // 空壳（缺文件）同样有全 0 traffic
    const gone = readTurnCalls({ session: { type: "desktop", filePath: path.join(sessDir, "nope.jsonl") }, seq: 1 });
    assert.deepEqual(gone.traffic, {
      upText: 0, upSystem: 0, upTools: 0, upConversation: 0, upImage: 0,
      downText: 0, downMedia: 0, upload: 0, download: 0, upRequests: 0,
    });
  } finally { dispose(); }
});

// ───────────────────────────── 7b. 失败尝试流量 ─────────────────────────────

test("失败尝试：流量进 conv、turns 行与天桶；token / 模型 / dailyBreakdown.totalTokens 不变", async () => {
  resetSessions();
  const sys = sysEntry("ff-sys", { preamble: "系统" }, []);
  const u1 = userEntry("ff-u1", "ff-sys", T(0, 5), "问题一");
  const ok = callEntry("ff-ok", "ff-u1", T(1), [{ type: "text", text: "成功回答" }]);
  const bad = callEntry("ff-bad", "ff-ok", T(1, 30), [{ type: "text", text: "失败输出" }], {
    model: "mFail", provider: "pFail", stopReason: "error",
    usage: { input: 999, output: 77, cacheRead: 0, cacheWrite: 0, totalTokens: 1076 },
  });
  const u2 = userEntry("ff-u2", "ff-bad", T(2), "问题二");
  const ok2 = callEntry("ff-ok2", "ff-u2", T(3), [{ type: "text", text: "第二答" }]);
  const entries = [sys, u1, ok, bad, u2, ok2];
  const fn = "2026-12-01T10-00-00-000Z_failed.jsonl";
  writeJsonl(sessDir, fn, entries);

  const { shared, ctx, dispose } = await boot();
  try {
    const key = `hanako::desktop::::${fn}`;
    const exp = computeSessionTraffic(entries).byCall;
    const expBad = exp.get("ff-bad");
    assert.equal(expBad.failed, true);

    const rows = turnsOf(shared, key);
    assert.equal(rows.length, 2, "u1 与 u2 各切一轮");
    const [conv, conv2] = rows;
    assert.equal(conv.up_text, exp.get("ff-ok").upText + expBad.upText);
    assert.equal(conv.up_image, expBad.upImage);
    assert.equal(conv.down_text, exp.get("ff-ok").downText + expBad.downText);
    assert.equal(conv2.up_text, exp.get("ff-ok2").upText);
    assert.equal(conv2.down_text, exp.get("ff-ok2").downText);
    // token 统计照旧只含有效调用
    assert.equal(conv.total, 120);
    assert.equal(conv.input, 100);
    assert.equal(conv.output, 20);
    assert.equal(conv.model, "mA", "失败尝试的模型不写进轮次 model");
    assert.equal(conv.provider, "p1");

    const db = shared.usageStore.open();
    const valid = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS total, COALESCE(SUM(input),0) AS input, COALESCE(SUM(output),0) AS output FROM calls WHERE session_key = ? AND failed = 0 AND has_usage = 1").get(key);
    assert.equal(valid.n, 2, "有效调用两次");
    assert.equal(valid.total, 240);
    assert.equal(valid.input, 200);
    assert.equal(valid.output, 40);
    const validModels = db.prepare("SELECT DISTINCT model FROM calls WHERE session_key = ? AND failed = 0 AND has_usage = 1").all(key).map((r) => r.model);
    assert.deepEqual(validModels, ["mA"], "失败尝试的模型不进有效调用");
    const failedRow = db.prepare("SELECT * FROM calls WHERE session_key = ? AND failed = 1").get(key);
    assert.ok(failedRow, "失败调用记在 calls，但 failed=1");

    // 当天：token 合计不变，流量按口径合入
    assert.equal(sumTurns(shared, "SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE day = ?", DAY), 240, "dailyBreakdown.totalTokens 不变");
    const day = dayTraffic(shared, DAY);
    assert.equal(day.upText, conv.up_text + conv2.up_text);
    assert.equal(day.downText, conv.down_text + conv2.down_text);

    // rows 的流量与 conv 一致
    assert.equal(rows[0].up_text, conv.up_text);
    assert.equal(rows[0].down_text, conv.down_text);
    assert.equal(rows[0].total, 120, "turns 行 token 合计不含失败尝试");
    assert.equal(rows[1].up_text, conv2.up_text);
    assert.equal(rows[1].down_text, conv2.down_text);

    // /turn：第一轮失败调用 traffic 非零且与 byCall 一致
    const turn = await ctx._readTurnCalls(key, 1);
    assert.equal(turn.totalTokens, 120, "轮次 token 合计不含失败尝试");
    const failedCall = turn.callList.find((c) => c.failed);
    assert.deepEqual(failedCall.traffic, {
      upText: expBad.upText, upSystem: expBad.upSystem, upTools: expBad.upTools, upConversation: expBad.upConversation,
      upImage: expBad.upImage, downText: expBad.downText,
      upload: expBad.upText + expBad.upImage, download: expBad.downText,
    });
    assert.equal(turn.traffic.upText, conv.up_text);
    assert.equal(turn.traffic.downText, conv.down_text);
  } finally { dispose(); }
});

test("分叉复制：失败尝试同样只算一次，分叉新增调用的上传含失败消息字节", async () => {
  resetSessions();
  const sys = sysEntry("fk-sys", { preamble: "系统" }, []);
  const u1 = userEntry("fk-u1", "fk-sys", T(0, 5), "父问题");
  const bad = callEntry("fk-bad", "fk-u1", T(1), [{ type: "text", text: "失败的尝试" }], { stopReason: "error" });
  const u2 = userEntry("fk-u2", "fk-bad", T(2), "子问题");
  const ok2 = callEntry("fk-ok2", "fk-u2", T(3), [{ type: "text", text: "子回答" }]);
  writeJsonl(sessDir, "2026-12-01T10-00-00-000Z_fparent.jsonl", [sys, u1, bad]);
  const forkEntries = [sys, u1, bad, u2, ok2];
  const fork = writeJsonl(sessDir, "2026-12-01T10-05-00-000Z_ffork.jsonl", forkEntries);
  setMtime(fork, 5);

  const { shared, dispose } = await boot();
  try {
    const pKey = "hanako::desktop::::2026-12-01T10-00-00-000Z_fparent.jsonl";
    const fKey = "hanako::desktop::::2026-12-01T10-05-00-000Z_ffork.jsonl";
    const parent = turnsOf(shared, pKey);
    const child = turnsOf(shared, fKey);
    const expParent = computeSessionTraffic([sys, u1, bad]);
    const expFork = computeSessionTraffic(forkEntries);
    const expBad = expParent.byCall.get("fk-bad");
    assert.equal(expBad.failed, true);

    assert.equal(parent.length, 1);
    assert.equal(parent[0].down_text, expBad.downText);
    assert.equal(parent[0].up_text, expBad.upText);

    assert.equal(child.length, 1, "复制来的失败轮被跳过，只剩新增一轮");
    const fc = child[0];
    assert.equal(fc.down_text, expFork.byCall.get("fk-ok2").downText, "复制的失败尝试不在分叉里再算一次");
    assert.equal(fc.up_text, expFork.byCall.get("fk-ok2").upText);
    assert.equal(fc.total, 120, "分叉的 token 只算新增有效调用");

    const sumDown = sumTurns(shared, "SELECT COALESCE(SUM(down_text), 0) AS n FROM turns");
    const sumUp = sumTurns(shared, "SELECT COALESCE(SUM(up_text), 0) AS n FROM turns");
    assert.equal(sumDown, expBad.downText + expFork.byCall.get("fk-ok2").downText, "失败尝试只计一次");
    assert.equal(sumUp, expBad.upText + expFork.byCall.get("fk-ok2").upText);
  } finally { dispose(); }
});

// ───────────────────────────── 8. mock 与过桥 ─────────────────────────────

test("mock：summary.traffic 与每日 traffic 齐全；shapeDashboard 原样过桥", () => {
  const mock = mockDashboard("today");
  const s = mock.summary.traffic;
  assert.ok(s && typeof s.total === "number" && s.total > 0);
  assert.equal(s.total, s.upload + s.download);
  assert.equal(s.upload, s.upText + s.upImage);
  assert.equal(s.download, s.downText + s.downMedia);
  assert.ok(s.today && typeof s.today.total === "number", "含今日一份");
  for (const k of ["upText", "upImage", "downText", "downMedia", "upload", "download", "total"]) {
    assert.equal(typeof s.today[k], "number", "today." + k);
  }
  assert.ok(Array.isArray(mock.daily) && mock.daily.length > 0, "每日 traffic");
  for (const row of mock.daily) {
    assert.ok(row.traffic, "每日行带 traffic：" + row.date);
    assert.equal(typeof row.traffic.total, "number");
    assert.equal(row.traffic.total, row.traffic.upload + row.traffic.download);
  }

  const shaped = shapeDashboard({ summary: mock.summary, daily: mock.daily, rows: [] });
  assert.deepEqual(shaped.summary.traffic, s, "summary.traffic 原样过桥");
  assert.deepEqual(shaped.daily, mock.daily, "每日行（含 traffic）原样过桥");
  assert.equal(shapeDashboard({ summary: {} }).summary.traffic, null, "上游没给就是 null");
});

// ───────────────────────────── 9. 上传拆账落库与 trafficBreakdown ─────────────────────────────

test("上传拆账：turns / calls / traffic_daily 带新列与 upRequests；dashboard 顶层 trafficBreakdown", async () => {
  resetSessions();
  const sys = sysEntry("bd-sys", { preamble: "系统" }, [{ name: "read" }]);
  const u1 = userEntry("bd-u1", "bd-sys", T(0, 5), "第一问");
  const a1 = callEntry("bd-a1", "bd-u1", T(1), [{ type: "text", text: "第一答" }]);
  const u2 = userEntry("bd-u2", "bd-a1", T(2), "第二问");
  // 失败且无 usage：仍是一次上传（byCall 有值）
  const bad = callEntry("bd-bad", "bd-u2", T(2, 30), [{ type: "text", text: "失败输出" }], {
    usage: undefined, stopReason: "error", model: "mB", provider: "p2",
  });
  const a2 = callEntry("bd-a2", "bd-bad", T(3), [{ type: "text", text: "第二答" }]);
  const entries = [sys, u1, a1, u2, bad, a2];
  const fn = "2026-12-01T10-00-00-000Z_breakdown.jsonl";
  writeJsonl(sessDir, fn, entries);

  const { shared, ctx, dispose } = await boot();
  try {
    const key = `hanako::desktop::::${fn}`;
    const exp = computeSessionTraffic(entries).byCall;
    const rows = turnsOf(shared, key);
    assert.equal(rows.length, 2);

    const idsByTurn = [["bd-a1"], ["bd-bad", "bd-a2"]];
    for (let i = 0; i < 2; i += 1) {
      const row = rows[i];
      let upText = 0, upSystem = 0, upTools = 0, upConversation = 0, upImage = 0, requests = 0;
      for (const id of idsByTurn[i]) {
        const raw = exp.get(id);
        assert.ok(raw, "调用应进 byCall: " + id);
        upText += raw.upText; upSystem += raw.upSystem; upTools += raw.upTools;
        upConversation += raw.upConversation; upImage += raw.upImage;
        if (raw.upText + raw.upImage > 0) requests += 1;
      }
      assert.equal(row.up_text, upText);
      assert.equal(row.up_system, upSystem);
      assert.equal(row.up_tools, upTools);
      assert.equal(row.up_conversation, upConversation);
      assert.equal(row.up_requests, requests, "turn 级 upRequests 按有上传的调用计数");
      assert.equal(row.up_system + row.up_tools + row.up_conversation, row.up_text, "拆账之和恒等于 upText");
      assert.equal(row.up_image, upImage);
    }
    assert.equal(rows[0].up_requests, 1);
    assert.equal(rows[1].up_requests, 2, "失败调用也算一次请求");

    // calls 行带拆账三项
    const calls = callsOf(shared, key);
    assert.equal(calls.length, 3);
    for (const c of calls) {
      const raw = exp.get(c.entry_id);
      assert.equal(c.up_system, raw.upSystem);
      assert.equal(c.up_tools, raw.upTools);
      assert.equal(c.up_conversation, raw.upConversation);
      assert.equal(c.up_text, raw.upText);
    }

    // traffic_daily 行带拆账四项
    const td = shared.usageStore.open().prepare(
      "SELECT * FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ?"
    ).get(DAY, "hanako", "desktop", "mA", "p1");
    assert.ok(td, "当天汇总行");
    let eUpText = 0, eUpSystem = 0, eUpTools = 0, eUpConversation = 0, eUpImage = 0, eReq = 0;
    for (const raw of exp.values()) {
      eUpText += raw.upText; eUpSystem += raw.upSystem; eUpTools += raw.upTools;
      eUpConversation += raw.upConversation; eUpImage += raw.upImage;
      if (raw.upText + raw.upImage > 0) eReq += 1;
    }
    assert.equal(td.up_text, eUpText);
    assert.equal(td.up_image, eUpImage);
    assert.equal(td.up_system, eUpSystem);
    assert.equal(td.up_tools, eUpTools);
    assert.equal(td.up_conversation, eUpConversation);
    assert.equal(td.up_requests, eReq);

    // 看板顶层 trafficBreakdown：与同一份数据一致
    const d = await ctx._buildDashboardData({ range: "all" }, OPTS);
    const tb = d.trafficBreakdown;
    const upBytes = eUpText + eUpImage;
    assert.equal(tb.upText, eUpText);
    assert.equal(tb.upImage, eUpImage);
    assert.equal(tb.upBytes, upBytes);
    assert.equal(tb.requests, eReq);
    assert.equal(tb.perRequest, upBytes / eReq);
    assert.deepEqual(tb.parts, {
      conversation: eUpConversation, tools: eUpTools, system: eUpSystem,
      images: eUpImage, unmeasured: 0,
    });
    assert.deepEqual(tb.byAgent, [
      { id: "hanako", name: "Hanako", upBytes, requests: eReq, perRequest: upBytes / eReq },
    ]);
    assert.deepEqual(tb.byModel, [
      { id: "mA", name: "mA", upBytes, requests: eReq, perRequest: upBytes / eReq },
    ]);
    // summary.traffic 顶层字段不变
    assert.deepEqual(Object.keys(d.summary.traffic).sort(), [
      "downMedia", "downText", "download", "today", "total", "upImage", "upText", "upload",
    ]);

    // 筛选不会把拆账算错：按 agent 筛不到 other 时仍一致
    const filtered = await ctx._buildDashboardData({ range: "all", agent: "other" }, OPTS);
    assert.deepEqual(filtered.trafficBreakdown.parts, { conversation: 0, tools: 0, system: 0, images: 0, unmeasured: 0 });
    assert.equal(filtered.trafficBreakdown.requests, 0);
    assert.equal(filtered.trafficBreakdown.perRequest, 0);
    assert.deepEqual(filtered.trafficBreakdown.byAgent, []);
    assert.deepEqual(filtered.trafficBreakdown.byModel, []);
  } finally { dispose(); }
});
