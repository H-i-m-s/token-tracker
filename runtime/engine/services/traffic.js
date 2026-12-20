// 模型调用的网络流量：按本机会话原文的 UTF-8 字节推断上传 / 下载，不拿 token 乘系数。
//
// ── 为什么数原文 ──
// 一次请求上传的是上下文里的文本、工具定义与图片，下载回来的是模型这次新写出的
// thinking / text / toolCall。用 token 估流量就得乘一个系数，但实测同一份会话里
// 「本地内容字节 / 报出的输入 token」在 1.85～5.9 之间宽幅波动，任何固定系数都不成立。
// 会话文件是逐字节落盘的，直接数它。
//
// ── 上下文怎么重建 ──
// 不按文件行序，沿 parentId 往上走：一次请求的上下文就是它自己之前那条链。
//   · 链上的每条非 system message 节点，按请求体形状组装成代表对象再 JSON.stringify
//     数 UTF-8 字节（引号、换行、反斜杠的转义与键名、数组逗号都自然计入），不再把
//     text / thinking / toolCall 的裸字符长度直接相加。
//     图片块不参与 stringify：hanaImage / 旧格式 image 从代表对象里剔掉，图片字节另加。
//     hanaImage 线上按 base64 传，字节 = ceil(encodedBytes / 3) * 4；旧格式 image 的 data
//     已是内联 base64，按 data 的字节计；每张再各加 IMAGE_ENVELOPE_BYTES 的 data URL 外壳。
//   · system 消息的 sections 与 toolsAdded 是每次请求都带上的系统提示与工具定义，
//     按文件合计一次、加到每一次调用的上传里；链上遇到 system 节点时正文记 0，避免重复。
//     多个 system 消息（运行中补发 cwd 变化 / 新增工具）各自只带增量，全部相加。
//     sections 的 JSON 字节归系统提示词（upSystem），toolsAdded 的 JSON 字节归工具定义
//     （upTools），上下文链上的普通消息字节归会话内容（upConversation）。
//     会话文件不落完整系统提示与完整工具定义，每次调用另有基线（见下方两个常量）。
//   · 其他类型的节点（custom / custom_message / model_change …）不上传，记 0 但继续往上走。
//   · compaction 把更早的历史压成 summary：走到它就把 summary 加上，再补上从
//     compaction.parentId 到 firstKeptEntryId（含）那一段保留的尾部，然后停止；
//     找不到 firstKeptEntryId 就只算 summary。更早的历史已被摘要取代，不再计。
//     压缩条目自带的 systemMessage / details 不上传，不取字节。
//   · fork 出来的会话文件会把父会话的历史整行复制进来，id 原样保留：只要这些节点在这个
//     文件里，就照常属于上下文（跨文件去重是扫描器 entry_owner 的事，这里不做）。
//
// ── 下载 ──
// 正文内容字节（thinking / text / toolCall arguments）之外，流式响应每帧还带 SSE 骨架
// （id、model、choices、delta…）：每次调用按 max(output, reasoning) 个 token 乘
// SSE_ENVELOPE_BYTES_PER_TOKEN 加外壳。
//
// ── 失败尝试 ──
// 失败 / 取消 / 被换线的尝试一样把整份请求体发出去了：照样进 byCall（带 failed: true），
// 上传与成功调用同口径，下载有 usage 按同一公式、没有 usage 只算正文内容字节。
//
// ── 性能 ──
// 全量要扫近两千个会话文件，每个节点「从它往上走到上下文边界为止的累计字节」只算一次
// 并记住（代表对象的序列化也按 entry 记忆化）；后续调用沿父链走到已算过的节点直接复用，
// 整体近似线性。全程循环，不递归。
import fs from "node:fs";

const MEDIA_TYPES = new Set(["image-generation", "video-generation", "audio-generation"]);
const ZERO = { text: 0, image: 0 };
// v2：新增 upSystem / upTools / upConversation 拆账，累加器状态把 sysBytes 拆成 systemPromptBytes + toolsBytes。
export const TRAFFIC_STATE_VERSION = 2;

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function isIdKey(v) {
  return typeof v === "string" || isFiniteNum(v) || typeof v === "boolean";
}

function idOrNull(v) {
  return isIdKey(v) ? v : null;
}

function isParentId(v) {
  return v === null || isIdKey(v);
}

// 会话文件不落完整系统提示与完整工具定义：线上每次还带一份不落盘的基线。
// 按实测，每调用 system ≈ 65 KB、tools ≈ 43 KB，会话里能数到的约 23 KB，差额约 85 KB。
// 这里把原来的 85 KB 基线拆成系统提示词与工具定义两块：42 KB + 43 KB = 85 KB，总和与旧口径完全一致。
// 属于估算项：Hana 改提示词或工具定义后会漂，改口径时重新量一次。
const UNLOGGED_SYSTEM_PROMPT_BYTES = 42 * 1024;
const UNLOGGED_TOOLS_BYTES = 43 * 1024;

// 每张图片在请求体里还要套一层 data URL 的键名与 mime 前缀（如
// {"type":"image_url","image_url":{"url":"data:image/jpeg;base64,"…}}），约 80 字节；
// 图片本身的 base64 / 内联 data 字节另算。
const IMAGE_ENVELOPE_BYTES = 80;

// OpenAI 兼容流的一帧 SSE：`data: ` 前缀 + 一帧 JSON（id、created、model、choices、delta…）+ 空行，
// 典型骨架 180 字节上下；平均约 1.5 个 token 一帧，折成每个输出 token 约 120 字节外壳。
// 只数外壳，正文内容字节另加。思考（reasoning_content 键更长）与工具参数分片同样成帧。
const SSE_ENVELOPE_BYTES_PER_TOKEN = 120;

function utf8Bytes(s) {
  return typeof s === "string" && s.length ? Buffer.byteLength(s, "utf8") : 0;
}

function jsonBytes(v) {
  if (v === undefined) return 0;
  try {
    const s = JSON.stringify(v);
    return typeof s === "string" ? Buffer.byteLength(s, "utf8") : 0;
  } catch {
    return 0;
  }
}

function base64Bytes(encodedBytes) {
  const n = Number(encodedBytes);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.ceil(n / 3) * 4;
}

// 正文文本字节（下载用）：thinking / text / toolCall arguments 按原样相加，不套请求体 JSON 外壳。
function contentTextBytes(content) {
  if (typeof content === "string") return utf8Bytes(content);
  if (!Array.isArray(content)) return 0;
  let text = 0;
  for (const block of content) {
    if (typeof block === "string") {
      text += utf8Bytes(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    switch (block.type) {
      case "text":
        text += utf8Bytes(block.text);
        break;
      case "thinking":
        text += utf8Bytes(block.thinking);
        break;
      case "toolCall":
        text += jsonBytes(block.arguments);
        break;
      default:
        break;
    }
  }
  return text;
}

// 图片字节：hanaImage 按 base64、旧格式 image 按内联 data，每张再加 data URL 外壳。
function imageBytesOfContent(content) {
  if (!Array.isArray(content)) return 0;
  let image = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.hanaImage) {
      image += base64Bytes(block.hanaImage.encodedBytes) + IMAGE_ENVELOPE_BYTES;
    } else if (block.type === "image" && typeof block.data === "string") {
      image += utf8Bytes(block.data) + IMAGE_ENVELOPE_BYTES;
    }
  }
  return image;
}

// 请求体里一个 content 块的代表对象；图片块返回 undefined（剔掉，图片字节另算）。
function representativeBlock(block) {
  if (typeof block === "string") return block;
  if (!block || typeof block !== "object") return undefined;
  switch (block.type) {
    case "text":
      return { type: "text", text: block.text };
    case "thinking":
      return { type: "thinking", thinking: block.thinking };
    case "toolCall":
      return { type: "toolCall", name: block.name, arguments: block.arguments };
    case "image":
      // 旧格式图片块（data 是内联 base64）；带 hanaImage 的图片块也一样：都不进 stringify。
      return undefined;
    default: {
      // 未知块：保留原对象里除图片 meta 外的可 JSON 化字段。
      const copy = {};
      for (const k of Object.keys(block)) {
        if (k === "hanaImage") continue;
        copy[k] = block[k];
      }
      return copy;
    }
  }
}

// 按请求体形状组装一条 message 的代表对象：{ role, content: [...] }，toolResult 带 tool_call_id。
function representativeMessage(message) {
  const out = { role: message.role, content: [] };
  const content = message.content;
  if (typeof content === "string") {
    out.content = content;
  } else if (Array.isArray(content)) {
    const blocks = [];
    for (const block of content) {
      const rep = representativeBlock(block);
      if (rep !== undefined) blocks.push(rep);
    }
    out.content = blocks;
  }
  if (message.role === "toolResult" && message.toolCallId != null) out.tool_call_id = message.toolCallId;
  return out;
}

// 链上的一条 message 贡献多少：system 统一由文件级合计，链上记 0。
// 文本按代表对象 JSON.stringify 后的字节，图片另算。
function messageBytes(entry) {
  if (!entry || entry.type !== "message" || !entry.message) return ZERO;
  const m = entry.message;
  if (m.role === "system") return ZERO;
  return { text: jsonBytes(representativeMessage(m)), image: imageBytesOfContent(m.content) };
}

function tokVal(v) {
  if (v == null) return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "object") {
    const n = v.totalTokens;
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function defaultFileSize(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

/**
 * 增量累加器：按会话文件行序 add(entry)，只保留轻量索引，finish() 产出与
 * 旧 computeSessionTraffic 同形状的 { byCall, media }。
 *
 * @param {{ getFileSize?: (filePath: string) => number }} [options]
 * @returns {{
 *   add: (entry: object) => void,
 *   finish: () => {
 *     byCall: Map<string, { upText: number, upSystem: number, upTools: number, upConversation: number, upImage: number, downText: number, failed?: true }>,
 *     media: Map<string, number>,
 *   },
 * }}
 */
export function createSessionTrafficAccumulator(options = {}) {
  const getFileSize = typeof options.getFileSize === "function" ? options.getFileSize : defaultFileSize;
  // fileSize 的缓存只活在一次 finish 里：同一个文件路径可能在不同回执中重复列出。
  let sizeCache = null;

  // 文件级合计：sections 归系统提示词、toolsAdded 归工具定义。
  let systemPromptBytes = 0;
  let toolsBytes = 0;
  // id → 轻量节点：只留 type / parentId / 代表对象字节 / compaction 摘要信息。
  // 同一文件里 id 重复时以先出现的为准（与旧实现 byId 一致），不抛错。
  const byId = new Map();
  // 每次调用（含失败尝试）的轻量描述，按文件行序；finish 时沿 parentId 算上下文。
  const calls = [];
  // 生成媒体回执：只留 id 与列出文件的路径，finish 时读大小。
  const mediaEntries = [];
  let finished = null;

  function add(e) {
    if (!e || typeof e !== "object") return;
    // 续扫：追加 entry 后旧 finish() 结果失效，下次 finish 从轻量元数据重算。
    finished = null;

    // system 消息的 sections + toolsAdded 按文件合计一次，加到每次调用上传里。
    if (e.type === "message" && e.message && e.message.role === "system") {
      systemPromptBytes += jsonBytes(e.message.sections);
      toolsBytes += jsonBytes(e.message.toolsAdded);
    }

    if (e.id != null && !byId.has(e.id)) {
      const node = { type: e.type, parentId: e.parentId, text: 0, image: 0 };
      if (e.type === "message") {
        const b = messageBytes(e);
        node.text = b.text;
        node.image = b.image;
      } else if (e.type === "compaction") {
        node.summaryBytes = utf8Bytes(e.summary);
        node.firstKeptEntryId = e.firstKeptEntryId;
      }
      byId.set(e.id, node);
    }

    if (e.type === "message" && e.message && e.message.role === "assistant" && e.id != null) {
      const m = e.message;
      const failed = m.stopReason === "error" || m.isError === true || !!m.errorMessage;
      if (m.usage || failed) {
        // 流式响应按帧收：外壳按输出 token 数（reasoning 可能已含在 output 里，取大值避免漏帧）。
        const output = m.usage ? Math.max(tokVal(m.usage.output), tokVal(m.usage.reasoning)) : 0;
        calls.push({
          id: e.id,
          parentId: e.parentId,
          contentBytes: contentTextBytes(m.content),
          output,
          failed,
        });
      }
    }

    if (e.type === "custom" && e.customType === "hana-deferred-result" && e.id != null) {
      const d = e.data;
      if (!d || d.status !== "success" || !MEDIA_TYPES.has(d.type)) return;
      const files = d.result?.sessionFiles;
      if (!Array.isArray(files)) return;
      const paths = [];
      for (const item of files) {
        paths.push(item && typeof item === "object" ? item.filePath : null);
      }
      mediaEntries.push({ id: e.id, paths });
    }
  }

  function fileSize(fp) {
    if (typeof fp !== "string" || !fp) return 0;
    if (sizeCache.has(fp)) return sizeCache.get(fp);
    let n = 0;
    try {
      n = Number(getFileSize(fp));
    } catch {
      n = 0;
    }
    if (!Number.isFinite(n) || n <= 0) n = 0;
    sizeCache.set(fp, n);
    return n;
  }

  function finalize() {
    // 节点 id → 从它往上走到上下文边界为止的累计字节（含它自己）。
    const memo = new Map();

    // 压缩保留的尾部：从 compaction.parentId 往上走到 firstKeptEntryId（含），
    // 只数这一段里的 message；找不到 firstKeptEntryId 返回 null。
    function tailBytes(startId, keptId) {
      if (startId == null || keptId == null) return null;
      let text = 0;
      let image = 0;
      let cur = startId;
      const seen = new Set();
      while (cur != null && byId.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        const node = byId.get(cur);
        if (node.type === "message") {
          text += node.text;
          image += node.image;
        }
        if (cur === keptId) return { text, image };
        cur = node.parentId;
      }
      return null;
    }

    function compactionBytes(comp) {
      let text = comp.summaryBytes;
      let image = 0;
      const kept = comp.firstKeptEntryId;
      if (kept != null) {
        const tail = tailBytes(comp.parentId, kept);
        if (tail) {
          text += tail.text;
          image += tail.image;
        }
      }
      return { text, image };
    }

    // 从 startId 开始沿 parentId 往上累计，迭代展开 + 记忆化；遇环截断。
    function contextFrom(startId) {
      if (startId == null || !byId.has(startId)) return ZERO;
      if (memo.has(startId)) return memo.get(startId);

      const path = [];
      const onPath = new Set();
      let base = ZERO;
      let cur = startId;
      while (cur != null && byId.has(cur)) {
        if (memo.has(cur)) {
          base = memo.get(cur);
          break;
        }
        if (onPath.has(cur)) {
          base = ZERO;
          break;
        }
        const node = byId.get(cur);
        if (node.type === "compaction") {
          base = compactionBytes(node);
          memo.set(cur, base);
          break;
        }
        onPath.add(cur);
        path.push(cur);
        cur = node.parentId;
      }

      let acc = base;
      for (let i = path.length - 1; i >= 0; i--) {
        const id = path[i];
        const node = byId.get(id);
        const c = node.type === "message" ? node : ZERO;
        acc = { text: acc.text + c.text, image: acc.image + c.image };
        memo.set(id, acc);
      }
      return memo.get(startId) ?? ZERO;
    }

    // 每次调用（含失败尝试）：assistant、有效调用必须有 usage，失败尝试没有 usage 也计入。
    // 上下文从它自己的 parentId 起算，它自己的正文属于这次下载。
    // 先算总 upText，再取整 system / tools，conversation = upText - system - tools：
    // 三项之和恒等于 upText（不让各项四舍五入后凑不回总数）。
    const byCall = new Map();
    for (const c of calls) {
      const ctx = contextFrom(c.parentId);
      const upText = Math.round(
        systemPromptBytes + toolsBytes + UNLOGGED_SYSTEM_PROMPT_BYTES + UNLOGGED_TOOLS_BYTES + ctx.text
      );
      const upSystem = Math.round(systemPromptBytes + UNLOGGED_SYSTEM_PROMPT_BYTES);
      const upTools = Math.round(toolsBytes + UNLOGGED_TOOLS_BYTES);
      const value = {
        upText,
        upSystem,
        upTools,
        upConversation: upText - upSystem - upTools,
        upImage: Math.round(ctx.image),
        downText: Math.round(c.contentBytes + c.output * SSE_ENVELOPE_BYTES_PER_TOKEN),
      };
      if (c.failed) value.failed = true;
      byCall.set(c.id, value);
    }

    // 生成媒体回执：成功、是媒体类、列出 sessionFiles；文件大小由回调给，读不到算 0。
    const media = new Map();
    sizeCache = new Map();
    for (const rec of mediaEntries) {
      let total = 0;
      for (const fp of rec.paths) total += fileSize(fp);
      if (total > 0) media.set(rec.id, Math.round(total));
    }

    return { byCall, media };
  }

  function finish() {
    if (!finished) finished = finalize();
    return finished;
  }

  // 续扫状态落盘用：把所有私有 Map / 数组换成纯 JSON，id 保留类型（数组存对，不转成对象键）。
  function snapshot() {
    const nodes = [];
    for (const [id, node] of byId) {
      const out = {
        type: typeof node.type === "string" ? node.type : null,
        parentId: idOrNull(node.parentId),
        text: isFiniteNum(node.text) ? node.text : 0,
        image: isFiniteNum(node.image) ? node.image : 0,
      };
      if (node.type === "compaction") {
        out.summaryBytes = isFiniteNum(node.summaryBytes) ? node.summaryBytes : 0;
        out.firstKeptEntryId = idOrNull(node.firstKeptEntryId);
      }
      nodes.push([id, out]);
    }
    return {
      version: TRAFFIC_STATE_VERSION,
      systemPromptBytes: isFiniteNum(systemPromptBytes) ? systemPromptBytes : 0,
      toolsBytes: isFiniteNum(toolsBytes) ? toolsBytes : 0,
      byId: nodes,
      calls: calls.map((c) => ({
        id: c.id,
        parentId: idOrNull(c.parentId),
        contentBytes: isFiniteNum(c.contentBytes) ? c.contentBytes : 0,
        output: isFiniteNum(c.output) ? c.output : 0,
        failed: !!c.failed,
      })),
      mediaEntries: mediaEntries.map((m) => ({
        id: m.id,
        paths: m.paths.map((p) => (typeof p === "string" ? p : null)),
      })),
    };
  }

  // 校验通过后原子替换内部状态；坏数据返回 false 且不改动现有累加器。
  function restore(saved) {
    try {
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
      if (saved.version !== TRAFFIC_STATE_VERSION) return false;
      if (!isFiniteNum(saved.systemPromptBytes) || !isFiniteNum(saved.toolsBytes)) return false;
      if (!Array.isArray(saved.byId) || !Array.isArray(saved.calls) || !Array.isArray(saved.mediaEntries)) return false;

      const nextById = new Map();
      for (const item of saved.byId) {
        if (!Array.isArray(item) || item.length !== 2) return false;
        const [id, node] = item;
        if (!isIdKey(id) || nextById.has(id)) return false;
        if (!node || typeof node !== "object" || Array.isArray(node)) return false;
        if (node.type !== null && typeof node.type !== "string") return false;
        if (!isParentId(node.parentId)) return false;
        if (!isFiniteNum(node.text) || !isFiniteNum(node.image)) return false;
        const next = { type: node.type, parentId: node.parentId, text: node.text, image: node.image };
        if (node.type === "compaction") {
          if (!isFiniteNum(node.summaryBytes)) return false;
          if (!isParentId(node.firstKeptEntryId)) return false;
          next.summaryBytes = node.summaryBytes;
          next.firstKeptEntryId = node.firstKeptEntryId;
        }
        nextById.set(id, next);
      }

      const nextCalls = [];
      for (const c of saved.calls) {
        if (!c || typeof c !== "object" || Array.isArray(c)) return false;
        if (!isIdKey(c.id)) return false;
        if (!isParentId(c.parentId)) return false;
        if (!isFiniteNum(c.contentBytes) || !isFiniteNum(c.output)) return false;
        if (typeof c.failed !== "boolean") return false;
        nextCalls.push({
          id: c.id,
          parentId: c.parentId,
          contentBytes: c.contentBytes,
          output: c.output,
          failed: c.failed,
        });
      }

      const nextMediaEntries = [];
      for (const rec of saved.mediaEntries) {
        if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
        if (!isIdKey(rec.id) || !Array.isArray(rec.paths)) return false;
        const paths = [];
        for (const p of rec.paths) {
          if (p !== null && typeof p !== "string") return false;
          paths.push(p);
        }
        nextMediaEntries.push({ id: rec.id, paths });
      }

      systemPromptBytes = saved.systemPromptBytes;
      toolsBytes = saved.toolsBytes;
      byId.clear();
      for (const [id, node] of nextById) byId.set(id, node);
      calls.length = 0;
      for (const c of nextCalls) calls.push(c);
      mediaEntries.length = 0;
      for (const m of nextMediaEntries) mediaEntries.push(m);
      finished = null;
      sizeCache = null;
      return true;
    } catch {
      return false;
    }
  }

  return { add, finish, snapshot, restore };
}

/**
 * @param {Array<object>} entries 已 JSON.parse 的会话 entry 数组
 * @param {{ getFileSize?: (filePath: string) => number }} [options]
 * @returns {{
 *   byCall: Map<string, { upText: number, upSystem: number, upTools: number, upConversation: number, upImage: number, downText: number, failed?: true }>,
 *   media: Map<string, number>,
 * }}
 */
export function computeSessionTraffic(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const acc = createSessionTrafficAccumulator(options);
  for (const e of list) acc.add(e);
  return acc.finish();
}

export default { computeSessionTraffic, createSessionTrafficAccumulator };
