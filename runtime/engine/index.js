import { resolveHanaHome, readTextFile } from "./services/platform.js";
import fs from "node:fs";
import path from "node:path";
import { collectBalances } from "./services/balance.js";
import { createSettingsService } from "./services/settings.js";
import { loadSqliteDriver, createSqliteCacheStore } from "./services/cache-store.js";
import { createSqliteTurnsStore } from "./services/turns-store.js";
// 调用流量（上传 / 下载字节）按会话原文的字节推断，口径见 services/traffic.js 顶部。
import { computeSessionTraffic } from "./services/traffic.js";
// 会话分叉会把父会话历史整行复制进新文件，同一个 entry 只能统计一次（见该文件顶部说明）。
import { createEntryOwnerStore } from "./services/entry-owner.js";
// 「Hana 里配了哪些模型」只能由引擎读（App 进程被限制在自己的 dataDir 内）。
import { readShownModels } from "./services/shown-models.js";
import { buildDetailsCSV } from "./services/details-csv.js";
import { openDsUsageStore } from "./services/ds-usage-store.js";
import { createDsUsageService } from "./services/ds-usage-service.js";
import { diagnosePartitions } from "./services/ds-token-source.js";
import { createJsonJournalStore } from "./services/json-journal-store.js";
import { loadLedger } from "./services/ledger-source.js";
import { openArchiveStore } from "./services/archive-store.js";
import { openScanLogStore, summarizeTouched, SLOW_SCAN_MS, SCAN_LOG_RETAIN_DAYS } from "./services/scan-log-store.js";
import { writeFileAtomic, renameToBackup } from "./services/jsonl-log.js";
import { hitRatePercentText } from "./services/hit-rate.js";
import { cachedFxRate } from "./services/fx-rate.js";
import { presentFiles, sweepVanished } from "./services/scan-sweep.js";

const HOME = resolveHanaHome();
const AGENTS = path.join(HOME, "agents");
const CACHE = "token-cache.json";
const CACHE_VERSION = 28; // 28：流量口径修正（上下文按请求体 JSON 序列化数字节、每调用加不落盘的系统提示基线、下载加 SSE 流式外壳、失败尝试也计入流量）；27：扫描时按 traffic.js 算每次调用的上传 / 下载字节与生成媒体字节，写进轮次（conversations[].upText/upImage/downText/downMedia）与 dailyBreakdown，turns 表补四列 up_text/up_image/down_text/down_media；26：扫描时按 entry id 跨文件去重（会话分叉会把历史复制进新文件，以前同一批消息被算十几遍）。本次全量重建顺带填满 entry_owner 表；25：轮次明细另立 turns 表（SQLite 行存储）；24：轮次记录补缓存拆分（cacheRead/cacheWrite/reasoning）；23：轮次明细不再裁剪（22 那次全量重建赶在裁剪移除之前，旧行还带着 5 天窗口）
const ARCHIVE = "usage-archive.json";
const ARCHIVE_VERSION = 1;

function tokVal(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'object') return v.totalTokens || 0;
  return 0;
}

export default class TokenTrackerPlugin {
  async onload() {
    const { dataDir, config, log, bus } = this.ctx;
    const cachePath = path.join(dataDir, CACHE);
    const archivePath = path.join(dataDir, ARCHIVE);
    const archive = loadArchive(archivePath, log) || { version: ARCHIVE_VERSION, updatedAt: null, entries: {} };
    const settings = createSettingsService({ dataDir, config, log });
    // ── DeepSeek 官网用量（platform.deepseek.com 官方账单）──
    // token 由 ds-token-source 去内置浏览器的磁盘存储里找，只留在内存、不落盘；
    // 拉回来的按天用量与消费按行落进 SQLite，避免整文件反复擦写（这个 App 的老毛病）。
    const dsStore = openDsUsageStore({ file: path.join(dataDir, "ds-usage.sqlite"), log });
    const dsUsage = createDsUsageService({ store: dsStore, log });
    this.register(() => { try { dsStore?.close?.(); } catch {} });
    let interval = settings.read().scanInterval * 1000;
    const shared = { data: null, ready: false, cachePath, dataDir, archivePath, archive, realtimeSnapshot };
    this.ctx._tokenCache = shared;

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
    // scan(force=false): 增量（靠 mtime），供定时器用
    // fullScan():        全量，供首次加载和刷新按钮用
    // scanSession({agentId, sessionId}): 只扫事件涉及的那一个会话文件
    // 扫描完成时 emit 到 bus（P1：v2 App / 其他插件可订阅 token-tracker.updated）
    //
    // 所有扫描请求串行排队，不并发。
    // 以前是「扫描中再来就合并成一次」：全量扫描顺手把什么都捞了所以看不出问题，
    // 换成单会话扫描之后，合并就等于把后来的那个会话丢掉。
    // 现在改成：扫描中收到的请求记进待扫集合，当前这轮结束后逐个补扫；
    // 补扫期间新来的继续进集合，直到清空。同一个会话在集合里只留一份。
    const pending = { sessions: new Map(), full: null };
    let scanning = null;

    async function drainScans() {
      while (pending.full || pending.sessions.size) {
        if (pending.full) {
          const force = pending.full.force;
          pending.full = null;
          // 全量/增量扫描整目录读过一遍，排着的单会话请求一并满足，不必再跑
          pending.sessions.clear();
          // 记账只在外面包一层：scanAll 内部逻辑一个字没动。
          // 采集开销 = cpuUsage + Date.now 各两次，另有 touched 的一趟遍历（见 recordScan）。
          const cpu0 = process.cpuUsage();
          const t0 = Date.now();
          shared._lastScanTouched = null;
          await scanAll(shared, log, force);
          recordScan(force ? "full" : "incr", t0, cpu0);
          shared.emitUpdated?.();
          continue;
        }
        const [key, query] = pending.sessions.entries().next().value;
        pending.sessions.delete(key);
        // 认不出目标（反查不到 / 命中不唯一 / 文件已不在）：退回增量全扫，宁可慢不能漏
        const cpu0 = process.cpuUsage();
        const t0 = Date.now();
        shared._lastScanTouched = null;
        const ok = scanOneSession(shared, log, query);
        // 只有真的扫了那一个会话才记 session：退回全扫的那次会在下一圈记成 incr，记两行只会把
        // 「单会话路径怎么老是不命中」这个信号埋进噪声里。
        if (ok) recordScan("session", t0, cpu0);
        if (!ok) { pending.full = { force: false }; continue; }
        shared.emitUpdated?.();
      }
    }

    /**
     * 把这一轮扫描的耗时/CPU/文件数写进 scan_log（详见 services/scan-log-store.js）。
     *
     * touched 的来源：scanAll / scanOneSession 把本轮动过的键挂在 shared 上（见那两处的注释），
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
    function recordScan(kind, t0, cpu0) {
      const store = shared.scanLogStore;
      const touched = shared._lastScanTouched;
      shared._lastScanTouched = null;
      if (!store || !touched) return;
      const { files, bytes, changed } = summarizeTouched(shared.data?.sessions, touched);
      const d = process.cpuUsage(cpu0);
      try {
        store.record({
          at: t0, kind, ms: Date.now() - t0,
          cpuUser: d.user, cpuSys: d.system,
          files, bytes, changed,
        }, { logAll: shared.scanLogAll === true });
      } catch (e) {
        // 记账失败绝不能影响扫描结果
        log.warn("[token-tracker] scan_log 记录失败：", e?.message || e);
      }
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
        if (pending.full || pending.sessions.size) return enqueueScans();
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
      // 没有 sessionId 就没法定位，直接走增量全扫
      if (!query?.sessionId) return shared.scan(false);
      pending.sessions.set(`${query.agentId || ""}::${query.sessionId}`, query);
      return enqueueScans();
    };

    // 缓存有效时走增量扫描，仅首次/版本升级时全量（后台执行，不阻塞启动）
    // 介质优先按行存进 SQLite（一次只写变化的行）；拿不到驱动就用追加式 JSON 日志，
    // 主文件仍是 token-cache.json，同样只追加变化会话，不再每次整库重写。
    const DatabaseSync = loadSqliteDriver();
    const sqliteFile = path.join(path.dirname(cachePath), "cache.sqlite");
    let store = null;
    let turnsStore = null;
    let usingSqlite = false;
    if (DatabaseSync) {
      try {
        store = createSqliteCacheStore({ DatabaseSync, file: sqliteFile, log });
        usingSqlite = true;
      } catch (e) {
        log.warn("[token-tracker] sqlite 缓存不可用，退回 JSON 追加日志：", e.message);
        store = null;
      }
    }
    if (!store) store = createJsonJournalStore({ file: cachePath, log });
    // 轮次明细另立一张表（同一个库文件、独立连接），职责自成一个模块，不塞进 cache-store。
    if (usingSqlite) {
      try {
        turnsStore = createSqliteTurnsStore({ DatabaseSync, file: sqliteFile, log });
      } catch (e) {
        log.warn("[token-tracker] turns 表不可用：", e.message);
        turnsStore = null;
      }
    }
    shared.turnsStore = turnsStore;
    this.register(() => { try { turnsStore?.close?.(); } catch {} });

    // 会话分叉去重：同一个 entry id 只让第一个遇到的文件认领（同一库文件、独立连接）。
    let entryOwner = null;
    if (usingSqlite) {
      try {
        entryOwner = createEntryOwnerStore({ DatabaseSync, file: sqliteFile, log });
      } catch (e) {
        // 去重层不可用时退回原来的按文件统计：数字会虚高，但其他功能不能一起倒。
        log.warn("[token-tracker] entry_owner 不可用，本次按文件统计：", e.message);
        entryOwner = null;
      }
    }
    shared.entryOwner = entryOwner;
    this.register(() => { try { entryOwner?.close?.(); } catch {} });

    // 扫描诊断账本：往同一个 cache.sqlite 里加一张 scan_log 表（独立连接，不动已有表）。
    // 打开失败就彻底关掉——记不上只是少了可观测性，不能因此挡扫描。
    // 卸载时必须先 flush：缓冲区里可能还攼着几十条慢扫描，一个攒批窗口就这么丢掉不划算。
    const scanLogStore = usingSqlite
      ? openScanLogStore({ file: sqliteFile, log, DatabaseSync })
      : null;
    shared.scanLogStore = scanLogStore;
    // 扫描路径上只读一个内存布尔：settings.read() 每次要 stat + parse 两份 JSON，
    // 放进每一轮扫描里只为取一个开关不合算。onload 播一次，settings.write 后刷新。
    shared.scanLogAll = settings.read().scanLogAll === true;
    this.register(() => { try { scanLogStore?.close(); } catch {} });
    let old = store.load();
    if (!old && usingSqlite) {
      old = loadCache(cachePath, log);
      if (old) {
        // 首次把旧 JSON 快照搬进 SQLite：先写一份自洽的整份快照（含从追加日志/meta 合并回来的
        // 最新态）再改名留底，随后清理 .journal / .meta 边车，避免日后降级复活 stale 数据。
        // 备份命名走 renameToBackup：已存在 token-cache.json.imported 时绝不删除，改用带时间戳的新名。
        try {
          writeFileAtomic(cachePath, JSON.stringify(old));
          const dest = renameToBackup(cachePath, ".imported");
          fs.rmSync(cachePath + ".journal", { force: true });
          fs.rmSync(cachePath + ".meta", { force: true });
          log.info("[token-tracker] 旧 JSON 快照已改名留底：" + path.basename(dest));
        } catch (e) {
          log.warn("[token-tracker] 旧 JSON 快照改名失败：", e.message);
        }
      }
    }

    // 把缓存放进 shared.data，作为下一轮扫描的增量基准。
    // 少了这一步，第一轮扫描又是从空白开始（文件全量重解析 + 账本重建 + 裁剪重跑）。
    if (old && old.sessions && Object.keys(old.sessions).length) shared.data = old;

    // 迁移回填：turns 表还空着、而缓存里已经有 conversations，就一次性把历史铺进去。
    // 版本从 24 提到 25 会触发全量重建直接把表填满；这里兜的是「表被删过 / 换过介质」那种情况。
    // 分批提交 + 批间让出事件循环，别把启动按死。
    if (turnsStore && old && old.sessions && Object.keys(old.sessions).length) {
      try {
        if (turnsStore.count() === 0) {
          const filled = await turnsStore.backfill(old);
          if (filled > 0) log.info("[token-tracker] turns 表回填 " + filled + " 行");
        }
      } catch (e) {
        log.warn("[token-tracker] turns 表回填失败：", e.code || "", e.message);
      }
    }

    // 落盘调度：变化只标脏（见 createPersistScheduler），退出时再刷一次。
    // 计数从上一份缓存里续上，“今日累计”跟重启前的接得起。
    // 即使会话为空（load 返回 null），meta 仍可通过 readMeta() 读回，不让计数被静默清零。
    const initialPersist = (old && old.persist)
      || (typeof store.readMeta === "function" ? store.readMeta()?.persist : null)
      || null;
    const persist = createPersistScheduler({ cachePath, log, getData: () => shared.data, store, initial: initialPersist });
    shared.persist = persist;
    this.register(() => { try { persist.stop(); } catch (e) { log.warn("[token-tracker] final flush failed:", e.message); } });

    if (old && old.version === CACHE_VERSION) {
      shared.scan(false);
    } else {
      shared.fullScan();
    }
    // 首次播种：归档为空时，下次扫描会把账本当前全量并入历史
    if (!archive.updatedAt) log.info("[token-tracker] archive empty, will seed from usage-ledger on next scan");
    let timer = setInterval(() => shared.scan(false).catch(e => log.warn(e.message)), interval);
    timer.unref?.();
    this.register(() => clearInterval(timer));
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
        // 落盘统计（第 0 步的可观测性）：写入次数、累计字节、上次原因与耗时、今日累计
        persist: shared.persist?.stats || cacheData?.persist || null,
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
      const samples = [];
      if (wantFile && cacheData?.sessions) {
        for (const session of Object.values(cacheData.sessions)) {
          if (!session || session.type === "ledger") continue;
          if (session.fileName !== wantFile) continue;
          // 采样只存会话级一份（轮次级那份是同一批数据的副本，已随缓存瘦身去掉）。
          for (const s of decodeSpeedSamples(session)) samples.push(s);
        }
      }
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
      if (turnsStore && typeof turnsStore.open === "function") {
        try {
          const rows = turnsStore.open().prepare(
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
      clearInterval(timer);
      interval = result.scanInterval * 1000;
      timer = setInterval(() => shared.scan(false).catch(e => log.warn(e.message)), interval);
      timer.unref?.();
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


async function scanAll(shared, log, force) {
  // 旧缓存：优先用上一轮的扫描结果（它来自 SQLite 缓存，启动时已由 store.load() 播下）。
  // 以前这里只读 token-cache.json —— 那份文件在迁移到 SQLite 之后已经不存在，于是每一轮都
  // 从空白开始：文件全量重解析、账本每轮重建，一次落盘要写上千行。
  const old = (shared.data && shared.data.sessions && Object.keys(shared.data.sessions).length)
    ? shared.data
    : loadCache(shared.cachePath, log);
  const cache = old || { version: CACHE_VERSION, lastScan: null, sessions: {}, agentNames: {} };
  // 会话分叉去重层。拿不到 node:sqlite 时为 null，退回原来的按文件统计。
  const entryOwner = shared.entryOwner || null;
  // 四类情况要全量重扫：外部强制 / 缓存版本变了 / 上轮全量重建没跑完 / 有会话文件消失过。
  // 最后一类是因为消失的文件认领过的 entry id 还留在表里，别的文件里的同一批行会被永久跳过。
  const stale = !!entryOwner && (entryOwner.isRebuilding() || cache._dedupeStale === true);
  // 版本不匹配 或 外部强制 → 全量重扫（忽略旧 mtime）
  const full = force || cache.version !== CACHE_VERSION || stale;
  cache.version = CACHE_VERSION;
  if (full) cache._dedupeStale = false;
  let changed = false;
  // 全量重建换一张空集合，扫完一次性替换库里的表；增量则先把上轮的归属读回内存。
  if (entryOwner) {
    if (full) entryOwner.beginRebuild();
    else entryOwner.ensureLoaded();
  }

  // 优先使用 agent:list API 返回的 agent 名称
  if (shared.agentNames) {
    cache.agentNames = { ...shared.agentNames, ...cache.agentNames };
  }

  let dirs = [];
  try { dirs = fs.readdirSync(AGENTS).filter(n => fs.statSync(path.join(AGENTS, n)).isDirectory()); }
  catch (error) { if (error.code !== "ENOENT") throw error; }

  // Collect display names from identity.md (template-safe, fallback only)
  for (const id of dirs) {
    if (!cache.agentNames[id]) {
      try {
        const c = readTextFile(path.join(AGENTS, id, "identity.md"));
        const m = c.match(/^#\s+(.+)/m);
        if (m) {
          const name = m[1].trim();
          if (!name.includes("{{")) {
            cache.agentNames[id] = name;
          } else {
            cache.agentNames[id] = id;
          }
        } else {
          cache.agentNames[id] = id;
        }
      } catch { cache.agentNames[id] = id; }
    }
  }
  // 扫描是同步 IO 密集的（readdirSync/statSync/readTextFile）。整段跑下来会占住事件循环，
  // 界面打开时的第一批请求只能排队。每个 agent 之间让出一拍，请求就能插进来。
  // 这次扫描真的重建过 / 移除掉的会话键（turns 表按它增量同步，与内存保持一致）。
  const touched = new Set();
  _scanDirs = [];
  const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
  for (const agent of dirs) {
    await yieldToLoop();
    changed = scanDir(path.join(AGENTS, agent, "sessions"), agent, "desktop", null, cache, full ? null : old, touched, log, entryOwner) || changed;
    const arch = path.join(AGENTS, agent, "sessions", "archived");
    if (fs.existsSync(arch)) changed = scanDir(arch, agent, "desktop", null, cache, full ? null : old, touched, log, entryOwner) || changed;
    const phone = path.join(AGENTS, agent, "phone", "sessions");
    if (fs.existsSync(phone)) {
      for (const sub of fs.readdirSync(phone)) {
        const sp = path.join(phone, sub);
        if (!fs.statSync(sp).isDirectory()) continue;
        changed = scanDir(sp, agent, "channel", sub.replace(/-[^-]+$/, ""), cache, full ? null : old, touched, log, entryOwner) || changed;
      }
    }
    // bridge 私聊会话
    const bridge = path.join(AGENTS, agent, "sessions", "bridge");
    if (fs.existsSync(bridge)) {
      for (const sub of fs.readdirSync(bridge)) {
        if (sub === "bridge-sessions.json") continue;
        const sp = path.join(bridge, sub);
        if (!fs.statSync(sp).isDirectory()) continue;
        changed = scanDir(sp, agent, "bridge", sub, cache, full ? null : old, touched, log, entryOwner) || changed;
      }
    }
    // 后台活动
    const activity = path.join(AGENTS, agent, "activity");
    if (fs.existsSync(activity)) {
      changed = scanDir(activity, agent, "background", null, cache, full ? null : old, touched, log, entryOwner) || changed;
    }
    // 子代理会话
    const subagent = path.join(AGENTS, agent, "subagent-sessions");
    if (fs.existsSync(subagent)) {
      changed = scanDir(subagent, agent, "sub", null, cache, full ? null : old, touched, log, entryOwner) || changed;
      for (const sub of fs.readdirSync(subagent)) {
        if (sub === "session-meta.json") continue;
        const sp = path.join(subagent, sub);
        if (!fs.statSync(sp).isDirectory()) continue;
        changed = scanDir(sp, agent, "sub", sub, cache, full ? null : old, touched, log, entryOwner) || changed;
      }
    }
    // workflow 任务会话（此前漏扫，导致 workflow 调用不计入统计）
    const wf = path.join(AGENTS, agent, "workflow-sessions");
    if (fs.existsSync(wf)) {
      changed = scanDir(wf, agent, "background", null, cache, full ? null : old, touched, log, entryOwner) || changed;
    }
  }
  // 文件已经不在了的会话：把缓存行一起摘掉（每个目录自己扫完时只记下“看到了什么”，
  // 汇总在这里做一次，不然 8 个目录 × 几万条会话 = 每轮多扫 8 遍）。
  changed = sweepVanishedSessions(cache, touched) || changed;
  // usage-ledger 中无 sessionPath 的条目（memory + utility 子系统）
  const _ledgerChanged = scanLedger(cache, log, full, shared, touched);
  changed = _ledgerChanged || changed;

  // 轮次明细不裁剪：早先只留 5 天，是因为一条轮次记录里约 83% 是嵌套的测速采样（合起来每轮约 1.7 KB）。
  // 那份包袱已经搬到会话级，现在一轮只剩约 200 字节，全历史约 3 MB，值得留下来。
  // 留着它，「单轮请求大小分布」与消费明细才看得见完整的过去；裁掉只会让历史凭空消失。

  if (changed) {
    cache.lastScan = new Date().toISOString();
    const dailyGlobal = buildDailyGlobal(cache);
    cache.prediction = computePrediction(cache, dailyGlobal);
    cache._speedStats = buildSpeedStats(cache);
    // 标脏而不是立刻写：攒批由调度器决定（没有调度器时才直接落盘）
    // 全量重扫要整库重写：记录是重新解析出来的，但文件的 mtime/size 可能一个没变，
    // 按行比较会认为「这一行没变」而跳过，新格式就永远写不进旧行（历史上格式改了
    // 却滞留在旧行、以及刚去掉的 5 天裁剪，都是这么留下的）。markAllDirty 正是为这种场合备的。
    if (shared.persist) {
      // 账本没有文件属性可比，靠上面写进 size 的内容指纹，落盘层自己判断哪几天真的变了。
      if (full) shared.persist.markAllDirty();
      else shared.persist.markDirty();
    }
    else saveCache(shared.cachePath, cache, log);
  }
  shared.data = cache;
  shared.ready = true;
  // 本轮动过的键挂到 shared 上给 drainScans 记账用（读完就清）。
  // 不改成返回值：那要动三处调用点，而 scanAll 的返回值在历史上一直没人看。
  shared._lastScanTouched = touched;

  // ── turns 表在扫描时同步，不等落盘攒批 ──
  // turns 是明细的查询源，必须跟 shared.data 同一时刻。表如果只在落盘时写，就永远比内存旧一个
  // 攒批窗口（5 分钟）——那段时间里「SQL 路 vs 回落路」会对不上（真数据上 sumTokens 差过 586 万）。
  // full 整表重建，否则只动这次真的重建过 / 被移除的会话。失败只留痕，不能影响扫描结果。
  if (shared.turnsStore) {
    try {
      shared.turnsStore.apply(cache, { all: full, keys: [...touched] });
    } catch (e) {
      log.warn("[token-tracker] turns 表同步失败：", e.code || "", e.message);
    }
  }
  // 去重集合跟着扫描结果一起落地：全量时整表替换，增量时只追加这一轮新认领的 id。
  if (entryOwner) {
    try {
      const n = full ? entryOwner.commitRebuild() : entryOwner.flushDelta();
      if (full && n > 0) log.info("[token-tracker] entry_owner 重建 " + n + " 条");
    } catch (e) {
      log.warn("[token-tracker] entry_owner 落库失败：", e.code || "", e.message);
    }
  }
  // 全量重扫之后立刻落一次盘：会话 blob 仍然攒批（5 分钟），但全量重建后这一份是全新的，
  // 拖到下一次攒批窗口万一进程被硬杀就白扫了；成本仅一次。turns 表不靠它（见上）。
  if (changed && full && shared.persist) shared.persist.flushNow("全量重建");

  // 汇总扫描期跳过的 JSONL 行，如果有污染的会话文件告警
  let _totalSkipped = 0;
  for (const _k of Object.keys(cache.sessions)) {
    _totalSkipped += (cache.sessions[_k].skippedLines || 0);
  }
  if (_totalSkipped > 0) {
    log.warn("[token-tracker] scan: skipped " + _totalSkipped + " invalid JSONL line(s) — some sessions may have corrupted lines, check the .jsonl files");
  }
}

// 本轮扫描看到了哪些目录、哪些文件。只在 scanAll 期间有效，由 scanAll 重置与消费。
let _scanDirs = [];

// 本地时区取日（与 turns-store 的 localDay 同一个写法）；时间戳缺失或非法给空串，归桶方式由调用方决定。
function localDayOf(ts) {
  const d = ts ? new Date(ts) : null;
  if (!d || isNaN(d.getTime())) return "";
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

/**
 * 处理单个会话文件：stat → 比 mtime → 整份解析 → 写进 cache.sessions。
 * 目录扫描（scanDir）与单会话扫描共用这一份，解析逻辑只有这里一处。
 *
 * @param {string} fp 会话文件绝对路径
 * @param {string} fn 文件名（缓存键的末段，也是标题来源）
 * @param {string} key 缓存键 agent::type::channel::fileName
 * @param {object|null} prev 缓存里这一行上次的结果（mtime 相同就跳过）
 * @param {Set<string>|null} touched 本轮动过的键（turns 表按它增量同步）
 * @param {Function|null} log
 * @param {{claim: Function}|null} dedupe 会话分叉去重：同一个 entry id 只让一个文件认领
 * @returns {boolean} 这一行有没有变化（含「读失败所以把旧行摘掉」）
 */
function scanSessionFile(fp, fn, key, agent, type, channel, cache, prev, touched = null, log = null, dedupe = null) {
  let stat;
  try { stat = fs.statSync(fp); } catch { return false; }

  // 文件未变化则跳过
  if (prev && prev.mtime === stat.mtimeMs) return false;

  // 重新解析之前，先退回这个文件上次认领的 entry。
  // 不退的话，它自己的历史行会被当成「已被别的文件算过」而整行跳过，
  // 文件越长重扫后算得越少（父会话追加一轮，总量反而从 600 变 700）。
  dedupe?.releaseOwner?.(key);

  let conv = null;
  // 生成媒体回执落在第一条 user 消息之前（还没有当前轮）：先攒着，等下一轮 conv 建出来再补进去；
  // 文件结束还没有 conv 就丢弃 —— 不为一条回执造一个轮次，也不落天桶。
  const pendingMedia = []; // [{ bytes, day }]：首条 user 之前收到的媒体回执（day 为回执自己的日期，没时间则为空）
  const data = { agent, type, channelName: channel||null,  filePath: fp, mtime: stat.mtimeMs, size: stat.size, fileName: fn, firstTime: null, lastTime: null, msgCount: 0, assistantCount: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0, models: {}, providers: {}, conversations: [], mediaGen: {} };

  // 当日桶：调用与生成媒体都往同一个桶里攒流量字节。
  const dayBucket = (day) => {
    if (!data.dailyBreakdown) data.dailyBreakdown = {};
    if (!data.dailyBreakdown[day]) data.dailyBreakdown[day] = { totalTokens:0, desktop:0, channel:0, bridge:0, background:0, sub:0, ledger:0, input:0, output:0, cacheRead:0, cacheWrite:0, assistantCount:0, models:{}, upText:0, upImage:0, downText:0, downMedia:0 };
    return data.dailyBreakdown[day];
  };

  try {
    var currentProvider = null;
    var _lastModel = null;
    var _skipped = 0;
    var _prevEvTs = NaN; // 上一条消息事件时间，用于计算本次 LLM 调用耗时
    // 先把本文件全部可解析的 entry 收成一个数组再逐条走原有逻辑：流量要沿 parentId 回溯上下文、
    // 还要做文件级合计（system 一次、compaction 尾部），流式逐行看做不到。
    // 只留这一个文件的数组，函数返回即释放，不跨文件常驻内存。
    const entries = [];
    for (const line of readTextFile(fp).split("\n")) {
      if (!line) continue;
      try { entries.push(JSON.parse(line)); } catch { _skipped++; }
    }
    if (_skipped > 0) data._skipReported = true; // 调用方拿不到 scanDir，这里最早结束在 scanAll（data 走 changed 路径拿到）
    const traffic = computeSessionTraffic(entries);

    for (const p of entries) {
      if (p.type === "model_change" && p.provider) {
        currentProvider = p.provider;
        _lastModel = null;
        continue;
      }
      if (p.type === "custom" && p.customType === "hana-deferred-result" && p.data) {
        // 分叉文件会把回执行整行复制：与 message 行同一套 claim，同一份媒体只记一次。
        if (dedupe && typeof p.id === "string" && p.id && !dedupe.claim(p.id, key)) continue;
        var _hd = p.data;
        if (_hd.taskId && _hd.status === "success") {
          var _mk = _hd.type === "video-generation" ? "video" : "image";
          for (var _tk in data.mediaGen) {
            var _mg = data.mediaGen[_tk];
            if (_mg._taskIds && _mg._taskIds[_hd.taskId]) {
              _mg.successCount = (_mg.successCount || 0) + 1;
              break;
            }
          }
        }
        // 生成媒体的下载字节（traffic.media 已按回执列出的文件大小合计过；读不到文件为 0、不出现）。
        var _mediaBytes = traffic.media.get(p.id) || 0;
        if (_mediaBytes > 0) {
          // 按回执自己的时间落天；回执没时间就跟当前轮的时间。
          var _mediaDay = localDayOf(p.timestamp || _hd.timestamp);
          if (conv) {
            conv.downMedia += _mediaBytes;
            dayBucket(_mediaDay || localDayOf(conv.time) || "unknown").downMedia += _mediaBytes;
          } else {
            pendingMedia.push({ bytes: _mediaBytes, day: _mediaDay });
          }
        }
        continue;
      }
      if (p.type !== "message" || !p.message) continue;
      const m = p.message;
      // ── 会话分叉去重 ──
      // Hana 的 fork 会把父会话的历史整行复制进新的 .jsonl（实测相邻两个 fork 文件
      // 4727 行里 4708 行完全相同）。按文件累加就会把同一批消息算十几遍。
      // 每个 entry 行都带着全局唯一的 id，复制过去原样保留，所以用它做归属判定：
      // 已经归过别的文件的行整行跳过，msgCount / firstTime 也不重复计。
      if (dedupe && typeof p.id === "string" && p.id && !dedupe.claim(p.id, key)) continue;
      const ts = p.timestamp || m.timestamp || "";
      if (!data.firstTime) data.firstTime = ts;
      data.lastTime = ts;
      var _evTs = ts ? new Date(ts).getTime() : NaN;
      data.msgCount++;
      // 对话拆分
      if (m.role === "user") {
        if (conv) data.conversations.push(conv);
        // 不存对话正文与工具参数：用量统计只需要下面这几个数字（正文本来就在会话文件里，
        // 且界面上没有任何地方读它）。
        conv = { time: ts, model: null, provider: null, totalTokens: 0, msgCount: 0, inTokens: 0, outTokens: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, upText: 0, upImage: 0, downText: 0, downMedia: 0 };
        // 首条 user 之前攒下的媒体回执（如果有）算进新开这一轮，也落进它们自己的天桶。
        if (pendingMedia.length) {
          const convDay = localDayOf(conv.time) || "unknown";
          for (const pm of pendingMedia) {
            conv.downMedia += pm.bytes;
            dayBucket(pm.day || convDay).downMedia += pm.bytes;
          }
          pendingMedia.length = 0;
        }
      }
      if (m.role === "assistant" && conv) {
        const _f = m.stopReason === "error" || m.isError === true || !!m.errorMessage;
        if (!_f) {
          conv.msgCount++;
          if (!conv.model) { conv.model = m.model; conv.provider = m.provider; }
          if (m.usage) {
            var _tot = m.usage.totalTokens || ((m.usage.input||0)+(m.usage.output||0));
            conv.totalTokens += _tot;
            // 输入 = 未命中缓存的输入 + 命中缓存的输入；加上输出正好等于总数（逐条实测成立）
            conv.inTokens += tokVal(m.usage.input) + tokVal(m.usage.cacheRead);
            conv.outTokens += tokVal(m.usage.output);
            // 缓存拆分另存一份：inTokens 把命中与未命中并成了一个数，考古看不出「这一笔为什么贵」。
            // 命中缓存的输入单价低一个量级（本机价格表：$0.0028/M 对 $0.14/M），拆开才有意义。
            conv.cacheRead += tokVal(m.usage.cacheRead);
            conv.cacheWrite += tokVal(m.usage.cacheWrite);
            // 推理 token 通常已含在 output 里，单独记一份用于看思考占比，不改动 output 口径。
            conv.reasoning += tokVal(m.usage.reasoning);
          }
        }
        if (Array.isArray(m.content)) {
          for (var _i=0; _i<m.content.length; _i++) {
            var _it = m.content[_i];
            if (!_it) continue;
            if (_it.type === "toolCall") {
              if (_it.name === "image-gen_generate-image" || _it.name === "image-gen_generate-video") {
                var _mKind = _it.name === "image-gen_generate-video" ? "video" : "image";
                var _mModel = _it.arguments?.model || "";
                var _mProv = _it.arguments?.provider || "";
                if (!_mModel) _mModel = _mKind === "video" ? "default-video" : "default-image";
                if (!_mProv) _mProv = "default";
                var _mKey = _mProv + "/" + _mModel;
                if (!data.mediaGen[_mKey]) data.mediaGen[_mKey] = { provider: _mProv, model: _mModel, kind: _mKind, callCount: 0, successCount: 0, _taskIds: {}, _callIds: {} };
                data.mediaGen[_mKey].callCount++;
                if (_it.id) data.mediaGen[_mKey]._callIds[_it.id] = true;
              }
            }
          }
        }
      }
      if (m.role === "toolResult" && m.toolName && m.toolName.startsWith("image-gen_") && m.details?.mediaGeneration) {
        var _mg2 = m.details.mediaGeneration;
        var _tcid = m.toolCallId;
        if (_mg2.tasks && Array.isArray(_mg2.tasks)) {
          for (var _ti = 0; _ti < _mg2.tasks.length; _ti++) {
            var _tid = _mg2.tasks[_ti]?.taskId;
            if (!_tid) continue;
            for (var _mk2 in data.mediaGen) {
              if (_tcid && data.mediaGen[_mk2]._callIds[_tcid]) {
                data.mediaGen[_mk2]._taskIds[_tid] = true;
              }
            }
          }
        }
      }
      // 失败请求（stopReason=error / isError / errorMessage）不产生有效调用，不计入 token 统计，
      // 但请求体已经发出、响应流已收回：流量字节照计（只进 conv / 天桶的流量字段，不进 turns 的 token 与模型）。
      const _failedCall = m.role === "assistant" && (m.stopReason === "error" || m.isError === true || !!m.errorMessage);
      const _failedMsg = _failedCall && !!m.usage;
      if (m.role === "assistant" && m.usage && !_failedMsg) {
        const msgProvider = m.provider || currentProvider;
        const u = m.usage;
        const inp = tokVal(u.input), out = tokVal(u.output), cr = u.cacheRead||0, cw = u.cacheWrite||0;
        const rsn = tokVal(u.reasoning) || 0;
        const tot = u.totalTokens ?? (inp + out);
        const model = m.model || "unknown";
        data.assistantCount++; data.input += inp; data.output += out; data.cacheRead += cr; data.cacheWrite += cw; data.totalTokens += tot; data.cost += u.cost?.total || 0;
        // ── tok/s：本次调用耗时 = 本消息时间 − 上一条消息时间（含网络与排队，生成速度下限）──
        if (conv && !isNaN(_evTs) && !isNaN(_prevEvTs) && _evTs > _prevEvTs) {
          var _durMs = _evTs - _prevEvTs;
          if (_durMs >= 100 && _durMs < 600000) {
            var _tps = Math.round(out / (_durMs / 1000));
            conv.speedOut = (conv.speedOut || 0) + out;
            conv.speedDur = (conv.speedDur || 0) + _durMs;
            if (_tps > (conv.speedMax || 0)) conv.speedMax = _tps;
            // 采样只留会话级一份：轮次级那份是同一批数据的副本，读取端本来也只当成兑底用。
            pushSpeedSample(data, _evTs, _durMs, out, rsn, msgProvider ? msgProvider + "/" + model : model);
          }
        }
        // 模型变了但没有 model_change 事件 → 不知道供应商，不归属
        if (_lastModel !== null && _lastModel !== model) currentProvider = null;
        _lastModel = model;
        // 按天统计 — 存在会话自身上，不往 cache 里累加
        const day = localDayOf(ts) || "unknown";
        if (day) {
          const db = dayBucket(day);
          db.totalTokens += tot;
          db.input += inp;
          db.output += out;
          db.cacheRead += cr;
          db.cacheWrite += cw;
          db.assistantCount += 1;
          if (type === "desktop") db.desktop += tot;
          else if (type === "bridge") db.bridge += tot;
          else if (type === "background") db.background += tot;
          else if (type === "sub") db.sub += tot;
          else if (type === "ledger") db.ledger += tot;
          else db.channel += tot;
          // 这次调用的上传 / 下载字节（traffic.js：上下文 + system 在 up，本次输出在 down）。
          const ct = p.id != null ? traffic.byCall.get(p.id) : null;
          if (ct) {
            if (conv) { conv.upText += ct.upText; conv.upImage += ct.upImage; conv.downText += ct.downText; }
            db.upText += ct.upText;
            db.upImage += ct.upImage;
            db.downText += ct.downText;
          }
          // 按 model 精确统计
          if (!db.models[model]) db.models[model] = { input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, assistantCount:0 };
          db.models[model].input += inp;
          db.models[model].output += out;
          db.models[model].cacheRead += cr;
          db.models[model].cacheWrite += cw;
          db.models[model].totalTokens += tot;
          db.models[model].assistantCount += 1;
          // 按供应商/模型统计
          if (msgProvider) {
            const pk = msgProvider + "/" + model;
            if (!db.providerTotals) db.providerTotals = {};
            if (!db.providerTotals[pk]) db.providerTotals[pk] = { totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
            db.providerTotals[pk].totalTokens += tot;
            db.providerTotals[pk].input += inp;
            db.providerTotals[pk].output += out;
            db.providerTotals[pk].cacheRead += cr;
            db.providerTotals[pk].cacheWrite += cw;
            db.providerTotals[pk].assistantCount += 1;
          }
          // 按小时统计 — 用于今日维度
          const hour = String(new Date(ts).getHours()).padStart(2,"0");
          if (!data.hourlyBreakdown) data.hourlyBreakdown = {};
          if (!data.hourlyBreakdown[day]) data.hourlyBreakdown[day] = {};
          if (!data.hourlyBreakdown[day][hour]) data.hourlyBreakdown[day][hour] = { totalTokens:0, desktop:0, channel:0, bridge:0, background:0, sub:0, ledger:0, cacheRead:0, cacheWrite:0 };
          data.hourlyBreakdown[day][hour].totalTokens += tot;
          data.hourlyBreakdown[day][hour].cacheRead += cr;
          data.hourlyBreakdown[day][hour].cacheWrite += cw;
          if (type === "desktop") data.hourlyBreakdown[day][hour].desktop += tot;
          else if (type === "bridge") data.hourlyBreakdown[day][hour].bridge += tot;
          else if (type === "background") data.hourlyBreakdown[day][hour].background += tot;
          else if (type === "sub") data.hourlyBreakdown[day][hour].sub += tot;
          else if (type === "ledger") data.hourlyBreakdown[day][hour].ledger += tot;
          else data.hourlyBreakdown[day][hour].channel += tot;
          if (!data.hourlyBreakdown[day][hour].models) data.hourlyBreakdown[day][hour].models = {};
          if (!data.hourlyBreakdown[day][hour].models[model]) data.hourlyBreakdown[day][hour].models[model] = { input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, assistantCount:0, desktop:0, channel:0 };
          data.hourlyBreakdown[day][hour].models[model].input += inp;
          data.hourlyBreakdown[day][hour].models[model].output += out;
          data.hourlyBreakdown[day][hour].models[model].cacheRead += cr;
          data.hourlyBreakdown[day][hour].models[model].cacheWrite += cw;
          data.hourlyBreakdown[day][hour].models[model].totalTokens += tot;
          data.hourlyBreakdown[day][hour].models[model].assistantCount += 1;
          if (type === "desktop") data.hourlyBreakdown[day][hour].models[model].desktop += tot;
          else if (type === "bridge") data.hourlyBreakdown[day][hour].models[model].bridge += tot;
          else if (type === "background") data.hourlyBreakdown[day][hour].models[model].background += tot;
          else if (type === "sub") data.hourlyBreakdown[day][hour].models[model].sub += tot;
          else if (type === "ledger") data.hourlyBreakdown[day][hour].models[model].ledger += tot;
          else data.hourlyBreakdown[day][hour].models[model].channel += tot;
          if (msgProvider) {
            const pk = msgProvider + "/" + model;
            if (!data.hourlyBreakdown[day][hour].providerTotals) data.hourlyBreakdown[day][hour].providerTotals = {};
            // 初值必须把下面会累加的每一个字段都写上：漏一个就是 undefined += 数 = NaN，
            // 而 NaN 过了 JSON 就是 null，看起来只是“没数据”，实际是坏值。
            // bridge/background/sub/ledger 四个字段以前就是漏的。
            if (!data.hourlyBreakdown[day][hour].providerTotals[pk]) data.hourlyBreakdown[day][hour].providerTotals[pk] = { totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0, assistantCount: 0 };
            data.hourlyBreakdown[day][hour].providerTotals[pk].totalTokens += tot;
            data.hourlyBreakdown[day][hour].providerTotals[pk].input += inp;
            data.hourlyBreakdown[day][hour].providerTotals[pk].output += out;
            data.hourlyBreakdown[day][hour].providerTotals[pk].cacheRead += cr;
            data.hourlyBreakdown[day][hour].providerTotals[pk].cacheWrite += cw;
            data.hourlyBreakdown[day][hour].providerTotals[pk].assistantCount += 1;
            if (type === "desktop") data.hourlyBreakdown[day][hour].providerTotals[pk].desktop += tot;
            else if (type === "bridge") data.hourlyBreakdown[day][hour].providerTotals[pk].bridge += tot;
            else if (type === "background") data.hourlyBreakdown[day][hour].providerTotals[pk].background += tot;
            else if (type === "sub") data.hourlyBreakdown[day][hour].providerTotals[pk].sub += tot;
            else if (type === "ledger") data.hourlyBreakdown[day][hour].providerTotals[pk].ledger += tot;
            else data.hourlyBreakdown[day][hour].providerTotals[pk].channel += tot;
          }
        }
        if (!data.models[model]) data.models[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, count: 0 };
        data.models[model].input += inp; data.models[model].output += out; data.models[model].cacheRead += cr; data.models[model].cacheWrite += cw; data.models[model].count++;
        if (msgProvider) {
          const pk = msgProvider + "/" + model;
          if (!data.providers[pk]) data.providers[pk] = { provider: msgProvider, model, totalTokens: 0, count: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
          data.providers[pk].totalTokens += tot;
          data.providers[pk].count++;
          data.providers[pk].input += inp;
          data.providers[pk].output += out;
          data.providers[pk].cacheRead += cr;
          data.providers[pk].cacheWrite += cw;
        }
      }
      // 失败尝试的流量：byCall 里带 failed 标记，字节按同一口径（上下文序列化 + 图片 + system 基线）。
      // token / input / output / cost / 模型归属一律不动，turns 行继续只写有效调用的 token 与 model。
      if (_failedCall) {
        const _ft = p.id != null ? traffic.byCall.get(p.id) : null;
        if (_ft && _ft.failed) {
          if (conv) { conv.upText += _ft.upText; conv.upImage += _ft.upImage; conv.downText += _ft.downText; }
          const _fdb = dayBucket(localDayOf(ts) || "unknown");
          _fdb.upText += _ft.upText;
          _fdb.upImage += _ft.upImage;
          _fdb.downText += _ft.downText;
        }
      }
      _prevEvTs = _evTs;
    }
  } catch (e) {
    // 读失败（Windows 上宿主正在写这个文件时 readTextFile 会报 EPERM/EBUSY）：
    // 不能把半截结果连同当前 mtime 写进缓存。下一轮 mtime 没变就会被当成“没变化”跳过，
    // 这个会话从此永久少算，而且全程没有任何信号。这里直接丢掉这个 key，下轮重试。
    log?.warn?.(`scan: 读取失败，本轮跳过（下轮重试）：${fn} — ${e?.message || e}`);
    if (cache.sessions[key]) { delete cache.sessions[key]; touched?.add(key); return true; }
    return false;
  }
  if (conv) { data.conversations.push(conv); conv = null; }
  data.title = (fn.match(/^(\d{4}-\d{2}-\d{2})/)||[])[1] || "unknown";
  if (_skipped > 0) data.skippedLines = _skipped;
  cache.sessions[key] = data;
  touched?.add(key);
  return true;
}

function scanDir(dir, agent, type, channel, cache, old, touched = null, log = null, dedupe = null) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(n => n.endsWith(".jsonl") && !n.includes(".repair.jsonl")); }
  catch { return false; }

  let changed = false;
  for (const fn of files) {
    const fp = path.join(dir, fn);
    const key = `${agent}::${type}::${channel||""}::${fn}`;
    if (scanSessionFile(fp, fn, key, agent, type, channel, cache, old?.sessions?.[key], touched, log, dedupe)) changed = true;
  }

  // ── 消失的文件：这里只记账，汇总在 sweepVanishedSessions 里做一次 ──
  _scanDirs.push({ dir, present: presentFiles(dir, files) });
  return changed;
}

/**
 * 从会话文件路径反推它是哪一类会话（agent / type / channelName）。
 *
 * 规则必须与 scanAll 里那八处 scanDir 调用一一对应，否则「单会话扫描」写进去的键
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
    // phone/sessions/<sub>/<file>：channel 名要看子目录名，去掉末尾那段 id（与 scanDir 一致）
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

/**
 * 从 sessionId 反查到会话文件。
 *
 * 不能直接拼路径：会话文件叫 2026-10-23T15-29-18-705Z_01a16961-....jsonl，
 * 而 attribution.sessionId 可能只是其中一段 UUID。所以只能拿缓存里每条 record 自带的
 * filePath 对文件名做匹配。
 *
 * 会话不一定落在 <agentId>/sessions/ 下（bridge、phone、subagent-sessions、activity、
 * workflow-sessions 都有），所以匹配不限定目录。agentId 只用来优先缩小范围：
 * 先在该 agent 里找，找不到再放全找。宁可多比几遍，也不要因为 attribution 的 agentId
 * 不准（子代理会报父代理的 id 之类）就白退回全扫。
 *
 * ── filePath 分支（优先级最高）──
 * 宿主的 attribution.sessionId 长这样：sess_0mvo0foho_f4954a9d2c8325bf97d0，
 * 而会话文件名里装的是 01a16961-7b71-78fb-... 这种 UUID，两者毫无交集 ——
 * 这就是「单会话扫描从来不命中、75/75 全是 incr」的真正原因。
 * 而 context 事件里带着宿主的真实 .jsonl 绝对路径，那就直接用它：
 * 先按分类结果去缓存里 O(1) 查那一行（键的拼法与 scanDir 一致，见 classifySessionPath），
 * 命中就用行里的元信息（最准，那本来就是 scanAll 按目录写的）；
 * 没命中（新会话第一次出现）就用分类结果。分类不出来就返回 null 退回全扫。
 *
 * @returns {{filePath: string, agentId: string, type: string, channelName: string|null}|null}
 *          命中不唯一时返回 null（宁可全扫也不能猜错一个去写错键）
 */
export function resolveSessionTarget(cache, query) {
  const sessions = cache?.sessions;
  if (!sessions) return null;

  // 一）真实文件路径：最高优先级，也最便宜（不遍历全量会话）
  const rawFp = query?.filePath;
  if (typeof rawFp === "string" && rawFp) {
    // 归一在最前面：宿主给的是正斜杠（C:/Users/...），scanDir 写进缓存的是反斜杠。
    // 不做这一步，下面那行 row.filePath === fp 永远为假，「用缓存行元信息」这个最准的分支
    // 会静默失效，默默退回路径分类（同一个文件在 sessions/ 与 archived/ 里都有时会选错行）。
    const fp = path.normalize(rawFp);
    const cls = classifySessionPath(fp);
    if (!cls) return null; // 推不出来就认输，别猜
    // 键的拼法与 scanDir / scanSessionFile 一致，所以这是一次直接命中
    const key = `${cls.agentId}::${cls.type}::${cls.channelName || ""}::${path.basename(fp)}`;
    const row = sessions[key];
    // 两边都过 normalize：缓存里可能还留着上一版写过的正斜杠路径
    if (row && row.type !== "ledger" && row.filePath && path.normalize(row.filePath) === fp) {
      return { filePath: fp, agentId: row.agent, type: row.type, channelName: row.channelName ?? null };
    }
    return { filePath: fp, agentId: cls.agentId, type: cls.type, channelName: cls.channelName };
  }

  // 二）sessionId 兜底：老路径，原样保留
  const sessionId = query?.sessionId;
  if (!sessionId || typeof sessionId !== "string") return null;
  const wantAgent = query.agentId || null;

  const pick = (onlyAgent) => {
    let hit = null;
    for (const rec of Object.values(sessions)) {
      const fp = rec?.filePath;
      if (!fp) continue;
      if (onlyAgent && rec.agent !== onlyAgent) continue;
      if (!path.basename(fp).includes(sessionId)) continue;
      if (hit) return null; // 不唯一
      hit = rec;
    }
    return hit;
  };

  const hit = (wantAgent ? pick(wantAgent) : null) || pick(null);
  if (!hit) return null;
  return { filePath: hit.filePath, agentId: hit.agent, type: hit.type, channelName: hit.channelName ?? null };
}

/**
 * 只扫一个会话文件。命中且真的看过（或确认没变）返回 true；
 * 任何不确定的情况返回 false，让调用方退回增量全扫。
 */
function scanOneSession(shared, log, query) {
  const cache = shared.data;
  if (!cache?.sessions) return false;
  const target = resolveSessionTarget(cache, query);
  if (!target) return false;

  const fn = path.basename(target.filePath);
  if (!fn.endsWith(".jsonl") || fn.includes(".repair.jsonl")) return false;
  // 路径归一必须在最前面。
  //
  // 两边路径只差分隔符：缓存那一行的 filePath 是 scanDir 用 path.join 拼的（反斜杠），
  // 而宿主 context 事件给的 payload.sessionPath 是正斜杠（C:/Users/...）。直接 !== 比，
  // 在 Windows 上永远为真 —— 自检本意是防「同名文件出现在 sessions/ 和 archived/ 里」，
  // 结果把正常的路径格式差异也拦了，单会话扫描命中率恒为 0。
  //
  // 不用大小写不敏感比较去糊：Windows 文件系统不区分大小写，但那是另一回事，
  // 而小写化会让这份判断在 Linux 上失真，也没必要。
  //
  // 归一放在这里还有个副作用，是好事：下面 stat 用的、写进 cache.sessions[key].filePath 的，
  // 都是这一份归一后的路径，缓存里的路径格式从此只有一种（与 scanDir 的 path.join 一致）。
  const filePath = path.normalize(target.filePath);
  // 键的拼法与 scanDir 必须一致，否则会凭空多出一条重复会话
  const key = `${target.agentId}::${target.type}::${target.channelName || ""}::${fn}`;
  const prev = cache.sessions[key];
  // 缓存里那行的 filePath 与反查到的不是同一个文件：形状不对，不猜。
  // 两边都过 normalize：缓存里可能还留着旧格式（上一版写过的正斜杠），同样要认。
  if (prev && prev.filePath && path.normalize(prev.filePath) !== filePath) return false;

  const touched = new Set();
  // 单会话扫描也要走去重：否则一个刚继续聊过的 fork 文件会把父会话的历史再算一遍。
  const entryOwner = shared.entryOwner || null;
  if (entryOwner) entryOwner.ensureLoaded();
  let changed = false;
  try {
    changed = scanSessionFile(filePath, fn, key, target.agentId, target.type, target.channelName, cache, prev, touched, log, entryOwner);
  } catch (e) {
    log?.warn?.("[token-tracker] 单会话扫描失败，退回全量：", e?.code || "", e?.message || e);
    return false;
  }

  if (changed) {
    cache.lastScan = new Date().toISOString();
    // 日图、预测、速度榜都是从全量会话算出来的，单会话扫完必须重算一遍聚合。
    const dailyGlobal = buildDailyGlobal(cache);
    cache.prediction = computePrediction(cache, dailyGlobal);
    cache._speedStats = buildSpeedStats(cache);
    if (shared.persist) shared.persist.markDirty();
    else saveCache(shared.cachePath, cache, log);
  }
  shared.ready = true;

  // turns 表跟着内存走：touched 里就是这个会话的键，不同步的话明细视图会缺数据
  if (shared.turnsStore && touched.size) {
    try {
      shared.turnsStore.apply(cache, { all: false, keys: [...touched] });
    } catch (e) {
      log?.warn?.("[token-tracker] turns 表同步失败：", e.code || "", e.message);
    }
  }
  // 这一轮新认领的 entry id 跟着落地，否则进程重启后它们会被当成没算过
  if (entryOwner) {
    try { entryOwner.flushDelta(); } catch (e) { log?.warn?.("[token-tracker] entry_owner 落库失败：", e?.message || e); }
  }
  // 本轮动过的键挂到 shared 上给 drainScans 记账用（读完就清）。
  // 与 scanAll 同一套约定：不为了拿 files/bytes 去改签名、也不去遍历全量会话。
  // 确认「没变」时这一点是空集合：files=0 也是真实答案，如实记下。
  shared._lastScanTouched = touched;
  return true;
}

// 本轮扫描看到了哪些目录、哪些文件。只在 scanAll 期间有效，由 scanAll 重置与消费。

/**
 * 把「文件已经不在了」的缓存行摘掉。判定逻辑在 services/scan-sweep.js（那边能单独测），
 * 这里只负责把本轮看到的东西交给它，用完清空。
 */
function sweepVanishedSessions(cache, touched) {
  const changed = sweepVanished(cache, touched, _scanDirs);
  _scanDirs = [];
  // 有会话文件消失时，它认领过的 entry id 还留在 entry_owner 里：那些 id 在别的文件里的副本
  // 会被永久跳过，总量少算。标一次脏，下一轮全量重建把它们重新归位。
  if (changed) cache._dedupeStale = true;
  return changed;
}

// ─── 宿主账本扫描（memory + utility 子系统没有 JSONL 的 LLM 调用）───
// 来源以活账本 SQLite 为准，见 services/ledger-source.js：json 那份从 2026-09-09 起就冻结了。
function scanLedger(cache, log, force, shared, touched = null) {
  const ledger = loadLedger(HOME, log);
  if (!ledger.entries.length) return false;

  // 增量：账本指纹（来源文件的时间/大小）没变就跳过，避免每次全量重算
  if (!force && cache._ledgerKey === ledger.key) return false;

  for (const k of Object.keys(cache.sessions)) {
    if (k.startsWith("__ledger__")) { delete cache.sessions[k]; touched?.add(k); }
  }

  const data = { entries: ledger.entries };
  const p = ledger.sourcePath;

  // ── 独立历史归档：账本记录按 requestId 去重并入 usage-archive.json。
  // 账本是 5000 条环形缓冲，满了会挤掉最旧记录；归档后统计从归档构建，
  // 账本丢数据不再影响历史总量。
  const archive = shared?.archive;
  let merged = 0;
  if (archive) {
    for (const e of data.entries) {
      const rid = e.requestId;
      if (!rid || archive.entries[rid]) continue;
      archive.entries[rid] = entryToArchive(e);
      merged++;
    }
    if (merged > 0 || !archive.updatedAt) {
      archive.updatedAt = new Date().toISOString();
      saveArchive(shared.archivePath, archive, log);
    }
  }

  let changed = false;
  const seen = new Set();

  // 从归档构建（而非当次账本快照）：被挤掉的最旧记录仍保留在历史里
  const archivedEntries = archive ? Object.values(archive.entries) : data.entries;
  for (const raw of archivedEntries) {
    const e = archive ? archiveToEntry(raw) : raw;
    const kind = e.attribution?.kind;
    if (kind !== "memory" && kind !== "utility") continue;
    // 失败的请求不算有效调用，不进入任何统计（含次数占比）
    if (e.status === "error" || e.error != null) continue;
    // 归档条目已按 requestId 去重；原始条目才需要这里去重
    if (e.requestId) {
      if (seen.has(e.requestId)) continue;
      seen.add(e.requestId);
    }

    const agent = e.attribution?.agentId || "hanako";
    const model = e.model?.modelId || "unknown";
    const provider = e.model?.provider || "";
    const ts = e.startedAt || e.endedAt || "";
    // 统一本地时区取日（与 scanDir 一致，避免 UTC 日期错位）
    let day = "unknown";
    const tdate = ts ? new Date(ts) : null;
    const tvalid = !!(tdate && !isNaN(tdate.getTime()));
    if (tvalid) {
      day = tdate.getFullYear() + "-" + String(tdate.getMonth() + 1).padStart(2, "0") + "-" + String(tdate.getDate()).padStart(2, "0");
    }
    const inpRaw = tokVal(e.usage?.input);
    const out = tokVal(e.usage?.output);
    const cr = e.usage?.cache?.readTokens || e.usage?.cacheRead || 0;
    const cw = e.usage?.cache?.writeTokens || e.usage?.cacheWrite || 0;
    const inp = (cr > 0 && inpRaw >= cr) ? inpRaw - cr : inpRaw;
    const tot = e.usage?.totalTokens ?? (inp + out + cr);
    const cost = e.usage?.costTotal || e.usage?.cost?.total || 0;

    const key = `__ledger__${agent}::${kind}::${day}`;
    if (!cache.sessions[key]) {
      cache.sessions[key] = {
        agent, type: "ledger", channelName: null, 
        filePath: p, mtime: 0, size: 0,
        fileName: path.basename(p),
        firstTime: null, lastTime: null,
        msgCount: 0, assistantCount: 0,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
        totalTokens: 0, cost: 0,
        models: {}, providers: {}, conversations: [], mediaGen: {},
        dailyBreakdown: {}, hourlyBreakdown: {},
        title: day,
      };
      touched?.add(key);
      changed = true;
    }
    const s = cache.sessions[key];
    if (!s.firstTime) s.firstTime = ts;
    s.lastTime = ts; s.msgCount++; s.assistantCount++;
    s.input += inp; s.output += out; s.cacheRead += cr; s.cacheWrite += cw;
    s.totalTokens += tot; s.cost += cost;

    // ── tok/s：官方 ledger 自带 durationMs，精确耗时 ──
    var _durMs = e.durationMs || 0;
    if (!_durMs && e.startedAt && e.endedAt) {
      var _d1 = new Date(e.startedAt).getTime(), _d2 = new Date(e.endedAt).getTime();
      if (!isNaN(_d1) && !isNaN(_d2) && _d2 > _d1) _durMs = _d2 - _d1;
    }
    if (_durMs >= 100 && _durMs < 600000) {
      pushSpeedSample(s, tsNum(ts), _durMs, out, e.usage?.output?.reasoningTokens || 0, provider ? provider + "/" + model : model);
    }

    if (!s.models[model]) s.models[model] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, count: 0 };
    s.models[model].input += inp; s.models[model].output += out;
    s.models[model].cacheRead += cr; s.models[model].cacheWrite += cw; s.models[model].count++;

    if (provider) {
      const pk = provider + "/" + model;
      if (!s.providers[pk]) s.providers[pk] = { provider, model, totalTokens: 0, count: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      s.providers[pk].totalTokens += tot; s.providers[pk].count++;
      s.providers[pk].input += inp; s.providers[pk].output += out; s.providers[pk].cacheRead += cr; s.providers[pk].cacheWrite += cw;
    }

    if (!s.dailyBreakdown[day]) {
      s.dailyBreakdown[day] = { totalTokens:0, desktop:0, channel:0, bridge:0, background:0, sub:0, ledger:0, input:0, output:0, cacheRead:0, cacheWrite:0, assistantCount:0, models:{} };
    }
    const bd = s.dailyBreakdown[day];
    bd.totalTokens += tot; bd.ledger += tot;
    bd.input += inp; bd.output += out;
    bd.cacheRead += cr; bd.cacheWrite += cw; bd.assistantCount++;
    if (!bd.models[model]) bd.models[model] = { input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0, assistantCount:0 };
    bd.models[model].input += inp; bd.models[model].output += out;
    bd.models[model].cacheRead += cr; bd.models[model].cacheWrite += cw; bd.models[model].totalTokens += tot;
    bd.models[model].assistantCount++;
    if (provider) {
      const pk = provider + "/" + model;
      if (!bd.providerTotals) bd.providerTotals = {};
      if (!bd.providerTotals[pk]) bd.providerTotals[pk] = { totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
      bd.providerTotals[pk].totalTokens += tot;
      bd.providerTotals[pk].input += inp;
      bd.providerTotals[pk].output += out;
      bd.providerTotals[pk].cacheRead += cr;
      bd.providerTotals[pk].cacheWrite += cw;
      bd.providerTotals[pk].assistantCount++;
    }
    // 小时也取本地时区：以前用 ts.slice(11,13) 拿的是 UTC 小时，账本桶会整体偏 8 小时
    const hour = tvalid ? String(tdate.getHours()).padStart(2, "0") : "00";
    if (!s.hourlyBreakdown[day]) s.hourlyBreakdown[day] = {};
    if (!s.hourlyBreakdown[day][hour]) {
      s.hourlyBreakdown[day][hour] = {
        totalTokens: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0,
        cacheRead: 0, cacheWrite: 0, assistantCount: 0, models: {}, providerTotals: {}
      };
    }
    const hb = s.hourlyBreakdown[day][hour];
    hb.totalTokens += tot;
    hb.ledger += tot;
    hb.cacheRead += cr;
    hb.cacheWrite += cw;
    hb.assistantCount++;
    // 小时级模型明细（供今日/单日趋势响应模型筛选）
    if (!hb.models[model]) {
      hb.models[model] = {
        totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0,
        desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0
      };
    }
    hb.models[model].totalTokens += tot;
    hb.models[model].input += inp;
    hb.models[model].output += out;
    hb.models[model].cacheRead += cr;
    hb.models[model].cacheWrite += cw;
    hb.models[model].assistantCount++;
    hb.models[model].ledger += tot;
    if (provider) {
      const pk = provider + "/" + model;
      if (!hb.providerTotals[pk]) {
        hb.providerTotals[pk] = {
          totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0,
          desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0
        };
      }
      hb.providerTotals[pk].totalTokens += tot;
      hb.providerTotals[pk].input += inp;
      hb.providerTotals[pk].output += out;
      hb.providerTotals[pk].cacheRead += cr;
      hb.providerTotals[pk].cacheWrite += cw;
      hb.providerTotals[pk].assistantCount++;
      hb.providerTotals[pk].ledger += tot;
    }
  }
  cache._ledgerKey = ledger.key;

  // ── 内容指纹：账本行没有文件，mtime/size 撒不出来。
  // 落盘层判断「这一行变没变」靠比较会话记录里的 mtime/size（对文件行来说就是文件属性），
  // 所以账本行把 32 位内容哈希放在 size 上、mtime 恒 0：这一行的身份就是它的内容。
  // 以前这里靠调用方整批补报（账本一动就重写全部账本行，六十多行约 385 KB），
  // 可账本多一条记录只会改动它所属的那一天：指纹把落盘量收敛到与真实变化成正比。
  for (const k of Object.keys(cache.sessions)) {
    if (!k.startsWith("__ledger__")) continue;
    cache.sessions[k].size = ledgerFingerprint(cache.sessions[k]);
  }
  return changed;
}

// FNV-1a 32 位：够快够散，只用来判断「内容变了没」。
function ledgerFingerprint(s) {
  const rest = { ...s };
  delete rest.size; // size 就是指纹本身，不能参与计算
  const text = JSON.stringify(rest);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

// ─── 每日全局消耗汇总 ───
function buildDailyGlobal(cache) {
  const dailyGlobal = {};
  for (const s of Object.values(cache.sessions)) {
    for (const [day, d] of Object.entries(s.dailyBreakdown || {})) {
      if (!dailyGlobal[day]) dailyGlobal[day] = 0;
      dailyGlobal[day] += d.totalTokens || 0;
    }
  }
  return dailyGlobal;
}

// ─── 生成速度汇总：所有会话 speeds 合并，加权平均（Σ输出 / Σ耗时）───
// provider 字段：新采集记录自带；旧缓存记录无 provider，用会话级 providers 映射反查（多供应商取 token 量最大的归属）
// 采样里的时间戳是 ISO 字符串，直接 Number() 会得到 NaN，比较全都为 false。
// 必须统一走这里，否则「取最新一条」会变成「取第一条」。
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

// ─── 采样存储：紧凑 + 每会话每模型只留最近若干条 ───
// 采样是派生数据（源头是日志里两条相邻消息的时间差），存进库只是为了让下次启动不必重读全部日志。
// 读取端最多只用「当前模型、最新的 8 条合格采样」，所以留 16 条就够（一倍余量）。
// 一条采样存成 [落笔毫秒, 耗时, 输出, 推理, 模型序号]，模型名每个会话只写一遍（speedModels）。
// 全机平均速度另用两个累计数（speedTotals：Σ输出、Σ耗时），不随环形上限丢样本。
const SPEED_KEEP_PER_MODEL = 16;

function pushSpeedSample(session, tsMs, durMs, out, reasoning, modelKey) {
  if (!session || !Number.isFinite(tsMs) || !(durMs >= 100) || !(durMs < 600000)) return;
  if (!session.speedModels) session.speedModels = [];
  if (!session.speeds) session.speeds = [];
  if (!session.speedTotals) session.speedTotals = [0, 0];
  let idx = session.speedModels.indexOf(modelKey);
  if (idx < 0) { session.speedModels.push(modelKey); idx = session.speedModels.length - 1; }
  const ring = session.speeds;
  let same = 0;
  for (const r of ring) if (r[4] === idx) same++;
  while (same >= SPEED_KEEP_PER_MODEL) {
    let oldest = -1;
    for (let i = 0; i < ring.length; i++) {
      if (ring[i][4] !== idx) continue;
      if (oldest < 0 || ring[i][0] < ring[oldest][0]) oldest = i;
    }
    if (oldest < 0) break;
    ring.splice(oldest, 1);
    same--;
  }
  ring.push([tsMs, durMs, out, reasoning, idx]);
  session.speedTotals[0] += out;
  session.speedTotals[1] += durMs;
}

// 紧凑采样 → 读取端用的对象形状。provider 与 model 从会话自己的 speedModels 表还原。
function decodeSpeedSamples(session) {
  const models = (session && session.speedModels) || [];
  const out = [];
  for (const r of ((session && session.speeds) || [])) {
    if (!Array.isArray(r)) continue;
    const key = String(models[r[4]] || "?");
    const sep = key.indexOf("/");
    const provider = sep > 0 ? key.slice(0, sep) : "";
    const model = sep > 0 ? key.slice(sep + 1) : key;
    const durMs = tsNum(r[1]), o = tsNum(r[2]), rsn = tsNum(r[3]);
    out.push({ ts: tsNum(r[0]), durMs, out: o, reasoning: rsn, model, provider,
      tps: durMs > 0 ? Math.round(o / (durMs / 1000)) : 0,
      textTps: durMs > 0 ? Math.round((o - rsn) / (durMs / 1000)) : 0 });
  }
  return out;
}

// 采样属于哪个模型。新记录自带 provider；没有 provider 的旧记录只按 model 归。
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

function provOfSession(s, model) {
  if (!s || !s.providers || !model) return "";
  let best = "", bestTk = 0;
  for (const pk of Object.keys(s.providers)) {
    const sep = pk.indexOf("/");
    if (sep <= 0 || pk.slice(sep + 1) !== model) continue;
    const tk = s.providers[pk].totalTokens || 0;
    if (tk > bestTk) { bestTk = tk; best = s.providers[pk].provider || pk.slice(0, sep); }
  }
  return best;
}

// 汇总只留两个被界面真正读到的值：
//   last   —— 全机最新一条采样（实时页的 tok/s 用它，消息里没采样时也拿它兑底）
//   avgTps —— 全机加权平均（Σ输出 / Σ耗时），取自每个会话自己累计的两个数，不受环形上限影响
// 原来还顺手算过按模型/按供应商的速度统计、最近一小时、最近 50 条…… 全仓没有任何读取点，随本次瘦身删掉。
function buildSpeedStats(cache) {
  let last = null, sumOut = 0, sumDur = 0;
  for (const s of Object.values(cache.sessions)) {
    const t = s.speedTotals;
    if (Array.isArray(t) && t.length === 2) { sumOut += tsNum(t[0]); sumDur += tsNum(t[1]); }
    for (const sp of decodeSpeedSamples(s)) {
      if (!last || sp.ts > last.ts) {
        last = { ts: sp.ts, model: sp.model, provider: sp.provider || provOfSession(s, sp.model),
          tps: sp.tps, textTps: sp.textTps, out: sp.out, durMs: sp.durMs };
      }
    }
  }
  if (!last) return null;
  return { last, avgTps: sumDur > 0 ? Math.round(sumOut / (sumDur / 1000)) : 0 };
}

// ─── 预测：历史小时分布 + 实时占比 ───
function computePrediction(cache, dailyGlobal) {
  const days = Object.keys(dailyGlobal).sort();
  if (days.length < 2) return null;

  const values = days.map(d => dailyGlobal[d]);
  const dailyAvg = Math.round(values.slice(-7).reduce((a, b) => a + b, 0) / Math.min(7, values.length));

  // ── 历史小时分布（排除今天） ──
  const cnToday = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  const hourTotals = new Array(24).fill(0);
  let histDays = 0;
  for (const s of Object.values(cache.sessions)) {
    const hb = s.hourlyBreakdown || {};
    for (const [day, hours] of Object.entries(hb)) {
      if (day === cnToday) continue;
      let hasData = false;
      for (const [h, v] of Object.entries(hours)) {
        hourTotals[parseInt(h, 10)] += v.totalTokens || 0;
        hasData = true;
      }
      if (hasData) histDays++;
    }
  }
  const histTotal = hourTotals.reduce((a, b) => a + b, 0);
  let cumulativePct = null;
  if (histDays >= 3 && histTotal > 0) {
    cumulativePct = new Array(24);
    let running = 0;
    for (let h = 0; h < 24; h++) {
      running += hourTotals[h] / histTotal;
      cumulativePct[h] = running;
    }
  }

  // ── 本月已用 ──
  const monthPrefix = cnToday.slice(0, 7);
  let monthToDate = 0;
  for (const [d, v] of Object.entries(dailyGlobal)) {
    if (d.startsWith(monthPrefix)) monthToDate += v;
  }

  // ── 距月底 ──
  const now = new Date();
  const lastDayOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeftInMonth = lastDayOfMonth - now.getDate();

  return {
    dailyAvg,
    cumulativePct,
    monthToDate,
    daysLeftInMonth,
    projectedMonthEnd: Math.round(monthToDate + dailyAvg * daysLeftInMonth),
  };
}

// ─── 独立历史归档（usage-archive.json）───
// 核心 usage-ledger 是 5000 条环形缓冲，满了会挤掉最旧记录；
// 插件把账本记录按 requestId 去重归档到这里，统计从归档构建，账本丢数据不影响历史。
// 内部数据文件；条目紧凑存储（不带缩进）。历史只追加：新增条目写进 usage-archive.jsonl，
// 只有一次性迁移用 tmp + rename 原子落地，之后不再整份重写历史。
// 读：以追加日志（usage-archive.jsonl）为准，旧版单文件首次读取时一次性安全迁移。
// 返回对象仍是 { version, updatedAt, entries } 形状；内部句柄挂在不可枚举的 _store 上，
// 供 saveArchive 做增量追加。
function loadArchive(p, log) {
  const store = openArchiveStore(p, log);
  const data = { version: ARCHIVE_VERSION, entries: store.entries };
  Object.defineProperty(data, "_store", { value: store, enumerable: false, configurable: true });
  Object.defineProperty(data, "updatedAt", {
    get: () => store.updatedAt,
    set: (v) => { store.updatedAt = v; },
    enumerable: true, configurable: true,
  });
  return data;
}

// 写：只追加新增条目（按 requestId 去重），不再整份重写历史。
function saveArchive(p, data, log) {
  const store = data && data._store;
  if (store) {
    try {
      store.appendPending();
      return true;
    } catch (e) {
      if (log) log.warn("[token-tracker] saveArchive failed:", p, e.message);
      return false;
    }
  }
  // 兜底：没有日志句柄时按老办法整写一份（正常启动路径不会走到）。
  try {
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = p + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, p);
    return true;
  } catch (e) {
    if (log) log.warn("[token-tracker] saveArchive failed:", p, e.message);
    return false;
  }
}

// 账本 entry → 归档条目（短键紧凑存储；type 聚合时再派生，不落盘）
function entryToArchive(e) {
  const u = e.usage || {};
  const inp = typeof u.input === "object" ? (u.input.totalTokens || 0) : (u.input || 0);
  const out = typeof u.output === "object" ? (u.output.totalTokens || 0) : (u.output || 0);
  const cr = u.cache?.readTokens || u.cacheRead || 0;
  const cw = u.cache?.writeTokens || u.cacheWrite || 0;
  const tot = u.totalTokens || (inp + out + cr);
  const cost = e.usage?.costTotal || e.usage?.cost?.total || 0;
  return {
    t: e.startedAt || "", e: e.endedAt || "", d: e.durationMs || 0,
    a: e.attribution?.agentId || "unknown",
    m: e.model?.modelId || "unknown", p: e.model?.provider || "",
    i: inp, o: out, c: cr, cw, tot, cost,
    sub: e.source?.subsystem || "", k: e.attribution?.kind || "",
    sf: e.source?.surface || "", ct: e.attribution?.conversationType || ""
  };
}

// 归档条目 → 账本 entry 形状（供 scanLedger 的聚合循环复用同一套派生逻辑）
function archiveToEntry(r) {
  return {
    startedAt: r.t || null,
    endedAt: r.e || null,
    durationMs: r.d || 0,
    model: { provider: r.p || "", modelId: r.m || "unknown" },
    attribution: { agentId: r.a || "unknown", kind: r.k || "", conversationType: r.ct || "" },
    source: { subsystem: r.sub || "", surface: r.sf || "" },
    usage: {
      input: { totalTokens: r.i || 0 },
      output: { totalTokens: r.o || 0 },
      cache: { readTokens: r.c || 0, writeTokens: r.cw || 0 },
      totalTokens: r.tot || 0,
      costTotal: r.cost || 0
    }
  };
}

// ─── 落盘调度：这份缓存是“派生数据” ───
// 它唯一的用途是让下次启动少扫一遍（全量重扫实测约 8 秒），所以“新”没有任何价值；
// 而每次模型调用都整块重写一遍六十多 MiB 是纯浪费（实测一次重写里真正的变化只有 6 KB）。
// 于是：变化只标脏，攒到触发条件才原子写一次；崩溃最多丢掉一个攒批窗口的增量，
// 代价只是那个窗口里动过的文件下次重新解析（增量扫描按 mtime，不是全量 8 秒）。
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
        // （turns 表不在这里维护：它在扫描时同步，见 scanAll。“谁维护表”只有一个答案。）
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

// 读整份缓存（基线快照 + 追加日志重放）。调用方语义不变：返回完整缓存对象或 null。
function loadCache(p, log) {
  try {
    return createJsonJournalStore({ file: p, log }).load();
  } catch (e) {
    if (log) log.warn("[token-tracker] cache read failed:", e.code || "", e.message);
    return null;
  }
}

// 显式整份落盘：把当前态压成自洽基线并清空日志（原子写）。调用方语义不变。
function saveCache(p, data, log) {
  try {
    return createJsonJournalStore({ file: p, log }).compact(data);
  } catch (e) {
    if (log) log.warn("[token-tracker] saveCache failed:", e.code || "", e.message);
    return false;
  }
}
