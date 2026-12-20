// 旧存储 → 新单库 usage.sqlite 的一次性迁移器。
//
// 旧数据分两处：
//   · cache.sqlite   sessions（每行一整块 JSON）/ turns（行存储）/ meta / entry_owner / scan_log
//   · usage-archive.jsonl （账本条目追加日志，短键紧凑对象）
//
// 迁移的全部约束都指向同一件事：旧文件是唯一的退路，绝不能碰。所以：
//   · 目标已存在 → 什么都不做（返回 migrated:false, reason:"exists"）。
//   · 先写 targetFile + ".migrating" 临时库，全部成功、连接干净关闭后再原子 rename 成目标；
//     写目标库任一步失败就把临时文件（连同 -wal / -shm）删掉并向上抛，旧文件原封不动，下次可以重试。
//   · 归档逐行流式读、逐行 INSERT，内存占用与行数无关；分批提交，15 万行不靠一个大事务硬扛。
//   · 旧 cache.sqlite 整体读不了（损坏 / 不是 SQLite / 只读打开失败）不拦迁移：回滚 cache 阶段、
//     记 warn、返回 skippedCache:true，照常建目标并迁归档——缓存是派生数据，坏了不该拦住启动。
//     旧 cache 原样留底。只有写目标库本身失败才抛错。
//   · 旧 entry_owner 不搬：接入时靠首次全量重扫重建 entry_claims，迁移只把 migration_pending=1 写好。
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { loadSqliteDriver } from "./cache-store.js";
import {
  applySchema, configureDatabase, writeMeta,
  SESSION_FILE_INSERT_SQL, sessionFileValues,
  TURN_INSERT_SQL, turnValues,
  LEDGER_INSERT_SQL, ledgerValues,
} from "./usage-schema.js";
import { rebuildSummaryAllTx } from "./usage-summary.js";

// 归档每处理这么多条有效记录提交一次，让 WAL 与待定工作保持有界。
const ARCHIVE_BATCH = 5000;

// 临时库的边车文件。成功路径只清边车（主文件要拿去 rename），失败/残留才连主文件一起清。
function removeSidecars(tmp) {
  for (const p of [tmp + "-wal", tmp + "-shm", tmp + "-journal"]) {
    try { fs.rmSync(p, { force: true }); } catch {}
  }
}

function removeTmp(tmp) {
  try { fs.rmSync(tmp, { force: true }); } catch {}
  removeSidecars(tmp);
}

/**
 * @param {{legacyCacheFile?: string, legacyArchiveFile?: string, targetFile: string, log?: object}} opts
 * @returns {Promise<{migrated: boolean, reason?: string, sessions?: number, turns?: number, ledger?: number, skipped?: number, skippedCache?: boolean}>}
 */
export async function migrateLegacyStore({ legacyCacheFile, legacyArchiveFile, targetFile, log = () => {} } = {}) {
  if (!targetFile) throw new Error("migrateLegacyStore 需要 targetFile");
  if (fs.existsSync(targetFile)) return { migrated: false, reason: "exists" };

  const DatabaseSync = loadSqliteDriver();
  if (!DatabaseSync) throw new Error("node:sqlite 驱动不可用，无法迁移");

  const tmp = targetFile + ".migrating";
  removeTmp(tmp); // 上次中断留下的临时库不能当成新库继续写
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });

  const stats = { migrated: true, sessions: 0, turns: 0, ledger: 0, skipped: 0, skippedCache: false };
  let db = null;
  try {
    db = new DatabaseSync(tmp);
    configureDatabase(db);
    applySchema(db); // 顺带写入当前 schema_version

    if (legacyCacheFile && fs.existsSync(legacyCacheFile)) {
      const before = { sessions: stats.sessions, turns: stats.turns, skipped: stats.skipped };
      try {
        migrateCache(DatabaseSync, db, legacyCacheFile, stats, log);
      } catch (e) {
        // migrateCache 内部已经把 cache 阶段的事务回滚，这里没有半截 cache 数据；
        // 计数也退回失败前（回滚掉的半截行不能算进返回值）。
        // 旧 cache 打不开只是少搬一批派生数据：记下来，继续迁归档。
        stats.sessions = before.sessions;
        stats.turns = before.turns;
        stats.skipped = before.skipped;
        stats.skippedCache = true;
        log?.warn?.("[token-tracker] 旧 cache.sqlite 读取失败，跳过 cache 只迁归档（旧文件原样留底）：", e?.code || "", e?.message || e);
      }
    }
    let archiveUpdatedAt = null;
    if (legacyArchiveFile && fs.existsSync(legacyArchiveFile)) {
      archiveUpdatedAt = await migrateArchive(db, legacyArchiveFile, stats, log);
    }

    writeMeta(db, "migration_pending", 1);
    if (archiveUpdatedAt) writeMeta(db, "archive_updated_at", archiveUpdatedAt);

    // 迁移直接写原始表，绕过 usage-store 的 pending 标记；这里一次性全量重建汇总，
    // 保证迁移完成后 usage_facts / traffic_daily / ledger_daily 与 turns / ledger_entries 一致。
    db.exec("BEGIN");
    try {
      rebuildSummaryAllTx(db);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw e;
    }

    // 干净关闭前把 WAL 收回主库：rename 的只有主文件，边车不能跟着漂。
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
    db.close();
    db = null;
    removeSidecars(tmp); // 干净关闭后边车本应已删；防御性清掉，免得只 rename 了主文件而撕裂
    fs.renameSync(tmp, targetFile);
    log?.info?.(
      "[token-tracker] usage.sqlite 迁移完成：sessions=" + stats.sessions +
      " turns=" + stats.turns + " ledger=" + stats.ledger + " skipped=" + stats.skipped
    );
    return stats;
  } catch (e) {
    // 必须先关连接再删临时库（Windows 上打开中的文件删不掉）。
    try { db?.close(); } catch {}
    removeTmp(tmp);
    log?.warn?.("[token-tracker] usage.sqlite 迁移失败（临时库已清理，旧文件未动）：", e?.code || "", e?.message || e);
    throw e;
  }
}

// ───────────────────────────── 旧 cache.sqlite ─────────────────────────────

function migrateCache(DatabaseSync, db, legacyFile, stats, log) {
  // SQLite 只读打开 WAL 库时会在旧库旁边补建 -wal / -shm 边车（主文件不改）。
  // 记下打开前没有的边车：读完后只清掉这几份自己引出来的，旧目录与迁移前看起来一样；
  // 打开前就存在的不动（那里面可能有旧进程尚未检查点落盘的数据）。
  const created = [legacyFile + "-wal", legacyFile + "-shm"].filter((p) => !fs.existsSync(p));
  let legacy = null;
  try {
    legacy = new DatabaseSync(legacyFile, { readOnly: true });
    const tables = new Set(
      legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name))
    );
    db.exec("BEGIN");
    try {
      if (tables.has("turns")) migrateTurns(db, legacy, stats);
      if (tables.has("sessions")) migrateSessions(db, legacy, stats, log);
      if (tables.has("meta")) migrateMeta(db, legacy, log);
      db.exec("COMMIT");
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch {}
      throw e;
    }
  } finally {
    try { legacy?.close(); } catch {}
    for (const p of created) {
      try { fs.rmSync(p, { force: true }); } catch {}
    }
  }
}

// 旧 turns 各版本列不完全一样（13 列的 v25 没有流量四列）。按列名对应，旧表没有的列走规范化缺省值。
const LEGACY_TURN_COLS = [
  "session_key", "seq", "at", "day", "agent", "type", "provider", "model", "total",
  "input", "output", "cache_read", "calls", "up_text", "up_image", "down_text", "down_media",
];

function migrateTurns(db, legacy, stats) {
  const have = new Set(legacy.prepare("PRAGMA table_info(turns)").all().map((r) => String(r.name)));
  const cols = LEGACY_TURN_COLS.filter((c) => have.has(c));
  if (!cols.length) return;
  const ins = db.prepare(TURN_INSERT_SQL);
  for (const row of legacy.prepare("SELECT " + cols.join(", ") + " FROM turns").iterate()) {
    const turn = {
      sessionKey: row.session_key,
      seq: row.seq,
      at: row.at,
      day: row.day,
      agent: row.agent,
      type: row.type,
      provider: row.provider,
      model: row.model,
      total: row.total,
      input: row.input,
      output: row.output,
      cacheRead: row.cache_read,
      // 旧表没有 cache_write / reasoning / failed_calls / elapsed_ms：可空的给 NULL，NOT NULL 的给缺省 0。
      calls: row.calls,
      upText: row.up_text,
      upImage: row.up_image,
      downText: row.down_text,
      downMedia: row.down_media,
      origin: "legacy",
    };
    ins.run(...turnValues(turn, turn.sessionKey, 0));
    stats.turns += 1;
  }
}

// 旧 sessions：record 是一整块 JSON。只搬非 ledger 的会话（账本伪会话的数据在 ledger_entries），
// 解析不了的行跳过并计入 skipped。
function migrateSessions(db, legacy, stats, log) {
  const have = new Set(legacy.prepare("PRAGMA table_info(sessions)").all().map((r) => String(r.name)));
  const select = "SELECT key, record" + (have.has("mtime") ? ", mtime" : "") + (have.has("size") ? ", size" : "") + " FROM sessions";
  const ins = db.prepare(SESSION_FILE_INSERT_SQL);
  for (const row of legacy.prepare(select).iterate()) {
    const key = row.key == null ? "" : String(row.key);
    let record;
    try {
      record = JSON.parse(row.record);
    } catch (e) {
      stats.skipped += 1;
      log?.warn?.("[token-tracker] 旧 sessions 行解析失败，跳过：" + key, e?.message || e);
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      stats.skipped += 1;
      log?.warn?.("[token-tracker] 旧 sessions 行不是对象，跳过：" + key);
      continue;
    }
    // 账本按天聚合的伪会话（__ledger__…）不进 session_files：它的数据在 ledger_entries。
    // 与旧代码兜底一致：record.type 或是 key 前缀任一命中即跳。
    if (record.type === "ledger" || key.startsWith("__ledger__")) continue;
    ins.run(...sessionFileValues(key, {
      agent: record.agent,
      type: record.type,
      channel: record.channelName,
      filePath: record.filePath,
      fileName: record.fileName,
      mtime: record.mtime ?? row.mtime ?? 0,
      size: record.size ?? row.size ?? 0,
      firstAt: record.firstTime,
      lastAt: record.lastTime,
      title: record.title,
      messageCount: record.msgCount,
      assistantCount: record.assistantCount,
      skippedLines: record.skippedLines,
      origin: "legacy",
      updatedAt: null,
    }));
    stats.sessions += 1;
  }
}

// 旧 meta：cache-store.saveMeta 把整块状态写在 key='state' 的 JSON 里（含 lastScan / agentNames），
// 也兼容按字段单存的情况。只带回 last_scan / agent_names 两项，其余读不到或解析失败都不算错。
function migrateMeta(db, legacy, log) {
  let rows;
  try { rows = legacy.prepare("SELECT key, value FROM meta").all(); } catch { return; }
  let lastScan;
  let agentNames;
  let hasLastScan = false;
  let hasAgentNames = false;
  for (const row of rows) {
    let val;
    try { val = JSON.parse(row.value); } catch { continue; }
    const key = String(row.key ?? "");
    if (val && typeof val === "object" && !Array.isArray(val)) {
      if (val.lastScan != null) { lastScan = val.lastScan; hasLastScan = true; }
      if (val.agentNames && typeof val.agentNames === "object") { agentNames = val.agentNames; hasAgentNames = true; }
    }
    if ((key === "lastScan" || key === "last_scan") && val != null) { lastScan = val; hasLastScan = true; }
    if ((key === "agentNames" || key === "agent_names") && val && typeof val === "object") { agentNames = val; hasAgentNames = true; }
  }
  try {
    if (hasLastScan) writeMeta(db, "last_scan", lastScan);
    if (hasAgentNames) writeMeta(db, "agent_names", agentNames);
  } catch (e) {
    log?.warn?.("[token-tracker] 旧 meta 带回失败（忽略）：", e?.message || e);
  }
}

// ───────────────────────────── 旧 usage-archive.jsonl ─────────────────────────────

// 归档短键（runtime/engine/index.js 的 entryToArchive）→ ledger_entries 的 camelCase 行。
// rid 缺失或 v 不是对象都不入表（与 archive-store 的无效记录口径一致）。
function archiveRowToLedger(rec) {
  if (rec.rid == null || rec.rid === "") return null;
  const v = rec.v;
  if (v == null || typeof v !== "object" || Array.isArray(v)) return null;
  return {
    rid: String(rec.rid),
    at: v.t,
    endedAt: v.e,
    durationMs: v.d,
    agent: v.a,
    model: v.m,
    provider: v.p,
    input: v.i,
    output: v.o,
    cacheRead: v.c,
    cacheWrite: v.cw,
    total: v.tot,
    cost: v.cost,
    subsystem: v.sub,
    kind: v.k,
    surface: v.sf,
    conversationType: v.ct,
  };
}

async function migrateArchive(db, file, stats, log) {
  const ins = db.prepare(LEDGER_INSERT_SQL);
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let updatedAt = null;
  let badWarned = 0;
  let badTotal = 0;
  let pending = 0;
  let first = true;

  db.exec("BEGIN");
  let inTx = true;
  try {
    for await (let line of rl) {
      if (first) {
        first = false;
        if (line.charCodeAt(0) === 0xfeff) line = line.slice(1); // BOM
      }
      const raw = line.trim();
      if (!raw) continue;
      let rec;
      try {
        rec = JSON.parse(raw);
      } catch (e) {
        badTotal += 1;
        stats.skipped += 1;
        if (badWarned < 3) { badWarned += 1; log?.warn?.("[token-tracker] 归档损坏行已跳过：", e?.message || e); }
        continue;
      }
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
        badTotal += 1;
        stats.skipped += 1;
        continue;
      }
      if (rec.meta) {
        // 元信息行：只记最后一条的 updatedAt，不落表。
        if (rec.updatedAt) updatedAt = rec.updatedAt;
        continue;
      }
      const row = archiveRowToLedger(rec);
      const values = row ? ledgerValues(row) : null;
      if (!values) {
        badTotal += 1;
        stats.skipped += 1;
        continue;
      }
      const res = ins.run(...values);
      // 同 rid 先到先得：被 INSERT OR IGNORE 忽略的不计入 ledger。
      if (Number(res?.changes) > 0) stats.ledger += 1;
      pending += 1;
      if (pending >= ARCHIVE_BATCH) {
        db.exec("COMMIT");
        inTx = false;
        db.exec("BEGIN");
        inTx = true;
        pending = 0;
      }
    }
    db.exec("COMMIT");
    inTx = false;
  } catch (e) {
    if (inTx) { try { db.exec("ROLLBACK"); } catch {} }
    throw e;
  } finally {
    rl.close();
    stream.destroy();
  }
  if (badTotal > badWarned) log?.warn?.("[token-tracker] 归档共跳过 " + badTotal + " 行无效记录");
  return updatedAt;
}

export default { migrateLegacyStore };
