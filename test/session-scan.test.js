import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanSessionStream } from "../runtime/engine/services/session-scan.js";
import { computeSessionTraffic, createSessionTrafficAccumulator } from "../runtime/engine/services/traffic.js";
import { readTurnCalls } from "../runtime/engine/services/turn-calls.js";

const TMP = () => fs.mkdtempSync(path.join(os.tmpdir(), "tt-scan-"));

const BASE = Date.parse("2026-12-01T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();

const localDay = (ts) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime())
    ? "unknown"
    : d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
};
const localHour = (ts) => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.getHours();
};

const line = (obj) => JSON.stringify(obj);
const usage = (input, output, cacheRead = 0, cacheWrite = 0, reasoning = 0, totalTokens = input + output, cost) => ({
  input, output, cacheRead, cacheWrite, reasoning,
  ...(totalTokens === undefined ? {} : { totalTokens }),
  ...(cost === undefined ? {} : { cost }),
});

// 合成一份覆盖各分支的会话：system / model_change / 首条 user 前的 assistant /
// 多轮 user / 成功与失败调用 / cache 与 reasoning / toolResult / deferred-result 媒体 / custom note。
function buildSession() {
  const dir = TMP();
  const media = path.join(dir, "generated.png");
  fs.writeFileSync(media, Buffer.alloc(4096, 7));
  const fileName = "2026-12-01T10-00-00-000Z_synth.jsonl";
  const filePath = path.join(dir, fileName);
  const entries = [
    { type: "model_change", id: "mc1", parentId: null, timestamp: T(0), provider: "prov-mc", model: "mPre" },
    {
      type: "message", id: "sys", parentId: null, timestamp: T(0),
      message: { role: "system", content: "", sections: { preamble: "你是助手" }, toolsAdded: [{ name: "read", description: "读文件" }] },
    },
    {
      type: "message", id: "pre-a", parentId: "sys", timestamp: T(1000),
      message: { role: "assistant", model: "mPre", content: [{ type: "text", text: "预调用" }], usage: usage(10, 5, 0, 0, 0, 15) },
    },
    {
      type: "message", id: "u1", parentId: "pre-a", timestamp: T(5000),
      message: {
        role: "user",
        content: [
          { type: "text", text: "第一轮的问题" },
          { type: "text", text: "[图片]", hanaImage: { encodedBytes: 300, mimeType: "image/png", source: "user" } },
        ],
      },
    },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: T(7000),
      message: {
        role: "assistant", model: "mA", provider: "p1",
        content: [
          { type: "thinking", thinking: "先想一下" },
          { type: "text", text: "调用工具" },
          { type: "toolCall", id: "call_1", name: "read", arguments: { path: "D:/Agent/a.md" } },
        ],
        usage: usage(100, 20, 1000, 50, 10, 1120, { total: 0.0123 }),
      },
    },
    {
      type: "message", id: "tr1", parentId: "a1", timestamp: T(9000),
      message: { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [{ type: "text", text: "结果" }] },
    },
    {
      type: "message", id: "a2", parentId: "tr1", timestamp: T(12000),
      message: { role: "assistant", model: "mA", provider: "p1", content: [{ type: "text", text: "第一轮的回答" }], usage: usage(200, 30, 500, 0, 5, 730) },
    },
    {
      type: "message", id: "f1", parentId: "a2", timestamp: T(14000),
      message: {
        role: "assistant", model: "mFail", provider: "pFail", stopReason: "error",
        content: [{ type: "text", text: "失败输出" }],
        usage: usage(11, 3, 0, 0, 0, 14),
      },
    },
    {
      type: "custom", customType: "hana-deferred-result", id: "d1", parentId: "f1", timestamp: T(16000),
      data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } },
    },
    { type: "message", id: "u2", parentId: "d1", timestamp: T(60000), message: { role: "user", content: [{ type: "text", text: "第二轮的问题" }] } },
    {
      type: "message", id: "a3", parentId: "u2", timestamp: T(65000),
      message: { role: "assistant", model: "mB", provider: "p2", content: [{ type: "text", text: "第二轮的回答" }], usage: usage(300, 40, 200, 10, 20, 540) },
    },
    {
      type: "message", id: "a4", parentId: "a3", timestamp: T(69000),
      message: { role: "assistant", model: "mB", provider: "p2", content: [{ type: "text", text: "无用量回答" }] },
    },
    {
      type: "message", id: "f2", parentId: "a4", timestamp: T(71000),
      message: { role: "assistant", model: "mB", provider: "p2", errorMessage: "boom", content: [{ type: "text", text: "失败无用量" }] },
    },
    { type: "custom", customType: "note", id: "note1", parentId: "a3", timestamp: T(70000), data: { text: "备注" } },
  ];
  const rawLines = entries.map(line);
  // 插一条损坏行与一条空行：损坏行计入 skippedLines，空行跳过但不计数。
  rawLines.splice(2, 0, "{这不是 JSON", "");
  fs.writeFileSync(filePath, rawLines.join("\n") + "\n");
  return { dir, media, fileName, filePath, entries };
}

test("scanSessionStream：file / turns / calls 的关键字段与流量数值", () => {
  const { media, fileName, filePath, entries } = buildSession();
  const key = "hanako::desktop::feishu::" + fileName;
  const res = scanSessionStream({ filePath, fileName, key, agent: "hanako", type: "desktop", channel: "feishu" });
  assert.equal(res.ok, true);

  const st = fs.statSync(filePath);
  const { file, turns, calls } = res;
  assert.equal(file.key, key);
  assert.equal(file.agent, "hanako");
  assert.equal(file.type, "desktop");
  assert.equal(file.channel, "feishu");
  assert.equal(file.filePath, filePath);
  assert.equal(file.fileName, fileName);
  assert.equal(file.mtime, st.mtimeMs);
  assert.equal(file.size, st.size);
  assert.equal(file.firstAt, T(0));
  assert.equal(file.lastAt, T(71000));
  assert.equal(file.title, "2026-12-01");
  assert.equal(file.messageCount, 11, "已认领 message 行（含 system）/ 跳过损坏行与空行");
  assert.equal(file.assistantCount, 4, "pre-a / a1 / a2 / a3 有 usage 且未失败");
  assert.equal(file.skippedLines, 1, "只有损坏行计数，空行不算");
  assert.equal(file.origin, "scan");
  assert.ok(Number.isFinite(Date.parse(file.updatedAt)), "updatedAt 是 ISO 时间");

  const byCall = computeSessionTraffic(entries).byCall;
  assert.ok(byCall.size >= 4, "byCall 含预调用 / a1 / a2 / f1 / a3 / f2 等");

  assert.equal(turns.length, 2);
  const [t1, t2] = turns;
  assert.equal(t1.sessionKey, key);
  assert.equal(t1.seq, 1);
  assert.equal(t1.at, T(5000));
  assert.equal(t1.day, localDay(T(5000)));
  assert.equal(t1.agent, "hanako");
  assert.equal(t1.type, "desktop");
  assert.equal(t1.provider, "p1");
  assert.equal(t1.model, "mA");
  assert.equal(t1.total, 1120 + 730);
  assert.equal(t1.input, (100 + 1000) + (200 + 500));
  assert.equal(t1.output, 20 + 30);
  assert.equal(t1.cacheRead, 1000 + 500);
  assert.equal(t1.cacheWrite, 50 + 0);
  assert.equal(t1.reasoning, 10 + 5);
  assert.equal(t1.calls, 2, "a1 / a2 未失败（失败 f1 不算 calls）");
  assert.equal(t1.failedCalls, 1);
  assert.equal(t1.elapsedMs, 14000 - 5000, "最后一条已认领 message(f1) − u1");
  assert.equal(t1.downMedia, 4096);
  assert.equal(t1.origin, "scan");

  assert.equal(t2.sessionKey, key);
  assert.equal(t2.seq, 2);
  assert.equal(t2.at, T(60000));
  assert.equal(t2.day, localDay(T(60000)));
  assert.equal(t2.provider, "p2");
  assert.equal(t2.model, "mB");
  assert.equal(t2.total, 540);
  assert.equal(t2.input, 300 + 200);
  assert.equal(t2.output, 40);
  assert.equal(t2.cacheRead, 200);
  assert.equal(t2.cacheWrite, 10);
  assert.equal(t2.reasoning, 20);
  assert.equal(t2.calls, 2, "a3 与无用量 a4 都算未失败调用");
  assert.equal(t2.failedCalls, 1);
  assert.equal(t2.elapsedMs, 71000 - 60000);
  assert.equal(t2.downMedia, 0);

  // 轮流量 = 本轮内已认领 assistant 调用在 byCall 里的字节和（含失败尝试）。
  for (const [t, ids] of [[t1, ["a1", "a2", "f1"]], [t2, ["a3", "a4", "f2"]]]) {
    let upText = 0, upImage = 0, downText = 0;
    for (const id of ids) {
      const raw = byCall.get(id);
      if (!raw) continue;
      upText += raw.upText; upImage += raw.upImage; downText += raw.downText;
    }
    assert.equal(t.upText, upText);
    assert.equal(t.upImage, upImage);
    assert.equal(t.downText, downText);
  }
  assert.ok(t1.upImage > 0, "u1 的 hanaImage 图片字节进入本轮调用上传");

  // 逐次调用：含首条 user 前、失败、无 usage；callNo 全会话递增。
  assert.equal(calls.length, 7);
  assert.deepEqual(calls.map((c) => c.callNo), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(calls.map((c) => c.turnNo), [0, 1, 1, 1, 2, 2, 2]);
  assert.deepEqual(calls.map((c) => c.entryId), ["pre-a", "a1", "a2", "f1", "a3", "a4", "f2"]);

  const pre = calls[0];
  assert.equal(pre.sessionKey, key);
  assert.equal(pre.at, T(1000));
  assert.equal(pre.day, localDay(T(1000)));
  assert.equal(pre.hour, localHour(T(1000)));
  assert.equal(pre.agent, "hanako");
  assert.equal(pre.type, "desktop");
  assert.equal(pre.provider, "prov-mc", "缺 provider 时回落到之前 model_change 的供应商");
  assert.equal(pre.model, "mPre");
  assert.equal(pre.failed, false);
  assert.equal(pre.hasUsage, 1);
  assert.deepEqual(
    { input: pre.input, output: pre.output, cacheRead: pre.cacheRead, cacheWrite: pre.cacheWrite, reasoning: pre.reasoning, total: pre.total, cost: pre.cost },
    { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 15, cost: 0 },
  );
  assert.equal(pre.gapMs, 1000, "sys 是上一条已认领 message");
  assert.equal(pre.durationMs, 1000);
  assert.deepEqual(
    { upText: pre.upText, upImage: pre.upImage, downText: pre.downText },
    (({ upText, upImage, downText }) => ({ upText, upImage, downText }))(byCall.get("pre-a")),
  );

  const a1 = calls[1];
  assert.equal(a1.provider, "p1");
  assert.equal(a1.model, "mA");
  assert.equal(a1.failed, false);
  assert.equal(a1.hasUsage, 1);
  assert.equal(a1.input, 100, "单条 input 是未命中（不含 cacheRead）");
  assert.equal(a1.output, 20);
  assert.equal(a1.cacheRead, 1000);
  assert.equal(a1.cacheWrite, 50);
  assert.equal(a1.reasoning, 10);
  assert.equal(a1.total, 1120);
  assert.equal(a1.cost, 0.0123);
  assert.equal(a1.gapMs, 2000);
  assert.equal(a1.durationMs, 2000);
  assert.deepEqual(
    { upText: a1.upText, upImage: a1.upImage, downText: a1.downText },
    (({ upText, upImage, downText }) => ({ upText, upImage, downText }))(byCall.get("a1")),
  );

  const a2 = calls[2];
  assert.equal(a2.gapMs, 3000, "距上一条已认领 message（toolResult tr1）");
  assert.equal(a2.total, 730);
  assert.equal(a2.upText, byCall.get("a2").upText);
  assert.equal(a2.downText, byCall.get("a2").downText);

  const f1 = calls[3];
  assert.equal(f1.failed, true);
  assert.equal(f1.hasUsage, 1);
  assert.equal(f1.input, 11);
  assert.equal(f1.output, 3);
  assert.equal(f1.total, 14, "失败调用有 usage 也按原值存");
  assert.equal(f1.gapMs, 2000);
  assert.equal(f1.upText, byCall.get("f1").upText);
  assert.equal(f1.downText, byCall.get("f1").downText);

  const a3 = calls[4];
  assert.equal(a3.provider, "p2");
  assert.equal(a3.model, "mB");
  assert.equal(a3.gapMs, 5000, "u2 到 a3");
  assert.equal(a3.total, 540);

  const a4 = calls[5];
  assert.equal(a4.failed, false);
  assert.equal(a4.hasUsage, 0);
  assert.deepEqual(
    { input: a4.input, output: a4.output, cacheRead: a4.cacheRead, cacheWrite: a4.cacheWrite, reasoning: a4.reasoning, total: a4.total, cost: a4.cost },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0 },
  );
  assert.equal(a4.upText, 0, "无 usage 且未失败不进 byCall → 流量为 0");
  assert.equal(a4.upImage, 0);
  assert.equal(a4.downText, 0);
  assert.equal(a4.gapMs, 4000);

  const f2 = calls[6];
  assert.equal(f2.failed, true);
  assert.equal(f2.hasUsage, 0);
  assert.equal(f2.input, 0);
  assert.equal(f2.total, 0);
  assert.equal(f2.gapMs, 2000);
  assert.equal(f2.upText, byCall.get("f2").upText);
  assert.equal(f2.downText, byCall.get("f2").downText);

  // deferred-result 只进轮 downMedia，不进 calls。
  assert.ok(!calls.some((c) => c.entryId === "d1"));
  assert.equal(t1.downMedia, fs.statSync(media).size);
});

test("与旧口径对照：readTurnCalls 的 turns / callList 逐项一致（同一合成文件，无重复行）", () => {
  const { fileName, filePath } = buildSession();
  const res = scanSessionStream({ filePath, fileName, key: "k-cmp", agent: "hanako", type: "desktop" });
  assert.equal(res.ok, true);
  const session = { filePath, type: "desktop" };

  for (let seq = 1; seq <= res.turns.length; seq++) {
    const old = readTurnCalls({ session, seq });
    assert.equal(old.ok, true);
    const nt = res.turns[seq - 1];

    assert.equal(nt.seq, seq);
    assert.equal(nt.at, old.time);
    assert.equal(nt.model, old.model ?? "");
    assert.equal(nt.provider, old.provider ?? "");
    assert.equal(nt.total, old.totalTokens);
    assert.equal(nt.input, old.input);
    assert.equal(nt.output, old.output);
    assert.equal(nt.cacheRead, old.cacheRead);
    assert.equal(nt.cacheWrite, old.cacheWrite);
    assert.equal(nt.reasoning, old.reasoning);
    assert.equal(nt.calls, old.calls);
    assert.equal(nt.failedCalls, old.failedCalls);
    assert.equal(nt.elapsedMs, old.elapsedMs);
    assert.deepEqual(
      { upText: nt.upText, upImage: nt.upImage, downText: nt.downText, downMedia: nt.downMedia },
      { upText: old.traffic.upText, upImage: old.traffic.upImage, downText: old.traffic.downText, downMedia: old.traffic.downMedia },
      `第 ${seq} 轮 traffic 四项`,
    );

    const newCalls = res.calls.filter((c) => c.turnNo === seq);
    assert.equal(newCalls.length, old.callList.length, `第 ${seq} 轮逐次调用条数`);
    for (let i = 0; i < old.callList.length; i++) {
      const oc = old.callList[i];
      const nc = newCalls[i];
      assert.equal(nc.at, oc.time);
      assert.equal(nc.model, oc.model ?? "");
      assert.equal(nc.provider, oc.provider ?? "");
      assert.equal(nc.input, oc.input);
      assert.equal(nc.output, oc.output);
      assert.equal(nc.cacheRead, oc.cacheRead);
      assert.equal(nc.cacheWrite, oc.cacheWrite);
      assert.equal(nc.reasoning, oc.reasoning);
      assert.equal(nc.total, oc.totalTokens);
      assert.equal(nc.failed, Boolean(oc.failed));
      assert.equal(nc.gapMs, oc.gapMs);
      assert.equal(nc.durationMs, oc.gapMs);
      assert.deepEqual(
        { upText: nc.upText, upImage: nc.upImage, downText: nc.downText, upload: nc.upText + nc.upImage, download: nc.downText },
        { upText: oc.traffic.upText, upImage: oc.traffic.upImage, downText: oc.traffic.downText, upload: oc.traffic.upload, download: oc.traffic.download },
        `第 ${seq} 轮第 ${i + 1} 条 traffic`,
      );
    }
  }
});

test("去重 claim：跳过的 message / 回执不进业务统计，但复制来的祖先仍计入后续调用的流量", () => {
  const dir = TMP();
  const media = path.join(dir, "media.png");
  fs.writeFileSync(media, Buffer.alloc(2048, 3));
  const fileName = "2026-12-02T00-00-00-000Z_fork.jsonl";
  const filePath = path.join(dir, fileName);
  const entries = [
    { type: "message", id: "c-sys", parentId: null, timestamp: T(0), message: { role: "system", content: "", sections: { preamble: "系统" }, toolsAdded: [] } },
    { type: "message", id: "c-u1", parentId: "c-sys", timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "复制来的问题" }] } },
    {
      type: "message", id: "c-a1", parentId: "c-u1", timestamp: T(2000),
      message: { role: "assistant", model: "mA", provider: "p1", content: [{ type: "text", text: "复制来的回答" }], usage: usage(10, 5, 0, 0, 0, 15) },
    },
    {
      type: "custom", customType: "hana-deferred-result", id: "c-d1", parentId: "c-a1", timestamp: T(3000),
      data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } },
    },
    { type: "message", id: "n-u2", parentId: "c-d1", timestamp: T(4000), message: { role: "user", content: [{ type: "text", text: "新问题" }] } },
    {
      type: "message", id: "n-a2", parentId: "n-u2", timestamp: T(5000),
      message: { role: "assistant", model: "mB", provider: "p2", content: [{ type: "text", text: "新回答" }], usage: usage(20, 8, 0, 0, 0, 28) },
    },
    { type: "custom", customType: "note", id: "note-x", parentId: "n-a2", timestamp: T(5500), data: { text: "备注" } },
    { type: "model_change", id: "mc-x", parentId: null, timestamp: T(5600), provider: "pX" },
    { type: "message", parentId: "n-a2", timestamp: T(6000), message: { role: "user", content: "没有 id 的问题" } },
  ];
  fs.writeFileSync(filePath, entries.map(line).join("\n") + "\n");

  const skip = new Set(["c-u1", "c-a1", "c-d1"]);
  const claimed = [];
  const claim = (id) => {
    claimed.push(id);
    return !skip.has(id);
  };
  const res = scanSessionStream({ filePath, fileName, key: "k-fork", agent: "hanako", type: "desktop", claim });
  assert.equal(res.ok, true);

  assert.deepEqual(claimed, ["c-sys", "c-u1", "c-a1", "c-d1", "n-u2", "n-a2"], "只对 message 与 deferred-result 的有 id 行调用 claim");
  assert.equal(res.file.messageCount, 4, "c-sys / n-u2 / n-a2 / 无 id user；跳过的 c-u1 / c-a1 不计");
  assert.equal(res.file.assistantCount, 1, "只有 n-a2");
  assert.equal(res.file.firstAt, T(0));
  assert.equal(res.file.lastAt, T(6000));

  assert.equal(res.turns.length, 2, "被跳过的 c-u1 不开轮；n-u2 与无 id 的 user 各开一轮");
  const t = res.turns[0];
  assert.equal(t.seq, 1);
  assert.equal(t.at, T(4000));
  assert.equal(t.calls, 1);
  assert.equal(t.failedCalls, 0);
  assert.equal(t.total, 28);
  assert.equal(t.downMedia, 0, "被 claim 跳过的媒体回执不记字节");
  assert.equal(t.model, "mB");
  assert.equal(t.provider, "p2");
  const tTrailing = res.turns[1];
  assert.equal(tTrailing.seq, 2);
  assert.equal(tTrailing.at, T(6000));
  assert.equal(tTrailing.calls, 0);
  assert.equal(tTrailing.elapsedMs, 0);

  assert.equal(res.calls.length, 1, "被跳过的 c-a1 不进 calls，无 id 的 user 不是调用");
  const c = res.calls[0];
  assert.equal(c.callNo, 1);
  assert.equal(c.turnNo, 1);
  assert.equal(c.entryId, "n-a2");

  // 流量累加器仍然收到复制来的行：n-a2 的上传包含被跳过的祖先字节。
  const exp = computeSessionTraffic(entries).byCall.get("n-a2");
  assert.equal(c.upText, exp.upText);
  assert.equal(c.upImage, exp.upImage);
  assert.equal(c.downText, exp.downText);
  assert.equal(t.upText, exp.upText);
  assert.equal(t.downText, exp.downText);
});

test("媒体回执：首条 user 前挂下一轮；EOF 无下一轮丢弃；title 非日期前缀给 unknown", () => {
  const dir = TMP();
  const media = path.join(dir, "pending.png");
  fs.writeFileSync(media, Buffer.alloc(3000, 1));

  // 首条 user 之前收到回执 → 挂到下一轮
  const fnA = "odd-session-a.jsonl";
  const fpA = path.join(dir, fnA);
  const entriesA = [
    {
      type: "custom", customType: "hana-deferred-result", id: "d-pre", parentId: null, timestamp: T(0),
      data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } },
    },
    { type: "message", id: "u1", parentId: null, timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "问" }] } },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: T(2000),
      message: { role: "assistant", model: "m", provider: "p", content: [{ type: "text", text: "答" }], usage: usage(1, 1) },
    },
  ];
  fs.writeFileSync(fpA, entriesA.map(line).join("\n") + "\n");
  const claimed = [];
  const resA = scanSessionStream({
    filePath: fpA, fileName: fnA, key: "kA", agent: "hanako", type: "desktop",
    claim: (id) => { claimed.push(id); return true; },
  });
  assert.equal(resA.ok, true);
  assert.equal(resA.file.title, "unknown");
  assert.equal(resA.file.channel, null);
  assert.equal(resA.turns.length, 1);
  assert.equal(resA.turns[0].downMedia, 3000, "pending 回执补进下一轮");
  assert.ok(claimed.includes("d-pre"), "媒体回执也走 claim");

  // 只有回执、没有轮次 → 丢弃，不造轮次
  const fnB = "2026-12-03T00-00-00-000Z_only.jsonl";
  const fpB = path.join(dir, fnB);
  const entriesB = [
    {
      type: "custom", customType: "hana-deferred-result", id: "d-only", parentId: null, timestamp: T(0),
      data: { status: "success", type: "video-generation", result: { sessionFiles: [{ filePath: media }] } },
    },
  ];
  fs.writeFileSync(fpB, entriesB.map(line).join("\n") + "\n");
  const resB = scanSessionStream({ filePath: fpB, fileName: fnB, key: "kB", agent: "hanako", type: "desktop" });
  assert.equal(resB.ok, true);
  assert.equal(resB.file.title, "2026-12-03");
  assert.equal(resB.turns.length, 0);
  assert.equal(resB.calls.length, 0);
  assert.equal(resB.file.messageCount, 0);
  assert.equal(resB.file.firstAt, null);
  assert.equal(resB.file.lastAt, null);
});

test("分块读取：中文多字节跨块、末行无换行都能正确解析", () => {
  const dir = TMP();
  const fileName = "2026-12-04T00-00-00-000Z_chunks.jsonl";
  const filePath = path.join(dir, fileName);
  const longText = "汉字测试".repeat(120);
  const entries = [
    { type: "message", id: "u1", parentId: null, timestamp: T(0), message: { role: "user", content: [{ type: "text", text: longText }] } },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: T(1000),
      message: { role: "assistant", model: "m", provider: "p", content: [{ type: "text", text: longText + "回答" }], usage: usage(10, 20, 0, 0, 0, 30) },
    },
  ];
  // 故意不写末尾换行；chunkSize=11 会让多字节字符与换行都落在块边界上。
  fs.writeFileSync(filePath, entries.map(line).join("\n"));
  const res = scanSessionStream({ filePath, fileName, key: "kC", agent: "hanako", type: "desktop", chunkSize: 11 });
  assert.equal(res.ok, true);
  assert.equal(res.file.skippedLines, 0);
  assert.equal(res.file.messageCount, 2);
  assert.equal(res.turns.length, 1);
  assert.equal(res.calls.length, 1);

  const exp = computeSessionTraffic(entries).byCall.get("a1");
  assert.equal(res.calls[0].downText, exp.downText);
  assert.equal(res.calls[0].upText, exp.upText);
  assert.equal(res.turns[0].downText, exp.downText);
  assert.equal(res.turns[0].upText, exp.upText);
});

test("读取失败：不存在返回 STAT_FAILED，目录返回非 ok 不抛", () => {
  const dir = TMP();
  const missing = path.join(dir, "nope.jsonl");
  const r1 = scanSessionStream({ filePath: missing, fileName: "nope.jsonl", key: "k", agent: "hanako", type: "desktop" });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, "STAT_FAILED");
  assert.equal(typeof r1.message, "string");

  const r2 = scanSessionStream({ filePath: dir, fileName: "dir", key: "k", agent: "hanako", type: "desktop" });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, "READ_FAILED");
  assert.equal(typeof r2.message, "string");
});

test("createSessionTrafficAccumulator：逐条 add 与 computeSessionTraffic 一致，finish 可重复取用", () => {
  const dir = TMP();
  const media = path.join(dir, "acc.png");
  fs.writeFileSync(media, Buffer.alloc(1234, 9));
  const entries = [
    { type: "message", id: "sys", parentId: null, timestamp: T(0), message: { role: "system", content: "", sections: { preamble: "系" }, toolsAdded: [] } },
    { type: "message", id: "u1", parentId: "sys", timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "问" }] } },
    {
      type: "message", id: "a1", parentId: "u1", timestamp: T(2000),
      message: { role: "assistant", model: "m", provider: "p", content: [{ type: "text", text: "答" }], usage: usage(10, 5, 0, 0, 0, 15) },
    },
    {
      type: "custom", customType: "hana-deferred-result", id: "d1", parentId: "a1", timestamp: T(3000),
      data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } },
    },
  ];
  const acc = createSessionTrafficAccumulator();
  for (const e of entries) acc.add(e);
  const f1 = acc.finish();
  const f2 = acc.finish();
  const exp = computeSessionTraffic(entries);
  assert.equal(f1, f2, "重复 finish 返回同一份结果");
  assert.deepEqual(f1.byCall.get("a1"), exp.byCall.get("a1"));
  assert.equal(f1.media.get("d1"), 1234);
  assert.equal(exp.media.get("d1"), 1234);
});
