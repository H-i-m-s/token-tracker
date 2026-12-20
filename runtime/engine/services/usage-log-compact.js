// 追加日志段压缩：把已经积累的日志增量折成下一份不可变历史快照。
//
// 触发只看清单里的段：段总量 / 段数量 / 最老段年龄任一达到阈值时，
// 在启动阶段（尚未打开业务 store、也没有扫描写入）执行：
//   · 用现有 store 导出当前生效状态到临时目录
//   · 逐项校验临时快照与当前状态一致
//   · 换入新快照 + 空日志清单，保留 scan-state 检查点与扫描诊断
// 校验失败或换入失败都保留原目录不变。
import fs from "node:fs";
import path from "node:path";
import { readLogManifest } from "./usage-log-file.js";
import { exportStoreToSnapshot, verifySnapshotStore } from "./usage-snapshot-migrate.js";
import { openLogUsageStore } from "./usage-log-store.js";

export const LOG_COMPACT_DEFAULTS = {
  maxBytes: 32 * 1024 * 1024,
  maxSegments: 120,
  maxAgeDays: 180,
  keepBackup: false,
};

function pathExists(p) { try { return fs.existsSync(p); } catch { return false; } }

function fileSize(fp) {
  try { return fs.statSync(fp).size; } catch { return 0; }
}

function nextSnapshotId(oldManifest) {
  const oldId = String(oldManifest?.snapshot?.id || "");
  const m = /^snap-(\d+)$/.exec(oldId);
  return "snap-" + ((m ? Number(m[1]) : 0) + 1);
}

function copyFileIfExists(from, to) {
  if (!pathExists(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

function copyDirIfExists(from, to) {
  if (!pathExists(from)) return false;
  fs.cpSync(from, to, { recursive: true, force: true });
  return true;
}

/** 判断清单里的段是否达到压缩条件；不打开 store、不改文件。 */
export function inspectLogCompaction({
  dataDir,
  maxBytes = LOG_COMPACT_DEFAULTS.maxBytes,
  maxSegments = LOG_COMPACT_DEFAULTS.maxSegments,
  maxAgeDays = LOG_COMPACT_DEFAULTS.maxAgeDays,
  now = () => Date.now(),
  force = false,
} = {}) {
  if (!dataDir) throw new Error("inspectLogCompaction 需要 dataDir");
  const logDir = path.join(dataDir, "usage-log");
  const manifest = readLogManifest(path.join(logDir, "manifest.json"));
  const segments = Array.isArray(manifest?.segments) ? manifest.segments : [];
  let totalBytes = 0;
  let oldestMs = null;
  for (const entry of segments) {
    const rel = entry && typeof entry.file === "string" ? entry.file : "";
    const fp = rel ? (path.isAbsolute(rel) ? rel : path.join(logDir, rel)) : "";
    const live = fp ? fileSize(fp) : 0;
    totalBytes += live || Number(entry.bytes) || 0;
    const c = Date.parse(entry.createdAt || "");
    if (Number.isFinite(c) && (oldestMs == null || c < oldestMs)) oldestMs = c;
  }
  const ts = typeof now === "function" ? now() : Number(now);
  const ageMs = oldestMs == null ? 0 : Math.max(0, ts - oldestMs);
  const reasons = [];
  if (segments.length && totalBytes >= maxBytes) reasons.push("bytes");
  if (segments.length && segments.length >= maxSegments) reasons.push("segments");
  if (segments.length && ageMs >= maxAgeDays * 86400000) reasons.push("age");
  return {
    shouldCompact: force === true ? segments.length > 0 : reasons.length > 0,
    reasons,
    manifest,
    logDir,
    stats: {
      segments: segments.length,
      bytes: totalBytes,
      oldestAt: oldestMs == null ? null : new Date(oldestMs).toISOString(),
      ageDays: Math.floor(ageMs / 86400000),
    },
  };
}

/**
 * 达到阈值时压缩日志段。校验通过才换入；失败保留原存储并返回 ok:false。
 * 调用时不应有已打开的业务 store（启动阶段在 openLogUsageStore 之前调用）。
 */
export function compactLogSegments({
  DatabaseSync = null,
  dataDir,
  log = { info() {}, warn() {}, error() {} },
  maxBytes = LOG_COMPACT_DEFAULTS.maxBytes,
  maxSegments = LOG_COMPACT_DEFAULTS.maxSegments,
  maxAgeDays = LOG_COMPACT_DEFAULTS.maxAgeDays,
  keepBackup = LOG_COMPACT_DEFAULTS.keepBackup,
  force = false,
  now = () => Date.now(),
  // 测试可注入失败点；生产调用使用默认真实实现。
  exportSnapshot = exportStoreToSnapshot,
  verifySnapshot = verifySnapshotStore,
} = {}) {
  if (!dataDir) throw new Error("compactLogSegments 需要 dataDir");
  const inspect = inspectLogCompaction({ dataDir, maxBytes, maxSegments, maxAgeDays, now, force });
  if (!inspect.shouldCompact) {
    return { ok: true, compacted: false, reason: "below-threshold", stats: inspect.stats };
  }
  const logDir = inspect.logDir;
  const archiveFile = path.join(dataDir, "usage.sqlite");
  const stamp = typeof now === "function" ? now() : Number(now);
  const tmpDir = path.join(dataDir, ".log-compact-" + stamp);
  const backupDir = path.join(dataDir, "legacy-log-compaction-" + stamp);
  const oldLogDir = path.join(dataDir, "usage-log");
  const snapshotId = nextSnapshotId(inspect.manifest);
  const startedAt = Date.now();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  let source = null;
  try {
    source = openLogUsageStore({ DatabaseSync, dataDir, file: archiveFile, log });
    // 重新核对一次清单，确保导出的代际和预检一致。
    const currentManifest = readLogManifest(path.join(logDir, "manifest.json"));
    if (currentManifest && inspect.manifest && JSON.stringify(currentManifest.segments || []) !== JSON.stringify(inspect.manifest.segments || [])) {
      source.close(); source = null;
      return { ok: false, error: "压缩期间日志清单发生变化" };
    }
    const exported = exportSnapshot({ store: source, targetDataDir: tmpDir, snapshotId, log, now });
    const verified = verifySnapshot({ DatabaseSync, sourceStore: source, targetDataDir: tmpDir, log });
    source.close(); source = null;
    if (!verified.ok) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      return { ok: false, error: "压缩校验失败：" + verified.mismatches.slice(0, 5).join("; "), mismatches: verified.mismatches };
    }

    const tmpLogDir = path.join(tmpDir, "usage-log");
    copyDirIfExists(path.join(oldLogDir, "scan-state"), path.join(tmpLogDir, "scan-state"));
    copyFileIfExists(path.join(oldLogDir, "scan-log.jsonl"), path.join(tmpLogDir, "scan-log.jsonl"));

    // 以下为磁盘换入：旧 usage-log 整体移入备份，新快照目录换入；失败整体回退。
    fs.mkdirSync(backupDir, { recursive: true });
    let movedOld = false;
    try {
      if (pathExists(oldLogDir)) { fs.renameSync(oldLogDir, path.join(backupDir, "usage-log")); movedOld = true; }
      fs.renameSync(tmpLogDir, oldLogDir);
      const check = openLogUsageStore({ DatabaseSync, dataDir, file: archiveFile, log });
      let n = 0;
      try { n = Number(check.reader().prepare("SELECT COUNT(*) AS n FROM session_files").get()?.n) || 0; } finally { check.close(); }
      if (n !== Number(exported?.counts?.sessionFiles || 0)) throw new Error("换入后的会话数不一致：" + n);
    } catch (e) {
      try { fs.rmSync(oldLogDir, { recursive: true, force: true }); } catch {}
      if (movedOld) {
        try { fs.renameSync(path.join(backupDir, "usage-log"), oldLogDir); } catch {}
      }
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
      throw e;
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    let backupRemoved = false;
    if (!keepBackup) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); backupRemoved = !pathExists(backupDir); } catch (e) {
        log?.warn?.("[token-tracker] 日志压缩已完成，但删除旧备份失败：" + (e?.message || e));
      }
    }
    return {
      ok: true, compacted: true, snapshotId, counts: exported.counts, verified: verified.stats,
      oldSegments: inspect.stats.segments, oldBytes: inspect.stats.bytes,
      durationMs: Date.now() - startedAt, backupRemoved,
    };
  } catch (e) {
    try { source?.close?.(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    return { ok: false, error: e?.message || String(e) };
  }
}

export default { LOG_COMPACT_DEFAULTS, inspectLogCompaction, compactLogSegments };
