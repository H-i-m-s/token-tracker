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
//   · system 消息的 sections 与 toolsAdded 是每次请求都带上的系统提示与工具定义，
//     按文件合计一次、加到每一次调用的上传里；链上遇到 system 节点时正文记 0，避免重复。
//     多个 system 消息（运行中补发 cwd 变化 / 新增工具）各自只带增量，全部相加。
//   · 链上的 message 节点：text / thinking / toolCall（arguments 序列化成 JSON 数字节）
//     算文本，hanaImage 算图片。图片线上按 base64 传，字节 = ceil(encodedBytes / 3) * 4。
//     旧格式的 image 块（data 已是内联 base64）同样按 data 的字节计入图片。
//   · 其他类型的节点（custom / custom_message / model_change …）不上传，记 0 但继续往上走。
//   · compaction 把更早的历史压成 summary：走到它就把 summary 加上，再补上从
//     compaction.parentId 到 firstKeptEntryId（含）那一段保留的尾部，然后停止；
//     找不到 firstKeptEntryId 就只算 summary。更早的历史已被摘要取代，不再计。
//     压缩条目自带的 systemMessage / details 不上传，不取字节。
//   · fork 出来的会话文件会把父会话的历史整行复制进来，id 原样保留：只要这些节点在这个
//     文件里，就照常属于上下文（跨文件去重是扫描器 entry_owner 的事，这里不做）。
//
// ── 性能 ──
// 全量要扫近两千个会话文件，每个节点「从它往上走到上下文边界为止的累计字节」只算一次
// 并记住；后续调用沿父链走到已算过的节点直接复用，整体近似线性。全程循环，不递归。
import fs from "node:fs";

const MEDIA_TYPES = new Set(["image-generation", "video-generation", "audio-generation"]);
const ZERO = { text: 0, image: 0 };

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

// 一条消息正文的字节：文本类与图片分开记。
function contentBytes(content) {
  if (typeof content === "string") return { text: utf8Bytes(content), image: 0 };
  if (!Array.isArray(content)) return ZERO;
  let text = 0;
  let image = 0;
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
      case "image":
        // 旧格式图片块：data 本身就是 base64；带 hanaImage 的走下面统一口径。
        if (!block.hanaImage && typeof block.data === "string") image += utf8Bytes(block.data);
        break;
      default:
        break;
    }
    if (block.hanaImage) image += base64Bytes(block.hanaImage.encodedBytes);
  }
  return { text, image };
}

// 链上的一条 message 贡献多少：system 统一由文件级合计，链上记 0。
function messageBytes(entry) {
  if (!entry || entry.type !== "message" || !entry.message) return ZERO;
  if (entry.message.role === "system") return ZERO;
  return contentBytes(entry.message.content);
}

// system 消息的 sections + toolsAdded 按文件合计一次，加到每次调用上传里。
function systemBytes(entries) {
  let total = 0;
  for (const e of entries) {
    if (!e || e.type !== "message" || e.message?.role !== "system") continue;
    total += jsonBytes(e.message.sections);
    total += jsonBytes(e.message.toolsAdded);
  }
  return total;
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
 * @param {Array<object>} entries 已 JSON.parse 的会话 entry 数组
 * @param {{ getFileSize?: (filePath: string) => number }} [options]
 * @returns {{
 *   byCall: Map<string, { upText: number, upImage: number, downText: number }>,
 *   media: Map<string, number>,
 * }}
 */
export function computeSessionTraffic(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const getFileSize = typeof options.getFileSize === "function" ? options.getFileSize : defaultFileSize;

  // 先建 id 索引：同一文件里 id 重复时以先出现的为准，不抛错。
  const byId = new Map();
  for (const e of list) {
    if (!e || typeof e !== "object" || e.id == null) continue;
    if (!byId.has(e.id)) byId.set(e.id, e);
  }

  const sysBytes = systemBytes(list);

  // 同一条 message 可能在「主链」和「压缩保留尾部」里各被算一次，字节只数一遍。
  const bytesCache = new WeakMap();
  const msgBytes = (entry) => {
    let c = bytesCache.get(entry);
    if (!c) {
      c = messageBytes(entry);
      bytesCache.set(entry, c);
    }
    return c;
  };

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
        const b = msgBytes(node);
        text += b.text;
        image += b.image;
      }
      if (cur === keptId) return { text, image };
      cur = node.parentId;
    }
    return null;
  }

  function compactionBytes(comp) {
    let text = utf8Bytes(comp.summary);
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
      const c = node.type === "message" ? msgBytes(node) : ZERO;
      acc = { text: acc.text + c.text, image: acc.image + c.image };
      memo.set(id, acc);
    }
    return memo.get(startId) ?? ZERO;
  }

  // 有效调用：assistant、有 usage、不是失败的调用。上下文从它自己的 parentId 起算，
  // 它自己的正文属于这次下载。
  const byCall = new Map();
  for (const e of list) {
    if (!e || e.type !== "message" || !e.message || e.message.role !== "assistant") continue;
    if (e.id == null) continue;
    const m = e.message;
    if (!m.usage) continue;
    if (m.stopReason === "error" || m.isError === true || !!m.errorMessage) continue;
    const ctx = contextFrom(e.parentId);
    const down = contentBytes(m.content);
    byCall.set(e.id, {
      upText: Math.round(sysBytes + ctx.text),
      upImage: Math.round(ctx.image),
      downText: Math.round(down.text),
    });
  }

  // 生成媒体回执：成功、是媒体类、列出 sessionFiles；文件大小由回调给，读不到算 0。
  const media = new Map();
  const sizeCache = new Map();
  const fileSize = (fp) => {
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
  };
  for (const e of list) {
    if (!e || e.type !== "custom" || e.customType !== "hana-deferred-result") continue;
    if (e.id == null) continue;
    const d = e.data;
    if (!d || d.status !== "success" || !MEDIA_TYPES.has(d.type)) continue;
    const files = d.result?.sessionFiles;
    if (!Array.isArray(files)) continue;
    let total = 0;
    for (const item of files) {
      total += fileSize(item && typeof item === "object" ? item.filePath : null);
    }
    if (total > 0) media.set(e.id, Math.round(total));
  }

  return { byCall, media };
}

export default { computeSessionTraffic };
