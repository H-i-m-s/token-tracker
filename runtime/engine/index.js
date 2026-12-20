import { resolveHanaHome, readTextFile } from "./services/platform.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { collectBalances } from "./services/balance.js";
import { createSettingsService } from "./services/settings.js";
import { loadSqliteDriver } from "./services/cache-store.js";
// 新单库 usage.sqlite：会话登记 / 轮次 / 逐次调用 / 账本条目 / 去重归属全在这一个库里。
import { openUsageStore, migrateLegacyStore } from "./services/usage-store.js";
import { openLogUsageStore } from "./services/usage-log-store.js";
import { migrateDataDirToSnapshot } from "./services/usage-snapshot-migrate.js";
import { compactLogSegments } from "./services/usage-log-compact.js";
import {
  needsTrafficBackfill, backfillTrafficBreakdown, isTrafficBackfillDone,
  markTrafficBackfillDone, trafficBackfillCompactMarkerPath, TRAFFIC_BACKFILL_META_KEY,
} from "./services/traffic-backfill.js";
// 同步逐行流式扫描单个会话文件（不把整份文件读进内存），产出登记、轮次与逐次调用。
import {
  scanSessionStream, scanSessionIncremental, catchUpScanState, createSessionScanCache,
  serializeScanState, restoreScanState,
} from "./services/session-scan.js";
// 「Hana 里配了哪些模型」只能由引擎读（App 进程被限制在自己的 dataDir 内）。
import { readShownModels } from "./services/shown-models.js";
import { buildDetailsCSV } from "./services/details-csv.js";
import { openDsUsageStore } from "./services/ds-usage-store.js";
import { createDsUsageService } from "./services/ds-usage-service.js";
import { diagnosePartitions } from "./services/ds-token-source.js";
import { ledgerSourceInfo, forEachLedgerEntry } from "./services/ledger-source.js";
import { openScanLogStore, createJsonlScanLogStore, summarizeTouched, SLOW_SCAN_MS, SCAN_LOG_RETAIN_DAYS } from "./services/scan-log-store.js";
import { hitRatePercentText } from "./services/hit-rate.js";
import { cachedFxRate } from "./services/fx-rate.js";

const HOME = resolveHanaHome();
const AGENTS = path.join(HOME, "agents");
const SCAN_VERSION = 1; // 新库自己的扫描版本：不匹配就首次全量重建，与旧 CACHE_VERSION 无关
// 单会话扫描的批次窗口：窗口内同一 key 的重复请求合并，窗口结束时整批一次事务落库。
// 工作台可见（持有 presence 租约）时前台按短窗口扫，不可见时后台按长窗口扫；
// 内部测试可用 config "scanTiming" 覆盖各窗口，"scanBatchMs" 合法数字则前后台统一使用。
const DEFAULT_FOREGROUND_BATCH_MS = 10000;
const DEFAULT_BACKGROUND_BATCH_MS = 600000;
const DEFAULT_PRESENCE_TTL_MS = 30000;
const DEFAULT_BACKGROUND_INTERVAL_MS = 600000;
const DEFAULT_PRESENCE_ENSURE_SCAN_AGE_MS = 10000;
const PRESENCE_LEASE_ID_MAX_LEN = 128;
// live 生成速度采样：每会话最多保留的条数与最多保留的会话数，避免无限增长。
const LIVE_SPEED_KEEP = 16;
const LIVE_SPEED_SESSIONS = 32;
// 退回整轮全扫的延迟兜底窗口。
const SCAN_FALLBACK_DELAY_MS = 5000;
// 认不出目标时按 agentId 找最近修改会话的合理窗口。
const RECENT_SESSION_WINDOW_MS = 5 * 60 * 1000;
const RECENT_SESSION_TYPES = new Set(["desktop", "channel", "bridge", "background", "sub"]);
// 旧存储文件：全量重扫成功后整体移进 legacy-storage-* 留底（存在才移，绝不删除）。
const LEGACY_FILES = ["cache.sqlite", "cache.sqlite-wal", "cache.sqlite-shm", "usage-archive.jsonl"];

// ─── 单会话续扫状态持久化（usage.sqlite meta）───
// 每次成功扫描提交时在同一个 SQLite 事务里写入受影响会话的状态（键固定前缀，值 gzip+base64）；
// 启动恢复时保留有效 meta（连续无扫描重载不丢状态），只清理损坏/不匹配/超出缓存上限的行。
// wrapper 里的 row marker 记录同一事务提交后的 session_files 现状；DB 已推进而 meta 落后时会拒绝恢复。
const SCAN_STATE_META_PREFIX = "scan_state:";
const SCAN_STATE_META_VERSION = 2;
const SCAN_STATE_GUNZIP_LIMIT = 64 * 1024 * 1024;

function scanStateRowMarker(row) {
  if (!row || typeof row !== "object") return null;
  const mtime = Number(row.mtime);
  const size = Number(row.size);
  const messageCount = Number(row.messageCount);
  const assistantCount = Number(row.assistantCount);
  if (typeof row.updatedAt !== "string" || !row.updatedAt) return null;
  if (!Number.isFinite(mtime) || !Number.isFinite(size)
    || !Number.isFinite(messageCount) || !Number.isFinite(assistantCount)) return null;
  return { updatedAt: row.updatedAt, size, mtime, messageCount, assistantCount };
}

function scanStateMarkerMatches(row, marker) {
  const current = scanStateRowMarker(row);
  if (!current || !marker || typeof marker !== "object") return false;
  return marker.updatedAt === current.updatedAt
    && marker.size === current.size
    && marker.mtime === current.mtime
    && marker.messageCount === current.messageCount
    && marker.assistantCount === current.assistantCount;
}

function encodeScanStateMeta(state, row) {
  const marker = scanStateRowMarker(row);
  if (!marker) throw new Error("缺少会话登记行，无法生成状态标记");
  const json = JSON.stringify(serializeScanState(state));
  const gz = zlib.gzipSync(Buffer.from(json, "utf8"), { level: 6 });
  return {
    v: SCAN_STATE_META_VERSION,
    savedAt: Date.now(),
    row: marker,
    gz: gz.toString("base64"),
  };
}

function decodeScanStateMeta(rawValue) {
  try {
    const wrap = JSON.parse(rawValue);
    if (!wrap || typeof wrap !== "object" || wrap.v !== SCAN_STATE_META_VERSION) return null;
    if (typeof wrap.gz !== "string" || !Number.isFinite(Number(wrap.savedAt))) return null;
    const marker = wrap.row;
    if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
    if (typeof marker.updatedAt !== "string" || !marker.updatedAt) return null;
    if (!Number.isFinite(marker.size) || !Number.isFinite(marker.mtime)
      || !Number.isFinite(marker.messageCount) || !Number.isFinite(marker.assistantCount)) return null;
    const json = zlib.gunzipSync(Buffer.from(wrap.gz, "base64"), { maxOutputLength: SCAN_STATE_GUNZIP_LIMIT }).toString("utf8");
    const state = restoreScanState(JSON.parse(json));
    if (!state) return null;
    return { state, savedAt: Number(wrap.savedAt), marker };
  } catch {
    return null;
  }
}

function deletePersistedScanState(store, key, log) {
  if (!store || typeof store.deleteMeta !== "function") return;
  try {
    store.deleteMeta(SCAN_STATE_META_PREFIX + key);
  } catch (e) {
    log?.warn?.("[token-tracker] 续扫状态清理失败（" + key + "）：", e?.message || e);
  }
}

function clearPersistedScanStates(store, log) {
  if (!store || typeof store.listMetaByPrefix !== "function" || typeof store.deleteMeta !== "function") return;
  try {
    for (const row of store.listMetaByPrefix(SCAN_STATE_META_PREFIX)) {
      try {
        store.deleteMeta(row.key);
      } catch (e) {
        log?.warn?.("[token-tracker] 续扫状态清理失败（" + row.key + "）：", e?.message || e);
      }
    }
  } catch (e) {
    log?.warn?.("[token-tracker] 续扫状态列表读取失败：", e?.message || e);
  }
}

function createPersistentScanStateCache(limit, store, log) {
  const base = createSessionScanCache(limit, {
    onEvict(key) { deletePersistedScanState(store, key, log); },
  });
  return {
    limit: base.limit,
    get(key) { return base.get(key); },
    set(key, state) { return base.set(key, state); },
    delete(key) {
      const removed = base.delete(key);
      deletePersistedScanState(store, key, log);
      return removed;
    },
    clear() {
      base.clear();
      clearPersistedScanStates(store, log);
    },
    clearMemory() { base.clear(); },
    size() { return base.size(); },
    keys() { return base.keys(); },
  };
}

// 必须在扫描的数据事务内调用：此时 cache 已推进、session_files 行已落库，meta 与数据一起提交/回滚。
function writeScanStateMetaForKey(store, cache, key, log) {
  if (!store || !cache) return false;
  try {
    const state = cache.get(key);
    if (!state) return false;
    const row = store.getSessionFile(key);
    if (!row) return false;
    store.setMeta(SCAN_STATE_META_PREFIX + key, encodeScanStateMeta(state, row));
    return true;
  } catch (e) {
    log?.warn?.("[token-tracker] 续扫状态保存失败（" + key + "）：", e?.message || e);
    return false;
  }
}

function restorePersistedScanStates(store, cache, log) {
  if (!store || !cache || typeof store.listMetaByPrefix !== "function" || typeof store.deleteMeta !== "function") return;
  let rows = [];
  try {
    rows = store.listMetaByPrefix(SCAN_STATE_META_PREFIX);
  } catch (e) {
    log?.warn?.("[token-tracker] 续扫状态读取失败（退回全量）：", e?.message || e);
    return;
  }
  const restored = [];
  const staleMetaKeys = [];
  for (const row of rows) {
    const metaKey = String(row?.key ?? "");
    const key = metaKey.slice(SCAN_STATE_META_PREFIX.length);
    let valid = false;
    try {
      const decoded = key ? decodeScanStateMeta(row?.value) : null;
      let state = decoded?.state;
      if (state && state.key === key
        && `${state.agent}::${state.type}::${state.channel || ""}::${state.fileName}` === key
        && path.basename(state.filePath) === state.fileName) {
        let fileOk = false;
        try { fileOk = fs.statSync(state.filePath).isFile(); } catch { fileOk = false; }
        if (fileOk) {
          const rowFile = store.getSessionFile(key);
          if (rowFile && rowFile.filePath && path.normalize(rowFile.filePath) === path.normalize(state.filePath)) {
            let stateOk = scanStateMarkerMatches(rowFile, decoded.marker);
            if (!stateOk && typeof catchUpScanState === "function") {
              // 检查点按文件增长节流写盘，数据库可能已由日志推进到更靠后的位置。
              // 只重建解析器状态到数据库记录的大小，不写行；校验失败才退回全量。
              const claim = typeof store.claimAllowsCatchup === "function"
                ? (id) => store.claimAllowsCatchup(id, key)
                : null;
              if (claim) {
                const up = catchUpScanState({
                  state, targetSize: Number(rowFile.size) || 0,
                  filePath: state.filePath, fileName: state.fileName, key,
                  agent: state.agent, type: state.type, channel: state.channel,
                  claim, log,
                });
                if (up && up.ok && up.state) { state = up.state; stateOk = true; }
              }
            }
            if (stateOk) {
              restored.push({ key, state, savedAt: decoded.savedAt });
              valid = true;
            }
          }
        }
      }
    } catch (e) {
      log?.warn?.("[token-tracker] 续扫状态校验失败（" + key + "）：", e?.message || e);
    }
    if (!valid) staleMetaKeys.push(metaKey);
  }
  restored.sort((a, b) => b.savedAt - a.savedAt);
  const limit = Number(cache.limit) > 0 ? Math.floor(Number(cache.limit)) : 16;
  for (let i = 0; i < restored.length && i < limit; i += 1) {
    cache.set(restored[i].key, restored[i].state);
  }
  // 有效且在缓存上限内的 meta 保留（连续重载不丢状态）；损坏/不匹配/超额旧状态清理掉。
  for (let i = limit; i < restored.length; i += 1) {
    staleMetaKeys.push(SCAN_STATE_META_PREFIX + restored[i].key);
  }
  for (const metaKey of staleMetaKeys) {
    try {
      store.deleteMeta(metaKey);
    } catch (e) {
      log?.warn?.("[token-tracker] 续扫状态清理失败（" + metaKey + "）：", e?.message || e);
    }
  }
}

export default class TokenTrackerPlugin {
  async onload() {
    const { dataDir, config, log, bus } = this.ctx;
    const settings = createSettingsService({ dataDir, config, log });
    // ── DeepSeek 官网用量（platform.deepseek.com 官方账单）──
    // token 由 ds-token-source 去内置浏览器的磁盘存储里找，只留在内存、不落盘；
    // 拉回来的按天用量与消费按行落进 SQLite，避免整文件反复擦写（这个 App 的老毛病）。
    const dsStore = openDsUsageStore({ file: path.join(dataDir, "ds-usage.sqlite"), log });
    const dsUsage = createDsUsageService({ store: dsStore, log });
    this.register(() => { try { dsStore?.close?.(); } catch {} });
    let interval = settings.read().scanInterval * 1000;

    // ── 新单库 usage.sqlite ──
    // 旧存储（cache.sqlite + usage-archive.jsonl）首次启动时一次性迁入新库；
    // 旧文件在首次全量重扫成功后再移进 legacy-storage-* 留底，绝不删除。
    const usageFile = path.join(dataDir, "usage.sqlite");
    const legacyCacheFile = path.join(dataDir, "cache.sqlite");
    const legacyArchiveFile = path.join(dataDir, "usage-archive.jsonl");
    let createdFromLegacyThisBoot = false;
    if (!fs.existsSync(usageFile)) {
      createdFromLegacyThisBoot = true;
      const migrated = await migrateLegacyStore({ legacyCacheFile, legacyArchiveFile, targetFile: usageFile, log });
      log.info(
        "[token-tracker] 旧数据迁移：migrated=" + migrated.migrated +
        (migrated.reason ? " reason=" + migrated.reason : "") +
        " sessions=" + (migrated.sessions || 0) + " turns=" + (migrated.turns || 0) +
        " ledger=" + (migrated.ledger || 0) + " skipped=" + (migrated.skipped || 0)
      );
    }
    const DatabaseSync = loadSqliteDriver();
    if (!DatabaseSync) {
      const err = new Error("node:sqlite 驱动不可用，token-tracker 无法打开 usage.sqlite");
      log.error("[token-tracker] " + err.message);
      throw err;
    }
    // 老用户自动升级：旧 usage.sqlite 还有会话历史、清单里尚无快照时，先导成只读快照并逐项校验，
    // 校验通过才换入并删除旧库；失败则保持旧结构继续运行。
    if (!createdFromLegacyThisBoot) {
      try {
        const mig = migrateDataDirToSnapshot({ DatabaseSync, dataDir, log });
        if (mig?.migrated) {
          log?.info?.("[token-tracker] 旧库已迁移为历史快照：" + JSON.stringify(mig.stats || mig.counts || {}));
        } else if (mig && mig.ok === false) {
          log?.warn?.("[token-tracker] 旧库快照迁移失败，继续使用原库：" + (mig.error || ""));
        }
      } catch (e) {
        log?.warn?.("[token-tracker] 旧库快照迁移异常，继续使用原库：", e?.message || e);
      }
    }

    // 追加日志段积累到阈值时压成下一份不可变快照；校验通过才换入，失败继续使用原日志。
    // 历史流量回填成功后会在 usage-log 下留 .compact-next-boot：下次启动（开 store 前）强制压缩成 v2 快照。
    try {
      const compactMarker = trafficBackfillCompactMarkerPath(dataDir);
      const forceCompact = fs.existsSync(compactMarker);
      const comp = compactLogSegments({ DatabaseSync, dataDir, log, ...(forceCompact ? { force: true } : {}) });
      if (comp?.compacted) {
        log?.info?.("[token-tracker] 日志段已压缩为快照 " + comp.snapshotId + (forceCompact ? "（回填后强制压缩）" : "") + "：" + JSON.stringify({
          segments: comp.oldSegments, bytes: comp.oldBytes, counts: comp.counts, durationMs: comp.durationMs,
        }));
      } else if (comp && comp.ok === false) {
        log?.warn?.("[token-tracker] 日志段压缩失败，继续使用原日志" + (forceCompact ? "与压缩标记" : "") + "：" + (comp.error || ""));
      } else if (forceCompact && comp?.ok && !comp.compacted && Number(comp?.stats?.segments) === 0) {
        // 标记存在但已经没有任何日志段可压（无需再强压）：清掉标记，避免每次启动空转。
        try { fs.rmSync(compactMarker, { force: true }); } catch {}
      }
    } catch (e) {
      log?.warn?.("[token-tracker] 日志段压缩异常，继续使用原日志：", e?.message || e);
    }

    const cfgNum = (key, fallback) => {
      try {
        const v = Number(config?.get?.(key));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
      } catch { return fallback; }
    };
    const store = openLogUsageStore({
      DatabaseSync, dataDir, file: usageFile, log,
      scanStateGrowthBytes: cfgNum("scanStateGrowthBytes", undefined),
      scanStateMinCompressedBytes: cfgNum("scanStateMinCompressedBytes", undefined),
    });
    const shared = {
      // data 只是个小对象：会话数据全在新库里，不再把历史铺成 sessions 加载进内存。
      data: { agentNames: {}, lastScan: store.getMeta("last_scan", null), _speedStats: speedStatsViewFromStore(store) },
      ready: false,
      usageStore: store,
      usageFile,
      cachePath: usageFile,
      dataDir,
      archivePath: legacyArchiveFile,
      agentNames: {},
      realtimeSnapshot,
    };
    this.ctx._tokenCache = shared;
    // 可续扫解析状态：只留最近 16 个会话的轻量元数据（进程内 LRU），每次成功扫描提交时同步落 meta。
    const scanStateCache = createPersistentScanStateCache(16, store, log);
    shared._sessionScanCache = scanStateCache;
    restorePersistedScanStates(store, scanStateCache, log);
    this.register(() => {
      try { scanStateCache.clearMemory(); } catch {}
      try { store.close(); } catch {}
    });

    // 通过 agent:list 获取 agentId → name 映射
    try {
      const result = await bus.request("agent:list");
      if (result?.agents) {
        const agentNames = {};
        for (const a of result.agents) {
          agentNames[a.id] = a.name || a.id;
        }
        shared.agentNames = agentNames;
      }
    } catch (e) {
      log.warn("[token-tracker] agent:list failed:", e.message);
    }

    // 扫描诊断账本：往同一个 usage.sqlite 里加一张 scan_log 表（独立连接，不动已有表）。
    // 打开失败就彻底关掉——记不上只是少了可观测性，不能因此挡扫描。
    // 卸载时必须先 flush：缓冲区里可能还攒着几十条慢扫描，一个攒批窗口就这么丢掉不划算。
    const scanLogStore = typeof store.getPath === "function"
      ? createJsonlScanLogStore({ file: path.join(store.getPath().logDir, "scan-log.jsonl"), log })
      : openScanLogStore({ file: usageFile, log, DatabaseSync });
    shared.scanLogStore = scanLogStore;
    // 扫描路径上只读一个内存布尔：settings.read() 每次要 stat + parse 两份 JSON，
    // 放进每一轮扫描里只为取一个开关不合算。onload 播一次，settings.write 后刷新。
    shared.scanLogAll = settings.read().scanLogAll === true;
    this.register(() => { try { scanLogStore?.close(); } catch {} });
    // 旧存储：启动时迁移是否未完 / 目录里是否还摆着旧文件（首次全量重扫成功后移入留底目录）。
    const migrationPendingAtBoot = !!store.getMeta("migration_pending", false);
    let legacyArchived = false;
    // scan(force=false): 增量（靠 mtime），供定时器用
    // fullScan():        全量，供首次加载和刷新按钮用
    // scanSession({agentId, sessionId, filePath}): 把事件涉及的会话请求攒进批次窗口
    // 扫描完成时 emit 到 bus（P1：v2 App / 其他插件可订阅 token-tracker.updated）
    //
    // 所有扫描请求串行排队，不并发。
    // 单会话请求先进入批次窗口：窗口内同一 key 只留最新 query 和一组 waiter，
    // 窗口结束时多个 key 一起入队，drain 里整批在一个 SQLite 写事务里提交。
    // 全量/增量整目录扫描会满足排着的单会话请求，批处理期间进来的请求继续进集合，直到清空。
    const pending = { sessions: new Map(), full: null, backfill: false };
    let scanning = null;
    let fallbackFullTimer = null;
    let batchTimer = null;
    let presencePruneTimer = null;
    let scanTimer = null;
    let scansDisposed = false;
    let backgroundTrimTimer = null;
    let backgroundTrimCount = 0;
    // key -> { query, waiters[] }：当前批次窗口内攒着的单会话请求。
    const batchQueue = new Map();
    // 工作台可见性租约：leaseId -> 过期时间戳（ms）。任意有效租约即前台，默认后台。
    const presenceLeases = new Map();
    let foregroundMode = false;
    // 文件名 -> 最近若干条实时 token_usage 采样（calls 表尚未扫到时也能给出当前速度）。
    const liveSpeedSamples = new Map();
    shared._liveSpeedSamples = liveSpeedSamples;
    // 速度卡轮询很勤：把从存储算出的会话采样结果缓一小段时间，避免反复重建整会话调用。
    const speedSampleCache = new Map();
    shared._speedSampleCache = speedSampleCache;

    function readScanTiming() {
      const timing = {
        foregroundBatchMs: DEFAULT_FOREGROUND_BATCH_MS,
        backgroundBatchMs: DEFAULT_BACKGROUND_BATCH_MS,
        presenceTtlMs: DEFAULT_PRESENCE_TTL_MS,
        backgroundIntervalMs: DEFAULT_BACKGROUND_INTERVAL_MS,
        ensureScanAgeMs: DEFAULT_PRESENCE_ENSURE_SCAN_AGE_MS,
      };
      try {
        const raw = config?.get?.("scanTiming");
        if (raw && typeof raw === "object") {
          for (const key of Object.keys(timing)) {
            const v = Number(raw[key]);
            if (Number.isFinite(v) && v >= 1) timing[key] = Math.floor(v);
          }
        }
      } catch {}
      try {
        const v = Number(config?.get?.("scanBatchMs"));
        if (Number.isFinite(v) && v >= 1) {
          const ms = Math.floor(v);
          timing.foregroundBatchMs = ms;
          timing.backgroundBatchMs = ms;
        }
      } catch {}
      return timing;
    }

    function currentScanBatchMs() {
      const timing = readScanTiming();
      return foregroundMode ? timing.foregroundBatchMs : timing.backgroundBatchMs;
    }

    function clearPresencePruneTimer() {
      if (!presencePruneTimer) return;
      clearTimeout(presencePruneTimer);
      presencePruneTimer = null;
    }

    function schedulePresencePrune() {
      clearPresencePruneTimer();
      if (scansDisposed || !presenceLeases.size) return;
      let earliest = Infinity;
      for (const expiry of presenceLeases.values()) if (expiry < earliest) earliest = expiry;
      const delay = Math.max(0, earliest - Date.now()) + 1;
      presencePruneTimer = setTimeout(() => {
        presencePruneTimer = null;
        syncForegroundMode();
        schedulePresencePrune();
      }, delay);
      presencePruneTimer.unref?.();
    }

    function prunePresenceLeases(now = Date.now()) {
      for (const [id, expiry] of [...presenceLeases]) {
        if (expiry <= now) presenceLeases.delete(id);
      }
    }

    // 租约集合变化后重算前台/后台；只在模式真的切换时重排等待中的批次 timer。
    function syncForegroundMode(now = Date.now()) {
      prunePresenceLeases(now);
      const next = presenceLeases.size > 0;
      if (next === foregroundMode) return false;
      foregroundMode = next;
      if (!next) scheduleBackgroundTrim();
      rescheduleBatchForMode();
      return true;
    }

    // 切回后台后等当前扫描收尾，清掉可丢弃的调用块缓存、显式装载的调用表和续扫状态缓存。
    // 快照基线/轮次投影是查询底座不动；只释放临时部分，回到前台后按需重建。
    function applyBackgroundTrim() {
      if (scansDisposed || foregroundMode) return false;
      try { scanStateCache.clearMemory(); } catch {}
      try { store.trimMemory?.(); } catch {}
      try { liveSpeedSamples.clear(); } catch {}
      try { speedSampleCache.clear(); } catch {}
      backgroundTrimCount += 1;
      shared._backgroundTrimCount = backgroundTrimCount;
      shared._backgroundTrimAt = Date.now();
      return true;
    }

    function scheduleBackgroundTrim() {
      if (backgroundTrimTimer) return;
      const tick = () => {
        backgroundTrimTimer = null;
        if (scansDisposed || foregroundMode) return;
        if (scanning) {
          backgroundTrimTimer = setTimeout(tick, 250);
          backgroundTrimTimer.unref?.();
          return;
        }
        applyBackgroundTrim();
      };
      backgroundTrimTimer = setTimeout(tick, 0);
      backgroundTrimTimer.unref?.();
    }

    function rescheduleBatchForMode() {
      if (!batchTimer || !batchQueue.size) return;
      clearBatchTimer();
      scheduleBatchTimer();
    }

    function clearPresenceState() {
      clearPresencePruneTimer();
      presenceLeases.clear();
      foregroundMode = false;
    }

    // 旧历史（v1 快照 / 旧库）在新代码下读成未测量：待初始扫描跑完后，在队列空档里做一次源文件回填。
    // 空库（没有会话行）无需扫描，直接标记完成；首次全量扫描可能重置 meta，扫完会再补一次标记。
    let backfillEmptyRemarkPending = false;
    if (!isTrafficBackfillDone(store)) {
      if (needsTrafficBackfill(store)) {
        pending.backfill = true;
      } else {
        try { markTrafficBackfillDone(store, { scanned: 0, skipped: 0, failed: 0 }); } catch (e) {
          log?.warn?.("[token-tracker] 写历史流量回填标记失败：", e?.message || e);
        }
        backfillEmptyRemarkPending = true;
      }
    }

    // 回填任务：全量重扫源文件，成功后才写 done 标记与下次强压标记。
    async function runTrafficBackfill() {
      if (scansDisposed) return;
      try {
        await backfillTrafficBreakdown({
          store,
          scanCache: shared._sessionScanCache,
          writeScanStateMeta: writeScanStateMetaForKey,
          dataDir,
          log,
          now: Date.now,
          emit: (summary) => {
            if (summary && summary.scanned > 0) {
              const iso = new Date().toISOString();
              try { store.setMeta("last_scan", iso); } catch {}
              if (shared.data) shared.data.lastScan = iso;
              try { refreshSpeedStats(store, shared, log); } catch (e) {
                log?.warn?.("[token-tracker] 回填后刷新速度汇总失败：", e?.message || e);
              }
            }
            shared.emitUpdated?.();
          },
        });
      } catch (e) {
        log?.warn?.("[token-tracker] 历史流量拆账回填异常：", e?.message || e);
      }
    }

    function clearBatchTimer() {
      if (!batchTimer) return;
      clearTimeout(batchTimer);
      batchTimer = null;
    }

    function resolveEntryWaiters(entry, value) {
      for (const resolve of entry?.waiters || []) resolve(value);
    }

    function clearFallbackFullScan() {
      if (!fallbackFullTimer) return;
      clearTimeout(fallbackFullTimer);
      fallbackFullTimer = null;
    }

    function scheduleFallbackFullScan() {
      if (scansDisposed || fallbackFullTimer) return;
      fallbackFullTimer = setTimeout(() => {
        fallbackFullTimer = null;
        if (scansDisposed) return;
        if (!pending.full) pending.full = { force: false };
        enqueueScans().catch((e) => log?.warn?.("[token-tracker] 兜底增量扫描失败：", e?.message || e));
      }, SCAN_FALLBACK_DELAY_MS);
      fallbackFullTimer.unref?.();
    }

    function scheduleBatchTimer() {
      if (scansDisposed || batchTimer) return;
      batchTimer = setTimeout(flushBatch, currentScanBatchMs());
      batchTimer.unref?.();
    }

    // 批次窗口结束：把窗口里的请求整体转入 pending.sessions 并触发 drain。
    function flushBatch() {
      batchTimer = null;
      if (!batchQueue.size) return;
      if (scansDisposed) {
        for (const entry of batchQueue.values()) resolveEntryWaiters(entry, false);
        batchQueue.clear();
        return;
      }
      for (const [key, entry] of batchQueue) {
        const existing = pending.sessions.get(key);
        if (existing) {
          existing.query = entry.query;
          existing.waiters.push(...entry.waiters);
        } else {
          pending.sessions.set(key, entry);
        }
      }
      batchQueue.clear();
      enqueueScans().catch((e) => log?.warn?.("[token-tracker] 单会话批次扫描失败：", e?.message || e));
    }

    // 显式全扫 / dispose 收掉所有排着的单会话请求，返回它们的 waiters 以便统一结束。
    function takePendingSessionWaiters() {
      const waiters = [];
      clearBatchTimer();
      for (const entry of batchQueue.values()) waiters.push(...(entry.waiters || []));
      batchQueue.clear();
      for (const entry of pending.sessions.values()) waiters.push(...(entry.waiters || []));
      pending.sessions.clear();
      return waiters;
    }

    // 一个批次的所有会话在一个外层事务里提交；每个会话的 scanOneFile 内部事务走 SAVEPOINT，
    // 单个会话失败只回滚自己那一份，其他会话照常提交。
    function processSessionBatch(batch) {
      if (!batch.length) return;
      const store = shared.usageStore;
      const scanLogs = [];
      const outcomes = [];
      let lastScanIso = null;
      let batchError = null;
      try {
        store.transaction(() => {
          let anyPersisted = false;
          for (const item of batch) {
            shared._lastScanTouched = null;
            const cpu0 = process.cpuUsage();
            const t0 = Date.now();
            let res;
            try {
              res = scanOneSessionCore(shared, log, item.query);
            } catch (e) {
              log?.warn?.("[token-tracker] 单会话扫描失败，退回增量：", e?.code || "", e?.message || e);
              res = { ok: false, persisted: false, touched: null };
            }
            if (res.ok) {
              if (res.persisted) anyPersisted = true;
              if (res.scanned && res.key) {
                writeScanStateMetaForKey(store, shared._sessionScanCache, res.key, log);
              }
              const payload = scanLogPayload("session", t0, cpu0, res.touched);
              if (payload) scanLogs.push(payload);
            }
            shared._lastScanTouched = null;
            outcomes.push({ item, ok: res.ok, persisted: res.persisted });
          }
          if (anyPersisted) {
            lastScanIso = new Date().toISOString();
            store.setMeta("last_scan", lastScanIso);
          }
        });
      } catch (e) {
        batchError = e;
        log?.warn?.("[token-tracker] 单会话批次落库失败，退回增量：", e?.code || "", e?.message || e);
      }
      if (batchError) {
        // 整批回滚后，进程内的续扫偏移不能再留在提交后的位置；清掉缓存让兜底全扫从头重建。
        try { shared._sessionScanCache?.clear?.(); } catch {}
        // 等待者立刻结束，交给兜底全扫重试；不抛出去拖垮扫描队列。
        scheduleFallbackFullScan();
        for (const item of batch) for (const resolve of item.waiters) resolve(false);
        return;
      }
      for (const payload of scanLogs) writeScanLogPayload(payload);
      if (lastScanIso) shared.data.lastScan = lastScanIso;
      const anyPersisted = outcomes.some((o) => o.ok && o.persisted);
      if (anyPersisted) {
        try { shared._speedSampleCache?.clear?.(); } catch {}
        flushPendingSummaryQuietly(store, log);
        refreshSpeedStats(store, shared, log);
      }
      const anyOk = outcomes.some((o) => o.ok);
      if (anyOk) shared.emitUpdated?.();
      for (const o of outcomes) {
        if (!o.ok) scheduleFallbackFullScan();
        for (const resolve of o.item.waiters) resolve(o.ok);
      }
    }

    async function drainScans() {
      while (pending.full || pending.sessions.size || pending.backfill) {
        if (pending.full) {
          // 显式 scan / fullScan 到了，及时取消已经排在后面的兜底 timer，不让它再多跑一轮。
          clearFallbackFullScan();
          const force = pending.full.force;
          pending.full = null;
          // 全量/增量扫描整目录读过一遍，排着的单会话请求一并满足，不必再跑
          const waiters = takePendingSessionWaiters();
          // 记账只在外面包一层：scanAll 内部逻辑一个字没动。
          // 采集开销 = cpuUsage + Date.now 各两次，另有 touched 的一趟遍历（见 recordScan）。
          const cpu0 = process.cpuUsage();
          const t0 = Date.now();
          shared._lastScanTouched = null;
          try {
            // 强制全量会 resetForFullScan 清掉 meta；先记住回填完成标记，扫完补回去（不丢已完成态）。
            const backfillDoneBefore = isTrafficBackfillDone(store)
              ? store.getMeta(TRAFFIC_BACKFILL_META_KEY, null) : null;
            // 历史回填还没跑时，普通扫描不要清掉“找不到源文件”的旧 scan 行（回填要原样保留它们）。
            await scanAll(shared, log, force, { keepMissing: pending.backfill });
            if (backfillEmptyRemarkPending) {
              backfillEmptyRemarkPending = false;
              if (!isTrafficBackfillDone(store)) {
                try { markTrafficBackfillDone(store, { scanned: 0, skipped: 0, failed: 0 }); } catch (e) {
                  log?.warn?.("[token-tracker] 写历史流量回填标记失败：", e?.message || e);
                }
              }
            } else if (backfillDoneBefore != null && !isTrafficBackfillDone(store)) {
              try { store.setMeta(TRAFFIC_BACKFILL_META_KEY, backfillDoneBefore); } catch (e) {
                log?.warn?.("[token-tracker] 恢复历史流量回填标记失败：", e?.message || e);
              }
            }
            // 旧数据全量重扫成功后，把旧存储文件移进 legacy-storage-* 留底（只做一次）。
            if (force && !legacyArchived && (migrationPendingAtBoot || legacyFilesPresent(dataDir))) {
              legacyArchived = true;
              moveLegacyFiles(dataDir, log);
            }
            recordScan(force ? "full" : "incr", t0, cpu0);
            shared.emitUpdated?.();
            for (const resolve of waiters) resolve(true);
          } catch (e) {
            for (const resolve of waiters) resolve(false);
            throw e;
          }
          continue;
        }
        if (pending.sessions.size) {
          const batch = [...pending.sessions.entries()].map(([key, entry]) => ({
            key, query: entry.query, waiters: entry.waiters || [],
          }));
          pending.sessions.clear();
          processSessionBatch(batch);
          continue;
        }
        if (pending.backfill) {
          pending.backfill = false;
          await runTrafficBackfill();
          continue;
        }
      }
    }

    /**
     * 把这一轮扫描的耗时/CPU/文件数写进 scan_log（详见 services/scan-log-store.js）。
     *
     * touched 的来源：scanAll / scanOneSessionCore 把本轮动过的键交给这里（见那两处的注释），
     * 这里读完就清。不改扫描函数的签名，也不为了拿这几个数去遍历全量会话。
     *
     * files/bytes/changed 的口径（实现在 summarizeTouched，那边有为什么排除 ledger 的完整说明）：
     *   files   = 本轮动过的**会话文件**数（不含 ledger 聚合行）
     *   changed = 其中缓存里仍有记录的（被重解析过、留下新行的）
     *   bytes   = 这些会话文件的字节数之和（不含 ledger）
     * ledger 的重建不算进这三项：它没有文件，每轮都重建，混进来会让「这一轮到底动了几份
     * 会话」这个最重要的信号消失 —— 而且它的 size 是内容指纹（量级 2e9），累加过一次 181 GB。
     *
     * logAll 读的是内存里的 shared.scanLogAll（onload 播一次、settings.write 后刷新），
     * 不在扫描路径上碰磁盘：这个函数每轮都跑，为读一个布尔值去 stat + parse 一份 JSON 不划算。
     */
    function scanLogPayload(kind, t0, cpu0, touched) {
      const store = shared.scanLogStore;
      if (!store || !touched) return null;
      const { files, bytes, changed } = summarizeTouched(touched, Object.keys(touched));
      const d = process.cpuUsage(cpu0);
      return {
        at: t0, kind, ms: Date.now() - t0,
        cpuUser: d.user, cpuSys: d.system,
        files, bytes, changed,
      };
    }

    function writeScanLogPayload(payload) {
      const store = shared.scanLogStore;
      if (!store || !payload) return;
      try {
        store.record(payload, { logAll: shared.scanLogAll === true });
      } catch (e) {
        // 记账失败绝不能影响扫描结果
        log.warn("[token-tracker] scan_log 记录失败：", e?.message || e);
      }
    }

    function recordScan(kind, t0, cpu0) {
      try { shared._speedSampleCache?.clear?.(); } catch {}
      const touched = shared._lastScanTouched;
      shared._lastScanTouched = null;
      writeScanLogPayload(scanLogPayload(kind, t0, cpu0, touched));
    }

    function enqueueScans() {
      if (scanning) return scanning;
      shared.scanning = true;
      // 先赋值再开跑：drainScans 内部再用 enqueueScans 时会直接拿到同一个 promise，
      // 而清空后的收尾必须在赋值之后，否则会被后来的 `scanning = <promise>` 覆盖。
      const run = Promise.resolve().then(drainScans).finally(() => {
        scanning = null;
        shared.scanning = false;
        shared.scanPromise = null;
        // 清空后的最后一探：队列在「while 判空」与「收尾」之间又进了东西时，
        // 那时 scanning 还是旧的，enqueueScans 只会把请求放进集合而没人去跑。
        // 返回这一轮，让调用方的 await 一直等到真的扫完。
        if (pending.full || pending.sessions.size || pending.backfill) return enqueueScans();
        return null;
      });
      scanning = run;
      shared.scanPromise = run;
      return run;
    }

    shared.scan = (force) => {
      // 队列里已经排着一轮全量扫描时，后来者只可能把它抬成强制，不会插队
      if (!pending.full) pending.full = { force: !!force };
      else if (force) pending.full.force = true;
      return enqueueScans();
    };
    shared.fullScan = () => shared.scan(true);
    shared.scanSession = (query) => {
      // 连 agentId / sessionId / filePath 都没有就没法定位，直接走增量全扫；
      // 只有 agentId 时仍可交给 resolveSessionTarget 的“该 agent 最近会话”兜底。
      if (!query?.sessionId && !query?.filePath && !query?.agentId) return shared.scan(false);
      if (scansDisposed) return Promise.resolve(false);
      const key = `${query.agentId || ""}::${query.sessionId || query.filePath || ""}`;
      // 窗口内同一 key 只留一份，重复请求替换最新 query 并共享 waiter；窗口结束后一起入队。
      let entry = batchQueue.get(key);
      if (!entry) {
        entry = { query, waiters: [] };
        batchQueue.set(key, entry);
      } else {
        entry.query = query;
      }
      const wait = new Promise((resolve) => { entry.waiters.push(resolve); });
      scheduleBatchTimer();
      return wait;
    };
    this.register(() => {
      scansDisposed = true;
      clearFallbackFullScan();
      clearBatchTimer();
      if (backgroundTrimTimer) { clearTimeout(backgroundTrimTimer); backgroundTrimTimer = null; }
      clearPresenceState();
      clearInterval(scanTimer);
      scanTimer = null;
      for (const entry of batchQueue.values()) resolveEntryWaiters(entry, false);
      batchQueue.clear();
      for (const entry of pending.sessions.values()) resolveEntryWaiters(entry, false);
      pending.sessions.clear();
      pending.backfill = false;
    });

    // 周期兜底增量：前台按设置里的 scanInterval 跑；后台同一 timer 到点但距上次扫描
    // 不足 backgroundIntervalMs（默认 10 分钟）就跳过。已有扫描进行时也不重复排队。
    function periodicScanTick() {
      if (scansDisposed) return;
      const now = Date.now();
      syncForegroundMode(now);
      if (!foregroundMode) {
        const last = Date.parse(shared.data?.lastScan || "") || 0;
        if (last > 0 && now - last < readScanTiming().backgroundIntervalMs) return;
      }
      if (scanning) return;
      shared.scan(false).catch(e => log.warn(e.message));
    }
    function restartScanTimer() {
      if (scanTimer) clearInterval(scanTimer);
      if (scansDisposed) { scanTimer = null; return; }
      scanTimer = setInterval(periodicScanTick, interval);
      scanTimer.unref?.();
    }

    // 新库自带扫描版本：首次启动 / 迁移未完成 / 版本升级 → 全量重建，否则增量。
    if (Number(store.getMeta("scan_version", 0)) !== SCAN_VERSION || migrationPendingAtBoot) {
      shared.fullScan();
    } else {
      shared.scan(false);
    }
    restartScanTimer();
    // ── 实时会话监控：订阅消息事件 ──
    // ── 实时会话监控：订阅 token_usage + context_usage ──
    const realtime = {
      agentId: null, agentName: null, sessionPath: null,
      model: null, provider: null,
      lastInput: 0, lastOutput: 0, lastReasoning: 0,
      lastCacheRead: 0, lastTotalTokens: 0, lastCost: 0,
      sessionInput: 0, sessionOutput: 0, sessionReasoning: 0,
      sessionCacheRead: 0, sessionTotalTokens: 0, sessionCost: 0, sessionMsgCount: 0,
      contextTokens: 0, contextWindow: 0,
      elapsed: 0, totalRequests: 0,
      balance: null, balanceCurrency: "CNY",
      updatedAt: Date.now(), currentSessionStart: Date.now()
    };
    shared.realtime = realtime;
    const liveSnapshot = () => {
      const snapshot = realtimeSnapshot(realtime, shared.agentNames || shared.data?.agentNames || {});
      const speed = shared.data?._speedStats;
      return { ...snapshot, lastTps: speed?.last?.tps || 0, avgTps: speed?.avgTps || 0 };
    };
    this.register(() => {
      for (const client of [...(shared._realtimeClients || [])]) client.close?.();
    });

    // P1：总线广播（扫描完成 / token_usage 到达时触发，见 shared.scan 与 pushToSSE）
    // 踩坑点 2：bus.subscribe 的 types 过滤器不可靠；事件消费方需在回调内手动过滤 ev?.type
    shared.emitUpdated = () => {
      try {
        if (typeof bus.emit === "function") {
          bus.emit({
            type: "token-tracker.updated",
            lastScan: shared.data?.lastScan || null,
            realtime: liveSnapshot(),
            summaryVersion: 1
          }, null);
        }
      } catch { /* bus.emit 不可用不反噬 */ }
    };

    function pushToSSE() {
      // P1：token_usage 到达即向 bus 广播（不依赖是否有 SSE 客户端在线）
      if (typeof shared.emitUpdated === "function") { try { shared.emitUpdated(); } catch {} }
      if (!shared._realtimeClients) return;
      // 同步当前余额查询结果，供 widget SSE 推送的 balance 字段使用
      if (shared.data?._balances) {
        realtime.balances = shared.data._balances;
        realtime.balanceUpdatedAt = Date.now();
      }
      const payload = { type: "usage", data: realtimeSnapshot(realtime, shared.agentNames) };
      // 生成速度（来自历史扫描聚合，真实可溯源）
      const ss = shared.data?._speedStats;
      if (ss) {
        payload.data.lastTps = ss.last?.tps || 0;
        payload.data.lastTextTps = ss.last?.textTps || 0;
        payload.data.avgTps = ss.avgTps || 0;
      }
      for (const client of shared._realtimeClients) {
        try { if (typeof client.send === "function") client.send(payload); } catch {}
      }
    }

    function agentFromPath(sp) {
      if (!sp) return null;
      const m = sp.match(/agents[\\\/]([^\\\/]+)[\\\/]/);
      return m ? m[1] : null;
    }

    // 订阅 token_usage（每次 LLM 调用完成时发出）
    const unsub1 = bus.subscribe((ev, ssp) => {
      try {

        if (ev?.type === "context_usage") {
          // 上下文占用只看最近一次事件。
          //
          // 以前这里拿 sp 与 realtime.sessionPath 比：但两者永远不同源 ——
          // token_usage 的路径是 service.mjs 用 attribution 拼的合成路径
          //（agents/<agentId>/sessions/<sessionId>），context_usage 给的是宿主真实的
          // 会话文件路径（2026-10-21T16-20-50.jsonl）。除了本进程第一条，其余事件全部
          // 撞在比较上被丢掉，contextPercent 于是恒为 0/0；换一次会话还会被 reset 清零再没人补。
          // 现在不再比较：单会话生成时「最近一次」就是对的；多会话并发时它会跟着正在生成的那个走。
          realtime.contextTokens = Number(ev.tokens) || 0;
          realtime.contextWindow = Number(ev.contextWindow) || 0;
          realtime.updatedAt = Date.now();
          pushToSSE();
          return;
        }
        if (ev?.type !== "token_usage") return;
        const u = ev?.usage || {};
        if (!u || !u.totalTokens) return;
        const sp = ssp || ev.sessionPath || realtime.sessionPath;
        const aid = agentFromPath(sp);
        if (sp && sp !== realtime.sessionPath) {
          realtime.agentId = aid;
          realtime.agentName = shared.agentNames?.[aid] || aid;
          realtime.sessionInput = 0; realtime.sessionOutput = 0; realtime.sessionReasoning = 0;
          realtime.sessionCacheRead = 0; realtime.sessionTotalTokens = 0;
          realtime.sessionCost = 0; realtime.sessionMsgCount = 0;
          realtime.totalRequests = 0;
          realtime.contextTokens = 0; realtime.contextWindow = 0;
          realtime.currentSessionStart = Date.now();
        }
        if (sp) realtime.sessionPath = sp;
        realtime.model = ev?.modelId || realtime.model;
        realtime.provider = ev?.modelProvider || realtime.provider;
        const inp = u.input || 0, out = u.output || 0, rsn = u.reasoningTokens || 0;
        const cr = u.cacheRead || u.readCache || 0;
        const tot = u.totalTokens || (inp + out);
        const cost = Number(typeof u.cost === "object" ? u.cost?.total : u.cost) || 0;
        recordLiveSpeedSample(liveSpeedSamples, ssp || ev.sessionPath, ev, { out, rsn });
        realtime.lastInput = inp; realtime.lastOutput = out; realtime.lastReasoning = rsn;
        realtime.lastCacheRead = cr; realtime.lastTotalTokens = tot; realtime.lastCost = cost;
        realtime.sessionInput += inp; realtime.sessionOutput += out; realtime.sessionReasoning += rsn;
        realtime.sessionCacheRead += cr; realtime.sessionTotalTokens += tot;
        realtime.sessionCost += cost; realtime.sessionMsgCount += 1;
        realtime.totalRequests += 1;
        realtime.elapsed = Math.floor((Date.now() - realtime.currentSessionStart) / 1000);
        realtime.updatedAt = Date.now();
        pushToSSE();
      } catch (e) { /* token_usage error */ }
    });

    this.register(() => { unsub1(); });

    // ── P1：v1/v2 数据桥（v2 App 并行开发，契约不得偏离）──
    // bus.handle 请求式 handler：token-tracker.snapshot / dashboard / balance / refresh。
    // dashboard 复用路由抽出的 ctx._buildDashboardData（与 /dashboard/data 同一套构建逻辑）。
    const pluginCtx = this.ctx;
    const busUnsubs = [];
    const regHandler = (type, fn) => {
      try {
        const un = bus.handle(type, fn);
        if (typeof un === "function") busUnsubs.push(un);
        const name = type.replace(/^token-tracker\./, "").replaceAll(".", "/");
        const off = bus.handle(`app:token-tracker/${name}`, async (payload, request) => {
          if (request?.caller?.kind !== "app" || request.caller.appId !== "token-tracker-app") {
            throw Object.assign(new Error("此服务只供 Token 用量 App 调用"), { code: "APP_SERVICE_CROSS_APP_DENIED" });
          }
          const result = type === "token-tracker.dashboard" && pluginCtx._buildDashboardData
            ? await pluginCtx._buildDashboardData(payload || {}, { skipBalances: true })
            : await fn(payload);
          // Cross-App services are JSON-only. Keep private legacy dashboard config off this bridge.
          if (result && typeof result === "object") {
            delete result._balanceApis;
            if (result.summary) result.summary.highUsageThreshold = settings.read().highUsageThreshold;
          }
          return JSON.parse(JSON.stringify(result ?? null));
        });
        if (typeof off === "function") busUnsubs.push(off);
      } catch (e) { log.warn("[token-tracker] bus.handle(" + type + ") failed:", e.message); }
    };

    // 实时快照（realtime + balances + agentNames，纯内存态，不打外网）
    regHandler("token-tracker.snapshot", async () => {
      const cacheData = shared.data;
      const snap = liveSnapshot();
      return {
        realtime: snap,
        balances: shared.balanceSnapshot?.balances || [],
        balanceUpdatedAt: shared.balanceSnapshot?.updatedAt || null,
        agentNames: shared.agentNames || cacheData?.agentNames || {},
        lastScan: cacheData?.lastScan || null,
        // 显示口径跟着快照走：看板与卡片每几秒取一次快照，在设置页（或另一张卡）改完单位、货币或堆叠，
        // 它们能在下一拍就地重画，不用等用户重开页面。就两三个小 JSON 的读。
        // 汇率先从看板 summary 拿（它是算钱时那一次真用的值）；引擎自己的汇率缓存作为兜底，
        // 这样还没打开过看板的时候，左侧摘要、设置页样例也能按正确汇率显示。
        display: (() => {
          const d = settings.read().display;
          return { units: d.units, currency: d.currency, stack: d.stack, fxRate: cachedFxRate(dataDir) };
        })(),
        // 落盘统计：新存储按行写库，不再有整文件落盘调度，字段保留为 null。
        persist: null,
        ready: !!shared.ready
      };
    });

    // 单会话最近一次生成速度（输入栏状态位用）。会话采样按文件名匹配：调用方给的是稳定 sessionId
    // 对应的真实会话文件路径。
    //
    // 口径（三件事同时成立，回给调用方的才是这个数）：
    //   1) 分母 = 本条回复落笔 − 上一条记录落笔。上一条只可能是「用户发出的消息」或「工具结果」，
    //      所以工具执行时间不进分母；用户发送之前的阅读与思考也不进分母（消息是发送那一刻才落笔的）。
    //   2) 每次请求在开始吐字之前还有一段固定开销：排队 + 预填充 + 首字等待 + 网络。这段不用单独估，
    //      它就是拟合直线的截距——一次最小二乘同时给出斜率（速度）和截距（开销）。
    //   3) 只取这个会话、当前模型、窗口够长的采样，从新到旧最多 8 条；换了模型就只用新模型那段。
    //      样本少或拟合站不住时，按 1 秒固定起跑开销直接除，保证有数可看。
    regHandler("token-tracker.speed", async (payload) => {
      const cacheData = shared.data;
      const wantFile = payload?.sessionPath ? path.basename(String(payload.sessionPath)) : "";
      const dbSamples = wantFile ? loadSpeedSamples(shared, wantFile, log) : [];
      const live = wantFile ? (liveSpeedSamples.get(wantFile) || []) : [];
      // 桌面会话的宿主条目常缺请求耗时，live 样本可能进不来；直接看当前会话文件末尾几轮，
      // 口径与 session-scan 的同轮 gap 一致，只读不写库，速度卡不必等后台扫描。
      const tail = payload?.sessionPath ? readTailSpeedSamples(String(payload.sessionPath)) : [];
      const samples = mergeSpeedSamples(mergeSpeedSamples(dbSamples, live), tail);
      if (!samples.length) {
        // 兜底：会话还没采到（例如应用重载后当前会话不会重发 session_created），给全机最近的一条采样，
        // 并把 scope 说清。兜底值不做校正，由调用方标的。
        const last = cacheData?._speedStats?.last;
        if (!last || !last.tps) return null;
        return { scope: "global", ...shapeSample(last) };
      }

      // 当前模型 = 最近一条采样的模型：换了模型就从新模型重新起算。
      const newest = samples.reduce((a, s) => (!a || tsNum(s.ts) > tsNum(a.ts) ? s : a));
      const modelKey = speedModelKey(newest);

      // 取样：本会话、当前模型、窗口够长，从新到旧最多 8 条。
      const picked = samples
        .filter((s) => speedModelKey(s) === modelKey
          && tsNum(s.durMs) >= SPEED_MIN_DUR_MS
          && tsNum(s.durMs) < SPEED_MAX_DUR_MS
          && (s.out || 0) >= SPEED_MIN_OUT)
        .sort((a, b) => tsNum(b.ts) - tsNum(a.ts))
        .slice(0, SPEED_SAMPLE_LIMIT);
      // 一条窗口够长的采样都没有：连 1 秒起跑都扣不动，没有数可给。
      if (!picked.length) return null;

      const est = estimateSpeed(picked);
      if (!est || !(est.tps > 0)) return null;

      return {
        scope: "session",
        ...shapeSample(newest),
        tps: Math.round(est.tps),
        mode: est.mode,
        n: picked.length,
      };
    });

    // 聚合统计：入参 { range, from, to, agent, model, provider, type }，与 /dashboard/data 同口径
    regHandler("token-tracker.dashboard", async (payload) => {
      const p = payload || {};
      const fn = pluginCtx._buildDashboardData;
      if (typeof fn !== "function") return { error: "token-tracker 数据服务未就绪（等待路由注册）" };
      try {
        const r = await fn({ range: p.range, from: p.from, to: p.to, agent: p.agent, model: p.model, provider: p.provider, type: p.type, page: p.page, pageSize: p.pageSize, sortKey: p.sortKey, order: p.order, minTokens: p.minTokens });
        if (r && r.notReady) return { error: r.error };
        return r;
      } catch (e) {
        // 与旧 HTTP 路由同语义：错误不拖垮调用方，错误文案随响应返回
        return { error: e?.message || "构建失败" };
      }
    });

    // 明细 CSV：当前筛选 + 当前排序下的「全部行」，由引擎拼好 CSV 文本（约 1.5 MB，仍在 4 MiB 上限内）。
    // 前端拿不到整批行（明细已服务端分页），导出只能由引擎生成。参数同明细，但不分页。
    regHandler("token-tracker.details.csv", async (payload) => {
      const fn = pluginCtx._buildDetailsRows;
      if (typeof fn !== "function") return { error: "token-tracker 数据服务未就绪（等待路由注册）" };
      try {
        const r = await fn(payload || {});
        if (r && r.notReady) return { error: r.error };
        // 成本列跟当前设置的币种走（与界面同一份口径）。税率在 _buildDetailsRows 里算过，
        // 这里只需从同一份设置读一次。
        const cur = settings.read().display.currency;
        return buildDetailsCSV(r?.rows || [], { currency: cur, fxRate: r?.fxRate ?? cachedFxRate(dataDir) });
      } catch (e) {
        return { error: e?.message || "导出失败" };
      }
    });

    // 余额：走统一适配层（DeepSeek/GLM 显式 + balance-apis 配置分支）
    regHandler("token-tracker.balance", async () => {
      try { await import("./routes/dashboard.js").catch(() => {}); } catch {}
      try {
        shared.balanceSnapshot = await collectBalances({ dataDir: shared.dataDir });
        return shared.balanceSnapshot;
      } catch (e) {
        return { balances: [], error: e?.message || "查询失败" };
      }
    });

    // 工作台可见性租约：前端每 10 秒心跳续期，隐藏/dispose 撤租；过期自动清除。
    // 从后台进入前台且距上次扫描超过 ensureScanAgeMs 时立即补扫一轮增量，避免看板先拿到旧数据；
    // 引擎未 ready（首屏初始扫描还没完成）时不重复排队，交给初始扫描自己完成。
    regHandler("token-tracker.presence", async (payload) => {
      const reply = (ensured) => ({
        foreground: foregroundMode,
        ensured: !!ensured,
        lastScan: shared.data?.lastScan || null,
      });
      const p = payload && typeof payload === "object" ? payload : null;
      if (!p) return reply(false);
      const leaseId = typeof p.leaseId === "string" ? p.leaseId.trim() : "";
      if (!leaseId || leaseId.length > PRESENCE_LEASE_ID_MAX_LEN) return reply(false);
      const now = Date.now();
      prunePresenceLeases(now);
      if (p.visible !== true) {
        presenceLeases.delete(leaseId);
        syncForegroundMode(now);
        schedulePresencePrune();
        return reply(false);
      }
      const wasForeground = presenceLeases.size > 0;
      presenceLeases.set(leaseId, now + readScanTiming().presenceTtlMs);
      schedulePresencePrune();
      if (!wasForeground) {
        foregroundMode = true;
        rescheduleBatchForMode();
      }
      let ensured = false;
      if (!wasForeground && shared.ready) {
        const last = Date.parse(shared.data?.lastScan || "") || 0;
        const stale = !(last > 0) || now - last > readScanTiming().ensureScanAgeMs;
        if (stale) {
          try {
            await shared.scan(false);
            ensured = true;
          } catch (e) {
            log?.warn?.("[token-tracker] 打开工作台补扫失败：", e?.message || e);
          }
        }
      }
      return reply(ensured);
    });

    // 触发扫描（force 可选）
    regHandler("token-tracker.refresh", async (payload) => {
      const force = !!(payload && payload.force);
      if (typeof shared.scan !== "function") return { error: "scanner unavailable" };
      await shared.scan(force);
      return { ok: true, lastScan: shared.data?.lastScan || null, full: force };
    });

    // 「价格清单需要的那两份数据」—— 引擎唯一需要向外提供的一件事。
    //
    // 为什么连「现在展示的模型」也得由引擎给：App 进程被 Node 权限模型限制，
    // 只能读自己的 dataDir，读 provider-catalog.json（在 ~/.hanako 根下）会直接报
    // "Access to this API has been restricted. Use --allow-fs-read to manage permissions."
    // 这个限制是宿主有意设的，不该因为一个价格表去改它。
    //
    // 于是：引擎给它能读的两份，App 层只负责把它们与用户自己写的价格拼起来。
    // .used-models 这个名字不能用破折号语法，所以沿用旧名但扩展了返回内容。
    regHandler("token-tracker.used-models", () => {
      const out = { pairs: [], shown: [], ready: false, shownReady: false };
      // 一）用过的：turns 表聚合。
      if (shared.usageStore && typeof shared.usageStore.open === "function") {
        try {
          const readDb = typeof shared.usageStore.reader === "function" ? shared.usageStore.reader() : shared.usageStore.open();
          const rows = readDb.prepare(
            "SELECT provider, model, SUM(total) AS tokens, COUNT(*) AS turns, MIN(day) AS firstDay, MAX(day) AS lastDay " +
            "FROM turns WHERE provider <> '' AND model <> '' GROUP BY provider, model",
          ).all();
          out.pairs = rows.map((r) => ({
            provider: String(r.provider), model: String(r.model),
            tokens: Number(r.tokens) || 0, turns: Number(r.turns) || 0,
            firstDay: r.firstDay || "", lastDay: r.lastDay || "",
          }));
          out.ready = true;
        } catch (e) {
          // 表还没建 / 驱动不可用：当作「没有历史」，清单靠另一半照样能用。
          log.warn?.("[token-tracker] used-models 查询失败：", e?.message || e);
        }
      }
      // 二）现在展示的：provider-catalog.json + preferences.json 的多媒体默认模型。
      out.shown = readShownModels(HOME);
      out.shownReady = out.shown.length > 0;
      return out;
    });

    // 扫描诊断：最近几轮扫描到底花了多久、多少 CPU、动了几个文件。
    // 参数 { limit = 50, days = 7 }，上限 limit ≤ 500 / days ≤ 30，夹紧在 store.query 里做。
    // 返回的 settings 里带 slowScanMs / logAll / retainDays：看数字的人必须先知道闸门在哪，
    // 否则“只有三条记录”会被误读成“只扫了三次”。
    regHandler("token-tracker.diagnostics", async (payload) => {
      const p = payload && typeof payload === "object" ? payload : {};
      const store = shared.scanLogStore;
      const logAll = settings.read().scanLogAll === true;
      if (!store) {
        return {
          recent: [],
          summary: {
            count: 0, avgMs: 0, p95Ms: 0, maxMs: 0,
            byKind: { full: { count: 0, avgMs: 0 }, incr: { count: 0, avgMs: 0 }, session: { count: 0, avgMs: 0 } },
          },
          window: { days: SCAN_LOG_RETAIN_DAYS, since: null, until: Date.now() },
          settings: { slowScanMs: SLOW_SCAN_MS, logAll, retainDays: SCAN_LOG_RETAIN_DAYS },
          available: false,
        };
      }
      try {
        return { ...store.query({ limit: p.limit, days: p.days, logAll }), available: true };
      } catch (e) {
        log.warn("[token-tracker] 扫描诊断查询失败：", e?.code || "", e?.message || e);
        return { error: "扫描诊断暂时读不了：" + (e?.message || e), available: false };
      }
    });

    regHandler("token-tracker.settings.read", () => settings.read());
    regHandler("token-tracker.settings.write", (payload) => {
      const result = settings.write(payload);
      interval = result.scanInterval * 1000;
      restartScanTimer();
      // 扫描诊断的开关键在内存里留一份（见 recordScan 的注释）
      shared.scanLogAll = result.scanLogAll === true;
      shared.emitUpdated?.();
      return result;
    });

    // 官网用量：默认最近 1 个月，可传 count（最多 36）或显式 months 列表。
    // force=1 忽略缓存强制重拉；否则历史月冻结、当月有存活期。
    // 官网用量：按时间区间取数。
    //   { from, to, force }  unix 秒；不传 from 则取 to 前 days 天（默认 30）。
    //   区间窄（≤ 36 小时）时官网给小时粒度，宽时给天粒度，bucket 字段如实透出。
    //   withHistory=true 时额外补一次全历史累计（用于「总消费」）。
    regHandler("token-tracker.ds-usage", async (payload) => {
      const p = payload || {};
      const nowT = Math.floor(Date.now() / 1000);
      const days = Number(p.days) > 0 ? Math.min(3650, Math.floor(Number(p.days))) : 30;
      // from=0 是合法值，意思是“不设下限”（全部历史），所以要用 null 判断而不是 >0，
      // 否则会被当成“没传”，退成默认的 30 天——“全部历史”就只剩一个月。
      const hasFrom = p.from != null && Number.isFinite(Number(p.from));
      const hasTo = p.to != null && Number.isFinite(Number(p.to));
      const to = hasTo ? Math.floor(Number(p.to)) : nowT;
      const from = hasFrom ? Math.floor(Number(p.from)) : to - days * 86400;
      const r = await dsUsage.getRange({ from, to, force: !!p.force });

      let diagnostics = null;
      if (!r.hasToken) {
        diagnostics = diagnosePartitions();
        dsStore?.writeDiag?.("last-token-diagnosis", { ...diagnostics, at: new Date().toISOString() });
      }

      // 全历史累计：直接把库里的覆盖范围翻出来，不再重复打官网。
      let history = null;
      if (p.withHistory !== false && dsStore) {
        const ext = dsStore.extent(86400);
        if (ext.lo != null && ext.hi != null) {
          const usageRows = dsStore.rangePoints("usage", 86400, ext.lo, ext.hi + 86400);
          const costRows = dsStore.rangePoints("cost", 86400, ext.lo, ext.hi + 86400);
          let tokens = 0, cost = 0, requests = 0;
          const byDayTokens = new Map();
          for (const row of usageRows) {
            const a = Number(row.amount) || 0;
            if (row.type === "RESPONSE_TOKEN" || row.type === "PROMPT_CACHE_HIT_TOKEN" || row.type === "PROMPT_CACHE_MISS_TOKEN" || row.type === "PROMPT_TOKEN") {
              tokens += a;
              byDayTokens.set(row.t, (byDayTokens.get(row.t) || 0) + a);
            } else if (row.type === "REQUEST") requests += a;
          }
          for (const row of costRows) cost += Number(row.amount) || 0;
          history = { from: ext.lo, to: ext.hi, tokens, cost, requests, days: byDayTokens.size };
        }
      }

      // 出网前只留聚合所需字段：token 与磁盘路径都不外泄。
      return {
        hasToken: r.hasToken,
        tokenError: r.tokenError,
        diagnostics,
        source: r.source ? { partition: r.source.partition } : null,
        updatedAt: Date.now(),
        range: {
          from: r.from,
          to: r.to,
          bucket: r.bucket,
          live: !!r.live,
          points: r.points,
          totals: r.totals,
        },
        history,
      };
    });

    this.register(() => { for (const un of busUnsubs) { try { un(); } catch {} } });

    log.info("token-tracker loaded (interval " + interval + "ms)");
  }
}

// 速度采样统一成回包形状（会话采样与全机兜底采样字段名略有差别）。
function shapeSample(sample) {
  return {
    tps: Number(sample?.tps) || 0,
    textTps: sample?.textTps ?? null,
    out: sample?.out ?? null,
    durMs: sample?.durMs ?? null,
    model: sample?.model ?? null,
    at: sample?.ts ?? null,
    estimated: true
  };
}

function realtimeSnapshot(rt, agentNames) {
  // 命中率统一走 services/hit-rate.js（口径：缓存读 / 输入总量，输入含缓存读、不含输出）。
  // 以前这里是 cacheRead / totalTokens，分母把输出也算进去了，于是同一个会话
  // 实时面板的命中率永远低于明细行，却没有一处说明它们不是一回事。
  const sessionRatio = hitRatePercentText(rt.sessionCacheRead, (rt.sessionInput || 0) + (rt.sessionCacheRead || 0));
  const lastRatio = hitRatePercentText(rt.lastCacheRead, (rt.lastInput || 0) + (rt.lastCacheRead || 0));
  const contextPercent = rt.contextWindow > 0 ? ((rt.contextTokens / rt.contextWindow) * 100).toFixed(1) : "0.0";
  return {
    agentId: rt.agentId,
    agentName: (agentNames||{})[rt.agentId] || rt.agentId || "—",
    model: rt.model || "—", provider: rt.provider || "—",
    sessionPath: rt.sessionPath,
    lastInput: rt.lastInput, lastOutput: rt.lastOutput, lastReasoning: rt.lastReasoning,
    lastCacheRead: rt.lastCacheRead, lastTotalTokens: rt.lastTotalTokens, lastCost: rt.lastCost, lastHitRate: lastRatio,
    sessionInput: rt.sessionInput, sessionOutput: rt.sessionOutput, sessionReasoning: rt.sessionReasoning,
    sessionCacheRead: rt.sessionCacheRead, sessionTotalTokens: rt.sessionTotalTokens,
    sessionCost: rt.sessionCost, sessionMsgCount: rt.sessionMsgCount, sessionHitRate: sessionRatio,
    contextTokens: rt.contextTokens, contextWindow: rt.contextWindow, contextPercent: contextPercent,
    elapsed: rt.elapsed, totalRequests: rt.totalRequests,
    balances: rt.balances || null,
    balanceUpdatedAt: rt.balanceUpdatedAt || null,
    updatedAt: rt.updatedAt
  };
}

// ─── 旧存储留底（cache.sqlite / usage-archive.jsonl）───

function legacyFilesPresent(dataDir) {
  return fs.existsSync(path.join(dataDir, "cache.sqlite")) || fs.existsSync(path.join(dataDir, "usage-archive.jsonl"));
}

function legacyArchiveDir(dataDir) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  const base = path.join(dataDir, "legacy-storage-" + stamp);
  if (!fs.existsSync(base)) return base;
  const withMs = base + "-" + Date.now();
  if (!fs.existsSync(withMs)) return withMs;
  let i = 1;
  while (fs.existsSync(withMs + "-" + i)) i += 1;
  return withMs + "-" + i;
}

// 把旧存储文件整体移进 legacy-storage-* 留底。只移、不删；移动失败的文件留原位并记 warn。
function moveLegacyFiles(dataDir, log) {
  const present = LEGACY_FILES.filter((n) => fs.existsSync(path.join(dataDir, n)));
  if (!present.length) return null;
  const dir = legacyArchiveDir(dataDir);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    log?.warn?.("[token-tracker] 旧存储留底目录创建失败，旧文件保持原位：", e?.message || e);
    return null;
  }
  const moved = [];
  for (const name of present) {
    try {
      fs.renameSync(path.join(dataDir, name), path.join(dir, name));
      moved.push(name);
    } catch (e) {
      log?.warn?.("[token-tracker] 旧存储文件移动失败（原文件保留）：" + name, e?.message || e);
    }
  }
  if (moved.length) log?.info?.("[token-tracker] 旧存储已移入留底目录 " + path.basename(dir) + "：" + moved.join(", "));
  return moved.length ? dir : null;
}

// ─── 目录枚举：与 classifySessionPath 一一对应 ───

function listJsonlFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl") && !n.includes(".repair.jsonl"));
  } catch { return []; }
}

function listSubdirs(dir, skip = []) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (skip.includes(n)) continue;
    try { if (fs.statSync(path.join(dir, n)).isDirectory()) out.push(n); } catch {}
  }
  return out;
}

function sessionDirsForAgent(agent) {
  const base = path.join(AGENTS, agent);
  const dirs = [];
  const sessions = path.join(base, "sessions");
  dirs.push({ dir: sessions, type: "desktop", channel: null });
  const archived = path.join(sessions, "archived");
  if (fs.existsSync(archived)) dirs.push({ dir: archived, type: "desktop", channel: null });
  const phone = path.join(base, "phone", "sessions");
  if (fs.existsSync(phone)) {
    for (const sub of listSubdirs(phone)) {
      dirs.push({ dir: path.join(phone, sub), type: "channel", channel: sub.replace(/-[^-]+$/, "") });
    }
  }
  const bridge = path.join(sessions, "bridge");
  if (fs.existsSync(bridge)) {
    for (const sub of listSubdirs(bridge, ["bridge-sessions.json"])) {
      dirs.push({ dir: path.join(bridge, sub), type: "bridge", channel: sub });
    }
  }
  const activity = path.join(base, "activity");
  if (fs.existsSync(activity)) dirs.push({ dir: activity, type: "background", channel: null });
  const subagent = path.join(base, "subagent-sessions");
  if (fs.existsSync(subagent)) {
    dirs.push({ dir: subagent, type: "sub", channel: null });
    for (const sub of listSubdirs(subagent, ["session-meta.json"])) {
      dirs.push({ dir: path.join(subagent, sub), type: "sub", channel: sub });
    }
  }
  const wf = path.join(base, "workflow-sessions");
  if (fs.existsSync(wf)) dirs.push({ dir: wf, type: "background", channel: null });
  return dirs;
}

// ─── 单文件扫描（整轮扫描与单会话扫描共用这一处）───

function rebuildStore(store) {
  if (typeof store.resetForFullScan === "function") {
    store.resetForFullScan();
    return;
  }
  store.transaction(() => {
    const db = store.open();
    db.exec("DELETE FROM calls");
    db.exec("DELETE FROM turns WHERE origin <> 'legacy'");
    db.exec("DELETE FROM session_files WHERE origin <> 'legacy'");
    store.clearClaims();
    store.clearSummary();
    store.markSpeedStatsDirty();
  });
}

// 吞掉汇总层错误，保留 pending 等下次；不能让它反噬扫描结果。
function flushPendingSummaryQuietly(store, log) {
  try {
    if (typeof store.hasPendingSummary === "function" && store.hasPendingSummary()) {
      store.flushPendingSummary();
    }
  } catch (e) {
    log?.warn?.("[token-tracker] 汇总 pending 刷新失败（待下次重试）：", e?.message || e);
  }
}

/**
 * 单事务扫一个会话文件：先退回该 key 的认领，再流式解析并整会话替换。
 * READ_FAILED：事务已回滚，摘掉这一行（下轮重试）；STAT_FAILED：当作没变化。
 * 有可续扫状态时优先走增量追加；校验/解析失败或状态 miss 才回退全量。
 */
function scanOneFile(shared, log, { filePath, fileName, key, agent, type, channel }) {
  const store = shared.usageStore;
  const cache = shared._sessionScanCache;
  const claim = (id) => store.claimEntry(id, key);
  const cached = cache && typeof cache.get === "function" ? cache.get(key) : null;

  if (cached) {
    let incResult = null;
    try {
      incResult = store.transaction(() => {
        let r;
        try {
          r = scanSessionIncremental({ state: cached, filePath, fileName, key, agent, type, channel, claim, log });
        } catch (e) {
          const x = new Error(e?.message || String(e));
          x.incrementalControl = true;
          x.scanCode = "INCREMENTAL_FAILED";
          throw x;
        }
        if (!r.ok) {
          // 增量的 claim 可能已写进本事务；回退控制错误让事务回滚，再走全量。
          const x = new Error(r.message || r.code);
          x.incrementalControl = true;
          x.scanCode = r.code;
          throw x;
        }
        if (r.unchanged) return r;
        // 新 id 的 claim 与 turns/calls/汇总 delta 必须在同一个事务里提交。
        store.appendSession({ key, file: r.file, turns: r.turns, calls: r.calls });
        return r;
      });
    } catch (e) {
      cache.delete(key);
      // 增量校验/解析失败：事务已回滚，下面回退全量；数据库写错则上抛，下次缓存 miss 也会全量。
      if (!e || !e.incrementalControl) throw e;
      incResult = null;
    }
    if (incResult) {
      if (incResult.unchanged) {
        cache.set(key, incResult.state || cached);
        return { status: "unchanged" };
      }
      cache.set(key, incResult.state || cached);
      return { status: "scanned", size: incResult.file.size };
    }
  }

  try {
    const res = store.transaction(() => {
      store.releaseClaims(key);
      const out = scanSessionStream({
        filePath, fileName, key, agent, type, channel,
        claim,
        log,
      });
      if (!out.ok) throw Object.assign(new Error(out.message), { code: out.code });
      store.replaceSession({ key, file: out.file, turns: out.turns, calls: out.calls });
      return out;
    });
    if (cache && res.state) cache.set(key, res.state);
    return { status: "scanned", size: res.file.size };
  } catch (e) {
    if (e.code === "READ_FAILED") {
      if (cache) cache.delete(key);
      store.releaseClaims(key);
      store.deleteSession(key);
      return { status: "read_failed" };
    }
    if (e.code === "STAT_FAILED") {
      if (cache) cache.delete(key);
      return { status: "stat_failed" };
    }
    if (cache) cache.delete(key);
    throw e;
  }
}

// ─── 宿主账本 → ledger_entries ───

function ledgerEntryRow(e) {
  if (!e || typeof e !== "object") return null;
  const u = e.usage || {};
  const inp = typeof u.input === "object" ? (u.input?.totalTokens || 0) : (u.input || 0);
  const out = typeof u.output === "object" ? (u.output?.totalTokens || 0) : (u.output || 0);
  const cr = u.cache?.readTokens || u.cacheRead || 0;
  const cw = u.cache?.writeTokens || u.cacheWrite || 0;
  const tot = u.totalTokens || (inp + out + cr);
  const cost = u.costTotal || u.cost?.total || 0;
  return {
    rid: e.requestId,
    at: e.startedAt || e.endedAt || "",
    endedAt: e.endedAt || null,
    durationMs: e.durationMs || 0,
    agent: e.attribution?.agentId || "unknown",
    model: e.model?.modelId || "unknown",
    provider: e.model?.provider || "",
    kind: e.attribution?.kind || "",
    subsystem: e.source?.subsystem || "",
    surface: e.source?.surface || "",
    conversationType: e.attribution?.conversationType || "",
    input: inp, output: out, cacheRead: cr, cacheWrite: cw, total: tot, cost,
  };
}

function syncLedger(shared, log, full) {
  const store = shared.usageStore;
  const info = ledgerSourceInfo(HOME, log);
  const prevKey = store.getMeta("ledger_key", null);
  if (!full && prevKey === info.key) return false;
  const prevOrderRaw = store.getMeta("ledger_last_order", null);
  const prevOrderNum = Number(prevOrderRaw);
  const prevOrder = prevOrderRaw != null && Number.isFinite(prevOrderNum) && prevOrderNum >= 0
    ? Math.floor(prevOrderNum)
    : null;
  // 只有同一个 sqlite 来源、上次的 order 还在、且库没有回退时才能只读新增行；
  // 首次迁移 / 库被重置 / 强制全量都走全量读。
  const incremental = info.kind === "sqlite" && prevOrder != null &&
    info.maxOrder != null && info.maxOrder >= prevOrder;
  const afterOrder = incremental ? prevOrder : null;
  let inserted = 0;
  const BATCH = 500;
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    inserted += store.insertLedgerEntries(batch);
    batch = [];
  };
  // 逐条读、攒批写：不构造全量数组，也不保留解析结果；增量只读 entry_order > prevOrder。
  const read = forEachLedgerEntry(HOME, (e) => {
    const row = ledgerEntryRow(e);
    if (!row) return;
    batch.push(row);
    if (batch.length >= BATCH) flush();
  }, log, { afterOrder });
  flush();
  const finalOrder = read?.maxOrder != null
    ? read.maxOrder
    : (incremental ? prevOrder : (info.kind === "sqlite" ? (info.maxOrder ?? 0) : null));
  store.setMeta("ledger_last_order", finalOrder);
  store.setMeta("ledger_key", info.key);
  if (inserted > 0) log?.info?.("[token-tracker] ledger_entries 新增 " + inserted + " 条");
  return inserted > 0;
}

// ─── 扫描：全量重建 / 增量 / 消失文件清理 ───

async function scanAll(shared, log, force, options = {}) {
  const store = shared.usageStore;
  const full = !!force;
  const keepMissing = options.keepMissing === true;
  const touched = new Map(); // key -> { size, type }（本轮重写过）| null（摘掉的）
  // 目录枚举中遇到的所有 key（包含没变化跳过的）：扫完后据此清理消失的文件，不再逐行 existsSync。
  const seen = new Set();

  // 全量重建：清掉扫描产出的行与认领，legacy 行保留（等每个文件重扫时被 replaceSession 逐 key 覆盖；
  // 缺失文件的 legacy 统计继续留着）。
  if (full) {
    if (shared._sessionScanCache) shared._sessionScanCache.clear();
    rebuildStore(store);
  }

  if (shared.agentNames) {
    for (const [id, name] of Object.entries(shared.agentNames)) {
      if (name && !shared.data.agentNames[id]) shared.data.agentNames[id] = name;
    }
  }

  let agents = [];
  try {
    agents = fs.readdirSync(AGENTS).filter((n) => {
      try { return fs.statSync(path.join(AGENTS, n)).isDirectory(); } catch { return false; }
    });
  } catch (e) { if (e.code !== "ENOENT") throw e; }

  const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
  for (const agent of agents) {
    await yieldToLoop();
    if (!shared.data.agentNames[agent] && !shared.agentNames[agent]) {
      let name = agent;
      try {
        const m = readTextFile(path.join(AGENTS, agent, "identity.md")).match(/^#\s+(.+)/m);
        if (m) {
          const t = m[1].trim();
          if (t && !t.includes("{{")) name = t;
        }
      } catch {}
      shared.data.agentNames[agent] = name;
      if (!shared.agentNames[agent]) shared.agentNames[agent] = name;
    }
    for (const { dir, type, channel } of sessionDirsForAgent(agent)) {
      for (const fn of listJsonlFiles(dir)) {
        const fp = path.join(dir, fn);
        const key = `${agent}::${type}::${channel || ""}::${fn}`;
        seen.add(key);
        if (!full) {
          let stat;
          try { stat = fs.statSync(fp); } catch { continue; }
          const prev = store.getSessionFile(key);
          if (prev && prev.mtime === stat.mtimeMs && prev.origin === "scan") continue;
        }
        let res;
        try {
          res = store.transaction(() => {
            const r = scanOneFile(shared, log, { filePath: fp, fileName: fn, key, agent, type, channel });
            if (r.status === "scanned" && shared._sessionScanCache) {
              writeScanStateMetaForKey(store, shared._sessionScanCache, key, log);
            }
            return r;
          });
        } catch (e) {
          // 外层提交失败时数据已回滚，内存偏移也必须退回缓存 miss，避免下次拿新偏移去增量。
          if (shared._sessionScanCache) { try { shared._sessionScanCache.delete(key); } catch {} }
          throw e;
        }
        if (res.status === "scanned") touched.set(key, { size: res.size, type });
        else if (res.status === "read_failed") touched.set(key, null);
      }
    }
  }

  // 消失的文件：只清扫描产出的行（legacy 行保留，缺失文件的旧统计不丢）。
  // 历史流量回填待执行时（keepMissing），缺失文件的 scan 行先原样保留，交给回填任务跳过与记数。
  if (!keepMissing) for (const row of store.listSessionFiles()) {
    if (row.origin !== "scan") continue;
    if (seen.has(row.key)) continue;
    store.transaction(() => {
      if (shared._sessionScanCache) shared._sessionScanCache.delete(row.key);
      store.releaseClaims(row.key);
      store.deleteSession(row.key);
    });
    touched.set(row.key, null);
  }

  syncLedger(shared, log, full);

  if (full) {
    try {
      store.rebuildSummaryAll();
    } catch (e) {
      log?.warn?.("[token-tracker] 汇总全量重建失败（待下次 pending 重试）：", e?.message || e);
      try { store.markAllSummaryPending(); } catch {}
    }
  } else {
    flushPendingSummaryQuietly(store, log);
  }

  const iso = new Date().toISOString();
  if (full) {
    store.setMeta("scan_version", SCAN_VERSION);
    store.setMeta("migration_pending", false);
  }
  store.setMeta("last_scan", iso);
  shared.data.lastScan = iso;
  refreshSpeedStats(store, shared, log);
  shared.ready = true;
  // 本轮动过的会话文件信息挂到 shared 上给 recordScan 用（读完就清）。
  shared._lastScanTouched = Object.fromEntries(touched);
}

/**
 * 从会话文件路径反推它是哪一类会话（agent / type / channelName）。
 *
 * 规则必须与 scanAll 里 sessionDirsForAgent 的目录表一一对应，否则「单会话扫描」写进去的键
 * 会和 scanAll 按目录写进去的键长得不一样，同一个文件就凭空多出一行重复会话。
 *
 * 关键陷阱：不能按段数猜。
 *   sessions/archived/x.jsonl      → desktop, null   （两段之后还有个 archived）
 *   subagent-sessions/x.jsonl      → sub, null       （也是两段）
 *   subagent-sessions/<sub>/x.jsonl → sub, sub       （三段）
 *   phone/sessions/<sub>/x.jsonl   → channel, ...    （四段）
 *   sessions/bridge/<sub>/x.jsonl  → bridge, sub     （也是四段）
 * 所以一律先看第一段目录名，再在那一支里核段数。
 *
 * @param {string} fp 会话文件绝对路径（通常是宿主给的真实 .jsonl 路径）
 * @param {string} root agents 根目录（默认就是本机的那一个；测试可传自己的）
 * @returns {{agentId: string, type: string, channelName: string|null}|null}
 */
export function classifySessionPath(fp, root = AGENTS) {
  if (typeof fp !== "string" || !fp) return null;
  const base = path.basename(fp);
  if (!base.endsWith(".jsonl") || base.includes(".repair.jsonl")) return null;
  let rel;
  try { rel = path.relative(root, fp); } catch { return null; }
  // 不在 agents/ 下（空、或跑到了外面）：不猜
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const seg = rel.split(/[\\/]/);
  // agents/<agentId>/<dir...>/<file>.jsonl 至少三段
  if (seg.length < 3) return null;
  const agentId = seg[0];
  const rest = seg.slice(1);
  const dir = rest[0];

  if (dir === "sessions") {
    if (rest.length === 2) return { agentId, type: "desktop", channelName: null };
    if (rest.length === 3 && rest[1] === "archived") return { agentId, type: "desktop", channelName: null };
    if (rest.length === 4 && rest[1] === "bridge") return { agentId, type: "bridge", channelName: rest[2] };
    return null;
  }
  if (dir === "phone") {
    // phone/sessions/<sub>/<file>：channel 名要看子目录名，去掉末尾那段 id（与 sessionDirsForAgent 一致）
    if (rest.length === 4 && rest[1] === "sessions") {
      return { agentId, type: "channel", channelName: rest[2].replace(/-[^-]+$/, "") };
    }
    return null;
  }
  if (dir === "activity") {
    return rest.length === 2 ? { agentId, type: "background", channelName: null } : null;
  }
  if (dir === "subagent-sessions") {
    if (rest.length === 2) return { agentId, type: "sub", channelName: null };
    if (rest.length === 3) return { agentId, type: "sub", channelName: rest[1] };
    return null;
  }
  if (dir === "workflow-sessions") {
    return rest.length === 2 ? { agentId, type: "background", channelName: null } : null;
  }
  return null;
}

// ─── 会话反查：同时支持旧 {sessions} 对象与新 usage store 句柄 ───

function sessionRowChannel(row) {
  return row?.channelName ?? row?.channel ?? null;
}

function lookupSessionRow(cacheOrStore, key) {
  if (!cacheOrStore) return null;
  if (cacheOrStore.sessions && typeof cacheOrStore.sessions === "object") return cacheOrStore.sessions[key] || null;
  if (typeof cacheOrStore.getSessionFile === "function") return cacheOrStore.getSessionFile(key);
  if (typeof cacheOrStore.listSessionFiles === "function") return cacheOrStore.listSessionFiles().find((r) => r.key === key) || null;
  return null;
}

function sessionRowsOf(cacheOrStore) {
  if (!cacheOrStore) return null;
  if (cacheOrStore.sessions && typeof cacheOrStore.sessions === "object") return Object.values(cacheOrStore.sessions);
  if (typeof cacheOrStore.listSessionFiles === "function") return cacheOrStore.listSessionFiles();
  return null;
}

// 认不出 filePath / sessionId 时，按 agentId 找当前最可能正在写的会话文件。
// 只保留仍存在、类型合法、mtime 在合理窗口内的文件；最新 mtime 必须唯一（并列不猜）。
function resolveRecentSessionTarget(rows, agentId, now = Date.now()) {
  if (typeof agentId !== "string" || !agentId) return null;
  let best = null;
  let bestMtime = -Infinity;
  let tieCount = 0;
  for (const row of rows || []) {
    if (!row) continue;
    const rowAgent = row.agent ?? row.agentId ?? "";
    if (rowAgent !== agentId) continue;
    if (!RECENT_SESSION_TYPES.has(row.type)) continue;
    const fp = row.filePath;
    if (typeof fp !== "string" || !fp) continue;
    const base = path.basename(fp);
    if (!base.endsWith(".jsonl") || base.includes(".repair.jsonl")) continue;
    let mtime;
    try {
      const st = fs.statSync(fp);
      if (!st.isFile()) continue;
      mtime = st.mtimeMs;
    } catch { continue; }
    if (!Number.isFinite(mtime) || Math.abs(now - mtime) > RECENT_SESSION_WINDOW_MS) continue;
    if (mtime > bestMtime) {
      best = row;
      bestMtime = mtime;
      tieCount = 1;
    } else if (mtime === bestMtime) {
      tieCount += 1;
    }
  }
  if (!best || tieCount !== 1) return null;
  return {
    filePath: path.normalize(best.filePath),
    agentId: best.agent ?? best.agentId ?? agentId,
    type: best.type,
    channelName: sessionRowChannel(best),
  };
}

/**
 * 从 sessionId 反查到会话文件。
 *
 * 不能直接拼路径：会话文件叫 2026-10-23T15-29-18-705Z_01a16961-....jsonl，
 * 而 attribution.sessionId 可能只是其中一段 UUID。所以只能拿会话登记行自带的
 * filePath 对文件名做匹配。
 *
 * 会话不一定落在 <agentId>/sessions/ 下（bridge、phone、subagent-sessions、activity、
 * workflow-sessions 都有），所以匹配不限定目录。agentId 只用来优先缩小范围：
 * 先在该 agent 里找，找不到再放全找。宁可多比几遍，也不要因为 attribution 的 agentId
 * 不准（子代理会报父代理的 id 之类）就白退回全扫。
 *
 * ── filePath 分支（优先级最高）──
 * 先按分类结果去会话登记里 O(1) 查那一行（键的拼法与 scanAll 一致，见 classifySessionPath），
 * 命中就用行里的元信息（最准，那本来就是 scanAll 按目录写的）；
 * 没命中（新会话第一次出现）就用分类结果。分类不出来则继续试 sessionId 兜底。
 *
 * ── 最近会话兜底（最低优先级）──
 * filePath / sessionId 都对不上时，按 query.agentId 在这批登记行里找仍存在、类型合法、
 * 实际 mtime 最近且唯一（且在 5 分钟窗口内）的会话文件；并列 / 太旧 / 缺失都返回 null。
 *
 * @param {{sessions?: object}|{listSessionFiles?: Function, getSessionFile?: Function}} cacheOrStore
 *        旧缓存对象（{sessions}）或新 usage store 句柄（或含 listSessionFiles 的对象）
 * @returns {{filePath: string, agentId: string, type: string, channelName: string|null}|null}
 *          命中不唯一时返回 null（宁可全扫也不能猜错一个去写错键）
 */
export function resolveSessionTarget(cacheOrStore, query) {
  const hasOldSessions = !!(cacheOrStore?.sessions && typeof cacheOrStore.sessions === "object");
  const hasStore = typeof cacheOrStore?.listSessionFiles === "function" || typeof cacheOrStore?.getSessionFile === "function";
  if (!hasOldSessions && !hasStore) return null;
  const rows = sessionRowsOf(cacheOrStore) || [];

  // 一）真实文件路径：最高优先级，也最便宜（不遍历全量会话）
  const rawFp = query?.filePath;
  if (typeof rawFp === "string" && rawFp) {
    // 归一在最前面：宿主给的是正斜杠（C:/Users/...），scanAll 写进登记的是反斜杠。
    const fp = path.normalize(rawFp);
    const cls = classifySessionPath(fp);
    if (cls) {
      // 键的拼法与 sessionDirsForAgent / scanOneFile 一致，所以这是一次直接命中
      const key = `${cls.agentId}::${cls.type}::${cls.channelName || ""}::${path.basename(fp)}`;
      const row = lookupSessionRow(cacheOrStore, key);
      // 两边都过 normalize：登记里可能还留着上一版写过的正斜杠路径
      if (row && row.type !== "ledger" && row.filePath && path.normalize(row.filePath) === fp) {
        return { filePath: fp, agentId: row.agent, type: row.type, channelName: sessionRowChannel(row) };
      }
      return { filePath: fp, agentId: cls.agentId, type: cls.type, channelName: cls.channelName };
    }
    // 分类失败时别停在这里：可能还带 sessionId，或可以由 agentId 兜底到最近会话。
  }

  // 二）sessionId 兜底：老路径，原样保留；文件名匹配上的仍优先于最近会话兜底。
  const sessionId = query?.sessionId;
  if (sessionId && typeof sessionId === "string") {
    const wantAgent = query.agentId || null;
    const pick = (onlyAgent) => {
      let hit = null;
      for (const rec of rows) {
        const fp = rec?.filePath;
        if (!fp) continue;
        if (onlyAgent && rec.agent !== onlyAgent) continue;
        if (!path.basename(fp).includes(sessionId)) continue;
        if (hit) return undefined; // 不唯一：宁可整轮，也不猜错一个
        hit = rec;
      }
      return hit;
    };
    const preferred = wantAgent ? pick(wantAgent) : null;
    if (preferred === undefined) return null;
    const hit = preferred || pick(null);
    if (hit === undefined) return null;
    if (hit) return { filePath: hit.filePath, agentId: hit.agent, type: hit.type, channelName: sessionRowChannel(hit) };
  }

  // 三）按 agentId 找最近修改且唯一的会话文件：宿主 attribution 的 sessionId 与文件名无交集、
  // context 路径又缺失/被同 agent 的其它会话覆盖时，仍能落到该会话。
  return resolveRecentSessionTarget(rows, query?.agentId);
}

/**
 * 只扫一个会话文件，不做批次级收尾（last_scan / 汇总刷新 / 速度状态由调用方在批次末尾统一做）。
 * 命中且真的看过（或确认没变）返回 { ok: true, persisted, touched }；
 * 任何不确定的情况返回 { ok: false }，让调用方退回增量全扫。
 */
function scanOneSessionCore(shared, log, query) {
  const store = shared.usageStore;
  const miss = { ok: false, persisted: false, touched: null };
  if (!store) return miss;
  const target = resolveSessionTarget(store, query);
  if (!target) return miss;

  const fn = path.basename(target.filePath);
  if (!fn.endsWith(".jsonl") || fn.includes(".repair.jsonl")) return miss;
  const filePath = path.normalize(target.filePath);
  const key = `${target.agentId}::${target.type}::${target.channelName || ""}::${fn}`;
  const prev = store.getSessionFile(key);
  // 登记里那行指向的不是同一个文件：形状不对，不猜（sessions/ 与 archived/ 会同名）。
  if (prev && prev.filePath && path.normalize(prev.filePath) !== filePath) return miss;

  const touched = new Map();
  let res;
  try {
    res = scanOneFile(shared, log, {
      filePath, fileName: fn, key,
      agent: target.agentId, type: target.type, channel: target.channelName,
    });
  } catch (e) {
    log?.warn?.("[token-tracker] 单会话扫描失败，退回增量：", e?.code || "", e?.message || e);
    return miss;
  }
  if (res.status === "scanned") touched.set(key, { size: res.size, type: target.type });
  else if (res.status === "read_failed") touched.set(key, null);
  else if (res.status === "unchanged") {
    // 只是 touch / mtime 变了或尾巴仍不完整：不写任何行，不推进 lastScan，也不记 touched。
    shared.ready = true;
    return { ok: true, persisted: false, touched: null, key, scanned: false };
  }
  shared.ready = true;
  return {
    ok: true,
    persisted: res.status !== "stat_failed",
    touched: Object.fromEntries(touched),
    key,
    scanned: res.status === "scanned",
  };
}

// ─── 生成速度：取样、全机汇总与单会话读取 ───

function tsNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = Date.parse(String(v || ""));
  return Number.isFinite(n) ? n : 0;
}

// ─── 生成速度：取样与估计 ───
// 口径见 token-tracker.speed：本会话、当前模型、窗口够长的采样，从新到旧最多 8 条，拟合一次。
// 拟合站不住（样本少、输出量太接近、结果飞出合理区间）时，按 1 秒固定起跑开销直接除，总有数。
const SPEED_SAMPLE_LIMIT = 8;
const SPEED_MIN_DUR_MS = 6000;        // 窗口下限：再短的话起跑开销占比太大，估不出速度
const SPEED_MAX_DUR_MS = 120000;      // 上限：超过两分钟的采样多半混进了空转
const SPEED_MIN_OUT = 200;            // 输出下限：太小的话分母几乎全是开销
const SPEED_FIXED_OVERHEAD_MS = 1000; // 估不出起跑开销时的固定值
const SPEED_MIN_TPS = 20;             // 合理区间：本机各模型实测约 20~550，明显失真的不端出来
const SPEED_MAX_TPS = 1500;

// 采样属于哪个模型。有 provider 用 provider/model；没有的只按 model 归。
function speedModelKey(sample) {
  const model = String(sample?.model || "?");
  const provider = String(sample?.provider || "");
  return provider ? provider + "/" + model : model;
}

// 对最多 8 条采样做一次最小二乘：Δt ≈ t0 + 输出/v —— 速度 = 1/斜率，截距就是起跑开销。
// 拟合不成立时退回「按固定起跑开销直接除」的口径；两条路都不成立才没有数。
function estimateSpeed(picked) {
  const byFixedOverhead = () => {
    const out = picked.reduce((a, s) => a + (s.out || 0), 0);
    const dur = picked.reduce((a, s) => a + tsNum(s.durMs) - SPEED_FIXED_OVERHEAD_MS, 0);
    if (!(dur > 0)) return null;
    const tps = out / (dur / 1000);
    return tps >= SPEED_MIN_TPS && tps <= SPEED_MAX_TPS ? { tps, mode: "fixed" } : null;
  };
  if (picked.length < 2) return byFixedOverhead();
  const n = picked.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const s of picked) {
    const x = s.out || 0, y = tsNum(s.durMs) / 1000;
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const den = n * sxx - sx * sx;
  if (den === 0) return byFixedOverhead();
  // 输出量彼此太接近时斜率没有信息量（截距会变负、速度会飞），先看样本本身的跨度。
  const outs = picked.map((s) => s.out || 0);
  const omax = Math.max(...outs), omin = Math.min(...outs);
  if (!(omin > 0) || omax / omin < 2) return byFixedOverhead();
  const b = (n * sxy - sx * sy) / den;
  const a = (sy - b * sx) / n;
  if (!(b > 0) || !(a >= 0)) return byFixedOverhead();
  // 拟合得有一半以上的变化被这条线解释（R² ≥ 0.5），否则斜率就是噪声，直接飞的那种。
  // 不过关不算“没数”，只是换用固定开销口径：数照样有，只是稳。
  let ss = 0, rr = 0;
  const my = sy / n;
  for (const s of picked) {
    const x = s.out || 0, y = tsNum(s.durMs) / 1000;
    ss += (y - my) ** 2;
    rr += (y - (a + b * x)) ** 2;
  }
  const r2 = ss > 0 ? 1 - rr / ss : 0;
  if (r2 < 0.5) return byFixedOverhead();
  const tps = 1 / b;
  if (!(tps >= SPEED_MIN_TPS && tps <= SPEED_MAX_TPS)) return byFixedOverhead();
  return { tps, mode: "fit", t0: a * 1000, r2 };
}

// 全机速度汇总（给 snapshot / liveSnapshot / pushToSSE / dashboard 的 _speedStats 用）：
// 只留界面真正读到的两个值 —— last（全机最新一条合格采样）与 avgTps（Σ输出 / Σ耗时 加权平均）。
// 全表查询只在 meta 状态缺失 / dirty（删除、全量替换、重建、回退）或首次启动时做一次；
// 正常增量扫描由 appendSession 在事务里把新 calls 累进 meta，读取时直接 view。
function speedStateView(state) {
  if (!state || !state.last) return null;
  const last = state.last;
  const durMs = Number(last.durMs) || 0;
  const out = Number(last.out) || 0;
  const rsn = Number(last.reasoning) || 0;
  const sumOut = Number(state.sumOut) || 0;
  const sumDur = Number(state.sumDur) || 0;
  return {
    last: {
      ts: Date.parse(last.at) || 0,
      model: last.model,
      provider: last.provider,
      tps: durMs > 0 ? Math.round(out / (durMs / 1000)) : 0,
      textTps: durMs > 0 ? Math.round((out - rsn) / (durMs / 1000)) : 0,
      out, durMs,
    },
    avgTps: sumDur > 0 ? Math.round(sumOut / (sumDur / 1000)) : 0,
  };
}

function speedStatsViewFromStore(store) {
  try {
    const state = store && typeof store.getSpeedStatsState === "function" ? store.getSpeedStatsState() : null;
    if (state && state.version === 1 && state.dirty !== true) return speedStateView(state);
  } catch {}
  return null;
}

// 全表口径的唯一实现（与旧 computeSpeedStats 的 SQL 完全一致），只给 refresh 在 dirty/miss 时调用。
function computeSpeedStatsState(store) {
  if (!store) return null;
  if (typeof store.computeSpeedStatsState === "function") return store.computeSpeedStatsState();
  if (typeof store.open !== "function") return null;
  const db = store.open();
  const where = "FROM calls WHERE failed = 0 AND has_usage = 1 AND duration_ms BETWEEN 100 AND 599999";
  const lastRow = db.prepare("SELECT at, model, provider, output AS out, reasoning, duration_ms AS durMs " + where + " ORDER BY at DESC LIMIT 1").get();
  if (!lastRow) return { version: 1, dirty: false, last: null, sumOut: 0, sumDur: 0 };
  const agg = db.prepare("SELECT SUM(output) AS out, SUM(duration_ms) AS dur " + where).get() || {};
  return {
    version: 1,
    dirty: false,
    last: {
      at: lastRow.at,
      model: lastRow.model,
      provider: lastRow.provider,
      out: Number(lastRow.out) || 0,
      reasoning: Number(lastRow.reasoning) || 0,
      durMs: Number(lastRow.durMs) || 0,
    },
    sumOut: Number(agg.out) || 0,
    sumDur: Number(agg.dur) || 0,
  };
}

// 增量扫描后刷新 view；只有状态缺失/dirty 才全表重算一次并写回 tiny meta。
function refreshSpeedStats(store, shared, log) {
  let state = null;
  try {
    state = store && typeof store.getSpeedStatsState === "function" ? store.getSpeedStatsState() : null;
  } catch { state = null; }
  if (!state || state.version !== 1 || state.dirty === true) {
    state = computeSpeedStatsState(store);
    try {
      if (state && typeof store.setSpeedStatsState === "function") store.setSpeedStatsState(state);
    } catch (e) {
      log?.warn?.("[token-tracker] speed_stats 状态写入失败（下次会重算）：", e?.message || e);
    }
  }
  if (shared && shared.data) shared.data._speedStats = speedStateView(state);
}

// 实时 token_usage 采样：calls 表尚未扫到时，靠这份内存采样也能算当前会话速度。
// 字段与 loadSpeedSamples 同形，id 取 requestId；只在数据有效时加入，每会话与会话总数都有上限。
function recordLiveSpeedSample(map, sessionPath, ev, tokens) {
  if (!map || !sessionPath) return;
  const fileName = path.basename(String(sessionPath));
  if (!fileName) return;
  const id = ev?.requestId != null ? String(ev.requestId) : "";
  if (!id) return;
  const durMs = Number(ev?.durationMs) || 0;
  const out = Number(tokens?.out) || 0;
  const reasoning = Number(tokens?.rsn) || 0;
  if (!(durMs > 0) || !(out > 0) || !(reasoning >= 0)) return;
  const ts = tsNum(ev?.endedAt) || tsNum(ev?.startedAt) || Date.now();
  const sample = {
    id, ts, durMs, out, reasoning,
    model: ev?.modelId || "unknown",
    provider: ev?.modelProvider || "",
    tps: Math.round(out / (durMs / 1000)),
    textTps: Math.round((out - reasoning) / (durMs / 1000)),
  };
  let list = map.get(fileName);
  if (!list) {
    if (map.size >= LIVE_SPEED_SESSIONS) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
    list = [];
    map.set(fileName, list);
  }
  const existing = list.findIndex((s) => s.id === id);
  if (existing >= 0) list.splice(existing, 1);
  list.push(sample);
  if (list.length > LIVE_SPEED_KEEP) list.splice(0, list.length - LIVE_SPEED_KEEP);
}

// 当前会话文件末尾直接取最近几轮的速度（只读，不写库）：桌面会话的宿主用量条目常常
// 没有 startedAt/durationMs，不能只靠 live token_usage；这里按 session-scan 的同一口径
//（本条消息时间 − 上一条消息时间）算样本。只读末尾 512KB，首行不完整就跳到下一个换行。
function readTailSpeedSamples(sessionPath, maxBytes = 512 * 1024) {
  let fd = null;
  try {
    const st = fs.statSync(sessionPath);
    if (!st.isFile() || st.size <= 0) return [];
    const bytes = Math.min(st.size, maxBytes);
    const start = st.size - bytes;
    const buf = Buffer.alloc(bytes);
    fd = fs.openSync(sessionPath, "r");
    const got = fs.readSync(fd, buf, 0, bytes, start);
    let text = buf.subarray(0, got).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      if (nl < 0) return [];
      text = text.slice(nl + 1);
    }
    const samples = [];
    let currentProvider = "";
    let prevTs = NaN;
    const tok = (v) => {
      if (v == null) return 0;
      if (typeof v === "number") return v;
      if (typeof v === "object") return Number(v.totalTokens) || 0;
      return 0;
    };
    for (const line of text.split("\n")) {
      if (!line) continue;
      let p;
      try { p = JSON.parse(line); } catch { continue; }
      if (p?.type === "model_change" && p.provider) { currentProvider = p.provider; continue; }
      if (p?.type !== "message" || !p.message) continue;
      const m = p.message;
      const ts = Date.parse(p.timestamp || m.timestamp || "");
      if (!Number.isFinite(ts)) continue;
      const gap = ts - prevTs;
      prevTs = ts;
      if (m.role !== "assistant" || !m.usage) continue;
      if (m.stopReason === "error" || m.isError === true || m.errorMessage) continue;
      if (!(gap >= 100 && gap < 600000)) continue;
      const out = tok(m.usage.output);
      const reasoning = tok(m.usage.reasoning);
      const model = m.model || "unknown";
      const provider = m.provider || currentProvider || "";
      samples.push({
        ts, durMs: gap, out, reasoning, model, provider,
        tps: Math.round(out / (gap / 1000)),
        textTps: Math.round((out - reasoning) / (gap / 1000)),
      });
    }
    return samples.slice(-LIVE_SPEED_KEEP);
  } catch {
    return [];
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

// DB 样本 + live 样本合并。DB 的 entry_id 是会话消息 id，live 的 id 是宿主 requestId，两者不保证相同；
// 除了同 id 去重，还要按「同模型、同输出、同推理量、时间相差几秒」认出扫描前后的同一次调用，避免重复计数。
function mergeSpeedSamples(dbSamples, liveSamples) {
  if (!liveSamples || !liveSamples.length) return dbSamples;
  const seen = new Set();
  for (const s of dbSamples) if (s?.id) seen.add(String(s.id));
  const out = [...dbSamples];
  const sameCall = (a, b) => {
    if (Number(a.out) !== Number(b.out)) return false;
    if (Number(a.reasoning || 0) !== Number(b.reasoning || 0)) return false;
    if ((a.model || "") !== (b.model || "")) return false;
    const at = Number(a.ts), bt = Number(b.ts);
    return Number.isFinite(at) && Number.isFinite(bt) && Math.abs(at - bt) <= 5000;
  };
  for (const s of liveSamples) {
    if (!s) continue;
    const id = s.id != null ? String(s.id) : "";
    if (id && seen.has(id)) continue;
    if (out.some((d) => sameCall(d, s))) continue;
    if (id) seen.add(id);
    out.push(s);
  }
  return out;
}

// 单会话速度采样：从 calls 表按文件名反查会话，再取这些会话的合格调用。
function loadSpeedSamples(shared, wantFile, log) {
  const store = shared?.usageStore;
  if (!store || typeof store.open !== "function") return [];
  const cacheKey = String(wantFile || "");
  const cache = shared?._speedSampleCache;
  if (cache && cacheKey) {
    const hit = cache.get(cacheKey);
    if (hit && Date.now() - hit.at < 30000) return hit.samples;
  }
  const samples = [];
  try {
    const db = typeof store.reader === "function" ? store.reader() : store.open();
    const keys = db.prepare("SELECT key FROM session_files WHERE file_name = ?").all(wantFile).map((r) => r.key);
    for (const key of keys) {
      let rows;
      if (typeof store.listSessionCalls === "function") {
        try { rows = store.listSessionCalls(key) || []; } catch { rows = []; }
        rows = rows.filter((r) => Number(r.failed) === 0 && Number(r.has_usage) === 1 && r.duration_ms != null);
      } else {
        if (typeof store.ensureSessionCallsLoaded === "function") {
          try { store.ensureSessionCallsLoaded(key); } catch {}
        }
        rows = db.prepare(
          "SELECT entry_id, at, duration_ms, output, reasoning, model, provider FROM calls " +
          "WHERE session_key = ? AND failed = 0 AND has_usage = 1 AND duration_ms IS NOT NULL ORDER BY at ASC"
        ).all(key);
      }
      for (const r of rows) {
        const durMs = Number(r.duration_ms) || 0;
        const out = Number(r.output) || 0;
        const reasoning = Number(r.reasoning) || 0;
        samples.push({
          id: r.entry_id || undefined,
          ts: Date.parse(r.at),
          durMs, out, reasoning,
          model: r.model || "unknown",
          provider: r.provider || "",
          tps: durMs > 0 ? Math.round(out / (durMs / 1000)) : 0,
          textTps: durMs > 0 ? Math.round((out - reasoning) / (durMs / 1000)) : 0,
        });
      }
    }
  } catch (e) {
    log?.warn?.("[token-tracker] 速度采样查询失败：", e?.message || e);
  }
  if (cache && cacheKey) {
    cache.delete(cacheKey);
    cache.set(cacheKey, { at: Date.now(), samples });
    while (cache.size > 16) cache.delete(cache.keys().next().value);
  }
  return samples;
}

// ─── 落盘调度：旧缓存的派生数据落盘层不再被引擎使用 ───
// 模块本身（createPersistScheduler）仍保留导出，由 test/persist-scheduler.test.js 覆盖。
const PERSIST_FLUSH_MS = 5 * 60 * 1000;

export function createPersistScheduler({ cachePath, log, getData, store = null, flushMs = PERSIST_FLUSH_MS, initial = null }) {
  const stats = {
    writes: 0, bytes: 0, lastAt: null, lastReason: null,
    lastMs: 0, lastBytes: 0, day: null, dayBytes: 0, dayWrites: 0,
    lastRows: 0, lastScope: null, lastDetail: null,
  };
  // 上一次运行写进缓存里的计数：续上它，避免“今日累计”被一次重载清零。
  if (initial && typeof initial === "object") {
    for (const key of Object.keys(stats)) {
      if (initial[key] !== undefined && initial[key] !== null) stats[key] = initial[key];
    }
  }
  let dirty = false;
  let timer = null;
  let flushing = false;
  let stopped = false;
  const forced = new Set(); // 调用方明确知道变了、但 mtime/size 看不出来的键
  let allDirty = false;      // 整库重写（首次导入、全量重扫）

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };

  function arm(reason) {
    if (stopped || timer) return;
    timer = setTimeout(() => flush(reason), flushMs);
    timer.unref?.();
  }

  function flush(reason) {
    if (flushing) return false;
    const data = getData?.();
    if (!data || typeof data !== "object") return false;
    if (!dirty) return false; // 没变化就不写盘：空转零写入
    flushing = true;
    const started = Date.now();
    try {
      const _now = new Date();
      const day = _now.getFullYear() + "-" + String(_now.getMonth() + 1).padStart(2, "0") + "-" + String(_now.getDate()).padStart(2, "0");
      if (stats.day !== day) { stats.day = day; stats.dayBytes = 0; stats.dayWrites = 0; }
      const snapshot = () => ({
        writes: stats.writes, bytes: stats.bytes, lastAt: stats.lastAt,
        lastReason: stats.lastReason, lastMs: stats.lastMs,
        lastBytes: stats.lastBytes, day: stats.day, dayBytes: stats.dayBytes,
        dayWrites: stats.dayWrites,
        lastRows: stats.lastRows, lastScope: stats.lastScope, lastDetail: stats.lastDetail,
      });
      let saved;
      if (store) {
        // 按行存：只写这一轮真的变过的会话，外加调用方补报的键。
        saved = store.save(data, [...forced], allDirty);
      } else {
        // JSON 退路：计数和正文在同一份文件里，只能先写后更新，计数会慢一拍
        //（界面上显示的计数读的是内存态，不受这一拍影响）。
        data.persist = snapshot();
        const text = JSON.stringify(data); // 紧凑：两个空格缩进会白吃约 22% 的体积
        const dir = path.dirname(cachePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = cachePath + ".tmp";
        fs.writeFileSync(tmp, text, { mode: 0o600 });
        fs.renameSync(tmp, cachePath); // 原子替换：崩了也不会留半截文件
        saved = { rows: 0, bytes: Buffer.byteLength(text) };
      }
      const bytes = saved.bytes;
      stats.writes += 1;
      stats.bytes += bytes;
      stats.lastAt = new Date(started).toISOString();
      stats.lastReason = reason;
      stats.lastMs = Date.now() - started;
      stats.lastBytes = bytes;
      stats.dayBytes += bytes;
      stats.dayWrites += 1;
      stats.lastRows = saved.rows || 0;
      stats.lastScope = saved.scope || "JSON";
      stats.lastDetail = saved.why
        ? saved.why.stale + " 行内容变过 · " + saved.why.forced + " 行补报 · " + saved.why.gone + " 行移除"
        : null;
      data.persist = snapshot();
      // meta 里写的是“这次写完之后”的真实计数，所以重启读回来不会慢一拍。
      if (store) store.saveMeta(data);
      forced.clear();
      allDirty = false;
      dirty = false;
      log.info("[token-tracker] cache flushed (" + reason + "): " + (store ? saved.rows + " 行 [" + stats.lastScope + "] / " : "") + (bytes / 1024).toFixed(0) + " KiB in " + stats.lastMs + " ms, writes=" + stats.writes + ", today=" + stats.dayWrites + " 次 / " + (stats.dayBytes / 1048576).toFixed(2) + " MiB");
      return true;
    } catch (e) {
      // 写失败不清 dirty，等下一次触发重试；但必须留痕，不能默默吞掉。
      log.warn("[token-tracker] cache flush failed:", e.code || "", e.message);
      return false;
    } finally {
      flushing = false;
      clearTimer();
      // 写失败时 dirty 还在，重新起一个重试窗口；成功后 dirty 已清，不会重排。
      if (dirty) arm("重试");
    }
  }

  return {
    stats,
    markDirty(keys) {
      dirty = true;
      if (keys) for (const key of keys) forced.add(key);
      arm("定时");
    },
    markAllDirty() { dirty = true; allDirty = true; arm("定时"); },
    flushNow(reason) { clearTimer(); return flush(reason); },
    stop() { stopped = true; clearTimer(); const ok = flush("退出"); return ok; },
  };
}