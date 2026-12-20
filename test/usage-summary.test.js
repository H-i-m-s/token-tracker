// usage_facts / traffic_daily / summary_pending 预聚合层：迁移回填、看板口径一致性、增量维护。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { migrateLegacyStore } from "../runtime/engine/services/usage-migrate.js";
import { SCHEMA_VERSION } from "../runtime/engine/services/usage-schema.js";
import { rebuildSummaryAll, rebuildSummaryDays } from "../runtime/engine/services/usage-summary.js";
import {
  buildUsageReport, normalizeReportFilters, resolveDateRange,
} from "../runtime/engine/services/usage-report.js";
import { calcCost } from "../runtime/engine/services/price-table.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

function tempDir(prefix = "tt-summary-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  const dir = tempDir();
  const file = path.join(dir, "usage.sqlite");
  return { dir, file, store: openUsageStore({ DatabaseSync, file, log }) };
}

function allRows(file, sql, ...params) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params).map((r) => ({ ...r }));
  } finally {
    try { db.close(); } catch {}
  }
}

function scalar(file, sql, ...params) {
  return Object.values(allRows(file, sql, ...params)[0] || {})[0];
}

const PRICE_TABLE = {
  "provA/mA": { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
  "provB/mB": { input: 3, output: 4, cacheRead: 0.5, cacheWrite: 0.25 },
  "provA/mC": { input: 2, output: 3, cacheRead: 0.5, cacheWrite: 0.25 },
};

// 固定语料：A 会话有 calls（含 failed / has_usage=0 / 无 hour 的合格调用），B 是无 calls 的 legacy，
// C 是另一个 agent 的 legacy；账本覆盖 memory / utility / session 与 null hour。
function seedFixture() {
  const { dir, file, store } = newStore();
  store.replaceSession({
    key: "hanako::desktop::::a.jsonl",
    file: { agent: "hanako", type: "desktop", filePath: "/x/a.jsonl", fileName: "a.jsonl", mtime: 1, size: 1 },
    turns: [
      { seq: 1, at: "2024-03-05T09:05:00", day: "2024-03-05", agent: "hanako", type: "desktop", provider: "provA", model: "mA",
        total: 9999, input: 9000, output: 999, cacheRead: 1, cacheWrite: 1, calls: 99,
        upText: 50, upImage: 5, downText: 30, downMedia: 2 },
    ],
    calls: [
      { turnNo: 1, callNo: 1, entryId: "a1", at: "2024-03-05T09:05:00", day: "2024-03-05", hour: 9, agent: "hanako", type: "desktop",
        provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 1000, output: 200, cacheRead: 600, cacheWrite: 50, total: 1250 },
      { turnNo: 1, callNo: 2, entryId: "a2", at: "2024-03-05T23:30:00", day: "2024-03-05", hour: 23, agent: "hanako", type: "desktop",
        provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 100, output: 50, cacheRead: 20, cacheWrite: 5, total: 150 },
      { turnNo: 1, callNo: 3, entryId: "a3", at: "2024-03-05T09:30:00", day: "2024-03-05", hour: 9, agent: "hanako", type: "desktop",
        provider: "provA", model: "mA", failed: 1, hasUsage: 1, input: 500, output: 0, total: 500 },
      { turnNo: 1, callNo: 4, entryId: "a4", at: "2024-03-05T09:40:00", day: "2024-03-05", hour: 9, agent: "hanako", type: "desktop",
        provider: "provA", model: "mA", failed: 0, hasUsage: 0, input: 0, output: 0, total: 0 },
      { turnNo: 2, callNo: 5, entryId: "a5", at: "", day: "2024-03-06", hour: null, agent: "hanako", type: "desktop",
        provider: "provA", model: "mA", failed: 0, hasUsage: 1, input: 50, output: 10, cacheRead: 0, cacheWrite: 0, total: 60 },
    ],
  });
  store.replaceSession({
    key: "hanako::sub::::b.jsonl",
    file: { agent: "hanako", type: "sub", filePath: "/x/b.jsonl", fileName: "b.jsonl", mtime: 2, size: 2 },
    turns: [
      { seq: 1, at: "2024-03-05T10:15:00", day: "2024-03-05", agent: "hanako", type: "sub", provider: "provB", model: "mB",
        total: 2000, input: 1500, output: 500, cacheRead: 1200, cacheWrite: 0, calls: 3,
        upText: 200, upImage: 10, downText: 100, downMedia: 5 },
      { seq: 2, at: "invalid", day: "2024-03-06", agent: "hanako", type: "sub", provider: "provB", model: "mB",
        total: 20, input: null, output: 10, cacheRead: 200, cacheWrite: 0, calls: 1 },
    ],
    calls: [],
  });
  store.replaceSession({
    key: "paper-writer::desktop::::c.jsonl",
    file: { agent: "paper-writer", type: "desktop", filePath: "/x/c.jsonl", fileName: "c.jsonl", mtime: 3, size: 3 },
    turns: [
      { seq: 1, at: "2024-03-06T11:00:00", day: "2024-03-06", agent: "paper-writer", type: "desktop", provider: "provA", model: "mC",
        total: 400, input: 300, output: 100, cacheRead: 200, cacheWrite: 0, calls: 1 },
    ],
    calls: [],
  });
  store.insertLedgerEntries([
    { rid: "L1", at: "2024-03-05T10:05:00", day: "2024-03-05", hour: 10, agent: "hanako", model: "mA", provider: "provA",
      kind: "memory", input: 100, output: 40, cacheRead: 40, cacheWrite: 0, total: 140 },
    { rid: "L2", at: "", day: "2024-03-05", hour: null, agent: "hanako", model: "mA", provider: "provA",
      kind: "utility", input: 60, output: 10, cacheRead: 0, cacheWrite: 0, total: 70 },
    { rid: "L3", at: "2024-03-05T12:00:00", day: "2024-03-05", hour: 12, agent: "hanako", model: "mA", provider: "provA",
      kind: "session", input: 0, output: 0, total: 99999 },
    { rid: "L4", at: "2024-03-06T08:00:00", day: "2024-03-06", hour: 8, agent: "paper-writer", model: "mC", provider: "provA",
      kind: "memory", input: 50, output: 10, cacheRead: 0, cacheWrite: 0, total: 60 },
    { rid: "L5", at: "2024-03-05T11:00:00", day: "2024-03-05", hour: 11, agent: "hanako", model: "mB", provider: "provB",
      kind: "memory", input: 30, output: 20, cacheRead: 0, cacheWrite: 0, total: 50 },
  ]);
  return { dir, file, store };
}

// 独立按原始明细重新汇总（不复用 usage-summary.js），作为预聚合口径的对照。
function rawOracle(store, { filters = {}, priceTable = PRICE_TABLE } = {}) {
  const db = store.open();
  const calls = db.prepare("SELECT * FROM calls").all().map((r) => ({ ...r }));
  const turns = db.prepare("SELECT * FROM turns").all().map((r) => ({ ...r }));
  const ledger = db.prepare("SELECT * FROM ledger_entries").all().map((r) => ({ ...r }));
  const hasCalls = new Set(calls.map((r) => r.session_key));
  const F = normalizeReportFilters(filters);
  const { from: dayFrom, to: dayTo } = resolveDateRange("all", F);
  const BUCKETS = new Set(["desktop", "bridge", "background", "sub", "ledger"]);
  const bucketOf = (t) => (BUCKETS.has(t) ? t : "channel");
  const has = (list, value) => !list.length || list.includes(String(value ?? ""));
  const dayOk = (d) => (!dayFrom || d >= dayFrom) && (!dayTo || d <= dayTo);
  const localHourOf = (at) => {
    const d = at ? new Date(at) : null;
    return d && !Number.isNaN(d.getTime()) ? d.getHours() : null;
  };
  const localDayOf = (at) => {
    const d = at ? new Date(at) : null;
    if (!d || Number.isNaN(d.getTime())) return "unknown";
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  };
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const shapeTraffic = (t) => {
    const upText = t?.upText || 0, upImage = t?.upImage || 0, downText = t?.downText || 0, downMedia = t?.downMedia || 0;
    return { upText, upImage, downText, downMedia, upload: upText + upImage, download: downText + downMedia, total: upText + upImage + downText + downMedia };
  };

  function factsFor(f, { withModel = true, ignoreDates = false } = {}) {
    const inDay = (d) => ignoreDates || dayOk(d);
    const dayFacts = new Map();
    const hourFacts = new Map();
    const add = (day, hour, agent, bucket, model, provider, total, input, output, cacheRead, cacheWrite, assistant) => {
      const tail = agent + "\0" + bucket + "\0" + model + "\0" + provider;
      const dk = day + "\0" + tail;
      let d = dayFacts.get(dk);
      if (!d) { d = { day, agent, bucket, model, provider, total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 }; dayFacts.set(dk, d); }
      d.total += total; d.input += input; d.output += output; d.cacheRead += cacheRead; d.cacheWrite += cacheWrite; d.assistantCount += assistant;
      if (hour == null || !Number.isFinite(hour)) return;
      const hh = Math.floor(hour);
      const hk = day + "\0" + hh + "\0" + tail;
      let h = hourFacts.get(hk);
      if (!h) { h = { day, hour: hh, agent, bucket, model, provider, total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 }; hourFacts.set(hk, h); }
      h.total += total; h.input += input; h.output += output; h.cacheRead += cacheRead; h.cacheWrite += cacheWrite; h.assistantCount += assistant;
    };
    const modelOk = (m) => !withModel || has(f.model, m);
    for (const c of calls) {
      if (num(c.failed) !== 0 || num(c.has_usage) !== 1) continue;
      if (!inDay(c.day) || !has(f.agent, c.agent) || !modelOk(c.model) || !has(f.provider, c.provider) || !has(f.type, bucketOf(c.type))) continue;
      add(c.day, c.hour == null ? null : num(c.hour), c.agent ?? "", bucketOf(c.type), c.model ?? "", c.provider ?? "",
        num(c.total), num(c.input), num(c.output), num(c.cache_read), num(c.cache_write), 1);
    }
    for (const t of turns) {
      if (hasCalls.has(t.session_key)) continue;
      if (!inDay(t.day) || !has(f.agent, t.agent) || !modelOk(t.model) || !has(f.provider, t.provider) || !has(f.type, bucketOf(t.type))) continue;
      add(t.day, localHourOf(t.at), t.agent ?? "", bucketOf(t.type), t.model ?? "", t.provider ?? "",
        num(t.total), Math.max(num(t.input) - num(t.cache_read), 0), num(t.output), num(t.cache_read), num(t.cache_write), num(t.calls));
    }
    if (!f.type.length || f.type.includes("ledger")) {
      for (const l of ledger) {
        if (l.kind !== "memory" && l.kind !== "utility") continue;
        if (!inDay(l.day) || !has(f.agent, l.agent) || !modelOk(l.model) || !has(f.provider, l.provider)) continue;
        const input = num(l.cache_read) > 0 && num(l.input) >= num(l.cache_read) ? num(l.input) - num(l.cache_read) : num(l.input);
        add(l.day, l.hour == null ? null : num(l.hour), l.agent ?? "", "ledger", l.model ?? "", l.provider ?? "",
          num(l.total), input, num(l.output), num(l.cache_read), num(l.cache_write), 1);
      }
    }
    return { dayFacts: [...dayFacts.values()], hourFacts: [...hourFacts.values()] };
  }

  const { dayFacts, hourFacts } = factsFor(F);
  const sums = {
    totalInput: 0, totalOutput: 0, totalTokens: 0, totalCacheRead: 0, totalAssistant: 0,
    totalDesktop: 0, totalChannel: 0, totalBridge: 0, totalBackground: 0, totalSub: 0, totalLedger: 0,
  };
  const bucketKey = { desktop: "totalDesktop", channel: "totalChannel", bridge: "totalBridge", background: "totalBackground", sub: "totalSub", ledger: "totalLedger" };
  const dailyAgg = new Map();
  const agentAgg = new Map();
  const modelAgg = new Map();
  for (const e of dayFacts) {
    sums.totalInput += e.input; sums.totalOutput += e.output; sums.totalTokens += e.total;
    sums.totalCacheRead += e.cacheRead; sums.totalAssistant += e.assistantCount;
    sums[bucketKey[e.bucket]] += e.total;
    let d = dailyAgg.get(e.day);
    if (!d) { d = { date: e.day, totalTokens: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0, cacheRead: 0, assistantCount: 0 }; dailyAgg.set(e.day, d); }
    d.totalTokens += e.total; d.cacheRead += e.cacheRead; d.assistantCount += e.assistantCount; d[e.bucket] += e.total;
    let a = agentAgg.get(e.agent);
    if (!a) { a = { id: e.agent, input: 0, output: 0, totalTokens: 0, cacheRead: 0, assistantCount: 0, desktopTotal: 0, channelTotal: 0, bridgeTotal: 0, backgroundTotal: 0, subTotal: 0, ledgerTotal: 0, models: {} }; agentAgg.set(e.agent, a); }
    a.input += e.input; a.output += e.output; a.totalTokens += e.total; a.cacheRead += e.cacheRead; a.assistantCount += e.assistantCount;
    a[e.bucket + "Total"] += e.total;
    if (e.model !== "") {
      let am = a.models[e.model];
      if (!am) { am = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }; a.models[e.model] = am; }
      am.input += e.input; am.output += e.output; am.cacheRead += e.cacheRead; am.cacheWrite += e.cacheWrite; am.totalTokens += e.total;
      let m = modelAgg.get(e.model);
      if (!m) { m = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0, totalTokens: 0 }; modelAgg.set(e.model, m); }
      m.input += e.input; m.output += e.output; m.cacheRead += e.cacheRead; m.cacheWrite += e.cacheWrite; m.assistantCount += e.assistantCount; m.totalTokens += e.total;
    }
  }
  const trByDay = new Map();
  const trTotal = { upText: 0, upImage: 0, downText: 0, downMedia: 0 };
  for (const t of turns) {
    if (!dayOk(t.day) || !has(F.agent, t.agent) || !has(F.model, t.model) || !has(F.provider, t.provider) || !has(F.type, bucketOf(t.type))) continue;
    const x = trByDay.get(t.day) || { upText: 0, upImage: 0, downText: 0, downMedia: 0 };
    x.upText += num(t.up_text); x.upImage += num(t.up_image); x.downText += num(t.down_text); x.downMedia += num(t.down_media);
    trByDay.set(t.day, x);
    trTotal.upText += num(t.up_text); trTotal.upImage += num(t.up_image); trTotal.downText += num(t.down_text); trTotal.downMedia += num(t.down_media);
  }

  const daily = [...dailyAgg.keys()].sort().map((d) => ({ ...dailyAgg.get(d), traffic: shapeTraffic(trByDay.get(d)) }));
  const agents = [...agentAgg.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const models = [...modelAgg.entries()].map(([id, d]) => ({ id, ...d }))
    .sort((a, b) => (b.input + b.output + b.cacheRead) - (a.input + a.output + a.cacheRead));

  const moFacts = factsFor(F, { withModel: false }).dayFacts;
  const moMap = new Map();
  for (const e of moFacts) if (e.model !== "") moMap.set(e.model, (moMap.get(e.model) || 0) + e.total);
  const modelOptions = [...moMap.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => ({ id }));

  const provMap = new Map();
  for (const e of factsFor(normalizeReportFilters({}), { withModel: true, ignoreDates: true }).dayFacts) {
    if (!e.provider) continue;
    const k = e.provider + "\0" + e.model;
    const p = provMap.get(k) || { provider: e.provider, model: e.model, totalTokens: 0, count: 0 };
    p.totalTokens += e.total; p.count += e.assistantCount; provMap.set(k, p);
  }
  const providers = [...provMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  const canSplit = !F.model.length && !F.provider.length;
  const dayMap = new Map();
  const agMap = new Map();
  for (const e of dayFacts) {
    if (!e.total) continue;
    let day = dayMap.get(e.day);
    if (!day) { day = { date: e.day, totalTokens: 0, models: {}, kinds: {}, agents: {}, calls: 0 }; dayMap.set(e.day, day); }
    day.totalTokens += e.total; day.calls += e.assistantCount;
    if (e.model !== "") day.models[e.model] = (day.models[e.model] || 0) + e.total;
    if (canSplit) { day.kinds[e.bucket] = (day.kinds[e.bucket] || 0) + e.total; day.agents[e.agent] = (day.agents[e.agent] || 0) + e.total; }
    let ag = agMap.get(e.agent);
    if (!ag) { ag = { id: e.agent, totalTokens: 0, days: {} }; agMap.set(e.agent, ag); }
    ag.totalTokens += e.total; ag.days[e.day] = (ag.days[e.day] || 0) + e.total;
  }
  const analyticsDaily = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const cellMap = new Map();
  for (const f2 of hourFacts) {
    const key = f2.day + "/" + f2.hour;
    let cell = cellMap.get(key);
    if (!cell) { cell = { date: f2.day, hour: f2.hour, totalTokens: 0, models: {}, kinds: {}, agents: {}, calls: 0 }; cellMap.set(key, cell); }
    cell.totalTokens += f2.total; cell.calls += f2.assistantCount;
    if (f2.model !== "") cell.models[f2.model] = (cell.models[f2.model] || 0) + f2.total;
    if (canSplit && f2.total) { cell.kinds[f2.bucket] = (cell.kinds[f2.bucket] || 0) + f2.total; cell.agents[f2.agent] = (cell.agents[f2.agent] || 0) + f2.total; }
  }
  const heatmap = [...cellMap.values()].sort((a, b) => a.date.localeCompare(b.date) || a.hour - b.hour);
  const mhMap = new Map();
  for (const cell of heatmap) {
    for (const [id, total] of Object.entries(cell.models)) {
      let m = mhMap.get(id);
      if (!m) { m = { id, totalTokens: 0, hours: Array(24).fill(0) }; mhMap.set(id, m); }
      m.hours[cell.hour] += total; m.totalTokens += total;
    }
  }

  let estimatedCost = 0;
  const costDay = new Map();
  for (const e of dayFacts) {
    if (!e.provider) continue;
    const k = e.day + "\0" + e.provider + "\0" + e.model;
    const q = costDay.get(k) || { day: e.day, provider: e.provider, model: e.model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
    q.input += e.input; q.output += e.output; q.cacheRead += e.cacheRead; q.cacheWrite += e.cacheWrite; q.assistantCount += e.assistantCount;
    costDay.set(k, q);
  }
  for (const q of costDay.values()) {
    const price = priceTable[q.provider + "/" + q.model] || priceTable[q.model];
    if (price) estimatedCost += calcCost(price, q);
  }

  const hourlyTarget = F.from && F.to && F.from === F.to ? F.from : null;
  let hourly = null;
  if (hourlyTarget) {
    const hMap = {}, hMMap = {};
    for (const f2 of hourFacts) {
      if (f2.day !== hourlyTarget) continue;
      const hh = String(f2.hour).padStart(2, "0");
      let h = hMap[hh];
      if (!h) { h = { totalTokens: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0, cacheRead: 0, assistantCount: 0 }; hMap[hh] = h; }
      h.totalTokens += f2.total; h.cacheRead += f2.cacheRead; h.assistantCount += f2.assistantCount; h[f2.bucket] += f2.total;
      let mm = hMMap[hh];
      if (!mm) { mm = {}; hMMap[hh] = mm; }
      if (f2.model !== "") {
        let me = mm[f2.model]; if (!me) { me = { totalTokens: 0, cacheRead: 0 }; mm[f2.model] = me; }
        me.totalTokens += f2.total; me.cacheRead += f2.cacheRead;
      }
    }
    hourly = Array.from({ length: 24 }, (_, h) => {
      const hh = String(h).padStart(2, "0");
      const x = hMap[hh];
      return {
        hour: hh, totalTokens: x?.totalTokens || 0, desktop: x?.desktop || 0, channel: x?.channel || 0,
        bridge: x?.bridge || 0, background: x?.background || 0, sub: x?.sub || 0, ledger: x?.ledger || 0,
        cacheRead: x?.cacheRead || 0, assistantCount: x?.assistantCount || 0, models: hMMap[hh] || {},
      };
    });
    const hTotal = hourly.reduce((s, h) => s + h.totalTokens, 0);
    if (hTotal > 0) for (const h of hourly) h.cost = +((h.totalTokens / hTotal * estimatedCost).toFixed(4));
  }

  return {
    summary: { ...sums, estimatedCost, traffic: { ...shapeTraffic(trTotal), today: shapeTraffic(undefined) } },
    daily, agents, models, modelOptions, providers,
    analytics: {
      daily: analyticsDaily, heatmap,
      agents: [...agMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      modelHours: [...mhMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      hourlyTotal: heatmap.reduce((s, r) => s + r.totalTokens, 0),
      dailyTotal: analyticsDaily.reduce((s, r) => s + r.totalTokens, 0),
    },
    hourly,
  };
}

function report(store, extra = {}) {
  return buildUsageReport({
    store, dataDir: "", agentNames: { hanako: "小花" }, range: "all", filters: {}, fxRate: 1, priceTable: PRICE_TABLE,
    ...extra,
  });
}

test("v2 → v3 升级：单事务建表回填、版本 5、失败整体回滚且不写 3", SKIP, () => {
  const { file, store } = seedFixture();
  store.close();
  // 回到 v2 结构：删掉预聚合表与 v4 账本小表，版本号改回 2（真实数据保留在明细表）
  {
    const db = new DatabaseSync(file);
    db.exec("DROP TRIGGER IF EXISTS ledger_daily_insert; DROP TRIGGER IF EXISTS ledger_daily_update_add; DROP TRIGGER IF EXISTS ledger_daily_update_remove; DROP TRIGGER IF EXISTS ledger_daily_delete;");
    db.exec("DROP TABLE ledger_daily; DROP TABLE usage_facts; DROP TABLE traffic_daily; DROP TABLE summary_pending;");
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(JSON.stringify(2));
    db.close();
  }

  const logs = [];
  const cap = { info: (...a) => logs.push(a.join(" ")), warn: (...a) => logs.push(a.join(" ")), error() {} };
  const migrated = openUsageStore({ DatabaseSync, file, log: cap });
  try {
    assert.equal(migrated.getSchemaVersion(), SCHEMA_VERSION);
    assert.equal(migrated.getSchemaVersion(), 5);
    assert.ok(logs.some((l) => l.includes("schema 升级 2 → 3")), "升级要留日志");
    assert.ok(logs.some((l) => l.includes("schema 升级 3 → 4")), "v2 库要顺序升到 v4");
    assert.ok(logs.some((l) => l.includes("schema 升级 4 → 5")), "v2 库要顺序升到 v5");
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM summary_pending"), 0, "回填后不残留 pending");

    const facts = allRows(file, "SELECT * FROM usage_facts ORDER BY day, hour, agent, bucket, model, provider");
    assert.ok(facts.length > 0, "usage_facts 应回填");
    const fA9 = facts.find((r) => r.day === "2024-03-05" && r.hour === 9 && r.agent === "hanako" && r.bucket === "desktop");
    assert.equal(fA9.total, 1250);
    assert.equal(fA9.input, 1000);
    assert.equal(fA9.output, 200);
    assert.equal(fA9.cache_read, 600);
    assert.equal(fA9.cache_write, 50);
    assert.equal(fA9.assistant, 1, "只算合格 calls，不含 failed / has_usage=0");
    const fNull = facts.find((r) => r.day === "2024-03-06" && r.hour === -1 && r.bucket === "desktop" && r.model === "mA");
    assert.equal(fNull.total, 60, "无 hour 的合格调用入 day 汇总，hour 记 -1");
    const fB = facts.filter((r) => r.bucket === "sub" && r.model === "mB");
    assert.equal(fB.reduce((s, r) => s + r.total, 0), 2020, "legacy 兜底保留");
    assert.equal(fB.find((r) => r.hour === -1).total, 20);
    const fLedger = facts.filter((r) => r.bucket === "ledger");
    assert.equal(fLedger.reduce((s, r) => s + r.total, 0), 320, "只含 memory/utility 账本");
    assert.equal(fLedger.find((r) => r.day === "2024-03-05" && r.hour === 10 && r.model === "mA").input, 60, "账本 input 扣除 cache_read");
    assert.ok(!facts.some((r) => r.total === 99999), "kind=session 账本不入事实层");

    const traffic = allRows(file, "SELECT * FROM traffic_daily ORDER BY day, agent, bucket, model, provider");
    assert.equal(traffic.reduce((s, r) => s + r.up_text, 0), 250);
    assert.equal(traffic.reduce((s, r) => s + r.down_text, 0), 130);
    assert.equal(traffic.reduce((s, r) => s + r.up_image + r.down_media, 0), 22);

    const ledgerDaily = allRows(file, "SELECT * FROM ledger_daily ORDER BY day, agent, kind, model, provider");
    assert.equal(ledgerDaily.length, 4, "memory/utility 账本按 (day,agent,kind,model,provider) 回填四组");
    assert.equal(ledgerDaily.reduce((s, r) => s + r.total, 0), 320, "只含 memory/utility 账本");
    assert.ok(!ledgerDaily.some((r) => r.kind === "session"), "kind=session 不入 ledger_daily");
  } finally {
    migrated.close();
  }

  // 失败：预置一张列结构不对的 usage_facts，让回填在写到一半时失败；事务必须把新建的两张表一起回滚。
  const failDir = tempDir();
  const failFile = path.join(failDir, "usage.sqlite");
  {
    const s = openUsageStore({ DatabaseSync, file: failFile, log });
    s.replaceSession({
      key: "k",
      file: { agent: "a", type: "desktop", filePath: "/x/k.jsonl", fileName: "k.jsonl", mtime: 1, size: 1 },
      turns: [{ seq: 1, at: "2024-03-05T09:00:00", day: "2024-03-05", agent: "a", type: "desktop", provider: "p", model: "m", total: 10, input: 10, output: 0, calls: 1 }],
      calls: [],
    });
    s.close();
    const db = new DatabaseSync(failFile);
    db.exec("DROP TRIGGER IF EXISTS ledger_daily_insert; DROP TRIGGER IF EXISTS ledger_daily_update_add; DROP TRIGGER IF EXISTS ledger_daily_update_remove; DROP TRIGGER IF EXISTS ledger_daily_delete;");
    db.exec("DROP TABLE ledger_daily; DROP TABLE usage_facts; DROP TABLE traffic_daily; DROP TABLE summary_pending;");
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(JSON.stringify(2));
    db.exec("CREATE TABLE usage_facts (day TEXT)"); // 占住名字但缺列，回填插入必失败
    db.close();
  }
  assert.throws(() => openUsageStore({ DatabaseSync, file: failFile, log }), /usage_facts|column/i);
  {
    const db = new DatabaseSync(failFile, { readOnly: true });
    try {
      const version = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value);
      assert.equal(version, 2, "失败不写版本 3");
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
      assert.ok(names.includes("usage_facts"), "预置的占位表仍在（回滚保留升级前状态）");
      assert.ok(!names.includes("traffic_daily"), "本次新建的 traffic_daily 必须回滚掉");
      assert.ok(!names.includes("summary_pending"), "本次新建的 summary_pending 必须回滚掉");
    } finally { db.close(); }
  }
  {
    const db = new DatabaseSync(failFile);
    db.exec("DROP TABLE usage_facts");
    db.close();
  }
  const fixed = openUsageStore({ DatabaseSync, file: failFile, log });
  try {
    assert.equal(fixed.getSchemaVersion(), 5);
    assert.equal(scalar(failFile, "SELECT COUNT(*) AS n FROM usage_facts"), 1, "清障后重试回填成功");
    assert.equal(scalar(failFile, "SELECT total FROM usage_facts"), 10);
  } finally { fixed.close(); }
});

test("buildUsageReport：汇总表与原始明细口径一致（筛选 × 事实/流量/模型/供应商/成本）", SKIP, () => {
  const { store, file } = seedFixture();
  try {
    const cases = [
      {},
      { from: "2024-03-05", to: "2024-03-05" },
      { from: "2024-03-06", to: "2024-03-06" },
      { from: "2024-03-05", to: "2024-03-06" },
      { agent: ["hanako"] },
      { model: ["mA"] },
      { provider: ["provA"] },
      { type: ["desktop"] },
      { type: "desktop,ledger" },
    ];
    for (const filters of cases) {
      const got = report(store, { filters });
      const exp = rawOracle(store, { filters });
      const tag = JSON.stringify(filters);
      const { cacheHitRate: _a, excludedTokens: _b, excludedLedgerTokens: _c, fxRate: _d, traffic: _e, ...gotFacts } = got.summary;
      const { traffic: _f, ...expFacts } = exp.summary;
      assert.deepEqual(gotFacts, expFacts, "summary 合计 " + tag);
      assert.equal(got.summary.estimatedCost.toFixed(12), exp.summary.estimatedCost.toFixed(12), "estimatedCost " + tag);
      assert.deepEqual(got.summary.traffic, exp.summary.traffic, "summary.traffic " + tag);
      assert.deepEqual(got.daily, exp.daily, "daily " + tag);
      assert.deepEqual(got.agents, exp.agents, "agents " + tag);
      assert.deepEqual(got.models, exp.models, "models " + tag);
      assert.deepEqual(got.modelOptions, exp.modelOptions, "modelOptions " + tag);
      assert.deepEqual(got.providers, exp.providers, "providers " + tag);
      assert.deepEqual(got.analytics.daily, exp.analytics.daily, "analytics.daily " + tag);
      assert.deepEqual(got.analytics.heatmap, exp.analytics.heatmap, "analytics.heatmap " + tag);
      assert.deepEqual(got.analytics.agents, exp.analytics.agents, "analytics.agents " + tag);
      assert.deepEqual(got.analytics.modelHours, exp.analytics.modelHours, "analytics.modelHours " + tag);
      assert.equal(got.analytics.hourlyTotal, exp.analytics.hourlyTotal, "analytics.hourlyTotal " + tag);
      assert.equal(got.analytics.dailyTotal, exp.analytics.dailyTotal, "analytics.dailyTotal " + tag);
      assert.deepEqual(got.hourly, exp.hourly, "hourly " + tag);
    }

    // 预聚合表实际行数应远小于明细行数，且无 hour 的桶用 -1 保存。
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM calls"), 5);
    assert.ok(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts") <= 12);
    assert.ok(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts WHERE hour = -1") >= 2);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM traffic_daily"), 2, "全零流量组不落行");
  } finally {
    store.close();
  }
});

test("汇总维护：pending 标记、flush、替换/删除会话、账本增量、幂等重建与全量清理", SKIP, () => {
  const { store, file } = newStore();
  try {
    const baseFile = { agent: "hanako", type: "desktop", filePath: "/x/s.jsonl", fileName: "s.jsonl", mtime: 1, size: 1 };
    const session = (key, callTotal, extra = {}) => ({
      key, file: { agent: "hanako", type: "desktop", filePath: "/x/" + key + ".jsonl", fileName: key + ".jsonl", mtime: 1, size: 1 },
      turns: [{ seq: 1, at: "2024-03-05T09:00:00", day: "2024-03-05", agent: "hanako", type: "desktop", provider: "p", model: "m",
        total: callTotal, input: callTotal, output: 0, calls: 1, upText: 10, downText: 5 }],
      calls: [{ turnNo: 1, callNo: 1, entryId: key + "-c1", at: "2024-03-05T09:05:00", day: "2024-03-05", hour: 9, agent: "hanako", type: "desktop",
        provider: "p", model: "m", failed: 0, hasUsage: 1, input: callTotal, output: 0, total: callTotal }],
      ...extra,
    });

    // replaceSession：默认只标 pending，不自动重建；flush 前汇总表还是旧的
    store.replaceSession(session("s1", 100));
    assert.equal(store.hasPendingSummary(), true, "replaceSession 要标 pending");
    assert.deepEqual(allRows(file, "SELECT day FROM summary_pending ORDER BY day").map((r) => r.day), ["2024-03-05"]);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts"), 0, "未 flush 前不写汇总");
    const f1 = store.flushPendingSummary();
    assert.equal(f1.days, 1);
    assert.equal(store.hasPendingSummary(), false);
    assert.equal(scalar(file, "SELECT total FROM usage_facts WHERE day = '2024-03-05' AND hour = 9"), 100);
    assert.equal(scalar(file, "SELECT down_text FROM traffic_daily WHERE day = '2024-03-05'"), 5);

    // 重扫同一 key：替换成新 day / 新数值，旧 day 与新 day 都标 pending；flush 后旧行消失
    store.replaceSession({
      ...session("s1", 250),
      file: { ...baseFile, fileName: "s.jsonl", filePath: "/x/s.jsonl" },
      turns: [{ seq: 1, at: "2024-03-06T10:00:00", day: "2024-03-06", agent: "hanako", type: "desktop", provider: "p", model: "m2",
        total: 250, input: 250, output: 0, calls: 1, upText: 20, downText: 7 }],
      calls: [{ turnNo: 1, callNo: 1, entryId: "s1-c2", at: "2024-03-06T10:05:00", day: "2024-03-06", hour: 10, agent: "hanako", type: "desktop",
        provider: "p", model: "m2", failed: 0, hasUsage: 1, input: 250, output: 0, total: 250 }],
    });
    assert.deepEqual(allRows(file, "SELECT day FROM summary_pending ORDER BY day").map((r) => r.day), ["2024-03-05", "2024-03-06"]);
    store.flushPendingSummary();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts WHERE day = '2024-03-05'"), 0, "旧日期的汇总已清掉");
    assert.equal(scalar(file, "SELECT total FROM usage_facts WHERE day = '2024-03-06' AND hour = 10 AND model = 'm2'"), 250);
    assert.equal(scalar(file, "SELECT down_text FROM traffic_daily WHERE day = '2024-03-06'"), 7);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM traffic_daily WHERE day = '2024-03-05'"), 0);

    // 再加一个会话 + 账本；账本重复 rid 不标 pending，新 rid 标 pending
    store.replaceSession(session("s2", 50));
    store.flushPendingSummary();
    assert.equal(store.insertLedgerEntries([{ rid: "L1", at: "2024-03-05T12:00:00", day: "2024-03-05", hour: 12, agent: "hanako",
      model: "m", provider: "p", kind: "memory", input: 40, output: 10, cacheRead: 15, total: 50 }]), 1);
    assert.equal(store.hasPendingSummary(), true);
    assert.deepEqual(allRows(file, "SELECT day FROM summary_pending").map((r) => r.day), ["2024-03-05"]);
    assert.equal(scalar(file, "SELECT COALESCE(SUM(total), 0) AS n FROM usage_facts WHERE day = '2024-03-05' AND hour = 12 AND bucket = 'ledger'"), 0, "flush 前仍是旧汇总");
    assert.equal(store.insertLedgerEntries([{ rid: "L1", at: "2024-03-05T12:00:00", day: "2024-03-05", hour: 12, agent: "hanako",
      model: "m", provider: "p", kind: "memory", input: 40, output: 10, cacheRead: 15, total: 50 }]), 0);
    store.flushPendingSummary();
    const lg = allRows(file, "SELECT * FROM usage_facts WHERE day = '2024-03-05' AND bucket = 'ledger'")[0];
    assert.equal(lg.total, 50);
    assert.equal(lg.input, 25, "账本 input 扣除 cache_read");
    assert.equal(store.hasPendingSummary(), false);

    // deleteSession：旧行涉及的 day 标 pending；flush 后该会话的汇总行与流量一起消失
    store.deleteSession("s2");
    assert.equal(store.hasPendingSummary(), true);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts WHERE total = 50 AND bucket = 'desktop'"), 1, "flush 前旧汇总仍在");
    store.flushPendingSummary();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts WHERE total = 50 AND bucket = 'desktop'"), 0);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts WHERE bucket = 'ledger'"), 1, "账本保留");

    // 幂等：连续 rebuildSummaryAll / rebuildSummaryDays 结果一致；clearSummary 清空后能完整恢复
    const snapFacts = allRows(file, "SELECT * FROM usage_facts ORDER BY day, hour, agent, bucket, model, provider");
    const snapTraffic = allRows(file, "SELECT * FROM traffic_daily ORDER BY day, agent, bucket, model, provider");
    rebuildSummaryAll(store);
    rebuildSummaryAll(store);
    assert.deepEqual(allRows(file, "SELECT * FROM usage_facts ORDER BY day, hour, agent, bucket, model, provider"), snapFacts);
    assert.deepEqual(allRows(file, "SELECT * FROM traffic_daily ORDER BY day, agent, bucket, model, provider"), snapTraffic);
    rebuildSummaryDays(store, ["2024-03-05"]);
    assert.deepEqual(allRows(file, "SELECT * FROM usage_facts ORDER BY day, hour, agent, bucket, model, provider"), snapFacts);
    assert.deepEqual(allRows(file, "SELECT * FROM traffic_daily ORDER BY day, agent, bucket, model, provider"), snapTraffic);

    store.clearSummary();
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts"), 0);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM traffic_daily"), 0);
    rebuildSummaryAll(store);
    assert.deepEqual(allRows(file, "SELECT * FROM usage_facts ORDER BY day, hour, agent, bucket, model, provider"), snapFacts);
    assert.deepEqual(allRows(file, "SELECT * FROM traffic_daily ORDER BY day, agent, bucket, model, provider"), snapTraffic);

    // flush 失败：事务回滚，pending 保留，修好后能重试成功
    store.replaceSession({
      ...session("s1", 300),
      turns: [{ seq: 1, at: "2024-03-06T10:00:00", day: "2024-03-06", agent: "hanako", type: "desktop", provider: "p", model: "m2",
        total: 300, input: 300, output: 0, calls: 1, upText: 20, downText: 7 }],
      calls: [{ turnNo: 1, callNo: 1, entryId: "s1-c3", at: "2024-03-06T10:05:00", day: "2024-03-06", hour: 10, agent: "hanako", type: "desktop",
        provider: "p", model: "m2", failed: 0, hasUsage: 1, input: 300, output: 0, total: 300 }],
    });
    const db = store.open();
    db.exec("CREATE TRIGGER fail_summary BEFORE INSERT ON usage_facts BEGIN SELECT RAISE(ABORT, 'boom'); END");
    assert.throws(() => store.flushPendingSummary(), /boom/);
    assert.equal(store.hasPendingSummary(), true, "失败后 pending 必须还在");
    assert.equal(scalar(file, "SELECT total FROM usage_facts WHERE day = '2024-03-06' AND bucket = 'desktop'"), 250, "失败的 flush 不改汇总表");
    db.exec("DROP TRIGGER fail_summary");
    store.flushPendingSummary();
    assert.equal(store.hasPendingSummary(), false);
    assert.equal(scalar(file, "SELECT total FROM usage_facts WHERE day = '2024-03-06' AND bucket = 'desktop'"), 300);
    assert.equal(scalar(file, "SELECT COUNT(*) AS n FROM usage_facts WHERE bucket = 'ledger'"), 1);
  } finally {
    store.close();
  }
});

test("迁移路径也填充汇总：migrateLegacyStore 归档账本", SKIP, async () => {
  // 1) 迁移：只有归档账本，也应回填 usage_facts / traffic_daily
  const dir = tempDir();
  const archive = path.join(dir, "usage-archive.jsonl");
  const target = path.join(dir, "usage.sqlite");
  fs.writeFileSync(archive, [
    JSON.stringify({ rid: "m1", v: { t: "2024-03-05T09:00:00", d: 100, a: "hanako", m: "mA", p: "provA", i: 50, o: 20, c: 10, cw: 0, tot: 80, k: "memory" } }),
    JSON.stringify({ rid: "m2", v: { t: "", e: "2024-03-06T10:00:00", d: 100, a: "hanako", m: "mA", p: "provA", i: 0, o: 5, c: 0, cw: 0, tot: 5, k: "utility" } }),
    JSON.stringify({ rid: "m3", v: { t: "2024-03-06T11:00:00", d: 100, a: "hanako", m: "mA", p: "provA", i: 0, o: 0, tot: 99999, k: "session" } }),
  ].join("\n") + "\n");
  const res = await migrateLegacyStore({ legacyCacheFile: path.join(dir, "no-cache.sqlite"), legacyArchiveFile: archive, targetFile: target, log });
  assert.equal(res.migrated, true);
  const s = openUsageStore({ DatabaseSync, file: target, log });
  try {
    assert.equal(s.getSchemaVersion(), 5);
    assert.equal(s.hasPendingSummary(), false);
    const facts = allRows(target, "SELECT * FROM usage_facts ORDER BY day, hour");
    assert.equal(facts.length, 2, "迁移后汇总已回填");
    assert.equal(facts[0].bucket, "ledger");
    assert.equal(facts[0].input, 40, "cache_read 从 input 扣除");
    assert.equal(facts[1].day, "2024-03-06");
    assert.equal(facts[1].hour, 10, "at 为空时用 endedAt 取 hour");
    assert.equal(scalar(target, "SELECT COUNT(*) AS n FROM traffic_daily"), 0, "只有账本没有流量");
    const ledgerDaily = allRows(target, "SELECT * FROM ledger_daily ORDER BY day, kind");
    assert.deepEqual(ledgerDaily.map((r) => [r.day, r.kind, r.total]), [
      ["2024-03-05", "memory", 80],
      ["2024-03-06", "utility", 5],
    ], "迁移账本同步回填 ledger_daily；kind=session 不入表");
    const rep = report(s, { priceTable: {} });
    assert.equal(rep.summary.totalTokens, 85);
    assert.equal(rep.summary.totalLedger, 85);
  } finally { s.close(); }
});
