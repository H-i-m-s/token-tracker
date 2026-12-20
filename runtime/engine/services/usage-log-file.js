// 只追加日志段：帧编码、校验、顺序读取与清单文件。
//
// 文件布局：每个日志段是一串帧；帧 = 24 字节头 + deflateRaw(JSON) 载荷。
// 头部字段：magic "TTLF"、version、flags、seq、payloadLength、crc32。
// 约定：
//   · 只追加，不改旧帧；崩溃留下的半截尾帧在读取时丢弃，继续追加前把文件截到最后一个完整帧。
//   · 段文件本身不写汇总；清单 manifest.json 只记段列表与代际，用原子替换写入。
//   · 校验和防的是半截写、磁盘坏块与错位，不是加密或防篡改。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { TURN_COLS, CALL_COLS } from "./usage-schema.js";

export const LOG_FRAME_MAGIC = Buffer.from("TTLF", "ascii");
// v2：turns / calls 行变长（尾部新增上传拆账列）。旧 v1 帧仍可读，短行按列数补 0。
export const LOG_FRAME_VERSION = 2;
const LOG_FRAME_READABLE_VERSIONS = new Set([1, 2]);
export const LOG_FRAME_HEADER_SIZE = 24;
export const LOG_FRAME_MAX_PAYLOAD = 64 * 1024 * 1024;
export const LOG_SEGMENT_DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const LOG_MANIFEST_VERSION = 1;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

const TURN_WIDTH = TURN_COLS.length;
const CALL_WIDTH = CALL_COLS.length;

// 行比当前列数短（旧帧/旧侧车里落盘的旧结构）时尾部补 0：新增列都是 INTEGER NOT NULL DEFAULT 0。
function padRow(row, width) {
  if (!Array.isArray(row) || row.length >= width) return row;
  const out = row.slice();
  while (out.length < width) out.push(0);
  return out;
}

function padRows(rows, width) {
  if (!Array.isArray(rows)) return rows;
  let changed = false;
  const out = rows.map((row) => {
    const next = padRow(row, width);
    if (next !== row) changed = true;
    return next;
  });
  return changed ? out : rows;
}

/** 把操作里的 turns / calls 行补齐到当前列宽；旧帧与旧轻量侧车共用这一份。 */
export function normalizeLogOps(ops) {
  if (!Array.isArray(ops)) return ops;
  let changed = false;
  const out = ops.map((op) => {
    if (!op || typeof op !== "object") return op;
    let next = op;
    if (Array.isArray(op.turns)) {
      const turns = padRows(op.turns, TURN_WIDTH);
      if (turns !== op.turns) next = { ...next, turns };
    }
    if (Array.isArray(op.calls)) {
      const calls = padRows(op.calls, CALL_WIDTH);
      if (calls !== op.calls) next = { ...next, calls };
    }
    if (next !== op) changed = true;
    return next;
  });
  return changed ? out : ops;
}

export function crc32Buffer(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function encodeLogFrame(seq, ops) {
  const seqNum = Number(seq);
  if (!Number.isInteger(seqNum) || seqNum < 1 || seqNum > 0xffffffff) throw new Error("日志帧 seq 非法");
  const body = Buffer.from(JSON.stringify({ ops: Array.isArray(ops) ? ops : [] }), "utf8");
  const payload = zlib.deflateRawSync(body, { level: 6 });
  if (payload.length > LOG_FRAME_MAX_PAYLOAD) throw new Error("日志帧过大：" + payload.length);
  const header = Buffer.alloc(LOG_FRAME_HEADER_SIZE);
  LOG_FRAME_MAGIC.copy(header, 0);
  header.writeUInt32LE(LOG_FRAME_VERSION, 4);
  header.writeUInt32LE(0, 8);
  header.writeUInt32LE(seqNum, 12);
  header.writeUInt32LE(payload.length, 16);
  header.writeUInt32LE(crc32Buffer(payload), 20);
  return Buffer.concat([header, payload]);
}

export function decodeLogFrame(buf, offset = 0) {
  if (!buf || buf.length - offset < LOG_FRAME_HEADER_SIZE) return { ok: false, reason: "truncated_header" };
  if (!buf.subarray(offset, offset + 4).equals(LOG_FRAME_MAGIC)) return { ok: false, reason: "bad_magic" };
  const version = buf.readUInt32LE(offset + 4);
  if (!LOG_FRAME_READABLE_VERSIONS.has(version)) return { ok: false, reason: "bad_version" };
  const seq = buf.readUInt32LE(offset + 12);
  const length = buf.readUInt32LE(offset + 16);
  const crc = buf.readUInt32LE(offset + 20);
  if (length > LOG_FRAME_MAX_PAYLOAD) return { ok: false, reason: "too_large" };
  if (buf.length - offset - LOG_FRAME_HEADER_SIZE < length) return { ok: false, reason: "truncated_payload" };
  const payload = buf.subarray(offset + LOG_FRAME_HEADER_SIZE, offset + LOG_FRAME_HEADER_SIZE + length);
  if (crc32Buffer(payload) !== crc) return { ok: false, reason: "bad_crc" };
  let obj;
  try {
    const raw = zlib.inflateRawSync(payload, { maxOutputLength: LOG_FRAME_MAX_PAYLOAD });
    obj = JSON.parse(raw.toString("utf8"));
  } catch (e) {
    return { ok: false, reason: "bad_payload", error: e?.message || String(e) };
  }
  if (!obj || !Array.isArray(obj.ops)) return { ok: false, reason: "bad_shape" };
  return {
    ok: true,
    seq,
    ops: normalizeLogOps(obj.ops),
    bytes: LOG_FRAME_HEADER_SIZE + length,
  };
}

/**
 * 读取一个段里的所有完整帧。遇到半截/损坏的尾帧就停下并返回 validBytes，
 * 调用方可以据此决定截断或隔离文件。中间帧损坏也按第一个坏帧停止，不让错位继续。
 */
export function readLogSegment(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) {
    if (e && e.code === "ENOENT") return { frames: [], validBytes: 0, bytes: 0, truncated: false, corrupt: false };
    throw e;
  }
  const frames = [];
  let offset = 0;
  let corrupt = false;
  let truncated = false;
  while (offset < buf.length) {
    const res = decodeLogFrame(buf, offset);
    if (!res.ok) {
      if (res.reason === "truncated_header" || res.reason === "truncated_payload") truncated = true;
      else corrupt = true;
      break;
    }
    frames.push({ seq: res.seq, ops: res.ops, offset, bytes: res.bytes });
    offset += res.bytes;
  }
  return { frames, validBytes: offset, bytes: buf.length, truncated, corrupt };
}

export function appendFramesToFile(file, buffers, { fsync = false } = {}) {
  if (!Array.isArray(buffers) || !buffers.length) return 0;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a+");
  try {
    let total = 0;
    for (const b of buffers) {
      if (!Buffer.isBuffer(b) || !b.length) continue;
      fs.writeSync(fd, b);
      total += b.length;
    }
    if (fsync) {
      try { fs.fdatasyncSync(fd); } catch {}
    }
    return total;
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

export function truncateLogFile(file, size) {
  try {
    const st = fs.statSync(file);
    if (st.size > size) fs.truncateSync(file, size);
    return st.size > size;
  } catch (e) {
    if (e && e.code === "ENOENT") return false;
    throw e;
  }
}

export function logManifestPath(logDir) {
  return path.join(logDir, "manifest.json");
}

export function createEmptyLogManifest({ generation, archiveFile = null, archiveIncluded = true, now = Date.now } = {}) {
  const ts = typeof now === "function" ? now() : Number(now);
  return {
    v: LOG_MANIFEST_VERSION,
    generation: String(generation || ("gen-" + ts)),
    createdAt: new Date(ts).toISOString(),
    archiveIncluded: archiveIncluded === true,
    archiveFile: archiveFile || null,
    segments: [],
    nextSegment: 1,
  };
}

export function readLogManifest(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const m = JSON.parse(raw);
    if (!m || typeof m !== "object") return null;
    if (m.v !== LOG_MANIFEST_VERSION) return null;
    if (!Array.isArray(m.segments)) m.segments = [];
    const nextSegment = Number(m.nextSegment);
    m.nextSegment = Number.isInteger(nextSegment) && nextSegment >= 1 ? nextSegment : m.segments.length + 1;
    return m;
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    return null;
  }
}

export function writeLogManifestAtomic(file, manifest) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
  const text = JSON.stringify(manifest, null, 2);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, text);
    try { fs.fdatasyncSync(fd); } catch {}
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

export function segmentFilePath(logDir, entry) {
  const rel = entry && typeof entry.file === "string" ? entry.file : "";
  if (!rel) return "";
  return path.isAbsolute(rel) ? rel : path.join(logDir, rel);
}

/** 新段文件名按代际分目录：segments/<generation>/<id>-<timestamp>.ttl，段只追加。 */
export function newLogSegmentName(generation, id, now = Date.now()) {
  const gan = String(generation || "gen").replace(/[^0-9A-Za-z._-]/g, "_");
  const idStr = String(id).padStart(6, "0");
  return path.join("segments", gan, "seg-" + idStr + "-" + Number(now) + ".ttl");
}

export default {
  encodeLogFrame, decodeLogFrame, normalizeLogOps, readLogSegment, appendFramesToFile, truncateLogFile,
  createEmptyLogManifest, readLogManifest, writeLogManifestAtomic, logManifestPath,
  segmentFilePath, newLogSegmentName,
};
