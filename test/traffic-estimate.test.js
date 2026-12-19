import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { computeSessionTraffic } from "../runtime/engine/services/traffic.js";

// 按会话原文的 UTF-8 字节推断每次调用的上传 / 下载流量。
// 规则见 runtime/engine/services/traffic.js 顶部注释；这里钉住每一条：
// 上下文沿 parentId 走（不是行序）、system 按文件加一次、hanaImage 按 base64 算、
// compaction 只留 summary + 尾部、失败调用剔除、deferred-result 媒体大小来自文件。

const bytes = (s) => Buffer.byteLength(s, "utf8");
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const b64 = (n) => Math.ceil(n / 3) * 4;

const TS = "2026-12-01T00:00:00.000Z";

function msg(id, parentId, role, content, extra = {}) {
  return { type: "message", id, parentId, timestamp: TS, message: { role, content, timestamp: 1, ...extra } };
}

function sysEntry(id, parentId, sections, toolsAdded) {
  return { type: "message", id, parentId, timestamp: TS, message: { role: "system", content: "", sections, toolsAdded } };
}

function assistantCall(id, parentId, content, usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 }) {
  return msg(id, parentId, "assistant", content, { usage });
}

function compaction(id, parentId, summary, firstKeptEntryId, extra = {}) {
  return { type: "compaction", id, parentId, timestamp: TS, summary, firstKeptEntryId, ...extra };
}

function sysBytesOf(entry) {
  return jsonBytes(entry.message.sections) + jsonBytes(entry.message.toolsAdded);
}

test("简单链：第二笔调用的上下文是 system + 它之前的全部消息，下载只算自己", () => {
  const sys = sysEntry("sys", null, { preamble: "你是助手", cwd: "<cwd>D:/Agent</cwd>" }, [{ name: "read", description: "读文件" }]);
  const u1 = msg("u1", "sys", "user", [{ type: "text", text: "你好，世界" }]);
  const a1 = assistantCall("a1", "u1", [
    { type: "thinking", thinking: "先想一下" },
    { type: "text", text: "调用工具" },
    { type: "toolCall", id: "call_1", name: "read", arguments: { path: "D:/Agent/readme.md" } },
  ]);
  const tr1 = msg("tr1", "a1", "toolResult", [{ type: "text", text: "文件内容：42" }], { toolCallId: "call_1", toolName: "read" });
  const a2 = assistantCall("a2", "tr1", [
    { type: "thinking", thinking: "再想想" },
    { type: "text", text: "完成了" },
    { type: "toolCall", id: "call_2", name: "todo_write", arguments: { ok: true, items: ["甲"] } },
  ]);

  // 故意不按行序传：上下文只能沿 parentId 走，不能靠数组顺序
  const { byCall, media } = computeSessionTraffic([a2, tr1, a1, u1, sys]);

  const s = sysBytesOf(sys);
  const a1Down = bytes("先想一下") + bytes("调用工具") + jsonBytes({ path: "D:/Agent/readme.md" });
  const a2Down = bytes("再想想") + bytes("完成了") + jsonBytes({ ok: true, items: ["甲"] });

  assert.equal(byCall.size, 2);
  assert.deepEqual(byCall.get("a1"), { upText: s + bytes("你好，世界"), upImage: 0, downText: a1Down });
  assert.deepEqual(byCall.get("a2"), {
    upText: s + bytes("你好，世界") + a1Down + bytes("文件内容：42"),
    upImage: 0,
    downText: a2Down,
  });
  assert.equal(media.size, 0);
});

test("多模态：hanaImage 按 base64 字节计入 upImage，中文按 UTF-8 字节", () => {
  const sys = sysEntry("sys", null, { preamble: "图片助手" }, [{ name: "screenshot" }]);
  const u1 = msg("u1", "sys", "user", [
    { type: "text", text: "看图回答问题" },
    {
      type: "text",
      text: "[图片]",
      hanaImage: { version: 1, occurrenceId: "u1:1", assetRevisionId: "rev", fileId: "sf_1", mimeType: "image/png", encodedBytes: 116411, source: "user" },
    },
  ]);
  const a1 = assistantCall("a1", "u1", [{ type: "toolCall", id: "call_1", name: "screenshot", arguments: {} }]);
  const tr1 = msg("tr1", "a1", "toolResult", [
    { type: "text", text: "截图结果" },
    { type: "text", text: "[图片]", hanaImage: { encodedBytes: 1563, mimeType: "image/png", source: "tool" } },
    // 旧格式图片块：data 本身就是内联 base64
    { type: "image", mimeType: "image/png", data: "QUJDREVGRw==" },
  ]);
  const a2 = assistantCall("a2", "tr1", [{ type: "text", text: "看到了 3 张图" }]);

  const { byCall } = computeSessionTraffic([sys, u1, a1, tr1, a2]);
  const s = sysBytesOf(sys);

  assert.equal(bytes("看图回答问题"), 18, "6 个汉字是 18 字节，不是 6");
  assert.equal(byCall.get("a1").upImage, b64(116411));
  assert.equal(byCall.get("a2").upImage, b64(116411) + b64(1563) + bytes("QUJDREVGRw=="));
  assert.equal(
    byCall.get("a2").upText,
    s +
      bytes("看图回答问题") +
      bytes("[图片]") +
      jsonBytes({}) +
      bytes("截图结果") +
      bytes("[图片]"),
  );
  assert.equal(byCall.get("a2").downText, bytes("看到了 3 张图"));
});

test("压缩：命中 firstKeptEntryId 时只计 summary + 保留尾部 + 压缩后消息 + system", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, [{ name: "read" }]);
  const h1 = msg("h1", "sys", "user", [{ type: "text", text: "被压缩掉的历史" }]);
  const a1 = msg("a1", "h1", "assistant", [{ type: "text", text: "被压缩掉的回答" }]);
  const c1 = { type: "custom", customType: "note", id: "c1", parentId: "a1", timestamp: TS, data: { text: "保留起点" } };
  const h2 = msg("h2", "c1", "user", [{ type: "text", text: "保留尾部一" }]);
  const h3 = msg("h3", "h2", "user", [{ type: "text", text: "保留尾部二" }]);
  const summary = "压缩摘要：之前讨论了甲和乙";
  const comp = compaction("comp", "h3", summary, "c1", {
    systemMessage: { role: "system", content: "压缩条目里的系统消息不该被算进去".repeat(100) },
    details: { budget: { fixed: 25282, history: 5263, tail: 12767 } },
  });
  const u4 = msg("u4", "comp", "user", [{ type: "text", text: "压缩后的问题" }]);
  const a4 = assistantCall("a4", "u4", [{ type: "text", text: "压缩后的回答" }]);

  const { byCall } = computeSessionTraffic([sys, h1, a1, c1, h2, h3, comp, u4, a4]);
  assert.equal(
    byCall.get("a4").upText,
    sysBytesOf(sys) + bytes(summary) + bytes("保留尾部一") + bytes("保留尾部二") + bytes("压缩后的问题"),
  );
});

test("压缩：找不到 firstKeptEntryId 时只计 summary 与压缩后消息", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const h1 = msg("h1", "sys", "user", [{ type: "text", text: "旧历史" }]);
  const comp = compaction("comp", "h1", "只有摘要", "missing-id");
  const u2 = msg("u2", "comp", "user", [{ type: "text", text: "新问题" }]);
  const a2 = assistantCall("a2", "u2", [{ type: "text", text: "新回答" }]);

  const { byCall } = computeSessionTraffic([sys, h1, comp, u2, a2]);
  assert.equal(byCall.get("a2").upText, sysBytesOf(sys) + bytes("只有摘要") + bytes("新问题"));
});

test("连续两次压缩：第二次只算自己的 summary 与尾部，不再回看第一次的结果", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, [{ name: "read" }]);
  const h1 = msg("h1", "sys", "user", [{ type: "text", text: "很早的历史" }]);
  const c1 = { type: "custom", customType: "note", id: "c1", parentId: "h1", timestamp: TS, data: {} };
  const h2 = msg("h2", "c1", "user", [{ type: "text", text: "第一次保留的尾部" }]);
  const s1 = "第一次摘要";
  const comp1 = compaction("comp1", "h2", s1, "c1");
  const u3 = msg("u3", "comp1", "user", [{ type: "text", text: "第一次压缩后的问题" }]);
  const a3 = assistantCall("a3", "u3", [{ type: "text", text: "第一次压缩后的回答" }]);
  const u4 = msg("u4", "a3", "user", [{ type: "text", text: "第二次压缩前的问题" }]);
  const s2 = "第二次摘要";
  const comp2 = compaction("comp2", "u4", s2, "a3");
  const u5 = msg("u5", "comp2", "user", [{ type: "text", text: "第二次压缩后的问题" }]);
  const a5 = assistantCall("a5", "u5", [{ type: "text", text: "最终回答" }]);

  const { byCall } = computeSessionTraffic([sys, h1, c1, h2, comp1, u3, a3, u4, comp2, u5, a5]);
  const s = sysBytesOf(sys);

  assert.equal(
    byCall.get("a3").upText,
    s + bytes(s1) + bytes("第一次保留的尾部") + bytes("第一次压缩后的问题"),
  );
  // 第二次压缩的尾部：从 comp2.parentId(u4) 走到 a3（含），即 u4 + a3 的回答
  assert.equal(
    byCall.get("a5").upText,
    s + bytes(s2) + bytes("第二次压缩前的问题") + bytes("第一次压缩后的回答") + bytes("第二次压缩后的问题"),
  );
});

test("分叉复制：复制进新文件的祖先节点属于后续调用的上下文", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, [{ name: "read" }]);
  const u1 = msg("u1", "sys", "user", [{ type: "text", text: "父会话的问题" }]);
  const a1 = assistantCall("a1", "u1", [{ type: "text", text: "父会话的回答" }]);
  const u2 = msg("u2", "a1", "user", [{ type: "text", text: "子会话的新问题" }]);
  const a2 = assistantCall("a2", "u2", [{ type: "text", text: "子会话的新回答" }]);

  const parentFile = computeSessionTraffic([sys, u1, a1]);
  const childFile = computeSessionTraffic([sys, u1, a1, u2, a2]); // 复制来的祖先 + 新消息
  const s = sysBytesOf(sys);

  assert.deepEqual(childFile.byCall.get("a1"), parentFile.byCall.get("a1"));
  assert.equal(
    childFile.byCall.get("a2").upText,
    s + bytes("父会话的问题") + bytes("父会话的回答") + bytes("子会话的新问题"),
  );
});

test("失败的调用不进 byCall，但它在链上仍然算进后续调用的上下文", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const u1 = msg("u1", "sys", "user", [{ type: "text", text: "问题一" }]);
  const aErr = assistantCall("a-err", "u1", [{ type: "text", text: "失败输出" }], { input: 10 });
  aErr.message.stopReason = "error";
  const aFlag = assistantCall("a-flag", "a-err", [{ type: "text", text: "标志失败" }]);
  aFlag.message.isError = true;
  const aMsg = assistantCall("a-msg", "a-flag", [{ type: "text", text: "消息失败" }]);
  aMsg.message.errorMessage = "boom";
  const aNoUsage = msg("a-nousage", "a-msg", "assistant", [{ type: "text", text: "没有用量" }]);
  const u2 = msg("u2", "a-nousage", "user", [{ type: "text", text: "问题二" }]);
  const aOk = assistantCall("a-ok", "u2", [{ type: "text", text: "成功回答" }]);

  const { byCall } = computeSessionTraffic([sys, u1, aErr, aFlag, aMsg, aNoUsage, u2, aOk]);
  assert.deepEqual([...byCall.keys()], ["a-ok"]);
  assert.equal(
    byCall.get("a-ok").upText,
    sysBytesOf(sys) +
      bytes("问题一") +
      bytes("失败输出") +
      bytes("标志失败") +
      bytes("消息失败") +
      bytes("没有用量") +
      bytes("问题二"),
  );
});

test("deferred-result 媒体：只计成功回执里读得到大小的媒体文件", () => {
  const deferred = (id, data) => ({ type: "custom", customType: "hana-deferred-result", id, parentId: null, timestamp: TS, data });
  const entries = [
    deferred("d-img", { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: "C:/tmp/a.png" }, { filePath: "C:/tmp/b.png" }] } }),
    deferred("d-missing", { status: "success", type: "video-generation", result: { sessionFiles: [{ filePath: "C:/tmp/gone.mp4" }] } }),
    deferred("d-fail", { status: "error", type: "image-generation", result: { sessionFiles: [{ filePath: "C:/tmp/a.png" }] } }),
    deferred("d-other", { status: "success", type: "pdf-export", result: { sessionFiles: [{ filePath: "C:/tmp/a.png" }] } }),
    deferred("d-audio", { status: "success", type: "audio-generation", result: { sessionFiles: [{ filePath: "C:/tmp/c.wav" }] } }),
    deferred("d-nolist", { status: "success", type: "image-generation", result: {} }),
  ];
  const sizes = new Map([["C:/tmp/a.png", 100], ["C:/tmp/b.png", 250], ["C:/tmp/c.wav", 999]]);
  const seen = [];
  const { media } = computeSessionTraffic(entries, {
    getFileSize: (fp) => {
      seen.push(fp);
      return sizes.get(fp) ?? 0;
    },
  });

  assert.equal(media.get("d-img"), 350);
  assert.equal(media.get("d-audio"), 999);
  assert.equal(media.has("d-missing"), false, "读不到文件算 0，不出现");
  assert.equal(media.has("d-fail"), false, "失败回执不计");
  assert.equal(media.has("d-other"), false, "非媒体类 deferred-result 不计");
  assert.equal(media.has("d-nolist"), false);
  assert.equal(media.size, 2);
  assert.ok(seen.includes("C:/tmp/a.png"));

  // 默认 getFileSize：读不到文件算 0，不抛错
  const missingPath = path.join(os.tmpdir(), `tt-traffic-missing-${Date.now()}-${Math.random().toString(16).slice(2)}.png`);
  const def = computeSessionTraffic([
    deferred("d-absent", { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: missingPath }] } }),
  ]);
  assert.equal(def.media.size, 0);
});

test("缺 parentId、重复 id、成环与残缺条目都不抛错", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  // parentId 指向不存在的节点
  const u = msg("u", "ghost", "user", [{ type: "text", text: "孤儿消息" }]);
  const a = assistantCall("a", "u", [{ type: "text", text: "回答" }]);
  const { byCall } = computeSessionTraffic([sys, u, a]);
  assert.equal(byCall.get("a").upText, sysBytesOf(sys) + bytes("孤儿消息"));

  // 重复 id：不抛错，仍给出有限的非负整数
  const dup1 = msg("dup", null, "user", [{ type: "text", text: "甲" }]);
  const dup2 = msg("dup", null, "user", [{ type: "text", text: "乙乙" }]);
  const ac = assistantCall("ac", "dup", [{ type: "text", text: "答" }]);
  const r = computeSessionTraffic([sys, dup1, dup2, ac]);
  for (const v of Object.values(r.byCall.get("ac"))) {
    assert.ok(Number.isInteger(v) && v >= 0);
  }

  // 环：na 的 parentId 是 nb，nb 的 parentId 是 na
  const na = msg("na", "nb", "user", [{ type: "text", text: "环甲" }]);
  const nb = msg("nb", "na", "user", [{ type: "text", text: "环乙" }]);
  const ac2 = assistantCall("ac2", "na", [{ type: "text", text: "环答" }]);
  const rc = computeSessionTraffic([sys, na, nb, ac2]);
  for (const v of Object.values(rc.byCall.get("ac2"))) {
    assert.ok(Number.isInteger(v) && v >= 0);
  }

  // 残缺条目：null、缺 message、缺 id、缺 usage
  const junk = computeSessionTraffic([null, undefined, {}, { type: "message" }, { type: "message", id: "x", message: { role: "assistant" } }]);
  assert.equal(junk.byCall.size, 0);
  assert.equal(junk.media.size, 0);
  assert.equal(computeSessionTraffic(null).byCall.size, 0);
});
