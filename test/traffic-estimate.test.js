import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import { computeSessionTraffic } from "../runtime/engine/services/traffic.js";

// 按会话原文的请求体字节推断每次调用的上传 / 下载流量。
// 规则见 runtime/engine/services/traffic.js 顶部注释；这里钉住每一条：
// 上下文沿 parentId 走（不是行序）、上传按请求体 JSON 序列化字节、图片按 base64 + 外壳、
// 每次调用含不落盘的系统提示基线、下载含 SSE 流式外壳、失败尝试也计入、
// compaction 只留 summary + 尾部、deferred-result 媒体大小来自文件。

const bytes = (s) => Buffer.byteLength(s, "utf8");
const jsonBytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const b64 = (n) => Math.ceil(n / 3) * 4;

// 与 traffic.js 里同名的常量（不导出，测试按口径手算同一份）。
// 旧的 85 KB 基线现已拆成系统提示词 42 KB + 工具定义 43 KB，总和不变。
const UNLOGGED_SYSTEM_PROMPT_BYTES = 42 * 1024;
const UNLOGGED_TOOLS_BYTES = 43 * 1024;
const UNLOGGED_SYSTEM_BYTES = UNLOGGED_SYSTEM_PROMPT_BYTES + UNLOGGED_TOOLS_BYTES;
const IMAGE_ENVELOPE_BYTES = 80;
const SSE_ENVELOPE_BYTES_PER_TOKEN = 120;

const TS = "2026-12-01T00:00:00.000Z";
const DEFAULT_USAGE = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 };

function msg(id, parentId, role, content, extra = {}) {
  return { type: "message", id, parentId, timestamp: TS, message: { role, content, timestamp: 1, ...extra } };
}

function sysEntry(id, parentId, sections, toolsAdded) {
  return { type: "message", id, parentId, timestamp: TS, message: { role: "system", content: "", sections, toolsAdded } };
}

function assistantCall(id, parentId, content, usage = DEFAULT_USAGE) {
  return msg(id, parentId, "assistant", content, { usage });
}

function compaction(id, parentId, summary, firstKeptEntryId, extra = {}) {
  return { type: "compaction", id, parentId, timestamp: TS, summary, firstKeptEntryId, ...extra };
}

function sysBytesOf(entry) {
  return jsonBytes(entry.message.sections) + jsonBytes(entry.message.toolsAdded);
}

// 上传拆账预期：sections → 系统提示词，toolsAdded → 工具定义，上下文消息 → 会话内容。
function upExpected(sysEntry_, convBytes) {
  const upSystem = jsonBytes(sysEntry_.message.sections) + UNLOGGED_SYSTEM_PROMPT_BYTES;
  const upTools = jsonBytes(sysEntry_.message.toolsAdded) + UNLOGGED_TOOLS_BYTES;
  const upText = upSystem + upTools + convBytes;
  return { upText, upSystem, upTools, upConversation: upText - upSystem - upTools };
}

// ── 与 traffic.js 同形的代表对象 / 字节公式 ──
const textBlock = (text) => ({ type: "text", text });
const thinkBlock = (thinking) => ({ type: "thinking", thinking });
const callBlock = (name, arguments_) => ({ type: "toolCall", name, arguments: arguments_ });

// 一条 message 在请求体里的代表对象序列化字节（图片块不进这里）。
function upBytes(role, content, toolCallId) {
  const obj = { role, content };
  if (role === "toolResult" && toolCallId != null) obj.tool_call_id = toolCallId;
  return jsonBytes(obj);
}

// 下载 = 正文内容字节 + max(output, reasoning) 个 token 的 SSE 外壳。
function downBytes(contentText, usage) {
  if (!usage) return contentText;
  const tok = (v) => (typeof v === "number" ? v : (v && typeof v === "object" ? (v.totalTokens || 0) : 0));
  const frames = Math.max(tok(usage.output), tok(usage.reasoning));
  return contentText + frames * SSE_ENVELOPE_BYTES_PER_TOKEN;
}

test("简单链：第二笔调用的上下文是 system + 它之前的全部消息（按请求体序列化），下载含 SSE 外壳", () => {
  const sys = sysEntry("sys", null, { preamble: "你是助手", cwd: "<cwd>D:/Agent</cwd>" }, [{ name: "read", description: "读文件" }]);
  const u1 = msg("u1", "sys", "user", [textBlock("你好，世界")]);
  const a1Content = [
    { type: "thinking", thinking: "先想一下" },
    { type: "text", text: "调用工具" },
    { type: "toolCall", id: "call_1", name: "read", arguments: { path: "D:/Agent/readme.md" } },
  ];
  const a1 = assistantCall("a1", "u1", a1Content);
  const tr1 = msg("tr1", "a1", "toolResult", [textBlock("文件内容：42")], { toolCallId: "call_1", toolName: "read" });
  const a2Content = [
    { type: "thinking", thinking: "再想想" },
    { type: "text", text: "完成了" },
    { type: "toolCall", id: "call_2", name: "todo_write", arguments: { ok: true, items: ["甲"] } },
  ];
  const a2 = assistantCall("a2", "tr1", a2Content);

  // 故意不按行序传：上下文只能沿 parentId 走，不能靠数组顺序
  const { byCall, media } = computeSessionTraffic([a2, tr1, a1, u1, sys]);

  const u1Up = upBytes("user", [textBlock("你好，世界")]);
  const a1Up = upBytes("assistant", [thinkBlock("先想一下"), textBlock("调用工具"), callBlock("read", { path: "D:/Agent/readme.md" })]);
  const tr1Up = upBytes("toolResult", [textBlock("文件内容：42")], "call_1");

  const a1Down = downBytes(
    bytes("先想一下") + bytes("调用工具") + jsonBytes({ path: "D:/Agent/readme.md" }),
    DEFAULT_USAGE,
  );
  const a2Down = downBytes(
    bytes("再想想") + bytes("完成了") + jsonBytes({ ok: true, items: ["甲"] }),
    DEFAULT_USAGE,
  );

  assert.equal(byCall.size, 2);
  assert.deepEqual(byCall.get("a1"), { ...upExpected(sys, u1Up), upImage: 0, downText: a1Down });
  assert.deepEqual(byCall.get("a2"), {
    ...upExpected(sys, u1Up + a1Up + tr1Up),
    upImage: 0,
    downText: a2Down,
  });
  // 拆账三项之和恒等于总上传文本；两个基线常量之和仍是旧的 85 KB。
  for (const v of byCall.values()) {
    assert.equal(v.upSystem + v.upTools + v.upConversation, v.upText);
  }
  assert.equal(UNLOGGED_SYSTEM_PROMPT_BYTES + UNLOGGED_TOOLS_BYTES, UNLOGGED_SYSTEM_BYTES);
  assert.equal(UNLOGGED_SYSTEM_BYTES, 85 * 1024, "拆开后的两个常量之和仍是旧的 85 KB 基线");
  assert.equal(media.size, 0);
});

test("多模态：图片按 base64/内联 data + data URL 外壳计入 upImage，不进 stringify；正文按序列化字节", () => {
  const sys = sysEntry("sys", null, { preamble: "图片助手" }, [{ name: "screenshot" }]);
  const u1 = msg("u1", "sys", "user", [
    textBlock("看图回答问题"),
    {
      type: "text",
      text: "[图片]",
      hanaImage: { version: 1, occurrenceId: "u1:1", assetRevisionId: "rev", fileId: "sf_1", mimeType: "image/png", encodedBytes: 116411, source: "user" },
    },
  ]);
  const a1 = assistantCall("a1", "u1", [{ type: "toolCall", id: "call_1", name: "screenshot", arguments: {} }]);
  const tr1 = msg("tr1", "a1", "toolResult", [
    textBlock("截图结果"),
    { type: "text", text: "[图片]", hanaImage: { encodedBytes: 1563, mimeType: "image/png", source: "tool" } },
    // 旧格式图片块：data 本身就是内联 base64
    { type: "image", mimeType: "image/png", data: "QUJDREVGRw==" },
  ], { toolCallId: "call_1", toolName: "screenshot" });
  const a2 = assistantCall("a2", "tr1", [textBlock("看到了 3 张图")]);

  const { byCall } = computeSessionTraffic([sys, u1, a1, tr1, a2]);
  const s = sysBytesOf(sys);

  assert.equal(bytes("看图回答问题"), 18, "6 个汉字是 18 字节，不是 6");
  // 图片块带 hanaImage / 旧格式 image：代表对象里只剩文本块
  const u1Up = upBytes("user", [textBlock("看图回答问题"), textBlock("[图片]")]);
  const a1Up = upBytes("assistant", [callBlock("screenshot", {})]);
  const tr1Up = upBytes("toolResult", [textBlock("截图结果"), textBlock("[图片]")], "call_1");

  const img1 = b64(116411) + IMAGE_ENVELOPE_BYTES;
  const img2 = b64(1563) + IMAGE_ENVELOPE_BYTES;
  const img3 = bytes("QUJDREVGRw==") + IMAGE_ENVELOPE_BYTES;
  assert.equal(byCall.get("a1").upImage, img1);
  assert.equal(byCall.get("a2").upImage, img1 + img2 + img3);
  assert.equal(
    byCall.get("a1").upSystem + byCall.get("a1").upTools + byCall.get("a1").upConversation,
    byCall.get("a1").upText,
    "图片不进拆账，三项之和仍等于 upText",
  );
  assert.equal(
    byCall.get("a2").upText,
    s + UNLOGGED_SYSTEM_BYTES + u1Up + a1Up + tr1Up,
  );
  assert.equal(
    byCall.get("a1").downText,
    downBytes(jsonBytes({}), DEFAULT_USAGE),
  );
  assert.equal(byCall.get("a2").downText, downBytes(bytes("看到了 3 张图"), DEFAULT_USAGE));
});

test("序列化膨胀：引号、换行、反斜杠与中文按 JSON.stringify 后的字节计，而不是裸文本字节", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const tricky = '他说"你好"\n路径 C:\\tmp\\甲';
  const u1 = msg("u1", "sys", "user", [textBlock(tricky)]);
  const a1 = assistantCall("a1", "u1", [textBlock("收到")]);
  // 第二条调用沿同一前缀：前缀节点只累计一次
  const a2 = assistantCall("a2", "a1", [textBlock("再收到")]);

  const { byCall } = computeSessionTraffic([sys, u1, a1, a2]);
  const s = sysBytesOf(sys);
  const u1Up = upBytes("user", [textBlock(tricky)]);
  const rawTricky = bytes(tricky);
  assert.ok(u1Up > rawTricky + 30, `序列化字节 ${u1Up} 应明显大于裸文本字节 ${rawTricky}`);

  const a1Up = upBytes("assistant", [textBlock("收到")]);
  assert.equal(byCall.get("a1").upText, s + UNLOGGED_SYSTEM_BYTES + u1Up);
  assert.equal(byCall.get("a2").upText, s + UNLOGGED_SYSTEM_BYTES + u1Up + a1Up);
  // 两条调用的差值只含中间那条节点，没有重复累计前缀或基线
  assert.equal(byCall.get("a2").upText - byCall.get("a1").upText, a1Up);
});

test("系统提示基线：每次调用只加一次 85 KB 基线，不在链节点里重复，失败尝试同样带", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const u1 = msg("u1", "sys", "user", [textBlock("问")]);
  const a1 = assistantCall("a1", "u1", [textBlock("答")]);
  const aFail = assistantCall("a2", "a1", [textBlock("失败答")], { input: 10, output: 0 });
  aFail.message.stopReason = "error";
  const a3 = assistantCall("a3", "a2", [textBlock("再答")]);

  const { byCall } = computeSessionTraffic([sys, u1, a1, aFail, a3]);
  const s = sysBytesOf(sys);
  const u1Up = upBytes("user", [textBlock("问")]);
  const a1Up = upBytes("assistant", [textBlock("答")]);
  const failUp = upBytes("assistant", [textBlock("失败答")]);

  assert.equal(byCall.get("a1").upText, s + UNLOGGED_SYSTEM_BYTES + u1Up);
  assert.equal(byCall.get("a2").upText, s + UNLOGGED_SYSTEM_BYTES + u1Up + a1Up);
  assert.equal(byCall.get("a2").failed, true);
  assert.equal(byCall.get("a3").upText, s + UNLOGGED_SYSTEM_BYTES + u1Up + a1Up + failUp);
  // 相邻两次调用之间只差中间节点的字节：基线没有叠第二次
  assert.equal(byCall.get("a3").upText - byCall.get("a2").upText, failUp);

  // 只有 system 父节点时：上传正好是 system sections/tools + 基线
  const bare = assistantCall("bare", "sys", [textBlock("答")]);
  const bareTraffic = computeSessionTraffic([sys, bare]).byCall.get("bare");
  assert.equal(bareTraffic.upText, s + UNLOGGED_SYSTEM_BYTES);
});

test("SSE 外壳：downText = 正文内容字节 + max(output, reasoning) * 120；output 为 0 只剩正文", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const a0 = assistantCall("a0", "sys", [textBlock("甲")], { input: 10, output: 0, reasoning: 0, totalTokens: 10 });
  const a1 = assistantCall("a1", "sys", [textBlock("乙")], { input: 10, output: 5, reasoning: 40, totalTokens: 10 });

  const { byCall } = computeSessionTraffic([sys, a0, a1]);
  assert.equal(byCall.get("a0").downText, bytes("甲"), "output 为 0 时只有正文内容字节");
  assert.equal(byCall.get("a1").downText, bytes("乙") + 40 * SSE_ENVELOPE_BYTES_PER_TOKEN, "reasoning 大于 output 时按 reasoning 算帧");
});

test("压缩：命中 firstKeptEntryId 时只计 summary + 保留尾部 + 压缩后消息 + system + 基线", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, [{ name: "read" }]);
  const h1 = msg("h1", "sys", "user", [textBlock("被压缩掉的历史")]);
  const a1 = msg("a1", "h1", "assistant", [textBlock("被压缩掉的回答")]);
  const c1 = { type: "custom", customType: "note", id: "c1", parentId: "a1", timestamp: TS, data: { text: "保留起点" } };
  const h2 = msg("h2", "c1", "user", [textBlock("保留尾部一")]);
  const h3 = msg("h3", "h2", "user", [textBlock("保留尾部二")]);
  const summary = "压缩摘要：之前讨论了甲和乙";
  const comp = compaction("comp", "h3", summary, "c1", {
    systemMessage: { role: "system", content: "压缩条目里的系统消息不该被算进去".repeat(100) },
    details: { budget: { fixed: 25282, history: 5263, tail: 12767 } },
  });
  const u4 = msg("u4", "comp", "user", [textBlock("压缩后的问题")]);
  const a4 = assistantCall("a4", "u4", [textBlock("压缩后的回答")]);

  const { byCall } = computeSessionTraffic([sys, h1, a1, c1, h2, h3, comp, u4, a4]);
  assert.equal(
    byCall.get("a4").upText,
    sysBytesOf(sys) +
      UNLOGGED_SYSTEM_BYTES +
      bytes(summary) +
      upBytes("user", [textBlock("保留尾部一")]) +
      upBytes("user", [textBlock("保留尾部二")]) +
      upBytes("user", [textBlock("压缩后的问题")]),
  );
});

test("压缩：找不到 firstKeptEntryId 时只计 summary 与压缩后消息", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const h1 = msg("h1", "sys", "user", [textBlock("旧历史")]);
  const comp = compaction("comp", "h1", "只有摘要", "missing-id");
  const u2 = msg("u2", "comp", "user", [textBlock("新问题")]);
  const a2 = assistantCall("a2", "u2", [textBlock("新回答")]);

  const { byCall } = computeSessionTraffic([sys, h1, comp, u2, a2]);
  assert.equal(
    byCall.get("a2").upText,
    sysBytesOf(sys) + UNLOGGED_SYSTEM_BYTES + bytes("只有摘要") + upBytes("user", [textBlock("新问题")]),
  );
});

test("连续两次压缩：第二次只算自己的 summary 与尾部，不再回看第一次的结果", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, [{ name: "read" }]);
  const h1 = msg("h1", "sys", "user", [textBlock("很早的历史")]);
  const c1 = { type: "custom", customType: "note", id: "c1", parentId: "h1", timestamp: TS, data: {} };
  const h2 = msg("h2", "c1", "user", [textBlock("第一次保留的尾部")]);
  const s1 = "第一次摘要";
  const comp1 = compaction("comp1", "h2", s1, "c1");
  const u3 = msg("u3", "comp1", "user", [textBlock("第一次压缩后的问题")]);
  const a3 = assistantCall("a3", "u3", [textBlock("第一次压缩后的回答")]);
  const u4 = msg("u4", "a3", "user", [textBlock("第二次压缩前的问题")]);
  const s2 = "第二次摘要";
  const comp2 = compaction("comp2", "u4", s2, "a3");
  const u5 = msg("u5", "comp2", "user", [textBlock("第二次压缩后的问题")]);
  const a5 = assistantCall("a5", "u5", [textBlock("最终回答")]);

  const { byCall } = computeSessionTraffic([sys, h1, c1, h2, comp1, u3, a3, u4, comp2, u5, a5]);
  const s = sysBytesOf(sys);

  assert.equal(
    byCall.get("a3").upText,
    s + UNLOGGED_SYSTEM_BYTES + bytes(s1) + upBytes("user", [textBlock("第一次保留的尾部")]) + upBytes("user", [textBlock("第一次压缩后的问题")]),
  );
  // 第二次压缩的尾部：从 comp2.parentId(u4) 走到 a3（含），即 u4 + a3 的回答
  assert.equal(
    byCall.get("a5").upText,
    s + UNLOGGED_SYSTEM_BYTES + bytes(s2) +
      upBytes("user", [textBlock("第二次压缩前的问题")]) +
      upBytes("assistant", [textBlock("第一次压缩后的回答")]) +
      upBytes("user", [textBlock("第二次压缩后的问题")]),
  );
});

test("分叉复制：复制进新文件的祖先节点属于后续调用的上下文", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, [{ name: "read" }]);
  const u1 = msg("u1", "sys", "user", [textBlock("父会话的问题")]);
  const a1 = assistantCall("a1", "u1", [textBlock("父会话的回答")]);
  const u2 = msg("u2", "a1", "user", [textBlock("子会话的新问题")]);
  const a2 = assistantCall("a2", "u2", [textBlock("子会话的新回答")]);

  const parentFile = computeSessionTraffic([sys, u1, a1]);
  const childFile = computeSessionTraffic([sys, u1, a1, u2, a2]); // 复制来的祖先 + 新消息
  const s = sysBytesOf(sys);

  assert.deepEqual(childFile.byCall.get("a1"), parentFile.byCall.get("a1"));
  assert.equal(
    childFile.byCall.get("a2").upText,
    s + UNLOGGED_SYSTEM_BYTES +
      upBytes("user", [textBlock("父会话的问题")]) +
      upBytes("assistant", [textBlock("父会话的回答")]) +
      upBytes("user", [textBlock("子会话的新问题")]),
  );
});

test("失败尝试也进 byCall（带 failed:true），上传与成功调用同口径，下载按 usage 加 SSE 外壳", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const u1 = msg("u1", "sys", "user", [textBlock("问题一")]);
  const aErr = assistantCall("a-err", "u1", [textBlock("失败输出")], { input: 10 });
  aErr.message.stopReason = "error";
  const aFlag = assistantCall("a-flag", "a-err", [textBlock("标志失败")]);
  aFlag.message.isError = true;
  const aMsg = assistantCall("a-msg", "a-flag", [textBlock("消息失败")]);
  aMsg.message.errorMessage = "boom";
  const aNoUsage = msg("a-nousage", "a-msg", "assistant", [textBlock("没有用量")]);
  const u2 = msg("u2", "a-nousage", "user", [textBlock("问题二")]);
  const aOk = assistantCall("a-ok", "u2", [textBlock("成功回答")]);

  const { byCall } = computeSessionTraffic([sys, u1, aErr, aFlag, aMsg, aNoUsage, u2, aOk]);
  const s = sysBytesOf(sys);
  const u1Up = upBytes("user", [textBlock("问题一")]);
  const errUp = upBytes("assistant", [textBlock("失败输出")]);
  const flagUp = upBytes("assistant", [textBlock("标志失败")]);
  const msgUp = upBytes("assistant", [textBlock("消息失败")]);
  const noUsageUp = upBytes("assistant", [textBlock("没有用量")]);
  const u2Up = upBytes("user", [textBlock("问题二")]);

  // 失败尝试全部进 byCall；没有 usage 的成功调用（a-nousage）仍不进
  assert.deepEqual([...byCall.keys()], ["a-err", "a-flag", "a-msg", "a-ok"]);
  assert.deepEqual(byCall.get("a-err"), {
    ...upExpected(sys, u1Up),
    upImage: 0,
    downText: downBytes(bytes("失败输出"), { input: 10 }), // output 未报 → 只剩正文
    failed: true,
  });
  assert.deepEqual(byCall.get("a-flag"), {
    ...upExpected(sys, u1Up + errUp),
    upImage: 0,
    downText: downBytes(bytes("标志失败"), DEFAULT_USAGE),
    failed: true,
  });
  assert.deepEqual(byCall.get("a-msg"), {
    ...upExpected(sys, u1Up + errUp + flagUp),
    upImage: 0,
    downText: downBytes(bytes("消息失败"), DEFAULT_USAGE),
    failed: true,
  });
  // 成功调用的上下文照常包含失败尝试的正文
  assert.deepEqual(byCall.get("a-ok"), {
    ...upExpected(sys, u1Up + errUp + flagUp + msgUp + noUsageUp + u2Up),
    upImage: 0,
    downText: downBytes(bytes("成功回答"), DEFAULT_USAGE),
  });
  assert.equal("failed" in byCall.get("a-ok"), false, "成功调用不带 failed 字段");
});

test("失败尝试没有 usage：仍进 byCall，下载只算正文内容字节，上传含上下文与基线", () => {
  const sys = sysEntry("sys", null, { preamble: "系统" }, []);
  const u1 = msg("u1", "sys", "user", [textBlock("问")]);
  const f = msg("f", "u1", "assistant", [textBlock("断了")], { stopReason: "error" });

  const { byCall } = computeSessionTraffic([sys, u1, f]);
  assert.deepEqual(byCall.get("f"), {
    ...upExpected(sys, upBytes("user", [textBlock("问")])),
    upImage: 0,
    downText: bytes("断了"),
    failed: true,
  });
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
  const u = msg("u", "ghost", "user", [textBlock("孤儿消息")]);
  const a = assistantCall("a", "u", [textBlock("回答")]);
  const { byCall } = computeSessionTraffic([sys, u, a]);
  assert.equal(
    byCall.get("a").upText,
    sysBytesOf(sys) + UNLOGGED_SYSTEM_BYTES + upBytes("user", [textBlock("孤儿消息")]),
  );

  // 重复 id：不抛错，仍给出有限的非负整数
  const dup1 = msg("dup", null, "user", [textBlock("甲")]);
  const dup2 = msg("dup", null, "user", [textBlock("乙乙")]);
  const ac = assistantCall("ac", "dup", [textBlock("答")]);
  const r = computeSessionTraffic([sys, dup1, dup2, ac]);
  for (const v of Object.values(r.byCall.get("ac"))) {
    assert.ok(Number.isInteger(v) && v >= 0);
  }

  // 环：na 的 parentId 是 nb，nb 的 parentId 是 na
  const na = msg("na", "nb", "user", [textBlock("环甲")]);
  const nb = msg("nb", "na", "user", [textBlock("环乙")]);
  const ac2 = assistantCall("ac2", "na", [textBlock("环答")]);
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
