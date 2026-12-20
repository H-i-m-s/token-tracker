// 追加日志存储：归档 SQLite 作为冻结基线，新的扫描结果先写只追加段，同时投影到
// 进程内共享 SQLite（不落盘），查询用带统一视图的只读连接合并「归档 + 近期」。
//
// 关键约定：
//   · 归档文件 usage.sqlite 只读，不再承接日常写事务。
//   · 每个被触碰到的归档会话先「提升」：把归档里的该会话行复制到内存库、把归档里的
//     旧贡献从汇总里减掉，然后在内存里继续追加/替换。归档里该会话旧行由 promoted 表排除。
//   · 业务方法（append/replace/delete/ledger/claims/meta）在最外层事务里同时产出一组操作；
//     事务内层落日志帧，再提交内存事务。回放按相同操作重建内存投影。
//   · 帧只追加、不重写；清单只在换段/换代码代际时原子替换。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { loadSqliteDriver } from "./cache-store.js";
import { SnapshotReader, SUMMARY_COLUMNS } from "./usage-snapshot.js";
import { openUsageStore } from "./usage-store.js";
import {
  SCHEMA_VERSION, applySchema, openDatabase, hashSessionKey,
  SESSION_FILE_COLS, sessionFileValues,
  TURN_COLS, turnValues,
  CALL_COLS, callValues,
  LEDGER_COLS, ledgerValues,
} from "./usage-schema.js";
import { applyFactDeltasTx, applyTrafficDeltasTx, bucketOfType } from "./usage-summary.js";
import {
  encodeLogFrame, decodeLogFrame, normalizeLogOps, readLogSegment, appendFramesToFile, truncateLogFile,
  readLogManifest, writeLogManifestAtomic, logManifestPath,
  createEmptyLogManifest, segmentFilePath, newLogSegmentName,
  LOG_SEGMENT_DEFAULT_MAX_BYTES,
} from "./usage-log-file.js";

const SPEED_STATE_KEY = "speed_stats_v1";
const SPEED_STATE_VERSION = 1;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v) => (v == null ? null : num(v));
const text = (v) => (v == null ? "" : String(v));

function localHourOf(ts) {
  const d = ts ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime()) ? d.getHours() : null;
}

function rawHour(v) {
  if (v == null) return -1;
  const n = Number(v);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}

function sqlString(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

// 归档库必须以只读 URI 附加：默认 ATTACH 会在打开时恢复/检查点 WAL，等于改写了冻结归档。
function sqliteReadOnlyUri(filePath) {
  const abs = path.resolve(String(filePath)).replace(/\\/g, "/");
  return "file:///" + encodeURI(abs).replace(/\?/g, "%3F").replace(/#/g, "%23") + "?mode=ro";
}

function dayOfLocal(ts) {
  const d = ts ? new Date(ts) : null;
  if (!d || Number.isNaN(d.getTime())) return "unknown";
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// ── 单会话对汇总的贡献 ──
// 与 usage-summary.js 同一口径：calls 合格行进 usage_facts；该会话没有任何 calls 时，
// turns 按 legacy 口径进 usage_facts；所有 turns 都进 traffic_daily。
const TURN_UP_TEXT_IDX = TURN_COLS.indexOf("up_text");
const TURN_UP_IMAGE_IDX = TURN_COLS.indexOf("up_image");
const TURN_DOWN_TEXT_IDX = TURN_COLS.indexOf("down_text");
const TURN_DOWN_MEDIA_IDX = TURN_COLS.indexOf("down_media");
const TURN_UP_SYSTEM_IDX = TURN_COLS.indexOf("up_system");
const TURN_UP_TOOLS_IDX = TURN_COLS.indexOf("up_tools");
const TURN_UP_CONVERSATION_IDX = TURN_COLS.indexOf("up_conversation");
const TURN_UP_REQUESTS_IDX = TURN_COLS.indexOf("up_requests");

function buildContribution(turnParams, callParams) {
  const facts = new Map();
  const traffic = new Map();
  const addFact = (day, hour, agent, bucket, model, provider, total, input, output, cacheRead, cacheWrite, assistant) => {
    const d = text(day), a = text(agent), b = text(bucket), m = text(model), p = text(provider);
    const key = d + "\u0000" + hour + "\u0000" + a + "\u0000" + b + "\u0000" + m + "\u0000" + p;
    let e = facts.get(key);
    if (!e) {
      e = { day: d, hour, agent: a, bucket: b, model: m, provider: p, total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistant: 0 };
      facts.set(key, e);
    }
    e.total += num(total); e.input += num(input); e.output += num(output);
    e.cacheRead += num(cacheRead); e.cacheWrite += num(cacheWrite); e.assistant += num(assistant);
  };
  const addTraffic = (day, agent, type, model, provider, upText, upImage, downText, downMedia, upSystem, upTools, upConversation, upRequests) => {
    const d = text(day), a = text(agent), b = bucketOfType(type), m = text(model), p = text(provider);
    const key = d + "\u0000" + a + "\u0000" + b + "\u0000" + m + "\u0000" + p;
    let e = traffic.get(key);
    if (!e) {
      e = {
        day: d, agent: a, bucket: b, model: m, provider: p,
        upText: 0, upImage: 0, downText: 0, downMedia: 0,
        upSystem: 0, upTools: 0, upConversation: 0, upRequests: 0,
      };
      traffic.set(key, e);
    }
    e.upText += num(upText); e.upImage += num(upImage); e.downText += num(downText); e.downMedia += num(downMedia);
    e.upSystem += num(upSystem); e.upTools += num(upTools);
    e.upConversation += num(upConversation); e.upRequests += num(upRequests);
  };
  for (const v of callParams) {
    if (Number(v[11]) !== 0 || Number(v[12]) !== 1) continue;
    const hour = v[6] == null ? -1 : (Number.isFinite(Number(v[6])) ? Math.floor(Number(v[6])) : 0);
    addFact(v[5], hour, v[7], bucketOfType(v[8]), v[10], v[9], v[18], v[13], v[14], v[15], v[16], 1);
  }
  if (callParams.length === 0) {
    for (const v of turnParams) {
      const h = localHourOf(v[2]);
      const input = Math.max(0, num(v[9]) - num(v[11]));
      addFact(v[3], h == null ? -1 : h, v[4], bucketOfType(v[5]), v[7], v[6],
        v[8], input, v[10], v[11], v[12], num(v[14]));
    }
  }
  for (const v of turnParams) {
    addTraffic(v[3], v[4], v[5], v[7], v[6],
      v[TURN_UP_TEXT_IDX], v[TURN_UP_IMAGE_IDX], v[TURN_DOWN_TEXT_IDX], v[TURN_DOWN_MEDIA_IDX],
      v[TURN_UP_SYSTEM_IDX], v[TURN_UP_TOOLS_IDX], v[TURN_UP_CONVERSATION_IDX], v[TURN_UP_REQUESTS_IDX]);
  }
  return { facts: [...facts.values()], traffic: [...traffic.values()] };
}

function signedContrib(contrib, sign) {
  return {
    facts: contrib.facts.map((e) => ({ ...e, total: e.total * sign, input: e.input * sign, output: e.output * sign, cacheRead: e.cacheRead * sign, cacheWrite: e.cacheWrite * sign, assistant: e.assistant * sign })),
    traffic: contrib.traffic.map((e) => ({
      ...e,
      upText: e.upText * sign, upImage: e.upImage * sign, downText: e.downText * sign, downMedia: e.downMedia * sign,
      upSystem: e.upSystem * sign, upTools: e.upTools * sign, upConversation: e.upConversation * sign, upRequests: e.upRequests * sign,
    })),
  };
}

function applyContributionDelta(db, contrib, sign) {
  const x = sign === 1 ? contrib : signedContrib(contrib, sign);
  if (x.facts.length) applyFactDeltasTx(db, x.facts);
  if (x.traffic.length) applyTrafficDeltasTx(db, x.traffic);
}

function callQualifiesSpeed(v) {
  if (Number(v[11]) !== 0 || Number(v[12]) !== 1) return false;
  const dur = v[23];
  if (dur == null) return false;
  const n = Number(dur);
  return Number.isFinite(n) && n >= 100 && n <= 599999;
}

function advanceSpeedState(state, callParams) {
  if (!state || state.version !== SPEED_STATE_VERSION || state.dirty === true) return state;
  let sumOut = num(state.sumOut), sumDur = num(state.sumDur);
  let last = state.last || null;
  let changed = false;
  for (const v of callParams) {
    if (!callQualifiesSpeed(v)) continue;
    const durMs = Number(v[23]);
    const out = num(v[14]);
    const reasoning = num(v[17]);
    const at = text(v[4]);
    sumOut += out; sumDur += durMs;
    if (!last || at > text(last.at)) {
      last = { at, model: text(v[10]), provider: text(v[9]), out, reasoning, durMs };
    }
    changed = true;
  }
  if (!changed) return state;
  return { ...state, last, sumOut, sumDur, dirty: false };
}

export function openLogUsageStore({
  dataDir,
  file = null,
  log = { info() {}, warn() {}, error() {} },
  DatabaseSync = null,
  maxSegmentBytes = LOG_SEGMENT_DEFAULT_MAX_BYTES,
  scanStateGrowthBytes = 4 * 1024 * 1024,
  scanStateMinCompressedBytes = 4096,
  now = () => Date.now(),
} = {}) {
  const Driver = DatabaseSync || loadSqliteDriver();
  if (!Driver) throw new Error("node:sqlite 驱动不可用");
  if (!dataDir) throw new Error("openLogUsageStore 需要 dataDir");
  const archiveFile = file || path.join(dataDir, "usage.sqlite");
  const logDir = path.join(dataDir, "usage-log");
  const manifestPath = logManifestPath(logDir);
  const scanStateDir = path.join(logDir, "scan-state");
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(scanStateDir, { recursive: true });

  // 归档初始化：旧库迁移/建表是一次性的；之后归档只读。
  let archiveHasSchema = false;
  if (fs.existsSync(archiveFile)) {
    try {
      const probe = new Driver(archiveFile, { readOnly: true });
      try {
        const row = probe.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
        const version = row ? Number(JSON.parse(row.value)) : 0;
        archiveHasSchema = version >= SCHEMA_VERSION;
      } catch { archiveHasSchema = false; } finally { try { probe.close(); } catch {} }
    } catch { archiveHasSchema = false; }
  }
  if (!archiveHasSchema) {
    // 旧版本/缺失：走旧 openDatabase 升级或建库，然后关闭；这一步只在升级时发生。
    const initDb = openDatabase(Driver, archiveFile, log);
    try { initDb.close(); } catch {}
  }

  let manifest = readLogManifest(manifestPath);
  if (!manifest) {
    manifest = createEmptyLogManifest({
      generation: "gen-" + now(), archiveFile: path.basename(archiveFile),
      archiveIncluded: true, now,
    });
    writeLogManifestAtomic(manifestPath, manifest);
  }
  let archiveIncluded = manifest.archiveIncluded === true;
  let archiveCoreIncluded = archiveIncluded;
  const snapshotEntry = manifest.snapshot && typeof manifest.snapshot === "object" ? manifest.snapshot : null;
  const snapshotDir = snapshotEntry ? path.resolve(logDir, String(snapshotEntry.path || "")) : null;
  let snapshotReader = null;
  let snapshotActive = false;

  const memName = "ttlog_" + process.pid + "_" + crypto.randomBytes(6).toString("hex");
  const memUri = "file:" + memName + "?mode=memory&cache=shared";
  const writerConn = new Driver(memUri);
  try { writerConn.exec("PRAGMA busy_timeout = 5000"); } catch {}
  applySchema(writerConn);
  // 内存投影里轮次只有两万行左右；去掉时间/日期索引能省几 MB，明细查询在内存里全表扫仍是毫秒级。
  try { writerConn.exec("DROP INDEX IF EXISTS turns_at"); writerConn.exec("DROP INDEX IF EXISTS turns_day"); } catch {}
  writerConn.exec("CREATE TABLE IF NOT EXISTS promoted (key TEXT PRIMARY KEY) WITHOUT ROWID");
  writerConn.exec("CREATE TABLE IF NOT EXISTS hidden_owners (owner INTEGER PRIMARY KEY) WITHOUT ROWID");
  writerConn.exec("CREATE TABLE IF NOT EXISTS deleted_meta (key TEXT PRIMARY KEY) WITHOUT ROWID");

  const base = openUsageStore({ DatabaseSync: Driver, connection: writerConn, file: archiveFile, log });
  const writer = base.open();

  const readerConn = new Driver(memUri);
  try { readerConn.exec("PRAGMA busy_timeout = 5000"); } catch {}
  // 归档文件始终附加：归档参与核心查询时用它做基线；新代际不参与核心查询，
  // 但历史账本条目仍从归档只读保留（它们不按会话区分，也不随会话重扫消失）。
  let archiveAttached = false;
  let archiveOnWriter = false;
  if (!snapshotEntry && fs.existsSync(archiveFile)) {
    try {
      readerConn.exec("ATTACH DATABASE " + sqlString(sqliteReadOnlyUri(archiveFile)) + " AS arch");
      archiveAttached = true;
    } catch (e) {
      log?.warn?.("[token-tracker] 归档库无法附加（按空归档继续）：", e?.message || e);
    }
    if (archiveAttached) {
      try {
        // 写事务内查归档时必须走写连接自己，避免共享内存库跨连接的表锁冲突。
        writerConn.exec("ATTACH DATABASE " + sqlString(sqliteReadOnlyUri(archiveFile)) + " AS arch");
        archiveOnWriter = true;
      } catch (e) {
        log?.warn?.("[token-tracker] 写连接无法附加归档（改走独立只读查询）：", e?.message || e);
      }
    }
  }

  function archOne(sql, ...params) {
    if (!archiveOnWriter) return null;
    try { return writer.prepare(sql).get(...params) || null; } catch { return null; }
  }
  function archAll(sql, ...params) {
    if (!archiveOnWriter) return [];
    try { return writer.prepare(sql).all(...params); } catch { return []; }
  }

  function installReaderViews() {
    const arch = archiveAttached && archiveCoreIncluded;
    const prefix = arch ? "arch." : null;
    const drop = [
      "usage_facts", "traffic_daily", "ledger_daily", "turns", "calls",
      "session_files", "entry_claims", "ledger_entries", "meta", "summary_pending",
    ];
    for (const v of drop) { try { readerConn.exec("DROP VIEW IF EXISTS temp." + v); } catch {} }
    const fromMainOrArch = (table, cols) => arch
      ? `SELECT ${cols} FROM arch.${table} UNION ALL SELECT ${cols} FROM main.${table}`
      : `SELECT ${cols} FROM main.${table}`;

    if (arch) {
      readerConn.exec(
        `CREATE TEMP VIEW usage_facts AS
         SELECT day,hour,agent,bucket,model,provider,
                SUM(total) AS total, SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write, SUM(assistant) AS assistant
         FROM (SELECT day,hour,agent,bucket,model,provider,total,input,output,cache_read,cache_write,assistant FROM arch.usage_facts
               UNION ALL
               SELECT day,hour,agent,bucket,model,provider,total,input,output,cache_read,cache_write,assistant FROM main.usage_facts)
         GROUP BY day,hour,agent,bucket,model,provider
         HAVING SUM(total)!=0 OR SUM(input)!=0 OR SUM(output)!=0 OR SUM(cache_read)!=0 OR SUM(cache_write)!=0 OR SUM(assistant)!=0`
      );
      readerConn.exec(
        `CREATE TEMP VIEW traffic_daily AS
         SELECT day,agent,bucket,model,provider,
                SUM(up_text) AS up_text, SUM(up_image) AS up_image,
                SUM(down_text) AS down_text, SUM(down_media) AS down_media,
                SUM(up_system) AS up_system, SUM(up_tools) AS up_tools,
                SUM(up_conversation) AS up_conversation, SUM(up_requests) AS up_requests
         FROM (SELECT day,agent,bucket,model,provider,up_text,up_image,down_text,down_media,
                      up_system,up_tools,up_conversation,up_requests FROM arch.traffic_daily
               UNION ALL
               SELECT day,agent,bucket,model,provider,up_text,up_image,down_text,down_media,
                      up_system,up_tools,up_conversation,up_requests FROM main.traffic_daily)
         GROUP BY day,agent,bucket,model,provider
         HAVING SUM(up_text)!=0 OR SUM(up_image)!=0 OR SUM(down_text)!=0 OR SUM(down_media)!=0
             OR SUM(up_system)!=0 OR SUM(up_tools)!=0 OR SUM(up_conversation)!=0 OR SUM(up_requests)!=0`
      );
      readerConn.exec(
        `CREATE TEMP VIEW ledger_daily AS
         SELECT day,agent,kind,model,provider,SUM(total) AS total
         FROM (SELECT day,agent,kind,model,provider,total FROM arch.ledger_daily
               UNION ALL
               SELECT day,agent,kind,model,provider,total FROM main.ledger_daily)
         GROUP BY day,agent,kind,model,provider
         HAVING SUM(total)!=0`
      );
      readerConn.exec(
        `CREATE TEMP VIEW turns AS
         SELECT * FROM arch.turns WHERE session_key NOT IN (SELECT key FROM main.promoted)
         UNION ALL SELECT * FROM main.turns`
      );
      readerConn.exec(
        `CREATE TEMP VIEW calls AS
         SELECT * FROM arch.calls WHERE session_key NOT IN (SELECT key FROM main.promoted)
         UNION ALL SELECT * FROM main.calls`
      );
      readerConn.exec(
        `CREATE TEMP VIEW session_files AS
         SELECT * FROM arch.session_files WHERE key NOT IN (SELECT key FROM main.promoted)
         UNION ALL SELECT * FROM main.session_files`
      );
      readerConn.exec(
        `CREATE TEMP VIEW entry_claims AS
         SELECT entry_id, owner FROM arch.entry_claims WHERE owner NOT IN (SELECT owner FROM main.hidden_owners)
         UNION ALL SELECT entry_id, owner FROM main.entry_claims`
      );
      readerConn.exec(`CREATE TEMP VIEW ledger_entries AS ${fromMainOrArch("ledger_entries", LEDGER_COLS.join(", "))}`);
      readerConn.exec(
        `CREATE TEMP VIEW meta AS
         SELECT key, value FROM arch.meta WHERE key NOT IN (SELECT key FROM main.meta)
           AND key NOT IN (SELECT key FROM main.deleted_meta)
         UNION ALL SELECT key, value FROM main.meta`
      );
      readerConn.exec(`CREATE TEMP VIEW summary_pending AS SELECT * FROM main.summary_pending`);
    } else {
      for (const v of ["usage_facts", "traffic_daily", "turns", "calls", "session_files", "entry_claims", "meta", "summary_pending"]) {
        readerConn.exec(`CREATE TEMP VIEW ${v} AS SELECT * FROM main.${v}`);
      }
      if (archiveAttached) {
        // 新代际不拿归档做会话基线，但历史账本条目仍保留可读，并与新代际的账本增量合并。
        readerConn.exec(
          `CREATE TEMP VIEW ledger_daily AS
           SELECT day,agent,kind,model,provider,SUM(total) AS total
           FROM (SELECT day,agent,kind,model,provider,total FROM arch.ledger_daily
                 UNION ALL SELECT day,agent,kind,model,provider,total FROM main.ledger_daily)
           GROUP BY day,agent,kind,model,provider HAVING SUM(total)!=0`
        );
        readerConn.exec(
          `CREATE TEMP VIEW ledger_entries AS
           SELECT ${LEDGER_COLS.join(", ")} FROM arch.ledger_entries
           UNION ALL
           SELECT ${LEDGER_COLS.join(", ")} FROM main.ledger_entries`
        );
      } else {
        readerConn.exec(`CREATE TEMP VIEW ledger_daily AS SELECT * FROM main.ledger_daily`);
        readerConn.exec(`CREATE TEMP VIEW ledger_entries AS SELECT * FROM main.ledger_entries`);
      }
    }
    try { readerConn.exec("PRAGMA query_only = ON"); } catch {}
  }
  installReaderViews();

  // ── 事务与日志缓冲 ──
  let txDepth = 0;
  let currentOps = null;
  let replaying = false;
  let lastSeq = 0;
  let currentSegment = null;
  let currentSegmentFrames = 0;
  let opSeq = 0;

  // ── 分段轻量索引：启动只读各段 light 侧车；calls 不常驻，按会话从原始帧重建 ──
  const sessionFrameRefs = new Map();     // key -> [{ file, offset, bytes, seq }]
  const loadedCallSessions = new Map();   // key -> 最近使用序号（LRU），仅给显式装载/迁移核对使用
  let loadedCallSeq = 0;
  const MAX_LOADED_CALL_SESSIONS = 96;
  // 快照模式的常态读取不把调用明细塞进内存 SQLite：按会话临时重建，最多只留少量会话在内存里。
  const sessionCallCache = new Map();     // key -> 该会话生效的调用行数组（CALL_COLS 顺序）
  let sessionCallCacheRows = 0;
  const MAX_CACHED_CALL_SESSIONS = 4;
  const MAX_CACHED_CALL_ROWS = 4000;
  function invalidateSessionCallCache(key) {
    const k = String(key);
    const old = sessionCallCache.get(k);
    if (!old) return;
    sessionCallCache.delete(k);
    sessionCallCacheRows = Math.max(0, sessionCallCacheRows - old.length);
  }
  function dropSessionCallCacheFor(k) {
    while (sessionCallCache.size > MAX_CACHED_CALL_SESSIONS || sessionCallCacheRows > MAX_CACHED_CALL_ROWS) {
      const oldest = sessionCallCache.keys().next().value;
      if (oldest === k && sessionCallCache.size === 1) break;
      invalidateSessionCallCache(oldest);
    }
  }
  function cacheSessionCalls(k, rows) {
    const key = String(k);
    invalidateSessionCallCache(key);
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_CACHED_CALL_ROWS) return rows;
    sessionCallCache.set(key, rows);
    sessionCallCacheRows += rows.length;
    dropSessionCallCacheFor(key);
    return rows;
  }
  let currentSegmentLightOps = [];       // 当前未封段操作的轻量副本（无 calls）
  let currentSegmentIndex = new Map();    // key -> [{ offset, bytes, seq }]
  let currentSegmentMetaRows = [];        // 本段最后一个已提交帧后的 meta 快照
  let currentSegmentMetaDeleted = [];
  function refreshCurrentSegmentMetaSnapshot() {
    try {
      currentSegmentMetaRows = writer.prepare("SELECT key, value FROM meta WHERE substr(key,1,11)<>'scan_state:'").all()
        .map((r) => [r.key, r.value]);
      currentSegmentMetaDeleted = writer.prepare("SELECT key FROM deleted_meta").all().map((r) => r.key);
    } catch {}
  }
  const lightSidecarPath = (entry) => {
    const fp = segmentFilePath(logDir, entry);
    return fp ? fp.replace(/\.ttl$/i, ".light.json.gz") : "";
  };
  function lightOpOf(op) {
    if (!op || typeof op !== "object") return op;
    if (op.o === "replace" || op.o === "append") {
      const { calls, ...rest } = op;
      return rest;
    }
    return { ...op };
  }
  function addFrameRef(key, ref) {
    if (!key) return;
    let arr = sessionFrameRefs.get(key);
    if (!arr) { arr = []; sessionFrameRefs.set(key, arr); }
    arr.push(ref);
  }
  function readFrameAt(filePath, offset, bytes) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, "r");
      const buf = Buffer.alloc(bytes);
      let got = 0;
      while (got < bytes) {
        const n = fs.readSync(fd, buf, got, bytes - got, offset + got);
        if (!n) break;
        got += n;
      }
      if (got !== bytes) return null;
      return decodeLogFrame(buf, 0);
    } catch { return null; }
    finally { if (fd != null) { try { fs.closeSync(fd); } catch {} } }
  }
  function writeLightSidecar(entry) {
    if (!entry || !currentSegmentLightOps.length) return false;
    const fp = lightSidecarPath(entry);
    if (!fp) return false;
    try {
      const index = {};
      for (const [k, arr] of currentSegmentIndex) index[k] = arr;
      const body = {
        v: 1, lastSeq: Number(entry.lastSeq) || lastSeq,
        ops: currentSegmentLightOps, index,
        metaRows: currentSegmentMetaRows, metaDeleted: currentSegmentMetaDeleted,
      };
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(body), "utf8"), { level: 6 });
      const tmp = fp + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
      const fd = fs.openSync(tmp, "w", 0o600);
      try { fs.writeSync(fd, gz); try { fs.fdatasyncSync(fd); } catch {} } finally { try { fs.closeSync(fd); } catch {} }
      try { fs.renameSync(tmp, fp); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
      entry.sealed = true;
      entry.lightFile = path.basename(fp);
      return true;
    } catch (e) {
      log?.warn?.("[token-tracker] 段轻量索引写入失败（下次启动将重读原段）：", e?.message || e);
      return false;
    }
  }
  function readLightSidecar(entry) {
    const fp = lightSidecarPath(entry);
    if (!fp || !fs.existsSync(fp)) return null;
    try {
      const obj = JSON.parse(zlib.gunzipSync(fs.readFileSync(fp)).toString("utf8"));
      if (!obj || obj.v !== 1 || !Array.isArray(obj.ops)) return null;
      // 旧侧车里的 turns / calls 行可能仍是旧列宽：回放前按当前列数补 0。
      obj.ops = normalizeLogOps(obj.ops);
      return obj;
    } catch (e) {
      log?.warn?.("[token-tracker] 段轻量索引损坏，改读原段：", e?.message || e);
      return null;
    }
  }
  function dropLoadedCallsExcept(keepKey = null) {
    while (loadedCallSessions.size > MAX_LOADED_CALL_SESSIONS) {
      const oldest = loadedCallSessions.keys().next().value;
      if (oldest === keepKey && loadedCallSessions.size === 1) break;
      loadedCallSessions.delete(oldest);
      try { writer.prepare("DELETE FROM calls WHERE session_key = ?").run(oldest); } catch {}
    }
  }

  // ── 续扫状态检查点：独立文件、按文件增长节流，不进日志帧也不进 SQLite meta ──
  const scanStateKey = (key) => String(key).startsWith("scan_state:") ? String(key) : null;
  const scanStateValues = new Map();      // metaKey -> JSON 字符串
  const scanStateSaved = new Map();       // metaKey -> { size, savedAt, path }
  const scanStatePending = new Map();     // metaKey -> 待检查是否写盘的 JSON 字符串
  const scanStateDeletes = new Set();
  const scanStateFileName = (key) => "ss-" + crypto.createHash("sha1").update(String(key)).digest("hex") + ".json";
  function loadScanStateFiles() {
    let names = [];
    try { names = fs.readdirSync(scanStateDir).filter((n) => n.endsWith(".json")); } catch { names = []; }
    for (const name of names) {
      const fp = path.join(scanStateDir, name);
      try {
        const obj = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (!obj || typeof obj !== "object" || typeof obj.key !== "string" || !scanStateKey(obj.key)) continue;
        const json = JSON.stringify(obj.value ?? null);
        scanStateValues.set(obj.key, json);
        try {
          const parsed = JSON.parse(json);
          scanStateSaved.set(obj.key, {
            size: Number(parsed?.row?.size) || 0,
            savedAt: Number(parsed?.savedAt) || 0,
            path: fp,
          });
        } catch {}
      } catch (e) {
        log?.warn?.("[token-tracker] 续扫检查点损坏，忽略：" + name);
        try { fs.rmSync(fp, { force: true }); } catch {}
      }
    }
  }
  function writeScanStateAtomic(key, valueString) {
    const fp = path.join(scanStateDir, scanStateFileName(key));
    const tmp = fp + ".tmp-" + process.pid + "-" + Math.random().toString(36).slice(2);
    const value = JSON.parse(valueString);
    const text = JSON.stringify({ key, value });
    const fd = fs.openSync(tmp, "w", 0o600);
    try { fs.writeSync(fd, text); try { fs.fdatasyncSync(fd); } catch {} } finally { try { fs.closeSync(fd); } catch {} }
    try { fs.renameSync(tmp, fp); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} throw e; }
  }
  function shouldWriteScanState(key, valueString) {
    let value;
    try { value = JSON.parse(valueString); } catch { return false; }
    const size = Number(value?.row?.size) || 0;
    const b64 = typeof value?.gz === "string" ? value.gz : "";
    const approxBytes = Math.floor((b64.length * 3) / 4);
    const saved = scanStateSaved.get(key);
    if (!saved) return approxBytes > 0;
    if (size < saved.size) return true; // 文件被截断/重写：立刻盖掉旧检查点
    return size - saved.size >= scanStateGrowthBytes;
  }
  function flushScanStateCheckpoints() {
    for (const key of scanStateDeletes) {
      const saved = scanStateSaved.get(key);
      try { if (saved?.path) fs.rmSync(saved.path, { force: true }); } catch {}
      scanStateSaved.delete(key);
    }
    scanStateDeletes.clear();
    for (const [key, valueString] of scanStatePending) {
      if (!scanStateValues.has(key)) continue;
      if (!shouldWriteScanState(key, valueString)) continue;
      try {
        writeScanStateAtomic(key, valueString);
        let size = 0, savedAt = 0;
        try { const v = JSON.parse(valueString); size = Number(v?.row?.size) || 0; savedAt = Number(v?.savedAt) || 0; } catch {}
        scanStateSaved.set(key, { size, savedAt, path: path.join(scanStateDir, scanStateFileName(key)) });
      } catch (e) {
        log?.warn?.("[token-tracker] 续扫检查点写入失败（" + key + "）：", e?.message || e);
      }
    }
    scanStatePending.clear();
  }
  loadScanStateFiles();

  function pushOp(op) {
    if (replaying || !currentOps) {
      if (!replaying && txDepth === 0) {
        throw new Error("写入操作必须在事务内执行");
      }
      return;
    }
    if (op && typeof op.key === "string"
      && (op.o === "replace" || op.o === "append" || op.o === "delete" || op.o === "promote")) {
      invalidateSessionCallCache(op.key);
    }
    currentOps.push(op);
  }

  // ── 写库基础查询 ──
  const stmtCache = new Map();
  function wstmt(sql) {
    let s = stmtCache.get(sql);
    if (!s) { s = writer.prepare(sql); stmtCache.set(sql, s); }
    return s;
  }
  function clearWriterStmts() { stmtCache.clear(); }

  function readerAll(sql, ...params) { return readerConn.prepare(sql).all(...params); }
  function readerOne(sql, ...params) { return readerConn.prepare(sql).get(...params) || null; }

  function archiveRowsForSession(key) {
    if (!archiveAttached || !archiveCoreIncluded) return { file: null, turns: [], claims: [], hasCalls: false };
    const colsT = TURN_COLS.join(", ");
    return {
      file: archOne(`SELECT ${SESSION_FILE_COLS.join(", ")} FROM arch.session_files WHERE key = ?`, key),
      turns: archAll(`SELECT ${colsT} FROM arch.turns WHERE session_key = ? ORDER BY seq`, key).map((r) => TURN_COLS.map((c) => r[c] ?? null)),
      hasCalls: !!archOne("SELECT 1 AS x FROM arch.calls WHERE session_key = ? LIMIT 1", key),
      claims: archAll(`SELECT entry_id FROM arch.entry_claims WHERE owner = ?`, hashSessionKey(key)).map((r) => r.entry_id),
    };
  }

  function writerTurnsForSession(key) {
    return writer.prepare(`SELECT ${TURN_COLS.join(", ")} FROM turns WHERE session_key = ? ORDER BY seq`).all(key)
      .map((r) => TURN_COLS.map((c) => r[c] ?? null));
  }

  function writerCallsForSession(key) {
    return writer.prepare(`SELECT ${CALL_COLS.join(", ")} FROM calls WHERE session_key = ? ORDER BY call_no`).all(key)
      .map((r) => CALL_COLS.map((c) => r[c] ?? null));
  }

  function writerRowsForSession(key) {
    return { turns: writerTurnsForSession(key), calls: writerCallsForSession(key) };
  }

  function ensurePromoted(key) {
    if (snapshotActive) return false;
    const k = String(key);
    const hit = writer.prepare("SELECT 1 AS x FROM promoted WHERE key = ?").get(k);
    if (hit) return false;
    const arch = archiveRowsForSession(k);
    const owner = hashSessionKey(k);
    const hasAny = !!arch.file || arch.turns.length > 0 || arch.hasCalls || arch.claims.length > 0;
    if (!hasAny) {
      // 新会话不在归档里：只要保证以后归档里同名键不会冒出来（归档冻结，不会）。
      writer.prepare("INSERT OR IGNORE INTO promoted (key) VALUES (?)").run(k);
      return false;
    }
    writer.prepare("INSERT OR IGNORE INTO promoted (key) VALUES (?)").run(k);
    writer.prepare("INSERT OR IGNORE INTO hidden_owners (owner) VALUES (?)").run(owner);
    if (arch.file) {
      const vals = SESSION_FILE_COLS.map((c) => arch.file[c] ?? null);
      writer.prepare(`INSERT OR REPLACE INTO session_files (${SESSION_FILE_COLS.join(", ")}) VALUES (${SESSION_FILE_COLS.map(() => "?").join(",")})`).run(...vals);
    }
    const insT = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
    for (const v of arch.turns) insT.run(...v);
    // 归档的 calls 不在内存里常驻：真实加载由 ensureSessionCallsLoaded 按会话索引重建。
    const insCl = writer.prepare("INSERT OR IGNORE INTO entry_claims (entry_id, owner) VALUES (?, ?)");
    for (const id of arch.claims) insCl.run(String(id), owner);
    // 归档汇总里本来就有该会话的旧贡献；复制旧行只是为了让近期表持有完整会话，
    // 汇总差量仍为 0，后续追加/替换/删除按「新贡献 - 旧贡献」改差量。
    pushOp({ o: "promote", key: k });
    return true;
  }

  function applyPromotedFromArchive(key) {
    const k = String(key);
    if (writer.prepare("SELECT 1 AS x FROM promoted WHERE key = ?").get(k)) return;
    ensurePromoted(k);
  }

  function readSpeedStateAny() {
    const raw = writer.prepare("SELECT value FROM meta WHERE key = ?").get(SPEED_STATE_KEY);
    if (raw) { try { return JSON.parse(raw.value); } catch { return null; } }
    if (archiveAttached && archiveCoreIncluded) {
      const a = archOne("SELECT value FROM arch.meta WHERE key = ?", SPEED_STATE_KEY);
      if (a) { try { return JSON.parse(a.value); } catch { return null; } }
    }
    return null;
  }

  function writeSpeedStateRaw(state) {
    writer.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)").run(SPEED_STATE_KEY, JSON.stringify(state));
  }

  function diffContrib(newC, oldC) {
    const fm = new Map();
    const tm = new Map();
    const fk = (e) => e.day + "\u0000" + e.hour + "\u0000" + e.agent + "\u0000" + e.bucket + "\u0000" + e.model + "\u0000" + e.provider;
    const tk = (e) => e.day + "\u0000" + e.agent + "\u0000" + e.bucket + "\u0000" + e.model + "\u0000" + e.provider;
    const FIELDS = [
      "total", "input", "output", "cacheRead", "cacheWrite", "assistant",
      "upText", "upImage", "downText", "downMedia",
      "upSystem", "upTools", "upConversation", "upRequests",
    ];
    const add = (map, key, e, sign) => {
      let cur = map.get(key);
      if (!cur) {
        cur = { ...e };
        for (const f of FIELDS) if (f in cur) cur[f] = sign * num(cur[f]);
        map.set(key, cur);
        return;
      }
      for (const f of FIELDS) if (f in e && f in cur) cur[f] = num(cur[f]) + sign * num(e[f]);
    };
    for (const e of newC.facts || []) add(fm, fk(e), e, 1);
    for (const e of oldC.facts || []) add(fm, fk(e), e, -1);
    for (const e of newC.traffic || []) add(tm, tk(e), e, 1);
    for (const e of oldC.traffic || []) add(tm, tk(e), e, -1);
    return {
      facts: [...fm.values()].filter((e) => e.total || e.input || e.output || e.cacheRead || e.cacheWrite || e.assistant),
      traffic: [...tm.values()].filter((e) => e.upText || e.upImage || e.downText || e.downMedia ||
        e.upSystem || e.upTools || e.upConversation || e.upRequests),
    };
  }

  // ── 会话写入内部实现（运行期和回放共用）──
  // 快照模式写入时：旧调用直接从「快照块 + 日志帧」临时重建，不往内存 SQLite 的 calls 表写。
  // 归档模式仍沿用内存 calls 表（旧结构需要它做升格与回放）。
  function rawReplaceSession(key, fileVals, turnParams, callParams, persistCalls = true) {
    const k = String(key);
    writer.prepare("DELETE FROM turns WHERE session_key = ?").run(k);
    if (persistCalls) {
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(k);
    } else if (loadedCallSessions.has(k)) {
      // 显式装载过旧调用的会话被写入后，内存表里的旧行必须同步清掉，防止陈旧读取。
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(k);
      loadedCallSessions.delete(k);
    }
    const insF = writer.prepare(`INSERT OR REPLACE INTO session_files (${SESSION_FILE_COLS.join(", ")}) VALUES (${SESSION_FILE_COLS.map(() => "?").join(",")})`);
    insF.run(...fileVals);
    const insT = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
    for (const v of turnParams) insT.run(...v);
    if (persistCalls) {
      const insC = writer.prepare(`INSERT INTO calls (${CALL_COLS.join(", ")}) VALUES (${CALL_COLS.map(() => "?").join(",")})`);
      for (const v of callParams) insC.run(...v);
    }
    const s = readSpeedStateAny();
    writeSpeedStateRaw(s && s.version === SPEED_STATE_VERSION ? { ...s, dirty: true } : { version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 });
  }

  function rawAppendSession(key, fileVals, turnParams, callParams, persistCalls = true) {
    if (!persistCalls && loadedCallSessions.has(String(key))) {
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(String(key));
      loadedCallSessions.delete(String(key));
    }
    const insF = writer.prepare(`INSERT OR REPLACE INTO session_files (${SESSION_FILE_COLS.join(", ")}) VALUES (${SESSION_FILE_COLS.map(() => "?").join(",")})`);
    insF.run(...fileVals);
    const upT = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
    for (const v of turnParams) upT.run(...v);
    if (persistCalls && callParams.length) {
      const insC = writer.prepare(`INSERT INTO calls (${CALL_COLS.join(", ")}) VALUES (${CALL_COLS.map(() => "?").join(",")})`);
      for (const v of callParams) insC.run(...v);
    }
    const state = readSpeedStateAny();
    if (state && state.version === SPEED_STATE_VERSION && state.dirty !== true) {
      const next = advanceSpeedState(state, callParams);
      if (next !== state) writeSpeedStateRaw(next);
    }
  }

  function rawDeleteSession(key, persistCalls = true) {
    const k = String(key);
    writer.prepare("DELETE FROM turns WHERE session_key = ?").run(k);
    if (persistCalls) {
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(k);
    } else if (loadedCallSessions.has(k)) {
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(k);
      loadedCallSessions.delete(k);
    }
    writer.prepare("DELETE FROM session_files WHERE key = ?").run(k);
    const s = readSpeedStateAny();
    writeSpeedStateRaw(s && s.version === SPEED_STATE_VERSION ? { ...s, dirty: true } : { version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 });
  }

  function applyReplaceRaw(key, fileVals, turnParams, callParams) {
    const persistCalls = !snapshotActive;
    const oldTurns = writerTurnsForSession(key);
    const oldCalls = snapshotActive ? reconstructSnapshotCalls(key) : writerCallsForSession(key);
    const oldC = buildContribution(oldTurns, oldCalls);
    const newC = buildContribution(turnParams, callParams);
    const delta = diffContrib(newC, oldC);
    applyContributionDelta(writer, delta, 1);
    rawReplaceSession(key, fileVals, turnParams, callParams, persistCalls);
    return { turns: turnParams.length, calls: callParams.length, delta };
  }

  function applyAppendRaw(key, fileVals, turnParams, callParams) {
    const persistCalls = !snapshotActive;
    const oldTurns = writerTurnsForSession(key);
    const oldCalls = snapshotActive ? reconstructSnapshotCalls(key) : writerCallsForSession(key);
    const oldC = buildContribution(oldTurns, oldCalls);
    const turnMap = new Map(oldTurns.map((v) => [String(v[1]), v]));
    for (const v of turnParams) turnMap.set(String(v[1]), v);
    const callMap = new Map(oldCalls.map((v) => [String(v[2]), v]));
    for (const v of callParams) callMap.set(String(v[2]), v);
    const newTurns = [...turnMap.values()].sort((a, b) => Number(a[1]) - Number(b[1]));
    const newCalls = [...callMap.values()].sort((a, b) => Number(a[2]) - Number(b[2]));
    const newC = buildContribution(newTurns, newCalls);
    const delta = diffContrib(newC, oldC);
    applyContributionDelta(writer, delta, 1);
    rawAppendSession(key, fileVals, turnParams, callParams, persistCalls);
    return { turns: turnParams.length, calls: callParams.length, delta };
  }

  function applyDeleteRaw(key) {
    const persistCalls = !snapshotActive;
    const oldTurns = writerTurnsForSession(key);
    const oldCalls = snapshotActive ? reconstructSnapshotCalls(key) : writerCallsForSession(key);
    const oldC = buildContribution(oldTurns, oldCalls);
    const delta = diffContrib({ facts: [], traffic: [] }, oldC);
    applyContributionDelta(writer, delta, 1);
    rawDeleteSession(key, persistCalls);
    return { sessionFiles: oldTurns.length ? 1 : 0, turns: oldTurns.length, calls: oldCalls.length, delta };
  }

  function applyClaimRaw(id, owner) {
    const entryId = String(id);
    writer.prepare("INSERT OR IGNORE INTO entry_claims (entry_id, owner) VALUES (?, ?)").run(entryId, owner);
  }

  function applyReleaseRaw(owner) {
    writer.prepare("DELETE FROM entry_claims WHERE owner = ?").run(owner);
    writer.prepare("INSERT OR IGNORE INTO hidden_owners (owner) VALUES (?)").run(owner);
  }

  // 近期账本只保留去重 rid 与汇总增量：界面不展示账本明细，原文在归档/宿主账本里。
  const recentLedgerRids = new Set();
  let recentLedgerCount = 0;

  function applyLedgerDailyDeltas(db, rows) {
    if (!rows || !rows.length) return 0;
    const up = db.prepare(
      "INSERT INTO ledger_daily (day,agent,kind,model,provider,total) VALUES (?,?,?,?,?,?)" +
      " ON CONFLICT(day,agent,kind,model,provider) DO UPDATE SET total = total + excluded.total"
    );
    const del = db.prepare(
      "DELETE FROM ledger_daily WHERE day=? AND agent=? AND kind=? AND model=? AND provider=? AND total=0"
    );
    let n = 0;
    for (const r of rows) {
      if (!num(r.total)) continue;
      up.run(text(r.day), text(r.agent), text(r.kind), text(r.model), text(r.provider), num(r.total));
      del.run(text(r.day), text(r.agent), text(r.kind), text(r.model), text(r.provider));
      n += 1;
    }
    return n;
  }

  function applyLedgerRows(rows) {
    let inserted = 0;
    const factRows = [];
    const ledgerRows = [];
    for (const values of rows) {
      if (!values) continue;
      const rid = text(values[0]);
      if (!rid || recentLedgerRids.has(rid)) continue;
      if (archiveAttached && archOne("SELECT 1 AS x FROM arch.ledger_entries WHERE rid = ?", rid)) continue;
      recentLedgerRids.add(rid);
      recentLedgerCount += 1;
      inserted += 1;
      const kind = text(values[8]);
      if (kind !== "memory" && kind !== "utility") continue;
      const input = num(values[12]);
      const cacheRead = num(values[14]);
      const adjInput = cacheRead > 0 && input >= cacheRead ? input - cacheRead : input;
      factRows.push({
        day: values[3], hour: rawHour(values[4]), agent: values[5], bucket: "ledger",
        model: values[6], provider: values[7], total: values[16], input: adjInput,
        output: values[13], cacheRead, cacheWrite: values[15], assistant: 1,
      });
      ledgerRows.push({ day: values[3], agent: values[5], kind, model: values[6], provider: values[7], total: values[16] });
    }
    if (factRows.length) applyFactDeltasTx(writer, factRows);
    if (ledgerRows.length) applyLedgerDailyDeltas(writer, ledgerRows);
    return inserted;
  }

  function applyMetaRaw(key, value) {
    const k = String(key);
    writer.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(k, JSON.stringify(value === undefined ? null : value));
    writer.prepare("DELETE FROM deleted_meta WHERE key = ?").run(k);
  }

  function applyMetaDeleteRaw(key) {
    const k = String(key);
    writer.prepare("DELETE FROM meta WHERE key = ?").run(k);
    writer.prepare("INSERT OR IGNORE INTO deleted_meta (key) VALUES (?)").run(k);
  }

  function applyOp(op) {
    if (!op || typeof op !== "object") return;
    switch (op.o) {
      case "promote":
        applyPromotedFromArchive(op.key);
        return;
      case "replace":
        if (op.d) {
          applyContributionDelta(writer, op.d, 1);
          rawReplaceSession(op.key, op.file, op.turns || [], op.calls || []);
        } else {
          applyReplaceRaw(op.key, op.file, op.turns || [], op.calls || []);
        }
        return;
      case "append":
        if (op.d) {
          applyContributionDelta(writer, op.d, 1);
          rawAppendSession(op.key, op.file, op.turns || [], op.calls || []);
        } else {
          applyAppendRaw(op.key, op.file, op.turns || [], op.calls || []);
        }
        return;
      case "delete":
        if (op.d) {
          applyContributionDelta(writer, op.d, 1);
          rawDeleteSession(op.key);
        } else {
          applyDeleteRaw(op.key);
        }
        return;
      case "claim":
        applyClaimRaw(op.id, op.owner);
        return;
      case "release":
        applyReleaseRaw(op.owner);
        return;
      case "ledger":
        applyLedgerRows(op.rows || []);
        return;
      case "meta":
        applyMetaRaw(op.key, op.value);
        return;
      case "meta_delete":
        applyMetaDeleteRaw(op.key);
        return;
      case "clear_claims": {
        writer.prepare("DELETE FROM entry_claims").run();
        return;
      }
      case "mark_speed_dirty": {
        const s = readSpeedStateAny();
        writeSpeedStateRaw(s && s.version === SPEED_STATE_VERSION ? { ...s, dirty: true } : { version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 });
        return;
      }
      default:
        throw new Error("未知日志操作：" + String(op.o));
    }
  }

  function markSpeedDirtyRaw() {
    const s = readSpeedStateAny();
    writeSpeedStateRaw(s && s.version === SPEED_STATE_VERSION ? { ...s, dirty: true } : { version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 });
  }

  // 轻量回放：只恢复 turns / session_files / claims / promoted / 汇总差量 / meta，不把 calls 放回内存。
  // 来自封段侧车的 append/replace/delete 没有 calls；来自活动段原帧的 op 带 calls，只用于更新速度汇总。
  function applyLightOp(op) {
    if (!op || typeof op !== "object") return;
    switch (op.o) {
      case "promote":
        applyPromotedFromArchive(op.key);
        return;
      case "replace": {
        if (op.d) applyContributionDelta(writer, op.d, 1);
        writer.prepare("DELETE FROM turns WHERE session_key = ?").run(op.key);
        const insF = writer.prepare(`INSERT OR REPLACE INTO session_files (${SESSION_FILE_COLS.join(", ")}) VALUES (${SESSION_FILE_COLS.map(() => "?").join(",")})`);
        insF.run(...(op.file || []));
        const insT = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
        for (const v of op.turns || []) insT.run(...v);
        markSpeedDirtyRaw();
        return;
      }
      case "append": {
        if (op.d) applyContributionDelta(writer, op.d, 1);
        const insF = writer.prepare(`INSERT OR REPLACE INTO session_files (${SESSION_FILE_COLS.join(", ")}) VALUES (${SESSION_FILE_COLS.map(() => "?").join(",")})`);
        insF.run(...(op.file || []));
        const upT = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
        for (const v of op.turns || []) upT.run(...v);
        if (Array.isArray(op.calls) && op.calls.length) {
          const state = readSpeedStateAny();
          if (state && state.version === SPEED_STATE_VERSION && state.dirty !== true) {
            const next = advanceSpeedState(state, op.calls);
            if (next !== state) writeSpeedStateRaw(next);
          }
        }
        return;
      }
      case "delete":
        if (op.d) applyContributionDelta(writer, op.d, 1);
        writer.prepare("DELETE FROM turns WHERE session_key = ?").run(op.key);
        writer.prepare("DELETE FROM session_files WHERE key = ?").run(op.key);
        markSpeedDirtyRaw();
        return;
      case "claim": applyClaimRaw(op.id, op.owner); return;
      case "release": applyReleaseRaw(op.owner); return;
      case "clear_claims": writer.prepare("DELETE FROM entry_claims").run(); return;
      case "ledger": applyLedgerRows(op.rows || []); return;
      case "meta": applyMetaRaw(op.key, op.value); return;
      case "meta_delete": applyMetaDeleteRaw(op.key); return;
      case "mark_speed_dirty": markSpeedDirtyRaw(); return;
      default: return;
    }
  }

  function applyMetaRowsSnapshot(rows, deleted) {
    if (Array.isArray(rows)) {
      const up = writer.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
      for (const pair of rows) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        if (scanStateKey(pair[0])) continue;
        up.run(String(pair[0]), String(pair[1]));
        writer.prepare("DELETE FROM deleted_meta WHERE key = ?").run(String(pair[0]));
      }
    }
    if (Array.isArray(deleted)) {
      for (const k of deleted) applyMetaDeleteRaw(k);
    }
  }

  // 快照模式：从快照调用块 + 所有包含该会话的日志帧按序重建生效调用行（不写内存 SQLite）。
  function reconstructSnapshotCalls(sessionKey) {
    const k = String(sessionKey);
    const refs = sessionFrameRefs.get(k) || [];
    const callMap = new Map();
    const hasSnap = snapshotReader.loadCallsIndex().has(k);
    if (!hasSnap && !refs.length) return [];
    if (hasSnap) {
      for (const v of snapshotReader.readSessionCalls(k)) callMap.set(String(v[2]), v);
    }
    for (const ref of refs) {
      const res = readFrameAt(ref.file, ref.offset, ref.bytes);
      if (!res || !res.ok) continue;
      for (const op of res.ops) {
        if (!op || op.key !== k) continue;
        if (op.o === "replace") {
          callMap.clear();
          for (const v of op.calls || []) callMap.set(String(v[2]), v);
        } else if (op.o === "append") {
          for (const v of op.calls || []) callMap.set(String(v[2]), v);
        } else if (op.o === "delete") {
          callMap.clear();
        }
      }
    }
    return [...callMap.values()].sort((a, b) => Number(a[2]) - Number(b[2]));
  }

  function effectiveSnapshotCalls(sessionKey) {
    const k = String(sessionKey);
    const hit = sessionCallCache.get(k);
    if (hit) {
      sessionCallCache.delete(k);
      sessionCallCache.set(k, hit);
      return hit;
    }
    return cacheSessionCalls(k, reconstructSnapshotCalls(k));
  }

  function callRowObject(v) {
    const out = {};
    for (let i = 0; i < CALL_COLS.length; i += 1) out[CALL_COLS[i]] = v[i] ?? null;
    return out;
  }

  // 显式把某会话调用写入内存 calls 表：仅供迁移核对/压缩校验/测试等需要 SQL 直查的路径使用。
  function ensureSessionCallsLoaded(sessionKey) {
    const k = String(sessionKey);
    if (loadedCallSessions.has(k)) {
      loadedCallSessions.delete(k);
      loadedCallSessions.set(k, ++loadedCallSeq);
      return true;
    }
    if (snapshotActive) {
      const hasSnap = snapshotReader.loadCallsIndex().has(k);
      const refs = sessionFrameRefs.get(k) || [];
      if (!hasSnap && !refs.length) return false;
      const rows = reconstructSnapshotCalls(k);
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(k);
      const ins = writer.prepare(`INSERT INTO calls (${CALL_COLS.join(", ")}) VALUES (${CALL_COLS.map(() => "?").join(",")})`);
      for (const v of rows) ins.run(...v);
    } else {
      const refs = sessionFrameRefs.get(k) || [];
      const isProm = !!writer.prepare("SELECT 1 AS x FROM promoted WHERE key = ?").get(k);
      if (!isProm && !refs.length) return false;
      const callMap = new Map();
      if (isProm && archiveAttached && archiveCoreIncluded) {
        for (const r of archAll(`SELECT ${CALL_COLS.join(", ")} FROM arch.calls WHERE session_key = ? ORDER BY call_no`, k)) {
          const vals = CALL_COLS.map((c) => r[c] ?? null);
          callMap.set(String(vals[2]), vals);
        }
      }
      for (const ref of refs) {
        const res = readFrameAt(ref.file, ref.offset, ref.bytes);
        if (!res || !res.ok) continue;
        for (const op of res.ops) {
          if (!op || op.key !== k) continue;
          if (op.o === "replace") {
            callMap.clear();
            for (const v of op.calls || []) callMap.set(String(v[2]), v);
          } else if (op.o === "append") {
            for (const v of op.calls || []) callMap.set(String(v[2]), v);
          } else if (op.o === "delete") {
            callMap.clear();
          }
        }
      }
      writer.prepare("DELETE FROM calls WHERE session_key = ?").run(k);
      const ins = writer.prepare(`INSERT INTO calls (${CALL_COLS.join(", ")}) VALUES (${CALL_COLS.map(() => "?").join(",")})`);
      const sorted = [...callMap.values()].sort((a, b) => Number(a[2]) - Number(b[2]));
      for (const v of sorted) ins.run(...v);
    }
    loadedCallSessions.delete(k);
    loadedCallSessions.set(k, ++loadedCallSeq);
    dropLoadedCallsExcept(k);
    return true;
  }

  function markSessionLoaded(k) {
    const key = String(k);
    if (loadedCallSessions.has(key)) loadedCallSessions.delete(key);
    loadedCallSessions.set(key, ++loadedCallSeq);
    dropLoadedCallsExcept(key);
  }

  // ── 读取与回放清单段 ──
  function applyLightBatch(ops) {
    if (!ops || !ops.length) return;
    replaying = true;
    try {
      writer.exec("BEGIN");
      for (const op of ops) applyLightOp(op);
      writer.exec("COMMIT");
    } catch (e) {
      try { writer.exec("ROLLBACK"); } catch {}
      throw e;
    } finally { replaying = false; }
  }

  function indexFrameRefsFromSidecar(entry, fp, index) {
    if (!index || typeof index !== "object") return;
    for (const key of Object.keys(index)) {
      const arr = Array.isArray(index[key]) ? index[key] : [];
      for (const ref of arr) {
        if (!ref) continue;
        addFrameRef(key, { file: fp, offset: Number(ref.offset) || 0, bytes: Number(ref.bytes) || 0, seq: Number(ref.seq) || 0 });
      }
    }
  }

  function readRawSegmentLight(entry, fp, { isLast, maxSeqRef, keepCurrent }) {
    const res = readLogSegment(fp);
    if (res.truncated && isLast) {
      try { truncateLogFile(fp, res.validBytes); } catch {}
    }
    if (res.corrupt) {
      log?.warn?.("[token-tracker] 日志段存在损坏帧：" + fp);
      if (!isLast) throw new Error("日志段损坏：" + fp);
    }
    const frames = res.frames;
    for (const fr of frames) {
      if (fr.seq <= maxSeqRef.value) throw new Error("日志帧顺序回退：" + fp + " seq=" + fr.seq);
      replaying = true;
      try {
        writer.exec("BEGIN");
        for (const op of fr.ops) applyLightOp(op);
        writer.exec("COMMIT");
      } catch (e) {
        try { writer.exec("ROLLBACK"); } catch {}
        throw e;
      } finally { replaying = false; }
      const ref = { file: fp, offset: fr.offset, bytes: fr.bytes, seq: fr.seq };
      const seenKeys = new Set();
      for (const op of fr.ops) {
        if (op && (op.o === "replace" || op.o === "append" || op.o === "delete" || op.o === "promote") && typeof op.key === "string" && op.key) seenKeys.add(op.key);
        if (keepCurrent) currentSegmentLightOps.push(lightOpOf(op));
      }
      for (const key of seenKeys) {
        addFrameRef(key, ref);
        if (keepCurrent) {
          let arr = currentSegmentIndex.get(key);
          if (!arr) { arr = []; currentSegmentIndex.set(key, arr); }
          arr.push({ offset: fr.offset, bytes: fr.bytes, seq: fr.seq });
        }
      }
      maxSeqRef.value = fr.seq;
      if (keepCurrent) refreshCurrentSegmentMetaSnapshot();
    }
    entry.bytes = res.bytes;
    entry.frames = frames.length;
    if (frames.length) entry.lastSeq = frames[frames.length - 1].seq;
    return res;
  }

  function loadSnapshotBaseIntoWriter() {
    if (!snapshotReader) return;
    const streamedBase = typeof snapshotReader.hasStreamedBase === "function" && snapshotReader.hasStreamedBase();
    const base = typeof snapshotReader.readBaseHeader === "function" ? snapshotReader.readBaseHeader() : snapshotReader.readBase();
    const insert = (table, cols, rows) => {
      if (!Array.isArray(rows) || !rows.length) return;
      const ins = writer.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(",")})`);
      for (const row of rows) ins.run(...row);
    };
    writer.exec("BEGIN");
    try {
      if (streamedBase) {
        const colsOf = {
          session_files: SESSION_FILE_COLS,
          usage_facts: SUMMARY_COLUMNS.usage_facts,
          traffic_daily: SUMMARY_COLUMNS.traffic_daily,
          ledger_daily: SUMMARY_COLUMNS.ledger_daily,
        };
        const sinks = new Map();
        const upMeta = writer.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)");
        snapshotReader.forEachBaseRow((table, row) => {
          if (table === "meta") {
            if (!Array.isArray(row) || row.length !== 2) return;
            const key = String(row[0]);
            if (scanStateKey(key)) return;
            upMeta.run(key, String(row[1] == null ? "null" : row[1]));
            return;
          }
          const cols = colsOf[table];
          if (!cols) return;
          let sink = sinks.get(table);
          if (!sink) {
            sink = writer.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(",")})`);
            sinks.set(table, sink);
          }
          sink.run(...row);
        });
      } else {
        insert("session_files", SESSION_FILE_COLS, base.session_files);
        for (const [table, cols] of Object.entries(SUMMARY_COLUMNS)) insert(table, cols, base[table]);
        const upMeta = writer.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)");
        for (const pair of base.meta || []) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          const key = String(pair[0]);
          if (scanStateKey(key)) continue;
          upMeta.run(key, String(pair[1] == null ? "null" : pair[1]));
        }
      }
      if (Array.isArray(base.turns) && base.turns.length) {
        insert("turns", TURN_COLS, base.turns);
      } else if (typeof snapshotReader.forEachTurn === "function") {
        // 逐行读轮次，避免整块 JSON.parse 抬高堆容量。
        const ins = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
        snapshotReader.forEachTurn((row) => ins.run(...row));
      } else {
        insert("turns", TURN_COLS, base.turns);
      }
      writer.exec("COMMIT");
    } catch (e) {
      try { writer.exec("ROLLBACK"); } catch {}
      throw e;
    }
  }

  function loadPersistedState() {
    if (snapshotDir) {
      snapshotReader = new SnapshotReader(snapshotDir, { log });
      snapshotActive = true;
      loadSnapshotBaseIntoWriter();
    }
    const maxSeqRef = { value: 0 };
    manifest.segments = Array.isArray(manifest.segments) ? manifest.segments : [];
    for (let i = 0; i < manifest.segments.length; i += 1) {
      const entry = manifest.segments[i];
      const fp = segmentFilePath(logDir, entry);
      if (!fp) continue;
      const isLast = i === manifest.segments.length - 1;
      const sidecar = entry.sealed === true ? readLightSidecar(entry) : null;
      if (sidecar) {
        applyLightBatch(sidecar.ops || []);
        applyMetaRowsSnapshot(sidecar.metaRows, sidecar.metaDeleted);
        indexFrameRefsFromSidecar(entry, fp, sidecar.index);
        maxSeqRef.value = Math.max(maxSeqRef.value, Number(sidecar.lastSeq) || Number(entry.lastSeq) || 0);
        entry.bytes = fs.existsSync(fp) ? fs.statSync(fp).size : Number(entry.bytes) || 0;
        entry.sealed = true;
        // 已封段不会再有当前写入
        currentSegment = null; currentSegmentFrames = 0;
        continue;
      }
      const res = readRawSegmentLight(entry, fp, { isLast, maxSeqRef, keepCurrent: isLast });
      if (res.corrupt && !isLast) throw new Error("日志段损坏：" + fp);
      if (isLast) {
        currentSegment = entry;
        currentSegmentFrames = res.frames.length;
        refreshCurrentSegmentMetaSnapshot();
      }
    }
    lastSeq = maxSeqRef.value;
  }
  loadPersistedState();

  // 启动后没有段/最后段达到大小阈值，则等首次写入时换段。
  function localDayOfMs(ms) { return dayOfLocal(new Date(ms).toISOString()); }

  function sealAndRotate(last) {
    if (last) {
      last.lastSeq = lastSeq;
      const fp = segmentFilePath(logDir, last);
      if (fp && fs.existsSync(fp)) {
        try { last.bytes = fs.statSync(fp).size; } catch {}
        writeLightSidecar(last);
      }
    }
  }

  function rotateSegmentIfNeeded(encodedLen) {
    const last = manifest.segments[manifest.segments.length - 1] || null;
    const lastPath = last ? segmentFilePath(logDir, last) : null;
    let lastSize = 0;
    if (lastPath) { try { lastSize = fs.statSync(lastPath).size; } catch { lastSize = 0; } }
    const dayChanged = last && last.day && last.day !== localDayOfMs(now());
    const tooBig = lastPath && (lastSize + encodedLen > maxSegmentBytes || lastSize >= maxSegmentBytes);
    if (lastPath && !dayChanged && !tooBig) {
      currentSegment = last; currentSegmentFrames = Number(last.frames) || currentSegmentFrames; return;
    }
    if (last && lastPath) {
      // 旧段自此只读；先把轻量索引和末态 meta 封口，再开新段。
      sealAndRotate(last);
    }
    const id = Number(manifest.nextSegment) || (manifest.segments.length + 1);
    manifest.nextSegment = id + 1;
    const ts = now();
    const rel = newLogSegmentName(manifest.generation, id, ts);
    fs.mkdirSync(path.dirname(path.join(logDir, rel)), { recursive: true });
    const entry = { id, file: rel, day: localDayOfMs(ts), createdAt: new Date(ts).toISOString(), bytes: 0, frames: 0, sealed: false };
    manifest.segments.push(entry);
    writeLogManifestAtomic(manifestPath, manifest);
    currentSegment = entry;
    currentSegmentFrames = 0;
    currentSegmentLightOps = [];
    currentSegmentIndex = new Map();
    refreshCurrentSegmentMetaSnapshot();
  }

  function appendFrameToLog(ops) {
    if (!ops || !ops.length) return null;
    const seq = lastSeq + 1;
    const buf = encodeLogFrame(seq, ops);
    rotateSegmentIfNeeded(buf.length - 24);
    const fp = segmentFilePath(logDir, currentSegment);
    let before = 0;
    try { before = fs.statSync(fp).size; } catch { before = 0; }
    try {
      const bytes = appendFramesToFile(fp, [buf], { fsync: false });
      currentSegment.bytes = before + bytes;
      currentSegment.frames = (Number(currentSegment.frames) || currentSegmentFrames || 0) + 1;
      currentSegment.frames = currentSegment.frames;
      return {
        undo() {
          try { truncateLogFile(fp, before); } catch {}
          currentSegment.bytes = before;
          currentSegment.frames = Math.max(0, (Number(currentSegment.frames) || 1) - 1);
          currentSegmentFrames = currentSegment.frames;
        },
        commit() {
          lastSeq = seq;
          currentSegment.lastSeq = seq;
          const ref = { file: fp, offset: before, bytes: buf.length, seq };
          const seenKeys = new Set();
          for (const op of ops) {
            if (op && (op.o === "replace" || op.o === "append" || op.o === "delete" || op.o === "promote") && typeof op.key === "string" && op.key) seenKeys.add(op.key);
            currentSegmentLightOps.push(lightOpOf(op));
          }
          for (const key of seenKeys) {
            addFrameRef(key, ref);
            let arr = currentSegmentIndex.get(key);
            if (!arr) { arr = []; currentSegmentIndex.set(key, arr); }
            arr.push({ offset: before, bytes: buf.length, seq });
          }
          refreshCurrentSegmentMetaSnapshot();
        },
      };
    } catch (e) {
      try { truncateLogFile(fp, before); } catch {}
      throw e;
    }
  }

  // ── 事务包装：外层在内存事务提交前写日志帧 ──
  const txStats = { begins: 0, commits: 0 };
  function transaction(fn) {
    if (replaying) return base.transaction(fn);
    if (txDepth > 0) {
      const snapshot = currentOps.length;
      const snapScan = new Map(scanStateValues);
      const snapSaved = new Map(scanStateSaved);
      const snapPending = new Map(scanStatePending);
      const snapDel = new Set(scanStateDeletes);
      const snapLedgerRids = new Set(recentLedgerRids);
      const snapLedgerCount = recentLedgerCount;
      txDepth += 1;
      try {
        const out = base.transaction(fn);
        return out;
      } catch (e) {
        currentOps.length = snapshot;
        scanStateValues.clear(); for (const [k, v] of snapScan) scanStateValues.set(k, v);
        scanStateSaved.clear(); for (const [k, v] of snapSaved) scanStateSaved.set(k, v);
        scanStatePending.clear(); for (const [k, v] of snapPending) scanStatePending.set(k, v);
        scanStateDeletes.clear(); for (const v of snapDel) scanStateDeletes.add(v);
        recentLedgerRids.clear(); for (const v of snapLedgerRids) recentLedgerRids.add(v);
        recentLedgerCount = snapLedgerCount;
        throw e;
      } finally { txDepth -= 1; }
    }
    const ops = [];
    const prevOps = currentOps;
    currentOps = ops;
    const snapScan = new Map(scanStateValues);
    const snapSaved = new Map(scanStateSaved);
    const snapPending = new Map(scanStatePending);
    const snapDel = new Set(scanStateDeletes);
    const snapLedgerRids = new Set(recentLedgerRids);
    const snapLedgerCount = recentLedgerCount;
    txDepth = 1;
    txStats.begins += 1;
    let frame = null;
    try {
      const out = base.transaction(() => {
        const res = fn();
        frame = appendFrameToLog(ops);
        return res;
      });
      if (frame) frame.commit();
      txStats.commits += 1;
      flushScanStateCheckpoints();
      return out;
    } catch (e) {
      if (frame && frame.undo) frame.undo();
      scanStateValues.clear(); for (const [k, v] of snapScan) scanStateValues.set(k, v);
      scanStateSaved.clear(); for (const [k, v] of snapSaved) scanStateSaved.set(k, v);
      scanStatePending.clear(); for (const [k, v] of snapPending) scanStatePending.set(k, v);
      scanStateDeletes.clear(); for (const v of snapDel) scanStateDeletes.add(v);
      recentLedgerRids.clear(); for (const v of snapLedgerRids) recentLedgerRids.add(v);
      recentLedgerCount = snapLedgerCount;
      throw e;
    } finally {
      txDepth = 0;
      currentOps = prevOps;
    }
  }

  function ensureTx(fn) {
    if (txDepth > 0 || replaying) return fn();
    return transaction(fn);
  }

  // ── 对外业务 API（与 usage-store 同形，但按日志语义实现）──
  function getMeta(key, fallback) {
    const k = String(key);
    if (scanStateKey(k)) {
      const raw = scanStateValues.get(k);
      if (raw == null) return fallback;
      try { return JSON.parse(raw); } catch { return fallback; }
    }
    const local = writer.prepare("SELECT value FROM meta WHERE key = ?").get(k);
    if (local) { try { return JSON.parse(local.value); } catch { return fallback; } }
    if (writer.prepare("SELECT 1 AS x FROM deleted_meta WHERE key = ?").get(k)) return fallback;
    if (archiveAttached && archiveCoreIncluded) {
      const arch = archOne("SELECT value FROM arch.meta WHERE key = ?", k);
      if (arch) { try { return JSON.parse(arch.value); } catch { return fallback; } }
    }
    return fallback;
  }

  function setMeta(key, value) {
    const k = String(key);
    const v = value === undefined ? null : value;
    if (scanStateKey(k)) {
      return ensureTx(() => {
        let json;
        try { json = JSON.stringify(v); } catch { json = "null"; }
        scanStateValues.set(k, json);
        scanStatePending.set(k, json);
        scanStateDeletes.delete(k);
      });
    }
    return ensureTx(() => {
      applyMetaRaw(k, v);
      pushOp({ o: "meta", key: k, value: v });
    });
  }

  function listMetaByPrefix(prefix) {
    const p = String(prefix ?? "");
    // 扫描状态等本地元数据只看内存/日志覆盖，不把归档里的旧状态当现行；其它键可回退归档。
    if (p.startsWith("scan_state:")) {
      const out = [];
      for (const [key, value] of scanStateValues) {
        if (key.startsWith(p)) out.push({ key, value });
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    }
    if (archiveAttached && archiveCoreIncluded) return readerAll("SELECT key, value FROM meta WHERE substr(key,1,length(?))=? ORDER BY key", p, p).map((r) => ({ ...r }));
    return writer.prepare("SELECT key, value FROM meta WHERE substr(key,1,length(?))=? ORDER BY key").all(p, p).map((r) => ({ ...r }));
  }

  function deleteMeta(key) {
    const k = String(key);
    if (scanStateKey(k)) {
      return ensureTx(() => {
        const had = scanStateValues.has(k);
        scanStateValues.delete(k);
        scanStatePending.delete(k);
        if (had || scanStateSaved.has(k)) scanStateDeletes.add(k);
        return had ? 1 : 0;
      });
    }
    return ensureTx(() => {
      const changes = Number(writer.prepare("DELETE FROM meta WHERE key = ?").run(k)?.changes) || 0;
      applyMetaDeleteRaw(k);
      pushOp({ o: "meta_delete", key: k });
      return changes;
    });
  }

  function getSchemaVersion() { return base.getSchemaVersion(); }

  const SESSION_FILE_SELECT = "SELECT key, agent, type, channel, file_path AS filePath, file_name AS fileName, mtime, size, " +
    "first_at AS firstAt, last_at AS lastAt, title, message_count AS messageCount, " +
    "assistant_count AS assistantCount, skipped_lines AS skippedLines, origin, updated_at AS updatedAt FROM session_files WHERE key = ?";

  function getSessionFile(key) {
    const k = String(key);
    const local = writer.prepare(SESSION_FILE_SELECT).get(k);
    if (local) return { ...local };
    if (archiveAttached && archiveCoreIncluded && !writer.prepare("SELECT 1 AS x FROM promoted WHERE key = ?").get(k)) {
      const arch = archOne("SELECT key, agent, type, channel, file_path AS filePath, file_name AS fileName, mtime, size, " +
        "first_at AS firstAt, last_at AS lastAt, title, message_count AS messageCount, " +
        "assistant_count AS assistantCount, skipped_lines AS skippedLines, origin, updated_at AS updatedAt " +
        "FROM arch.session_files WHERE key = ?", k);
      return arch || null;
    }
    return null;
  }

  function listSessionFiles() {
    const cols = "key, agent, type, channel, file_path AS filePath, file_name AS fileName, mtime, size, " +
      "first_at AS firstAt, last_at AS lastAt, title, message_count AS messageCount, " +
      "assistant_count AS assistantCount, skipped_lines AS skippedLines, origin, updated_at AS updatedAt";
    const out = new Map();
    if (archiveAttached && archiveCoreIncluded) {
      const promoted = new Set(writer.prepare("SELECT key FROM promoted").all().map((r) => r.key));
      for (const r of archAll(`SELECT ${cols} FROM arch.session_files ORDER BY key`)) {
        if (!promoted.has(r.key)) out.set(r.key, { ...r });
      }
    }
    for (const r of writer.prepare(`SELECT ${cols} FROM session_files ORDER BY key`).all()) out.set(r.key, { ...r });
    return [...out.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)));
  }

  function normalizeSessionArgs(key, file, turns, calls) {
    const k = String(key);
    const f = file && typeof file === "object" ? file : {};
    const turnParams = [];
    const turnList = Array.isArray(turns) ? turns : [];
    for (let i = 0; i < turnList.length; i += 1) turnParams.push(turnValues(turnList[i], k, i));
    const callParams = [];
    const callList = Array.isArray(calls) ? calls : [];
    for (let i = 0; i < callList.length; i += 1) callParams.push(callValues(callList[i], k, i));
    const updatedAt = f.updatedAt == null || f.updatedAt === "" ? new Date(now()).toISOString() : f.updatedAt;
    const fileVals = sessionFileValues(k, { ...f, updatedAt });
    return { k, f, turnParams, callParams, fileVals };
  }

  function replaceSession({ key, file: fileRow, turns, calls } = {}) {
    if (key == null || key === "") throw new Error("replaceSession 需要 key");
    const norm = normalizeSessionArgs(key, fileRow, turns, calls);
    return ensureTx(() => {
      ensurePromoted(norm.k);
      if (!snapshotActive) ensureSessionCallsLoaded(norm.k);
      const res = applyReplaceRaw(norm.k, norm.fileVals, norm.turnParams, norm.callParams);
      if (!snapshotActive) markSessionLoaded(norm.k);
      pushOp({ o: "replace", key: norm.k, file: norm.fileVals, turns: norm.turnParams, calls: norm.callParams, d: res.delta });
      return { turns: res.turns, calls: res.calls };
    });
  }

  function appendSession({ key, file: fileRow, turns, calls } = {}) {
    if (key == null || key === "") throw new Error("appendSession 需要 key");
    const norm = normalizeSessionArgs(key, fileRow, turns, calls);
    return ensureTx(() => {
      ensurePromoted(norm.k);
      if (!snapshotActive) ensureSessionCallsLoaded(norm.k);
      const res = applyAppendRaw(norm.k, norm.fileVals, norm.turnParams, norm.callParams);
      if (!snapshotActive) markSessionLoaded(norm.k);
      pushOp({ o: "append", key: norm.k, file: norm.fileVals, turns: norm.turnParams, calls: norm.callParams, d: res.delta });
      return { turns: res.turns, calls: res.calls };
    });
  }

  function deleteSession(key) {
    if (key == null || key === "") return { sessionFiles: 0, turns: 0, calls: 0 };
    const k = String(key);
    return ensureTx(() => {
      ensurePromoted(k);
      if (!snapshotActive) ensureSessionCallsLoaded(k);
      const res = applyDeleteRaw(k);
      if (!snapshotActive) markSessionLoaded(k);
      pushOp({ o: "delete", key: k, d: res.delta });
      return { sessionFiles: res.sessionFiles, turns: res.turns, calls: res.calls };
    });
  }

  function claimEntry(entryId, sessionKey) {
    if (typeof entryId !== "string" || entryId === "") return true;
    const id = entryId;
    const owner = hashSessionKey(sessionKey);
    return ensureTx(() => {
      ensurePromoted(String(sessionKey ?? ""));
      // 内存里已有（同事务/最近）
      const local = writer.prepare("SELECT 1 AS x FROM entry_claims WHERE entry_id = ?").get(id);
      if (local) return false;
      if (snapshotActive) {
        const owner = snapshotReader.findClaim(id);
        if (owner != null && !writer.prepare("SELECT 1 AS x FROM hidden_owners WHERE owner = ?").get(owner)) return false;
      }
      if (archiveAttached && archiveCoreIncluded) {
        const a = archOne("SELECT owner FROM arch.entry_claims WHERE entry_id = ?", id);
        if (a) {
          const hidden = writer.prepare("SELECT 1 AS x FROM hidden_owners WHERE owner = ?").get(a.owner);
          if (!hidden) return false;
        }
      }
      applyClaimRaw(id, owner);
      pushOp({ o: "claim", id, owner });
      return true;
    });
  }

  function claimExists(entryId) {
    if (typeof entryId !== "string" || entryId === "") return false;
    const local = writer.prepare("SELECT 1 AS x FROM entry_claims WHERE entry_id = ?").get(entryId);
    if (local) return true;
    if (snapshotActive) {
      const owner = snapshotReader.findClaim(entryId);
      if (owner != null && !writer.prepare("SELECT 1 AS x FROM hidden_owners WHERE owner = ?").get(owner)) return true;
    }
    if (archiveAttached && archiveCoreIncluded) {
      const a = archOne("SELECT owner FROM arch.entry_claims WHERE entry_id = ?", entryId);
      if (a) {
        const hidden = writer.prepare("SELECT 1 AS x FROM hidden_owners WHERE owner = ?").get(a.owner);
        if (!hidden) return true;
      }
    }
    return false;
  }

  function claimOwner(entryId) {
    if (typeof entryId !== "string" || entryId === "") return null;
    const local = writer.prepare("SELECT owner FROM entry_claims WHERE entry_id = ?").get(entryId);
    if (local) return Number(local.owner);
    if (snapshotActive) {
      const owner = snapshotReader.findClaim(entryId);
      if (owner != null && !writer.prepare("SELECT 1 AS x FROM hidden_owners WHERE owner = ?").get(owner)) return owner;
    }
    if (archiveAttached && archiveCoreIncluded) {
      const a = archOne("SELECT owner FROM arch.entry_claims WHERE entry_id = ?", entryId);
      if (a) {
        const hidden = writer.prepare("SELECT 1 AS x FROM hidden_owners WHERE owner = ?").get(a.owner);
        if (!hidden) return Number(a.owner);
      }
    }
    return null;
  }

  // 检查点重建状态时的占位认领：已被本会话认领或尚未认领的消息允许重新喂给解析器；
  // 已被其它会话抢走的（分叉复制行）仍跳过，保持与在线增量同一判定。
  function claimAllowsCatchup(entryId, sessionKey) {
    const owner = claimOwner(entryId);
    return owner == null || owner === hashSessionKey(sessionKey);
  }

  function releaseClaims(sessionKey) {
    const k = String(sessionKey ?? "");
    const owner = hashSessionKey(k);
    return ensureTx(() => {
      ensurePromoted(k);
      const changes = Number(writer.prepare("DELETE FROM entry_claims WHERE owner = ?").run(owner)?.changes) || 0;
      applyReleaseRaw(owner);
      pushOp({ o: "release", owner });
      return changes;
    });
  }

  function clearClaims() {
    return ensureTx(() => {
      const n = Number(writer.prepare("DELETE FROM entry_claims").run()?.changes) || 0;
      pushOp({ o: "clear_claims" });
      return n;
    });
  }

  function insertLedgerEntries(rows) {
    if (!Array.isArray(rows) || !rows.length) return 0;
    const vals = [];
    let invalid = 0;
    for (const row of rows) {
      const v = ledgerValues(row);
      if (!v) { invalid += 1; continue; }
      vals.push(v);
    }
    if (invalid) log?.warn?.("[token-tracker] ledger 写入跳过 " + invalid + " 行（缺 rid）");
    if (!vals.length) return 0;
    return ensureTx(() => {
      const insertedVals = [];
      const seen = new Set();
      for (const v of vals) {
        const rid = text(v[0]);
        if (seen.has(rid) || recentLedgerRids.has(rid)) continue;
        if (snapshotActive && snapshotReader.hasLedgerRid(rid)) continue;
        if (archiveAttached && archOne("SELECT 1 AS x FROM arch.ledger_entries WHERE rid = ?", rid)) continue;
        seen.add(rid);
        insertedVals.push(v);
      }
      if (!insertedVals.length) return 0;
      const n = applyLedgerRows(insertedVals);
      if (n > 0) pushOp({ o: "ledger", rows: insertedVals });
      return n;
    });
  }

  function countLedgerEntries() {
    let archived = 0;
    if (archiveAttached) {
      try { archived = Number(archOne("SELECT COUNT(*) AS n FROM arch.ledger_entries")?.n) || 0; } catch { archived = 0; }
    }
    const snapshotCount = snapshotActive ? (Number(snapshotReader.ledgerCount) || 0) : 0;
    return archived + snapshotCount + recentLedgerCount;
  }

  // 汇总 pending 在日志模式下即时维护：保持接口但恒为无待处理。
  function hasPendingSummary() { return false; }
  function flushPendingSummary() { return { facts: 0, traffic: 0, ledger: 0, days: 0 }; }

  // 日志模式的汇总由每次事务的差量即时维护；全量扫描逐会话 replaceSession 时也已同步好，
  // 这里只需要保留接口，不再从原始表重建（归档基线不参与新代际的会话汇总）。
  function rebuildSummaryAll() {
    return { facts: 0, traffic: 0, ledger: 0, days: 0 };
  }

  function clearSummary() {
    return ensureTx(() => {
      writer.exec("DELETE FROM usage_facts");
      writer.exec("DELETE FROM traffic_daily");
      writer.exec("DELETE FROM ledger_daily");
      writer.exec("DELETE FROM summary_pending");
      return true;
    });
  }

  function markAllSummaryPending() { return false; }

  // 速度状态：启动没有本地状态时回退归档 meta；读取容器
  function getSpeedStatsState() {
    return readSpeedStateAny();
  }
  function setSpeedStatsState(state) {
    return ensureTx(() => {
      applyMetaRaw(SPEED_STATE_KEY, state);
      pushOp({ o: "meta", key: SPEED_STATE_KEY, value: state });
    });
  }
  function markSpeedStatsDirty() {
    return ensureTx(() => {
      const s = readSpeedStateAny();
      const next = s && s.version === SPEED_STATE_VERSION ? { ...s, dirty: true } : { version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 };
      writeSpeedStateRaw(next);
      pushOp({ o: "mark_speed_dirty" });
    });
  }

  // 脏状态下的全量重算：归档未提升会话直接聚合；近期按会话索引逐个重建 calls，累计后即可丢弃缓存。
  let speedComputeCount = 0;
  function computeSpeedStatsState() {
    speedComputeCount += 1;
    const preLoaded = [...loadedCallSessions.keys()];
    let last = null;
    let sumOut = 0;
    let sumDur = 0;
    const consider = (v) => {
      if (Number(v[11]) !== 0 || Number(v[12]) !== 1) return;
      const durRaw = v[23];
      if (durRaw == null) return;
      const dur = Number(durRaw);
      if (!Number.isFinite(dur) || dur < 100 || dur > 599999) return;
      const out = num(v[14]), reasoning = num(v[17]), at = text(v[4]);
      sumOut += out; sumDur += dur;
      if (!last || at > text(last.at)) {
        last = { at, model: text(v[10]), provider: text(v[9]), out, reasoning, durMs: dur };
      }
    };
    if (!snapshotActive && archiveAttached && archiveCoreIncluded) {
      try {
        const stmt = writer.prepare(
          `SELECT ${CALL_COLS.map((c) => "c." + c).join(", ")} FROM arch.calls c ` +
          "WHERE c.failed = 0 AND c.has_usage = 1 AND c.duration_ms BETWEEN 100 AND 599999 " +
          "AND NOT EXISTS (SELECT 1 FROM main.promoted p WHERE p.key = c.session_key)"
        );
        for (const r of stmt.iterate()) consider(CALL_COLS.map((c) => r[c] ?? null));
      } catch {}
    }
    const keys = new Set();
    for (const r of writer.prepare("SELECT key FROM session_files").all()) keys.add(r.key);
    if (!snapshotActive) for (const r of writer.prepare("SELECT key FROM promoted").all()) keys.add(r.key);
    for (const k of sessionFrameRefs.keys()) keys.add(k);
    const readCalls = writer.prepare("SELECT " + CALL_COLS.join(", ") + " FROM calls WHERE session_key = ? AND failed = 0 AND has_usage = 1 AND duration_ms BETWEEN 100 AND 599999 ORDER BY at ASC");
    for (const key of keys) {
      try {
        if (snapshotActive) {
          // 快照 + 日志增量直接重建该会话调用，不写入内存 calls 表。
          for (const v of reconstructSnapshotCalls(key)) consider(v);
          continue;
        }
        if (!ensureSessionCallsLoaded(key)) continue;
        for (const r of readCalls.iterate(key)) consider(CALL_COLS.map((c) => r[c] ?? null));
      } catch {}
    }
    // 全量重算只是临时借用 calls 表，算完清掉临时会话；调用前已在内存里的热会话恢复回来。
    try { writer.exec("DELETE FROM calls"); } catch {}
    loadedCallSessions.clear();
    for (const key of preLoaded) { try { ensureSessionCallsLoaded(key); } catch {} }
    if (!last) return { version: SPEED_STATE_VERSION, dirty: false, last: null, sumOut: 0, sumDur: 0 };
    return { version: SPEED_STATE_VERSION, dirty: false, last, sumOut, sumDur };
  }

  // 强制全量重扫：开一个新代际，归档不再参与查询；当前内存投影清空后由扫描重新灌入。
  // 旧代际的段目录保留在磁盘上不删，出问题还能人工回退。
  function resetForFullScan() {
    if (snapshotActive) {
      try { readerConn.exec("PRAGMA query_only = OFF"); } catch {}
      for (const v of ["usage_facts", "traffic_daily", "ledger_daily", "turns", "calls", "session_files", "entry_claims", "ledger_entries", "meta", "summary_pending"]) {
        try { readerConn.exec("DROP VIEW IF EXISTS temp." + v); } catch {}
      }
      writer.exec("BEGIN");
      try {
        for (const t of ["usage_facts", "traffic_daily", "ledger_daily", "summary_pending", "turns", "calls", "session_files", "entry_claims", "ledger_entries", "promoted", "hidden_owners", "deleted_meta", "meta"]) writer.exec("DELETE FROM " + t);
        recentLedgerRids.clear();
        recentLedgerCount = 0;
        writer.exec("COMMIT");
      } catch (e) {
        try { writer.exec("ROLLBACK"); } catch {}
        throw e;
      }
      clearWriterStmts();
      applySchema(writerConn);
      try { writerConn.exec("DROP INDEX IF EXISTS turns_at"); writerConn.exec("DROP INDEX IF EXISTS turns_day"); } catch {}
      loadSnapshotBaseIntoWriter();
      writer.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)").run(SPEED_STATE_KEY, JSON.stringify({ version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 }));
      manifest = createEmptyLogManifest({ generation: "gen-" + now(), archiveFile: path.basename(archiveFile), archiveIncluded: false, now });
      manifest.snapshot = snapshotEntry;
      writeLogManifestAtomic(manifestPath, manifest);
      lastSeq = 0;
      currentSegment = null;
      currentSegmentFrames = 0;
      sessionFrameRefs.clear();
      loadedCallSessions.clear();
      sessionCallCache.clear();
      sessionCallCacheRows = 0;
      currentSegmentLightOps = [];
      currentSegmentIndex = new Map();
      currentSegmentMetaRows = [];
      currentSegmentMetaDeleted = [];
      scanStateValues.clear();
      scanStateSaved.clear();
      scanStatePending.clear();
      scanStateDeletes.clear();
      try {
        for (const n of fs.readdirSync(scanStateDir)) {
          if (n.endsWith(".json") || n.includes(".tmp-")) fs.rmSync(path.join(scanStateDir, n), { force: true });
        }
      } catch {}
      installReaderViews();
      return;
    }
    // 先采集归档里不随会话文件重扫消失的旧记录：缺失文件的 legacy 会话行、历史账本汇总的 ledger 部分。
    let legacyFiles = [];
    let legacyTurns = [];
    let ledgerFacts = [];
    if (archiveAttached) {
      try {
        legacyFiles = archAll(`SELECT ${SESSION_FILE_COLS.join(", ")} FROM arch.session_files WHERE origin = 'legacy'`)
          .map((r) => SESSION_FILE_COLS.map((c) => r[c] ?? null));
        legacyTurns = archAll(`SELECT ${TURN_COLS.join(", ")} FROM arch.turns WHERE origin = 'legacy'`)
          .map((r) => TURN_COLS.map((c) => r[c] ?? null));
        ledgerFacts = archAll(
          "SELECT day,hour,agent,bucket,model,provider,total,input,output,cache_read,cache_write,assistant " +
          "FROM arch.usage_facts WHERE bucket = 'ledger'"
        ).map((r) => ({ ...r }));
      } catch (e) {
        log?.warn?.("[token-tracker] 新代际保留归档 legacy/账本基线失败：", e?.e?.message || e?.message || e);
      }
    }
    try { readerConn.exec("PRAGMA query_only = OFF"); } catch {}
    for (const v of ["usage_facts", "traffic_daily", "ledger_daily", "turns", "calls", "session_files", "entry_claims", "ledger_entries", "meta", "summary_pending"]) {
      try { readerConn.exec("DROP VIEW IF EXISTS temp." + v); } catch {}
    }
    archiveIncluded = false;
    archiveCoreIncluded = false;
    writer.exec("BEGIN");
    try {
      for (const t of ["usage_facts", "traffic_daily", "ledger_daily", "summary_pending", "turns", "calls", "session_files", "entry_claims", "ledger_entries", "promoted", "hidden_owners", "deleted_meta", "meta"]) {
        writer.exec("DELETE FROM " + t);
      }
      recentLedgerRids.clear();
      recentLedgerCount = 0;
      writer.exec("COMMIT");
    } catch (e) {
      try { writer.exec("ROLLBACK"); } catch {}
      throw e;
    }
    clearWriterStmts();
    applySchema(writerConn);
    try { writerConn.exec("DROP INDEX IF EXISTS turns_at"); writerConn.exec("DROP INDEX IF EXISTS turns_day"); } catch {}
    // 写回 legacy 会话与 legacy 轮次（它们没有源文件可重扫）；旧账本条目的摘要从归档复制。
    if (legacyFiles.length) {
      const insF = writer.prepare(`INSERT OR REPLACE INTO session_files (${SESSION_FILE_COLS.join(", ")}) VALUES (${SESSION_FILE_COLS.map(() => "?").join(",")})`);
      for (const v of legacyFiles) insF.run(...v);
    }
    if (legacyTurns.length) {
      const insT = writer.prepare(`INSERT OR REPLACE INTO turns (${TURN_COLS.join(", ")}) VALUES (${TURN_COLS.map(() => "?").join(",")})`);
      for (const v of legacyTurns) insT.run(...v);
      applyContributionDelta(writer, buildContribution(legacyTurns, []), 1);
    }
    if (ledgerFacts.length) {
      const insF = writer.prepare("INSERT OR REPLACE INTO usage_facts (day,hour,agent,bucket,model,provider,total,input,output,cache_read,cache_write,assistant) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
      for (const r of ledgerFacts) {
        insF.run(r.day, r.hour, r.agent, r.bucket, r.model, r.provider, r.total, r.input, r.output, r.cache_read, r.cache_write, r.assistant);
      }
    }
    const ledgerDirty = writer.prepare("INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)");
    ledgerDirty.run(SPEED_STATE_KEY, JSON.stringify({ version: SPEED_STATE_VERSION, dirty: true, last: null, sumOut: 0, sumDur: 0 }));
    manifest = createEmptyLogManifest({
      generation: "gen-" + now(), archiveFile: path.basename(archiveFile), archiveIncluded: false, now,
    });
    writeLogManifestAtomic(manifestPath, manifest);
    lastSeq = 0;
    currentSegment = null;
    currentSegmentFrames = 0;
    sessionFrameRefs.clear();
    loadedCallSessions.clear();
    sessionCallCache.clear();
    sessionCallCacheRows = 0;
    currentSegmentLightOps = [];
    currentSegmentIndex = new Map();
    currentSegmentMetaRows = [];
    currentSegmentMetaDeleted = [];
    scanStateValues.clear();
    scanStateSaved.clear();
    scanStatePending.clear();
    scanStateDeletes.clear();
    try {
      for (const n of fs.readdirSync(scanStateDir)) {
        if (n.endsWith(".json") || n.includes(".tmp-")) fs.rmSync(path.join(scanStateDir, n), { force: true });
      }
    } catch {}
    installReaderViews();
  }

  // 导出/核对用的“当前生效”去重归属：快照旧归属过滤 hidden_owners 后，再叠加日志增量。
  function listEffectiveClaims() {
    if (!snapshotActive) {
      return readerAll("SELECT entry_id, owner FROM entry_claims ORDER BY entry_id, owner")
        .map((r) => ({ id: String(r.entry_id), owner: Number(r.owner) }));
    }
    const hidden = new Set(writer.prepare("SELECT owner FROM hidden_owners").all().map((r) => Number(r.owner)));
    const map = new Map();
    for (const c of snapshotReader.iterateClaims()) {
      if (!hidden.has(Number(c.owner))) map.set(String(c.id), Number(c.owner));
    }
    for (const r of writer.prepare("SELECT entry_id, owner FROM entry_claims").all()) {
      map.set(String(r.entry_id), Number(r.owner));
    }
    return [...map.entries()]
      .map(([id, owner]) => ({ id, owner }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.owner - b.owner));
  }

  // 导出/核对用的“当前生效”账本原始行：快照历史块 + 生效 SQL 行 + 日志帧里尚未落表的近期行。
  function listEffectiveLedgerRows() {
    const out = [];
    const seen = new Set();
    const push = (values) => {
      if (!Array.isArray(values)) return;
      const rid = String(values[0] ?? "");
      if (!rid || seen.has(rid)) return;
      seen.add(rid);
      out.push(values);
    };
    if (snapshotActive) {
      for (const rows of snapshotReader.iterateLedgerBlocks()) {
        for (const row of rows) push(Array.isArray(row) ? row : LEDGER_COLS.map((c) => row[c] ?? null));
      }
    }
    const db = archiveAttached && archiveCoreIncluded ? readerConn : writer;
    try {
      for (const r of db.prepare(`SELECT ${LEDGER_COLS.join(", ")} FROM ledger_entries ORDER BY rid`).iterate()) {
        push(LEDGER_COLS.map((c) => r[c] ?? null));
      }
    } catch {}
    for (const v of listLoggedLedgerRows()) push(v);
    return out;
  }

  function listSessionCalls(key) {
    const k = String(key);
    if (snapshotActive) {
      try { return effectiveSnapshotCalls(k).map(callRowObject); } catch { return []; }
    }
    try { if (!loadedCallSessions.has(k)) ensureSessionCallsLoaded(k); } catch {}
    try { return writer.prepare("SELECT * FROM calls WHERE session_key = ? ORDER BY at ASC, call_no ASC").all(k); } catch { return []; }
  }

  function listTurnCalls(key, turnNo, limit = 0) {
    const k = String(key);
    const turn = Number(turnNo);
    const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 0;
    if (snapshotActive) {
      let rows;
      try { rows = effectiveSnapshotCalls(k); } catch { return []; }
      const out = [];
      for (const v of rows) {
        if (Number(v[1]) !== turn) continue;
        out.push(callRowObject(v));
        if (max && out.length >= max) break;
      }
      return out;
    }
    try { if (!loadedCallSessions.has(k)) ensureSessionCallsLoaded(k); } catch {}
    try {
      if (max) return writer.prepare("SELECT * FROM calls WHERE session_key = ? AND turn_no = ? ORDER BY call_no ASC LIMIT ?").all(k, turn, max);
      return writer.prepare("SELECT * FROM calls WHERE session_key = ? AND turn_no = ? ORDER BY call_no ASC").all(k, turn);
    } catch { return []; }
  }

  // 给快照导出用的复用提示：当前生效快照目录，以及日志里改动过的会话键。
  // 没在 changedSessions 里的会话，其调用块与旧快照完全一致，可直接搬运。
  function getStorageExportHints() {
    return {
      snapshotDir: snapshotActive ? snapshotDir : null,
      changedSessions: snapshotActive ? new Set(sessionFrameRefs.keys()) : null,
    };
  }
  // 导出日志帧里尚未进 SQLite 的账本原始行（用于迁移到快照或完整性核对）。
  function listLoggedLedgerRows() {
    const out = [];
    const rows = Array.isArray(manifest.segments) ? manifest.segments : [];
    for (let i = 0; i < rows.length; i += 1) {
      const entry = rows[i];
      const fp = segmentFilePath(logDir, entry);
      if (!fp || !fs.existsSync(fp)) continue;
      const sidecar = entry.sealed === true ? readLightSidecar(entry) : null;
      if (sidecar) {
        for (const op of sidecar.ops || []) if (op && op.o === "ledger" && Array.isArray(op.rows)) out.push(...op.rows);
        continue;
      }
      const res = readLogSegment(fp);
      for (const fr of res.frames) {
        for (const op of fr.ops || []) if (op && op.o === "ledger" && Array.isArray(op.rows)) out.push(...op.rows);
      }
    }
    return out;
  }

  function reader() { return readerConn; }
  function close() {
    try { flushScanStateCheckpoints(); } catch {}
    sessionCallCache.clear();
    sessionCallCacheRows = 0;
    loadedCallSessions.clear();
    try { snapshotReader?.close?.(); } catch {}
    try { readerConn.close(); } catch {}
    try { base.close(); } catch {}
    clearWriterStmts();
  }

  // 后台降频时释放可丢弃的临时内存：会话调用缓存与显式装载到内存表里的调用行。
  // 快照基线/轮次投影是查询底座，继续保留；这里只清临时部分。
  function trimMemory() {
    let callsDropped = 0;
    try { callsDropped = Number(writer.prepare("DELETE FROM calls").run()?.changes) || 0; } catch {}
    loadedCallSessions.clear();
    sessionCallCache.clear();
    sessionCallCacheRows = 0;
    try { writer.exec("PRAGMA shrink_memory"); } catch {}
    try { readerConn.exec("PRAGMA shrink_memory"); } catch {}
    return { callsDropped };
  }

  const api = {
    // 对外的 open() 给统一只读视图；需要底层内存写连接的内部代码在模块内直接用 writer。
    open: () => readerConn,
    reader,
    close,
    transaction,
    getMeta, setMeta, listMetaByPrefix, deleteMeta, getSchemaVersion,
    getSessionFile, listSessionFiles, replaceSession, appendSession, deleteSession,
    getSpeedStatsState, setSpeedStatsState, markSpeedStatsDirty, computeSpeedStatsState,
    getSpeedComputeCount: () => speedComputeCount,
    insertLedgerEntries, countLedgerEntries,
    hasPendingSummary, flushPendingSummary, rebuildSummaryAll, clearSummary, markAllSummaryPending,
    resetForFullScan,
    ensureSessionCallsLoaded,
    listSessionCalls,
    listTurnCalls,
    trimMemory,
    listLoggedLedgerRows,
    listEffectiveClaims,
    listEffectiveLedgerRows,
    getStorageExportHints,
    getTransactionStats: () => ({ ...txStats }),
    claimEntry, claimExists, claimOwner, claimAllowsCatchup, releaseClaims, clearClaims,
    // 诊断/调试
    getPath: () => ({ archiveFile, logDir, manifestPath }),
    getLastSeq: () => lastSeq,
  };
  return api;
}

export default { openLogUsageStore };
