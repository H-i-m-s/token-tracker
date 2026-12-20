// 看板顶层 trafficBreakdown：范围/筛选、分组、未测量、perRequest、零值结构，且不改 summary.traffic 形状。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openUsageStore } from "../runtime/engine/services/usage-store.js";
import { buildUsageReport, emptyTrafficBreakdown } from "../runtime/engine/services/usage-report.js";
import { shapeDashboard } from "../lib/snapshot-service.mjs";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const DatabaseSync = loadSqliteDriver();
const SKIP = { skip: !DatabaseSync };
const log = { info() {}, warn() {}, error() {} };

function seedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-breakdown-"));
  const store = openUsageStore({ DatabaseSync, file: path.join(dir, "usage.sqlite"), log });
  const file = (name) => ({
    agent: "hanako", type: "desktop", filePath: `/x/${name}`, fileName: name, mtime: 1, size: 1,
  });
  const turn = (seq, at, day, agent, type, provider, model, t) => ({
    seq, at, day, agent, type, provider, model, total: 10, input: 8, output: 2, calls: 1, failedCalls: 0,
    upText: 0, upImage: 0, downText: 0, downMedia: 0, ...t,
  });
  store.replaceSession({
    key: "hanako::desktop::::a.jsonl",
    file: { ...file("a.jsonl"), agent: "hanako", type: "desktop" },
    turns: [
      turn(1, "2026-12-01T10:00:00.000Z", "2026-12-01", "hanako", "desktop", "provA", "mA", {
        upText: 1000, upImage: 100, downText: 200,
        upSystem: 400, upTools: 300, upConversation: 250, upRequests: 5,
      }),
      // 旧数据：只有总量，没有拆账与请求次数 → 记未测量
      turn(2, "2026-12-01T11:00:00.000Z", "2026-12-01", "hanako", "desktop", "provA", "mB", {
        upText: 500, upImage: 0, downText: 50,
      }),
    ],
    calls: [],
  });
  store.replaceSession({
    key: "other::sub::::b.jsonl",
    file: { ...file("b.jsonl"), agent: "other", type: "sub" },
    turns: [
      turn(1, "2026-12-02T10:00:00.000Z", "2026-12-02", "other", "sub", "provB", "mC", {
        upText: 200, upImage: 20, downText: 30,
        upSystem: 50, upTools: 50, upConversation: 100, upRequests: 2,
      }),
    ],
    calls: [],
  });
  return { store };
}

function report(store, extra = {}) {
  return buildUsageReport({
    store, dataDir: "", agentNames: { hanako: "小花" }, range: "all", filters: {}, fxRate: 1, priceTable: {},
    ...extra,
  });
}

const ZERO = {
  upBytes: 0, upText: 0, upImage: 0, requests: 0, perRequest: 0,
  parts: { conversation: 0, tools: 0, system: 0, images: 0, unmeasured: 0 },
  byAgent: [], byModel: [],
};

test("trafficBreakdown：全量拆账、未测量、分组与 perRequest；summary.traffic 形状不变", SKIP, () => {
  const { store } = seedStore();
  try {
    const rep = report(store);
    const tb = rep.trafficBreakdown;
    assert.equal(tb.upText, 1700);
    assert.equal(tb.upImage, 120);
    assert.equal(tb.upBytes, 1820);
    assert.equal(tb.requests, 7);
    assert.equal(tb.perRequest, 1820 / 7);
    assert.deepEqual(tb.parts, {
      conversation: 350, tools: 350, system: 450, images: 120,
      unmeasured: 550, // 1700 - (350 + 350 + 450)
    });

    // byAgent 按 upBytes 降序；name 取 agentNames[id] || id；只统计 upBytes > 0 的分组
    assert.deepEqual(tb.byAgent, [
      { id: "hanako", name: "小花", upBytes: 1600, requests: 5, perRequest: 1600 / 5 },
      { id: "other", name: "other", upBytes: 220, requests: 2, perRequest: 220 / 2 },
    ]);
    // byModel：id/name 都是模型名；旧数据（requests=0）perRequest 给 0
    assert.deepEqual(tb.byModel, [
      { id: "mA", name: "mA", upBytes: 1100, requests: 5, perRequest: 1100 / 5 },
      { id: "mB", name: "mB", upBytes: 500, requests: 0, perRequest: 0 },
      { id: "mC", name: "mC", upBytes: 220, requests: 2, perRequest: 220 / 2 },
    ]);

    // summary.traffic 与 daily.traffic 仍保持原有字段（不多出拆账字段）
    assert.deepEqual(Object.keys(rep.summary.traffic).sort(), [
      "downMedia", "downText", "download", "today", "total", "upImage", "upText", "upload",
    ]);
    for (const d of rep.daily) {
      assert.deepEqual(Object.keys(d.traffic).sort(), [
        "downMedia", "downText", "download", "total", "upImage", "upText", "upload",
      ]);
    }
    assert.equal(rep.summary.traffic.total, 1820 + 280);
  } finally {
    store.close();
  }
});

test("trafficBreakdown：时间范围与 agent/model/provider/type 筛选全部生效", SKIP, () => {
  const { store } = seedStore();
  try {
    // 时间范围：只取 2026-12-01
    const day1 = report(store, { filters: { from: "2026-12-01", to: "2026-12-01" } }).trafficBreakdown;
    assert.equal(day1.upBytes, 1600);
    assert.equal(day1.requests, 5);
    assert.equal(day1.perRequest, 320);
    assert.equal(day1.parts.unmeasured, 550);
    assert.deepEqual(day1.byAgent.map((a) => [a.id, a.upBytes, a.requests]), [["hanako", 1600, 5]]);
    assert.deepEqual(day1.byModel.map((m) => [m.id, m.upBytes, m.requests]), [["mA", 1100, 5], ["mB", 500, 0]]);

    // agent
    const byAgent = report(store, { filters: { agent: "other" } }).trafficBreakdown;
    assert.equal(byAgent.upBytes, 220);
    assert.equal(byAgent.requests, 2);
    assert.equal(byAgent.perRequest, 110);
    assert.deepEqual(byAgent.byAgent.map((a) => a.id), ["other"]);

    // model（旧数据 requests=0 → perRequest 0）
    const byModel = report(store, { filters: { model: "mB" } }).trafficBreakdown;
    assert.equal(byModel.upBytes, 500);
    assert.equal(byModel.requests, 0);
    assert.equal(byModel.perRequest, 0);
    assert.equal(byModel.parts.unmeasured, 500);
    assert.deepEqual(byModel.byModel, [{ id: "mB", name: "mB", upBytes: 500, requests: 0, perRequest: 0 }]);

    // provider
    const byProvider = report(store, { filters: { provider: "provB" } }).trafficBreakdown;
    assert.equal(byProvider.upBytes, 220);
    assert.equal(byProvider.requests, 2);

    // type（bucket）
    const byType = report(store, { filters: { type: "sub" } }).trafficBreakdown;
    assert.equal(byType.upBytes, 220);
    assert.equal(byType.requests, 2);
    const desktop = report(store, { filters: { type: "desktop" } }).trafficBreakdown;
    assert.equal(desktop.upBytes, 1600);
    assert.equal(desktop.requests, 5);

    // 组合筛选
    const combo = report(store, { filters: { agent: "hanako", model: "mA", provider: "provA", type: "desktop" } }).trafficBreakdown;
    assert.equal(combo.upBytes, 1100);
    assert.equal(combo.requests, 5);
    assert.equal(combo.parts.unmeasured, 50);
  } finally {
    store.close();
  }
});

test("trafficBreakdown：没有流量时返回结构稳定的零值对象；shapeDashboard 原样过桥", SKIP, () => {
  const { store } = seedStore();
  try {
    const rep = report(store, { filters: { from: "2030-01-01", to: "2030-01-02" } });
    assert.deepEqual(rep.trafficBreakdown, ZERO);
    assert.deepEqual(rep.trafficBreakdown, emptyTrafficBreakdown());
    assert.deepEqual(rep.summary.traffic, {
      upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0, total: 0, today: {
        upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0, total: 0,
      },
    });

    // 过桥层保留顶层 trafficBreakdown
    const shaped = shapeDashboard({ ...rep, summary: { ...rep.summary } });
    assert.deepEqual(shaped.trafficBreakdown, ZERO);
    const shapedNonZero = shapeDashboard(report(store));
    assert.equal(shapedNonZero.trafficBreakdown.upBytes, 1820);
  } finally {
    store.close();
  }
});
