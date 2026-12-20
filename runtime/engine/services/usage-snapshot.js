// 不可变历史快照（usage-log/snapshots/<id>/）。
//
// 快照存“最终状态”，不存操作序列：
//   · base.json.gz      启动时载入内存投影的小表（会话登记、轮次、三张汇总、meta）
//   · calls/            按会话分块压缩的调用明细，详情查询时按需读取
//   · claims.*          去重归属的精确成员索引，启动不展开
//   · ledger-rids.*     账本 rid 去重索引
//   · ledger/           账本原始行分块，保留完整数据，当前界面不直接展示
//
// 索引文件按 32 位哈希排序，查询时二分定位再回 ids 文件逐字比较，碰撞不影响正确性。
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { TURN_COLS, CALL_COLS } from "./usage-schema.js";

// v2：turns / traffic_daily 末尾加拆账与请求次数字段，calls 末尾加 up_system/up_tools/up_conversation。
// 读端兼容 v1（短行尾部补 0 = 未测量）；写端只写 v2。
export const SNAPSHOT_VERSION = 2;
const SNAPSHOT_READABLE_VERSIONS = new Set([1, 2]);

export const SUMMARY_COLUMNS = {
  usage_facts: ["day", "hour", "agent", "bucket", "model", "provider", "total", "input", "output", "cache_read", "cache_write", "assistant"],
  traffic_daily: [
    "day", "agent", "bucket", "model", "provider", "up_text", "up_image", "down_text", "down_media",
    "up_system", "up_tools", "up_conversation", "up_requests",
  ],
  ledger_daily: ["day", "agent", "kind", "model", "provider", "total"],
};

const TURN_WIDTH = TURN_COLS.length;
const CALL_WIDTH = CALL_COLS.length;
const TRAFFIC_WIDTH = SUMMARY_COLUMNS.traffic_daily.length;

// 旧行比当前列数短时尾部补 0（新增列都是 INTEGER NOT NULL DEFAULT 0，0 = 未测量）。
function padRow(row, width) {
  if (!Array.isArray(row) || row.length >= width) return row;
  const next = row.slice();
  while (next.length < width) next.push(0);
  return next;
}

function padRows(rows, width) {
  if (!Array.isArray(rows)) return rows;
  let changed = false;
  const out = rows.map((row) => {
    if (!Array.isArray(row) || row.length >= width) return row;
    changed = true;
    return padRow(row, width);
  });
  return changed ? out : rows;
}

const RECORD_BYTES = 20;

function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
}

function writeAll(fd, buf, offset = 0) {
  let done = 0;
  while (done < buf.length) done += fs.writeSync(fd, buf, done, buf.length - done, offset + done);
}

function mkdirp(dir) { fs.mkdirSync(dir, { recursive: true }); }

/**
 * 写一个哈希索引目录：index 文件记录定长，ids 文件是原始 UTF-8 字节。
 * items: [{ id, owner }]；owner 对 rid 索引可省略。
 */
function writeHashIndex(dir, items, { withOwner }) {
  mkdirp(dir);
  const recs = [];
  let idsLen = 0;
  for (const item of items) {
    const id = String(item.id ?? "");
    const bytes = Buffer.byteLength(id, "utf8");
    recs.push({ hash: hash32(id), owner: withOwner ? Number(item.owner) || 0 : 0, id, offset: 0, len: bytes });
    idsLen += bytes;
  }
  recs.sort((a, b) => a.hash - b.hash);
  const idx = Buffer.alloc(recs.length * RECORD_BYTES);
  const ids = Buffer.allocUnsafe(idsLen);
  let cursor = 0;
  for (let i = 0; i < recs.length; i += 1) {
    const r = recs[i];
    const base = i * RECORD_BYTES;
    idx.writeUInt32LE(r.hash, base);
    idx.writeDoubleLE(r.owner, base + 4);
    idx.writeUInt32LE(cursor, base + 12);
    idx.writeUInt32LE(r.len, base + 16);
    const b = Buffer.from(r.id, "utf8");
    b.copy(ids, cursor);
    cursor += b.length;
  }
  fs.writeFileSync(path.join(dir, withOwner ? "claims.index" : "ledger-rids.index"), idx);
  fs.writeFileSync(path.join(dir, withOwner ? "claims.ids" : "ledger-rids.ids"), ids);
  return recs.length;
}

/**
 * 分批写压缩块文件。block = 一行 JSON 数组（值数组），gzip 后顺序追加。
 * 返回 index 数组（每块的 offset/bytes/count），调用方把它写到 JSON 索引文件。
 */
class BlockWriter {
  constructor(file) {
    this.file = file;
    this.index = [];
    this.offset = 0;
    this.fd = null;
  }
  open() {
    if (this.fd != null) return;
    mkdirp(path.dirname(this.file));
    this.fd = fs.openSync(this.file, "w");
  }
  addBlock(rows) {
    this.open();
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(rows), "utf8"), { level: 6 });
    writeAll(this.fd, gz, this.offset);
    const entry = { offset: this.offset, bytes: gz.length, count: rows.length };
    this.index.push(entry);
    this.offset += gz.length;
  }
  close() {
    if (this.fd != null) { try { fs.closeSync(this.fd); } catch {} this.fd = null; }
  }
}

/** 迁移端构建快照目录。所有方法同步，调用 finish() 落盘清单。 */
export class SnapshotBuilder {
  constructor(dir, { id = "snap-1", createdAt = Date.now() } = {}) {
    this.dir = dir;
    this.id = id;
    this.createdAt = createdAt;
    this.callsWriter = null;
    this.callsIndex = new Map();
    this.ledgerWriter = null;
    this.counts = { sessionFiles: 0, turns: 0, calls: 0, claims: 0, ledger: 0, meta: 0 };
  }

  writeBase(base) {
    const dir = this.dir;
    mkdirp(dir);
    const turns = padRows(base.turns || [], TURN_WIDTH);
    const head = {
      v: SNAPSHOT_VERSION,
      session_files: base.session_files || [],
      usage_facts: base.usage_facts || [],
      traffic_daily: padRows(base.traffic_daily || [], TRAFFIC_WIDTH),
      ledger_daily: base.ledger_daily || [],
      meta: base.meta || [],
    };
    const body = { ...head, turns };
    this.counts.sessionFiles = head.session_files.length;
    this.counts.turns = turns.length;
    this.counts.meta = head.meta.length;
    // 保留完整 base.json.gz 给旧读端/回退版本；新读端优先读极小的 base.header + 逐行 base.tables / turns，
    // 避免启动时把整份含轮次的 JSON 一次性展开成巨量对象图。
    fs.writeFileSync(path.join(dir, "base.json.gz"), zlib.gzipSync(Buffer.from(JSON.stringify(body), "utf8"), { level: 6 }));
    fs.writeFileSync(path.join(dir, "base.header.json.gz"), zlib.gzipSync(Buffer.from(JSON.stringify({ v: SNAPSHOT_VERSION }), "utf8"), { level: 6 }));
    const tableLines = [];
    for (const [code, rows] of [[0, head.session_files], [1, head.usage_facts], [2, head.traffic_daily], [3, head.ledger_daily], [4, head.meta]]) {
      for (const row of rows) tableLines.push(JSON.stringify([code, row]));
    }
    fs.writeFileSync(path.join(dir, "base.tables.jsonl.gz"), zlib.gzipSync(Buffer.from(tableLines.length ? tableLines.join("\n") + "\n" : "", "utf8"), { level: 6 }));
    const ndjson = turns.length ? turns.map((row) => JSON.stringify(row)).join("\n") + "\n" : "";
    fs.writeFileSync(path.join(dir, "turns.jsonl.gz"), zlib.gzipSync(Buffer.from(ndjson, "utf8"), { level: 6 }));
  }

  writeClaims(items) {
    const n = writeHashIndex(this.dir, items, { withOwner: true });
    this.counts.claims = n;
  }

  writeLedgerRids(rids) {
    writeHashIndex(this.dir, rids.map((id) => ({ id })), { withOwner: false });
  }

  addCallsSession(key, rows) {
    if (!rows || !rows.length) return;
    if (!this.callsWriter) this.callsWriter = new BlockWriter(path.join(this.dir, "calls", "blocks.bin"));
    const before = this.callsWriter.index.length;
    this.callsWriter.addBlock(rows);
    const entry = this.callsWriter.index[before];
    this.callsIndex.set(String(key), [entry.offset, entry.bytes, entry.count]);
    this.counts.calls += rows.length;
  }

  // 未变化的会话直接搬运旧快照已压缩好的调用块，不重新解压/压缩。
  addCallsBlockRaw(key, bytes, count) {
    if (!bytes || !bytes.length) return;
    if (!this.callsWriter) this.callsWriter = new BlockWriter(path.join(this.dir, "calls", "blocks.bin"));
    this.callsWriter.open();
    writeAll(this.callsWriter.fd, bytes, this.callsWriter.offset);
    const entry = { offset: this.callsWriter.offset, bytes: bytes.length, count: Number(count) || 0 };
    this.callsWriter.index.push(entry);
    this.callsWriter.offset += bytes.length;
    this.callsIndex.set(String(key), [entry.offset, entry.bytes, entry.count]);
    this.counts.calls += entry.count;
  }

  addLedgerBatch(rows) {
    if (!rows || !rows.length) return;
    if (!this.ledgerWriter) this.ledgerWriter = new BlockWriter(path.join(this.dir, "ledger", "blocks.bin"));
    this.ledgerWriter.addBlock(rows);
    this.counts.ledger += rows.length;
  }

  finish(extra = {}) {
    if (this.callsWriter) this.callsWriter.close();
    if (this.ledgerWriter) this.ledgerWriter.close();
    const callsDir = path.join(this.dir, "calls");
    mkdirp(callsDir);
    if (!fs.existsSync(path.join(callsDir, "blocks.bin"))) fs.writeFileSync(path.join(callsDir, "blocks.bin"), Buffer.alloc(0));
    fs.writeFileSync(path.join(callsDir, "index.json"), JSON.stringify(Object.fromEntries(this.callsIndex)));
    const ledgerDir = path.join(this.dir, "ledger");
    mkdirp(ledgerDir);
    if (!fs.existsSync(path.join(ledgerDir, "blocks.bin"))) fs.writeFileSync(path.join(ledgerDir, "blocks.bin"), Buffer.alloc(0));
    fs.writeFileSync(path.join(ledgerDir, "index.json"), JSON.stringify({ blocks: this.ledgerWriter ? this.ledgerWriter.index : [] }));
    // 文件校验和：迁移后核对快照未被改写；读端不依赖它，只给迁移校验用。
    const files = {};
    const walk = (rel) => {
      const full = path.join(this.dir, rel);
      if (!fs.existsSync(full)) return;
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(full).sort()) walk(rel ? rel + "/" + name : name);
        return;
      }
      if (rel === "meta.json") return;
      const key = rel.replace(/\\/g, "/");
      files[key] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
    };
    walk("");
    const meta = {
      v: SNAPSHOT_VERSION, id: this.id, createdAt: new Date(this.createdAt).toISOString(),
      counts: this.counts, files, ...extra,
    };
    fs.writeFileSync(path.join(this.dir, "meta.json"), JSON.stringify(meta, null, 2));
    return meta;
  }
}

/** 读端：只加载小索引与按需块；close() 释放文件句柄。 */
export class SnapshotReader {
  constructor(dir, { log = { info() {}, warn() {}, error() {} } } = {}) {
    this.dir = dir;
    this.log = log;
    const metaFile = path.join(dir, "meta.json");
    this.meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (!SNAPSHOT_READABLE_VERSIONS.has(this.meta.v)) throw new Error("不支持的快照版本：" + this.meta.v);
    this.version = Number(this.meta.v);
    this.callsIndex = null;
    this.claimsFd = null;
    this.claimsIdsFd = null;
    this.ridsFd = null;
    this.ridsIdsFd = null;
    this.claimsCount = Number(this.meta.counts?.claims) || 0;
    this.ledgerCount = Number(this.meta.counts?.ledger) || 0;
    this.callsBlocksFd = null;
    this.ledgerBlocksFd = null;
  }

  hasStreamedBase() {
    return fs.existsSync(path.join(this.dir, "base.tables.jsonl.gz"))
      && fs.existsSync(path.join(this.dir, "base.header.json.gz"));
  }

  readBaseHeader() {
    if (this.hasStreamedBase()) {
      const obj = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(this.dir, "base.header.json.gz"))).toString("utf8"));
      if (!obj || !SNAPSHOT_READABLE_VERSIONS.has(obj.v)) throw new Error("快照 base 版本不符");
      return obj;
    }
    const metaPath = path.join(this.dir, "base.meta.json.gz");
    const src = fs.existsSync(metaPath) ? metaPath : path.join(this.dir, "base.json.gz");
    const obj = JSON.parse(zlib.gunzipSync(fs.readFileSync(src)).toString("utf8"));
    if (!obj || !SNAPSHOT_READABLE_VERSIONS.has(obj.v)) throw new Error("快照 base 版本不符");
    // v1 快照的行缺少尾部新字段：读取时补 0，旧快照不重建也能启动。
    if (Array.isArray(obj.turns)) obj.turns = padRows(obj.turns, TURN_WIDTH);
    obj.traffic_daily = padRows(obj.traffic_daily, TRAFFIC_WIDTH);
    return obj;
  }

  forEachBaseRow(callback) {
    if (!this.hasStreamedBase()) {
      const base = this.readBaseHeader();
      for (const [table, rows] of [
        ["session_files", base.session_files], ["usage_facts", base.usage_facts],
        ["traffic_daily", base.traffic_daily], ["ledger_daily", base.ledger_daily], ["meta", base.meta],
      ]) {
        for (const row of rows || []) callback(table, row);
      }
      return;
    }
    const raw = zlib.gunzipSync(fs.readFileSync(path.join(this.dir, "base.tables.jsonl.gz")));
    const names = ["session_files", "usage_facts", "traffic_daily", "ledger_daily", "meta"];
    let start = 0;
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] !== 0x0a) continue;
      if (i > start) {
        const item = JSON.parse(raw.toString("utf8", start, i));
        if (Array.isArray(item) && names[item[0]]) callback(names[item[0]], item[1]);
      }
      start = i + 1;
    }
    if (start < raw.length) {
      const item = JSON.parse(raw.toString("utf8", start));
      if (Array.isArray(item) && names[item[0]]) callback(names[item[0]], item[1]);
    }
  }

  readTurns() {
    const rows = [];
    this.forEachTurn((row) => rows.push(row));
    return rows;
  }

  forEachTurn(callback) {
    const turnsFile = path.join(this.dir, "turns.jsonl.gz");
    if (fs.existsSync(turnsFile)) {
      const raw = zlib.gunzipSync(fs.readFileSync(turnsFile));
      let start = 0;
      for (let i = 0; i < raw.length; i += 1) {
        if (raw[i] !== 0x0a) continue;
        if (i > start) callback(padRow(JSON.parse(raw.toString("utf8", start, i)), TURN_WIDTH));
        start = i + 1;
      }
      if (start < raw.length) callback(padRow(JSON.parse(raw.toString("utf8", start)), TURN_WIDTH));
      return;
    }
    const header = this.readBaseHeader();
    for (const row of header.turns || []) callback(row);
  }

  readBase() {
    const obj = this.readBaseHeader();
    if (this.hasStreamedBase()) {
      for (const key of ["session_files", "usage_facts", "traffic_daily", "ledger_daily", "meta"]) {
        if (!Array.isArray(obj[key])) obj[key] = [];
      }
      this.forEachBaseRow((table, row) => obj[table].push(row));
      obj.traffic_daily = padRows(obj.traffic_daily, TRAFFIC_WIDTH);
    }
    if (!Array.isArray(obj.turns)) obj.turns = this.readTurns();
    return obj;
  }

  loadCallsIndex() {
    if (this.callsIndex) return this.callsIndex;
    const raw = JSON.parse(fs.readFileSync(path.join(this.dir, "calls", "index.json"), "utf8"));
    this.callsIndex = new Map();
    for (const [key, arr] of Object.entries(raw || {})) {
      this.callsIndex.set(key, { offset: Number(arr[0]) || 0, bytes: Number(arr[1]) || 0, count: Number(arr[2]) || 0 });
    }
    return this.callsIndex;
  }

  readSessionCalls(key) {
    const idx = this.loadCallsIndex().get(String(key));
    if (!idx || !idx.bytes) return [];
    if (this.callsBlocksFd == null) {
      this.callsBlocksFd = fs.openSync(path.join(this.dir, "calls", "blocks.bin"), "r");
    }
    const buf = Buffer.allocUnsafe(idx.bytes);
    fs.readSync(this.callsBlocksFd, buf, 0, idx.bytes, idx.offset);
    const rows = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
    return padRows(Array.isArray(rows) ? rows : [], CALL_WIDTH);
  }

  readSessionCallsRaw(key) {
    const idx = this.loadCallsIndex().get(String(key));
    if (!idx || !idx.bytes) return null;
    if (this.callsBlocksFd == null) {
      this.callsBlocksFd = fs.openSync(path.join(this.dir, "calls", "blocks.bin"), "r");
    }
    const buf = Buffer.allocUnsafe(idx.bytes);
    fs.readSync(this.callsBlocksFd, buf, 0, idx.bytes, idx.offset);
    return { bytes: buf, count: idx.count };
  }

  _openHashFiles(prefix, withOwner) {
    const idxName = `${prefix}.index`;
    const idsName = `${prefix}.ids`;
    const idxPath = path.join(this.dir, idxName);
    const idsPath = path.join(this.dir, idsName);
    if (!fs.existsSync(idxPath)) return null;
    return {
      idxFd: fs.openSync(idxPath, "r"),
      idsFd: fs.openSync(idsPath, "r"),
      size: fs.statSync(idxPath).size,
      withOwner,
    };
  }

  _lookupHash(handle, id) {
    if (!handle || typeof id !== "string" || id === "") return null;
    const target = Buffer.from(id, "utf8");
    const wantHash = hash32(id);
    const n = Math.floor(handle.size / RECORD_BYTES);
    let lo = 0, hi = n - 1, first = -1;
    const rec = Buffer.allocUnsafe(RECORD_BYTES);
    const readRec = (mid) => {
      fs.readSync(handle.idxFd, rec, 0, RECORD_BYTES, mid * RECORD_BYTES);
      return { hash: rec.readUInt32LE(0), owner: rec.readDoubleLE(4), offset: rec.readUInt32LE(12), len: rec.readUInt32LE(16) };
    };
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = readRec(mid);
      if (r.hash < wantHash) lo = mid + 1;
      else if (r.hash > wantHash) hi = mid - 1;
      else { first = mid; break; }
    }
    if (first < 0) return null;
    let i = first;
    while (i > 0) {
      const r = readRec(i - 1);
      if (r.hash !== wantHash) break;
      i -= 1;
    }
    for (; i < n; i += 1) {
      const r = readRec(i);
      if (r.hash !== wantHash) break;
      if (r.len === target.length) {
        const got = Buffer.allocUnsafe(r.len);
        fs.readSync(handle.idsFd, got, 0, r.len, r.offset);
        if (got.equals(target)) return r;
      }
    }
    return null;
  }

  findClaim(entryId) {
    if (this.claimsCount === 0) return null;
    if (!this.claimsHandle) this.claimsHandle = this._openHashFiles("claims", true);
    const r = this._lookupHash(this.claimsHandle, entryId);
    return r ? Number(r.owner) : null;
  }

  hasLedgerRid(rid) {
    if (this.ledgerCount === 0) return false;
    if (!this.ridsHandle) this.ridsHandle = this._openHashFiles("ledger-rids", false);
    return !!this._lookupHash(this.ridsHandle, rid);
  }

  *iterateLedgerBlocks() {
    const idxFile = path.join(this.dir, "ledger", "index.json");
    if (!fs.existsSync(idxFile)) return;
    const idx = JSON.parse(fs.readFileSync(idxFile, "utf8"));
    const blocks = Array.isArray(idx?.blocks) ? idx.blocks : [];
    if (!blocks.length) return;
    const blocksPath = path.join(this.dir, "ledger", "blocks.bin");
    const fd = fs.openSync(blocksPath, "r");
    try {
      for (const b of blocks) {
        const buf = Buffer.allocUnsafe(Number(b.bytes) || 0);
        fs.readSync(fd, buf, 0, buf.length, Number(b.offset) || 0);
        const rows = JSON.parse(zlib.gunzipSync(buf).toString("utf8"));
        yield rows;
      }
    } finally { try { fs.closeSync(fd); } catch {} }
  }

  iterateClaims() {
    const idxPath = path.join(this.dir, "claims.index");
    const idsPath = path.join(this.dir, "claims.ids");
    if (!fs.existsSync(idxPath) || !fs.existsSync(idsPath)) return [];
    const idx = fs.readFileSync(idxPath);
    const ids = fs.readFileSync(idsPath);
    const out = [];
    const n = Math.floor(idx.length / RECORD_BYTES);
    for (let i = 0; i < n; i += 1) {
      const base = i * RECORD_BYTES;
      const owner = Number(idx.readDoubleLE(base + 4)) || 0;
      const offset = idx.readUInt32LE(base + 12);
      const len = idx.readUInt32LE(base + 16);
      out.push({ id: ids.subarray(offset, offset + len).toString("utf8"), owner });
    }
    return out;
  }

  close() {
    for (const key of ["claimsHandle", "ridsHandle"]) {
      const h = this[key];
      if (h) { try { fs.closeSync(h.idxFd); } catch {} try { fs.closeSync(h.idsFd); } catch {} this[key] = null; }
    }
    for (const key of ["callsBlocksFd", "ledgerBlocksFd"]) {
      if (this[key] != null) { try { fs.closeSync(this[key]); } catch {} this[key] = null; }
    }
  }
}

export default { SNAPSHOT_VERSION, SUMMARY_COLUMNS, SnapshotBuilder, SnapshotReader };
