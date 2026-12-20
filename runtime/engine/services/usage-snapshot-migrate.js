// 把当前生效的用量状态导成不可变历史快照，并生成一份全新的空日志清单。
//
// 迁移源由调用方提供已打开的有效存储（旧归档或“旧归档 + 日志增量”均可）；
// 这里只读取最终状态。目标目录是“快照 + 空日志”，之后的新扫描继续写普通日志。
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { SnapshotBuilder, SnapshotReader, SUMMARY_COLUMNS, SNAPSHOT_VERSION } from "./usage-snapshot.js";
import { SESSION_FILE_COLS, TURN_COLS, CALL_COLS, LEDGER_COLS } from "./usage-schema.js";
import { createEmptyLogManifest, writeLogManifestAtomic } from "./usage-log-file.js";
import { openLogUsageStore } from "./usage-log-store.js";
import { loadSqliteDriver } from "./cache-store.js";

const SCAN_STATE_PREFIX = "scan_state:";
const SUMMARY_ORDER = {
  usage_facts: "day,hour,agent,bucket,model,provider",
  traffic_daily: "day,agent,bucket,model,provider",
  ledger_daily: "day,agent,kind,model,provider",
};

function arrayRows(db, cols, sql, params = []) {
  const rows = db.prepare(sql).all(...params);
  return rows.map((r) => cols.map((c) => r[c] ?? null));
}

/** 从已打开的 store 导出快照到 targetDataDir；返回统计。 */
export function exportStoreToSnapshot({
  store,
  targetDataDir,
  snapshotId = "snap-1",
  log = { info() {}, warn() {}, error() {} },
  ledgerBatch = 800,
  now = () => Date.now(),
} = {}) {
  if (!store) throw new Error("exportStoreToSnapshot 需要已打开的 store");
  if (!targetDataDir) throw new Error("exportStoreToSnapshot 需要 targetDataDir");
  const logDir = path.join(targetDataDir, "usage-log");
  const snapDir = path.join(logDir, "snapshots", snapshotId);
  fs.mkdirSync(logDir, { recursive: true });
  const builder = new SnapshotBuilder(snapDir, { id: snapshotId, createdAt: now() });
  const db = store.reader();

  const base = {
    session_files: arrayRows(db, SESSION_FILE_COLS, `SELECT ${SESSION_FILE_COLS.join(", ")} FROM session_files ORDER BY key`),
    turns: arrayRows(db, TURN_COLS, `SELECT ${TURN_COLS.join(", ")} FROM turns ORDER BY session_key, seq`),
    meta: [],
  };
  for (const table of ["usage_facts", "traffic_daily", "ledger_daily"]) {
    const cols = SUMMARY_COLUMNS[table];
    base[table] = arrayRows(db, cols, `SELECT ${cols.join(", ")} FROM ${table} ORDER BY ${SUMMARY_ORDER[table]}`);
  }
  for (const row of store.listMetaByPrefix("")) {
    if (String(row.key).startsWith(SCAN_STATE_PREFIX)) continue;
    base.meta.push([String(row.key), String(row.value)]);
  }
  base.meta.sort((a, b) => a[0].localeCompare(b[0]));
  builder.writeBase(base);

  const claims = typeof store.listEffectiveClaims === "function"
    ? store.listEffectiveClaims()
    : db.prepare("SELECT entry_id, owner FROM entry_claims ORDER BY entry_id, owner").all().map((r) => ({ id: String(r.entry_id), owner: Number(r.owner) }));
  const claimsHash = crypto.createHash("sha256");
  for (const c of claims) claimsHash.update(c.id + "\u0000" + c.owner + "\n");
  const claimsDigest = claimsHash.digest("hex");
  builder.writeClaims(claims);

  // calls 按会话写入分块；已有快照时，日志未改动过的会话直接搬运旧快照压缩块，只重建改动会话。
  const keys = base.session_files.map((row) => String(row[0]));
  let oldSnapReader = null;
  let changedSessions = null;
  try {
    const hints = typeof store.getStorageExportHints === "function" ? store.getStorageExportHints() : null;
    if (hints?.snapshotDir && hints.changedSessions) {
      const candidate = new SnapshotReader(hints.snapshotDir, { log });
      // 只复用当前版本（v2）的调用块：v1 块的行较短，直接搬运会让新快照 calls 行缺字段。
      if (candidate.version === SNAPSHOT_VERSION) {
        oldSnapReader = candidate;
        changedSessions = hints.changedSessions;
        oldSnapReader.loadCallsIndex();
      } else {
        candidate.close();
        log?.info?.("[token-tracker] 旧快照版本 v" + candidate.version + " 的调用块不复用，按当前列宽重写");
      }
    }
  } catch (e) {
    log?.warn?.("[token-tracker] 旧快照调用索引不可复用，改为全量重写：", e?.message || e);
    try { oldSnapReader?.close?.(); } catch {}
    oldSnapReader = null;
    changedSessions = null;
  }
  try {
    for (const key of keys) {
      if (oldSnapReader && changedSessions && !changedSessions.has(key)) {
        const raw = oldSnapReader.readSessionCallsRaw(key);
        if (raw) builder.addCallsBlockRaw(key, raw.bytes, raw.count);
        continue;
      }
      try { if (typeof store.ensureSessionCallsLoaded === "function") store.ensureSessionCallsLoaded(key); } catch {}
      const rows = arrayRows(db, CALL_COLS, `SELECT ${CALL_COLS.join(", ")} FROM calls WHERE session_key = ? ORDER BY call_no`, [key]);
      builder.addCallsSession(key, rows);
    }
  } finally {
    try { oldSnapReader?.close?.(); } catch {}
  }

  // 账本原始行：快照历史 + 生效 SQL 行 + 日志帧里尚未落入主表的近期行，统一按 rid 去重。
  const ledgerRids = [];
  const seenRids = new Set();
  const ledgerHash = crypto.createHash("sha256");
  let ledgerBuf = [];
  const pushLedger = (values) => {
    const rid = String(values[0] ?? "");
    if (!rid || seenRids.has(rid)) return;
    seenRids.add(rid);
    ledgerRids.push(rid);
    ledgerHash.update(JSON.stringify(values) + "\n");
    ledgerBuf.push(values);
    if (ledgerBuf.length >= ledgerBatch) {
      builder.addLedgerBatch(ledgerBuf);
      ledgerBuf = [];
    }
  };
  if (typeof store.listEffectiveLedgerRows === "function") {
    for (const vals of store.listEffectiveLedgerRows()) if (Array.isArray(vals)) pushLedger(vals);
  } else {
    for (const r of db.prepare(`SELECT ${LEDGER_COLS.join(", ")} FROM ledger_entries ORDER BY rid`).iterate()) {
      pushLedger(LEDGER_COLS.map((c) => r[c] ?? null));
    }
    if (typeof store.listLoggedLedgerRows === "function") {
      for (const v of store.listLoggedLedgerRows()) if (Array.isArray(v)) pushLedger(v);
    }
  }
  if (ledgerBuf.length) builder.addLedgerBatch(ledgerBuf);
  builder.writeLedgerRids(ledgerRids);

  const meta = builder.finish({ digests: { claims: claimsDigest, ledger: ledgerHash.digest("hex") } });
  const manifest = createEmptyLogManifest({
    generation: "gen-" + now(), archiveFile: path.basename(path.join(targetDataDir, "usage.sqlite")),
    archiveIncluded: false, now,
  });
  manifest.snapshot = {
    id: snapshotId,
    path: path.join("snapshots", snapshotId),
    version: meta.v,
    createdAt: meta.createdAt,
  };
  writeLogManifestAtomic(path.join(logDir, "manifest.json"), manifest);
  return { targetDataDir, snapshotId, counts: meta.counts, snapshotPath: snapDir };
}

function rowsAsArrays(db, cols, sql, params = []) {
  return db.prepare(sql).all(...params).map((r) => cols.map((c) => r[c] ?? null));
}

function sameRows(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

/** 校验目标快照 + 日志与源 store 当前生效状态一致。会加载源/目标调用明细，仅用于迁移验收。 */
export function verifySnapshotStore({
  DatabaseSync = null,
  sourceStore,
  targetDataDir,
  log = { info() {}, warn() {}, error() {} },
  claimSample = 200,
} = {}) {
  if (!sourceStore) throw new Error("verifySnapshotStore 需要 sourceStore");
  const targetFile = path.join(targetDataDir, "usage.sqlite");
  const target = openLogUsageStore({ DatabaseSync, dataDir: targetDataDir, file: targetFile, log });
  const mismatches = [];
  try {
    const sdb = sourceStore.reader();
    const ddb = target.reader();
    const compare = (name, a, b) => {
      if (!sameRows(a, b)) mismatches.push(name + ": 最终状态不一致");
    };
    compare("session_files",
      rowsAsArrays(sdb, SESSION_FILE_COLS, `SELECT ${SESSION_FILE_COLS.join(", ")} FROM session_files ORDER BY key`),
      rowsAsArrays(ddb, SESSION_FILE_COLS, `SELECT ${SESSION_FILE_COLS.join(", ")} FROM session_files ORDER BY key`));
    compare("turns",
      rowsAsArrays(sdb, TURN_COLS, `SELECT ${TURN_COLS.join(", ")} FROM turns ORDER BY session_key, seq`),
      rowsAsArrays(ddb, TURN_COLS, `SELECT ${TURN_COLS.join(", ")} FROM turns ORDER BY session_key, seq`));
    for (const table of ["usage_facts", "traffic_daily", "ledger_daily"]) {
      const cols = SUMMARY_COLUMNS[table];
      const order = SUMMARY_ORDER[table];
      compare(table,
        rowsAsArrays(sdb, cols, `SELECT ${cols.join(", ")} FROM ${table} ORDER BY ${order}`),
        rowsAsArrays(ddb, cols, `SELECT ${cols.join(", ")} FROM ${table} ORDER BY ${order}`));
    }

    const targetManifest = JSON.parse(fs.readFileSync(path.join(targetDataDir, "usage-log", "manifest.json"), "utf8"));
    const targetSnapshotId = targetManifest?.snapshot?.id || "snap-1";
    const targetSnapDir = path.join(targetDataDir, "usage-log", "snapshots", targetSnapshotId);

    const keys = rowsAsArrays(sdb, ["key"], "SELECT key FROM session_files ORDER BY key").map((r) => String(r[0]));
    let callsTotal = 0;
    let reuseOld = null;
    let reuseNew = null;
    let reuseChanged = null;
    try {
      const hints = typeof sourceStore.getStorageExportHints === "function" ? sourceStore.getStorageExportHints() : null;
      if (hints?.snapshotDir && hints.changedSessions) {
        const oldReader = new SnapshotReader(hints.snapshotDir, { log });
        const newReader = new SnapshotReader(targetSnapDir, { log });
        if (oldReader.version === SNAPSHOT_VERSION && newReader.version === SNAPSHOT_VERSION) {
          reuseOld = oldReader;
          reuseNew = newReader;
          reuseChanged = hints.changedSessions;
          reuseOld.loadCallsIndex();
          reuseNew.loadCallsIndex();
        } else {
          oldReader.close();
          newReader.close();
        }
      }
    } catch (e) {
      log?.warn?.("[token-tracker] 快照核对无法复用调用块比较，改为逐会话加载：", e?.message || e);
      try { reuseOld?.close?.(); } catch {}
      try { reuseNew?.close?.(); } catch {}
      reuseOld = null; reuseNew = null; reuseChanged = null;
    }
    try {
      for (const key of keys) {
        if (reuseOld && reuseNew && reuseChanged && !reuseChanged.has(key)) {
          const aRaw = reuseOld.readSessionCallsRaw(key);
          const bRaw = reuseNew.readSessionCallsRaw(key);
          if (!aRaw && !bRaw) continue;
          if (aRaw && bRaw && aRaw.count === bRaw.count && aRaw.bytes.equals(bRaw.bytes)) {
            callsTotal += aRaw.count;
            continue;
          }
          mismatches.push("calls(" + key + "): 复用块不一致");
          break;
        }
        try { sourceStore.ensureSessionCallsLoaded?.(key); } catch {}
        try { target.ensureSessionCallsLoaded?.(key); } catch {}
        const sql = `SELECT ${CALL_COLS.join(", ")} FROM calls WHERE session_key = ? ORDER BY call_no`;
        const a = rowsAsArrays(sdb, CALL_COLS, sql, [key]);
        const b = rowsAsArrays(ddb, CALL_COLS, sql, [key]);
        callsTotal += a.length;
        if (!sameRows(a, b)) { mismatches.push("calls(" + key + "): 不一致"); break; }
      }
    } finally {
      try { reuseOld?.close?.(); } catch {}
      try { reuseNew?.close?.(); } catch {}
    }

    // 源侧去重归属与账本原始行的摘要，与快照构建时写入的摘要逐项比对。
    const claims = typeof sourceStore.listEffectiveClaims === "function"
      ? sourceStore.listEffectiveClaims()
      : sdb.prepare("SELECT entry_id, owner FROM entry_claims ORDER BY entry_id, owner").all()
        .map((c) => ({ id: String(c.entry_id), owner: Number(c.owner) }));
    const claimsHash = crypto.createHash("sha256");
    for (const c of claims) claimsHash.update(c.id + "\u0000" + c.owner + "\n");
    const snapMeta = JSON.parse(fs.readFileSync(path.join(targetSnapDir, "meta.json"), "utf8"));
    if (snapMeta.counts?.claims !== claims.length) mismatches.push("claims: 条数不一致");
    if (snapMeta.digests?.claims !== claimsHash.digest("hex")) mismatches.push("claims: 摘要不一致");
    for (const c of claims.slice(0, claimSample)) {
      if (!target.claimExists(String(c.id))) { mismatches.push("claims: 抽样查询失败 " + c.id); break; }
    }

    const ledgerHash = crypto.createHash("sha256");
    const seen = new Set();
    let ledgerCount = 0;
    const pushLedger = (vals) => {
      if (!Array.isArray(vals)) return;
      const rid = String(vals[0] ?? "");
      if (!rid || seen.has(rid)) return;
      seen.add(rid); ledgerCount += 1;
      ledgerHash.update(JSON.stringify(vals) + "\n");
    };
    if (typeof sourceStore.listEffectiveLedgerRows === "function") {
      for (const vals of sourceStore.listEffectiveLedgerRows()) pushLedger(vals);
    } else {
      for (const r of sdb.prepare(`SELECT ${LEDGER_COLS.join(", ")} FROM ledger_entries ORDER BY rid`).iterate()) {
        pushLedger(LEDGER_COLS.map((c) => r[c] ?? null));
      }
      if (typeof sourceStore.listLoggedLedgerRows === "function") {
        for (const vals of sourceStore.listLoggedLedgerRows()) pushLedger(vals);
      }
    }
    if (snapMeta.counts?.ledger !== ledgerCount) mismatches.push("ledger: 条数不一致");
    if (snapMeta.digests?.ledger !== ledgerHash.digest("hex")) mismatches.push("ledger: 摘要不一致");

    // 快照文件校验和：确保导出后文件没有被改写/损坏。
    const snapDir = targetSnapDir;
    for (const [rel, want] of Object.entries(snapMeta.files || {})) {
      const fp = path.join(snapDir, rel);
      try {
        const got = crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
        if (got !== want) mismatches.push("快照文件校验失败：" + rel);
      } catch { mismatches.push("快照文件缺失：" + rel); }
    }
    return { ok: mismatches.length === 0, mismatches, stats: { sessions: keys.length, calls: callsTotal, claims: claims.length, ledger: ledgerCount } };
  } finally {
    try { target.close(); } catch {}
  }
}

function pathExists(p) { try { return fs.existsSync(p); } catch { return false; } }

function moveIfExists(from, to) {
  if (!pathExists(from)) return false;
  fs.rmSync(to, { recursive: true, force: true });
  fs.renameSync(from, to);
  return true;
}

/**
 * 在数据目录内完成一次老库迁移：导出到临时目录 → 逐项校验 → 原子替换活跃存储。
 * 校验失败不改动原目录；默认校验通过后删掉旧库备份。
 * 已经是快照结构、或是没有历史数据的空库时直接跳过。
 */
export function migrateDataDirToSnapshot({
  DatabaseSync = null,
  dataDir,
  log = { info() {}, warn() {}, error() {} },
  deleteOld = true,
  keepOld = false,
  now = () => Date.now(),
} = {}) {
  if (!dataDir) throw new Error("migrateDataDirToSnapshot 需要 dataDir");
  const logDir = path.join(dataDir, "usage-log");
  const manifestPath = path.join(logDir, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (m && m.snapshot) return { ok: true, skipped: true, reason: "already-snapshot" };
    } catch {}
  }
  const archiveFile = path.join(dataDir, "usage.sqlite");
  if (!fs.existsSync(archiveFile)) return { ok: true, skipped: true, reason: "no-archive" };
  // 只有旧归档里确实有会话历史才走迁移；新用户的空归档 + 日志不需要转快照。
  let archiveSessions = 0;
  try {
    const probe = new (DatabaseSync || loadSqliteDriver())(archiveFile, { readOnly: true });
    try { archiveSessions = Number(probe.prepare("SELECT COUNT(*) AS n FROM session_files").get()?.n) || 0; } finally { try { probe.close(); } catch {} }
  } catch { archiveSessions = 0; }
  if (archiveSessions === 0) return { ok: true, skipped: true, reason: "empty-archive" };

  const stamp = now();
  const tmpDir = path.join(dataDir, ".snapshot-migrate-" + stamp);
  const backupDir = path.join(dataDir, "legacy-storage-migrated-" + stamp);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  let source = null;
  try {
    source = openLogUsageStore({ DatabaseSync, dataDir, file: archiveFile, log });
    const sdb = source.reader();
    // 用会话数确认确实有内容；避免把空库草稿迁成快照。
    let sessions = 0;
    try { sessions = Number(sdb.prepare("SELECT COUNT(*) AS n FROM session_files").get()?.n) || 0; } catch {}
    if (sessions === 0 && !fs.existsSync(manifestPath)) {
      source.close(); source = null;
      return { ok: true, skipped: true, reason: "no-sessions" };
    }
    const exported = exportStoreToSnapshot({ store: source, targetDataDir: tmpDir, log, now });
    const verified = verifySnapshotStore({ DatabaseSync, sourceStore: source, targetDataDir: tmpDir, log });
    source.close(); source = null;
    if (!verified.ok) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      return { ok: false, error: "迁移校验失败：" + verified.mismatches.slice(0, 5).join("; "), mismatches: verified.mismatches };
    }

    // 先移走旧活跃文件到备份目录，再把新快照目录换入；任何一步失败都整体回退。
    fs.mkdirSync(backupDir, { recursive: true });
    const oldEntries = ["usage-log", "usage.sqlite", "usage.sqlite-wal", "usage.sqlite-shm"];
    const movedOld = [];
    try {
      for (const name of oldEntries) {
        const from = path.join(dataDir, name);
        if (pathExists(from)) { fs.renameSync(from, path.join(backupDir, name)); movedOld.push(name); }
      }
      for (const name of ["usage-log", "usage.sqlite"]) {
        const from = path.join(tmpDir, name);
        if (pathExists(from)) fs.renameSync(from, path.join(dataDir, name));
      }
      // 打开一次最终存储，确认换入的文件能正常启动。
      const check = openLogUsageStore({ DatabaseSync, dataDir, file: archiveFile, log });
      const n = Number(check.reader().prepare("SELECT COUNT(*) AS n FROM session_files").get()?.n) || 0;
      check.close();
      if (n !== Number(exported?.counts?.sessionFiles || 0)) throw new Error("换入后的会话数不一致：" + n);
    } catch (e) {
      // 回退：清掉新换入的，恢复备份
      try { fs.rmSync(path.join(dataDir, "usage-log"), { recursive: true, force: true }); } catch {}
      try { fs.rmSync(archiveFile, { force: true }); } catch {}
      for (const name of movedOld) {
        try { fs.renameSync(path.join(backupDir, name), path.join(dataDir, name)); } catch {}
      }
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
      throw e;
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    if (deleteOld && !keepOld) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch (e) { log?.warn?.("[token-tracker] 旧库已迁移，但删除备份失败：" + (e?.message || e)); }
    } else if (keepOld) {
      log?.info?.("[token-tracker] 旧库备份保留在：" + backupDir);
    }
    return { ok: true, migrated: true, stats: exported.counts, verified: verified.stats, backupRemoved: deleteOld && !keepOld };
  } catch (e) {
    try { source?.close?.(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    return { ok: false, error: e?.message || String(e) };
  }
}

export default { exportStoreToSnapshot, verifySnapshotStore, migrateDataDirToSnapshot };
