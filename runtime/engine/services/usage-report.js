// 基于 usage.sqlite 的看板查询层：只读 SQLite，不把历史加载成 sessions 对象。
//
// 输出形状逐项对齐 runtime/engine/routes/dashboard.js 的 build()（analytics / agentNames /
// summary / agents / models / modelOptions / providers / daily / hourly / details），
// 口径来源都在那里、services/visual-analytics.js 与 services/hit-rate.js —— 能复用的纯函数
// （summarizeTurns、hitRatePercent、calcCost、modelLeaf、loadPriceTable）直接复用，
// 只有 dashboard.js 里不可导入的小函数（toList / resolveDateRange，那个模块顶层会读环境变量）
// 在下面按原文照抄。
//
// 数据来源（新库模型）：
//   · calls            会话用量的事实源：failed=0 AND has_usage=1 的逐次调用，带自己的 day / hour（本地）/
//                      type / agent / provider / model 与 token 分量（input 是未命中输入原样、total 是该次用量总量）。
//   · ledger_entries   只取 kind IN ('memory','utility') 参与统计（其它 kind 只留存），带 day / hour / agent /
//                      model / provider，一条算一次 assistant 用量。
//   · turns            legacy 兜底 + 明细列表 + 流量合计 + 单轮大小分布。
//                      legacy 兜底只给「该 session_key 在 calls 表里一行都没有」的旧轮次（迁移来的、文件已不在、
//                      重扫覆盖不到的）：未命中输入 = MAX(input - cache_read, 0)，output/cacheRead/cacheWrite/total
//                      原样，assistantCount 用 turns.calls，hour 用 turns.at 的本地小时，day 用 turns.day。
//                      判定是 NOT EXISTS (SELECT 1 FROM calls c WHERE c.session_key = turns.session_key)，不看 origin。
//   · session_files    登记信息（明细行的文件路径、文件大小、turnCalls 的文件属性）
//
// 几条从旧实现搬来的口径（改动前先对着旧代码看）：
//   · summary.totalInput 是「未命中输入」：calls.input 原样；ledger 的 input 是归档原值，旧 scanLedger 的算法是
//     cache_read>0 且 input>=cache_read 时减去 cache_read；legacy turns.input 是含缓存读的输入总量，减 cache_read。
//   · summary / daily / hourly / heatmap / analytics / models / providers / modelOptions / estimatedCost /
//     assistantCount（totalAssistant / daily.assistantCount / models / agents / analytics.calls）全部从同一组
//     事实聚合（calls + legacy turns 兜底 + 账本）。全量重扫后所有在盘会话都有 calls → 逐日 / 逐时 / 模型 /
//     供应商分布与旧 scanned 口径（每条 assistant 记录按自己的时间落桶）一致；缺失文件的 legacy 行仍有近似兜底。
//   · 明细列表与流量合计只来自 turns（旧 collectDetails / collectTraffic 走 turns 表，账本没有流量）；
//     readTurnCallsFromStore 也照旧（turns 一行 + calls 表）。
//   · type 筛选：turns/calls 按 type 列直接过滤；账本只在 type 列表包含 "ledger" 时纳入。
//   · 分时计价（price.timeTiers）：按 (day, hour, provider, model) 的小时量用 calcCost(price, 量,
//     { minutes: hour*60, weekday }) 结算；小时桶没覆盖到的余量（hour 为空的事实：at 无效的 legacy 行 /
//     没有 hour 的账本行）按基础四价补算；整个 (day, provider, model) 一个有效小时桶都没有时退回日合计。
//   · 与旧实现有意不同的两处：
//       1) 分组粒度是 SQL 聚合（按 day/hour/agent/type/model/provider），旧实现按会话逐桶累加；
//          estimatedCost / modelOptions 在「同一模型跨多个供应商」时按行上的 provider 归属，
//          旧实现按会话级 provider 映射归属 —— 单供应商场景等价。
//       2) sessionCount 是按工单约定的近似（过滤范围内有有效用量的不同 turns.session_key 数 +
//          命中的不同 (agent,kind,day) 账本组合数），heatmap 含 legacy turns.at 小时。
import fs from "node:fs";
import { loadPriceTable, calcCost } from "./price-table.js";
import { hitRatePercent } from "./hit-rate.js";
import { summarizeTurns } from "./visual-analytics.js";
import { modelLeaf } from "../../../lib/price-core.mjs";

// ── 常量 ──

// 明细行的列顺序与 dashboard.js 的 ROW_COLS 一致（前端按同一顺序解回来，对拍见 test/rows-wire.test.js）。
export const ROW_COLS = [
  "time", "agent", "agentName", "provider", "model",
  "totalTokens", "inputTokens", "outputTokens", "cacheRead", "calls", "sessionKey", "seq",
];

export const DETAIL_PAGE_DEFAULT = 50;
// 看板明细按旧 collectDetails 的外层上限 200（turns-store 自身允许 1000 是另一层）。
export const DETAIL_PAGE_MAX = 200;
const DETAIL_SORT_KEYS = new Set(["time", "tokens", "uncached", "hit"]);
const CALL_LIMIT = 400;
const LEDGER_STAT_KINDS = ["memory", "utility"];
const BUCKET_SUM_KEY = {
  desktop: "totalDesktop", channel: "totalChannel", bridge: "totalBridge",
  background: "totalBackground", sub: "totalSub", ledger: "totalLedger",
};

// 与 dashboard.js 同一个格式化器：cnToday 与 range 计算都用 Asia/Shanghai。
const CN_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" });
function cnToday() { return CN_DAY.format(new Date()); }

// ── 参数归一（toList / resolveDateRange 是 dashboard.js 的原文照抄，那个模块不可直接导入） ──

export function toList(v) {
  const out = [];
  const push = (raw) => {
    let s;
    try { s = decodeURIComponent(String(raw)); } catch { s = String(raw); }
    s = s.trim();
    if (s !== "") out.push(s);
  };
  if (Array.isArray(v)) {
    for (const item of v) push(item);
  } else if (typeof v === "string") {
    for (const part of v.split(",")) push(part);
  } else {
    return [];
  }
  return out;
}

const maxDay = (a, b) => (!a ? b : !b ? a : (a > b ? a : b));
const minDay = (a, b) => (!a ? b : !b ? a : (a < b ? a : b));

export function resolveDateRange(range, filters = {}) {
  const now = new Date();
  const today = cnToday();
  let from = "", to = "";
  if (range !== "all") {
    if (/^last(3|7|30)$/.test(range)) {
      const start = new Date(today + "T00:00:00+08:00");
      start.setUTCDate(start.getUTCDate() - Number(range.slice(4)) + 1);
      from = CN_DAY.format(start); to = today;
    } else if (range === "today") {
      from = today; to = today;
    } else if (range === "yesterday") {
      const yd = new Date(now);
      yd.setDate(yd.getDate() - 1);
      const y = yd.getFullYear() + "-" + String(yd.getMonth() + 1).padStart(2, "0") + "-" + String(yd.getDate()).padStart(2, "0");
      from = y; to = y;
    } else if (range === "week") {
      const day = now.getDay();
      const ws = new Date(now);
      ws.setDate(ws.getDate() - ((day + 6) % 7));
      from = ws.getFullYear() + "-" + String(ws.getMonth() + 1).padStart(2, "0") + "-" + String(ws.getDate()).padStart(2, "0");
    } else if (range === "year") {
      from = now.getFullYear() + "-01-01";
    } else if (range === "lyear") {
      const ly = now.getFullYear() - 1;
      from = ly + "-01-01"; to = ly + "-12-31";
    } else if (range === "month") {
      from = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-01";
    }
  }
  if (filters.from) {
    from = maxDay(from, filters.from);
    if (filters.to) to = minDay(to, filters.to);
  }
  return { dateFilter: (from || to) ? (d => (!from || d >= from) && (!to || d <= to)) : null, from, to };
}

export function normalizeReportFilters(filters) {
  const f = filters && typeof filters === "object" ? filters : {};
  return {
    agent: toList(f.agent),
    model: toList(f.model),
    provider: toList(f.provider),
    type: toList(f.type),
    from: typeof f.from === "string" ? f.from : "",
    to: typeof f.to === "string" ? f.to : "",
    page: f.page,
    pageSize: f.pageSize,
    sortKey: f.sortKey,
    order: f.order,
    minTokens: f.minTokens,
  };
}

export function encodeRows(rows, cols = ROW_COLS) {
  return rows.map((r) => cols.map((k) => r[k] ?? null));
}

// ── 小工具 ──

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function localHourOf(ts) {
  const d = ts ? new Date(ts) : null;
  return d && !isNaN(d.getTime()) ? d.getHours() : null;
}

function shapeTraffic(t) {
  const upText = Number(t?.upText) || 0, upImage = Number(t?.upImage) || 0;
  const downText = Number(t?.downText) || 0, downMedia = Number(t?.downMedia) || 0;
  const upload = upText + upImage, download = downText + downMedia;
  return { upText, upImage, downText, downMedia, upload, download, total: upload + download };
}

// 连接级预编译语句缓存：同一个 DatabaseSync 对象上的同名 SQL 只 prepare 一次。
// close() 之后再 open() 会拿到新的连接对象，旧缓存随 WeakMap 自动失效。
const stmtCache = new WeakMap();
function stmt(db, sql) {
  let m = stmtCache.get(db);
  if (!m) { m = new Map(); stmtCache.set(db, m); }
  let s = m.get(sql);
  if (!s) { s = db.prepare(sql); m.set(sql, s); }
  return s;
}
function all(db, sql, params = []) {
  return stmt(db, sql).all(...params);
}
function one(db, sql, params = []) {
  return stmt(db, sql).get(...params) || null;
}
// 逐行流式消费：不攒数组、不复制行对象（回调只读字段）。
function eachRow(db, sql, params = [], fn) {
  for (const r of stmt(db, sql).iterate(...params)) fn(r);
}

// ── SQL 片段 / WHERE 构造（所有筛选值一律占位符，不拼字符串） ──

// 来源分桶：与旧 build 的 if/else 链一致；turns/calls 的 type 列走这条，ledger 恒为 'ledger'。
const bucketExpr = (alias) =>
  `CASE ${alias}.type WHEN 'desktop' THEN 'desktop' WHEN 'bridge' THEN 'bridge' ` +
  `WHEN 'background' THEN 'background' WHEN 'sub' THEN 'sub' WHEN 'ledger' THEN 'ledger' ELSE 'channel' END`;

// 账本 input 是归档原值；旧 scanLedger：cache_read>0 且 input>=cache_read 时减去 cache_read。
const LEDGER_INPUT_SQL =
  "SUM(CASE WHEN l.cache_read > 0 AND l.input >= l.cache_read THEN l.input - l.cache_read ELSE l.input END)";

function pushIn(conds, params, col, list) {
  if (!list || !list.length) return;
  conds.push(col + " IN (" + list.map(() => "?").join(",") + ")");
  for (const v of list) params.push(v);
}

function turnsWhere({ dayFrom, dayTo, F, withModel = true }) {
  const conds = [];
  const params = [];
  if (typeof dayFrom === "string" && dayFrom !== "") { conds.push("t.day >= ?"); params.push(dayFrom); }
  if (typeof dayTo === "string" && dayTo !== "") { conds.push("t.day <= ?"); params.push(dayTo); }
  pushIn(conds, params, "t.agent", F.agent);
  if (withModel) pushIn(conds, params, "t.model", F.model);
  pushIn(conds, params, "t.provider", F.provider);
  pushIn(conds, params, "t.type", F.type);
  return { sql: conds.length ? " WHERE " + conds.join(" AND ") : "", params };
}

// 账本是否纳入：type 筛选非空时，只有包含 "ledger" 才纳入（否则返回 null，整块跳过）。
function ledgerWhere({ dayFrom, dayTo, F, withModel = true }) {
  if (F.type.length && !F.type.includes("ledger")) return null;
  const conds = [`l.kind IN ('${LEDGER_STAT_KINDS.join("','")}')`];
  const params = [];
  if (typeof dayFrom === "string" && dayFrom !== "") { conds.push("l.day >= ?"); params.push(dayFrom); }
  if (typeof dayTo === "string" && dayTo !== "") { conds.push("l.day <= ?"); params.push(dayTo); }
  pushIn(conds, params, "l.agent", F.agent);
  if (withModel) pushIn(conds, params, "l.model", F.model);
  pushIn(conds, params, "l.provider", F.provider);
  return { sql: " WHERE " + conds.join(" AND "), params };
}

function callsWhere({ dayFrom, dayTo, F, withModel = true, qualifying = true, alias = "c" }) {
  const conds = [];
  const params = [];
  if (typeof dayFrom === "string" && dayFrom !== "") { conds.push(`${alias}.day >= ?`); params.push(dayFrom); }
  if (typeof dayTo === "string" && dayTo !== "") { conds.push(`${alias}.day <= ?`); params.push(dayTo); }
  pushIn(conds, params, `${alias}.agent`, F.agent);
  if (withModel) pushIn(conds, params, `${alias}.model`, F.model);
  pushIn(conds, params, `${alias}.provider`, F.provider);
  pushIn(conds, params, `${alias}.type`, F.type);
  if (qualifying) conds.push(`${alias}.failed = 0 AND ${alias}.has_usage = 1`);
  return { sql: conds.length ? " WHERE " + conds.join(" AND ") : "", params };
}

function detailParamsOf(F) {
  const pageSizeRaw = Math.floor(Number(F.pageSize));
  const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(pageSizeRaw, DETAIL_PAGE_MAX) : DETAIL_PAGE_DEFAULT;
  const sortKey = DETAIL_SORT_KEYS.has(F.sortKey) ? F.sortKey : "time";
  const order = F.order === "asc" ? "asc" : "desc";
  const minRaw = Number(F.minTokens);
  const minTokens = Number.isFinite(minRaw) && minRaw > 0 ? minRaw : 0;
  return { pageSize, sortKey, order, minTokens };
}

// 排序表达式：与旧 turns-store 的 SORT_EXPR 同式（白名单，绝不拼接调用方字符串）。
const DETAIL_SORT_SQL = {
  time: "t.at",
  tokens: "t.total",
  uncached: "MAX(COALESCE(t.input, 0) - COALESCE(t.cache_read, 0), 0)",
  hit: "CASE WHEN t.input IS NOT NULL AND t.input > 0 THEN CAST(t.cache_read AS REAL) / t.input ELSE NULL END",
};

// ── 消费明细：服务端分页（语义同旧 collectDetails 的 SQL 路） ──

function toDetailRow(r, agentNames) {
  return {
    sessionKey: r.sessionKey, seq: r.seq, time: r.time,
    agent: r.agent, agentName: agentNames?.[r.agent] || r.agent,
    provider: r.provider, model: r.model,
    totalTokens: r.totalTokens, inputTokens: r.inputTokens, outputTokens: r.outputTokens,
    cacheRead: r.cacheRead, calls: r.calls,
  };
}

function collectDetailsSql({ db, F, dayFrom, dayTo, agentNames, allRows = false }) {
  const { pageSize, sortKey, order, minTokens } = detailParamsOf(F);
  const w = turnsWhere({ dayFrom, dayTo, F });
  let whereSql = w.sql;
  const params = w.params.slice();
  if (minTokens > 0) {
    whereSql += (whereSql ? " AND " : " WHERE ") + "t.total >= ?";
    params.push(minTokens);
  }
  const agg = one(db, "SELECT COUNT(*) AS n, COALESCE(SUM(t.total), 0) AS s FROM turns t" + whereSql, params);
  const total = num(agg?.n);
  const sumTokens = num(agg?.s);

  const expr = DETAIL_SORT_SQL[sortKey];
  const dir = order === "asc" ? "ASC" : "DESC";
  const orderBy = `(${expr} IS NULL) ASC, ${expr} ${dir}, t.at DESC, t.session_key ASC, t.seq ASC`;
  const baseSelect =
    "SELECT t.session_key AS sessionKey, t.seq AS seq, t.at AS time, t.agent AS agent, t.provider AS provider, t.model AS model, " +
    "t.total AS totalTokens, t.input AS inputTokens, t.output AS outputTokens, t.cache_read AS cacheRead, t.calls AS calls " +
    "FROM turns t" + whereSql;

  let page = 1;
  let totalPages = 1;
  const objectRows = [];
  if (allRows) {
    eachRow(db, baseSelect + " ORDER BY " + orderBy, params, (r) => objectRows.push(toDetailRow(r, agentNames)));
  } else {
    const want = Math.max(1, Math.floor(Number(F.page)) || 1);
    totalPages = Math.max(1, Math.ceil(total / pageSize));
    page = Math.min(want, totalPages);
    eachRow(db, baseSelect + " ORDER BY " + orderBy + " LIMIT ? OFFSET ?", [...params, pageSize, (page - 1) * pageSize],
      (r) => objectRows.push(toDetailRow(r, agentNames)));
  }
  return {
    details: {
      total, sumTokens, page, pageSize, totalPages, sortKey, order, minTokens,
      rows: allRows ? [] : encodeRows(objectRows), rowCols: ROW_COLS,
    },
    rows: objectRows,
  };
}

// ── 用量看板（形状与旧 build() 一致） ──

function emptySummary() {
  return {
    totalInput: 0, totalOutput: 0, totalTokens: 0, totalCacheRead: 0, totalAssistant: 0,
    totalDesktop: 0, totalChannel: 0, totalBridge: 0, totalBackground: 0, totalSub: 0, totalLedger: 0,
  };
}

export function buildUsageReport({
  store, dataDir = "", agentNames = {}, range = "all", filters = {}, fxRate = null, priceTable = null,
} = {}) {
  if (!store || typeof store.open !== "function") throw new Error("buildUsageReport 需要 usage store");
  const db = store.open();
  const F = normalizeReportFilters(filters);
  const rangeKey = range || "all";
  const { from: dayFrom, to: dayTo } = resolveDateRange(rangeKey, F);
  const today = cnToday();
  const names = agentNames && typeof agentNames === "object" ? agentNames : {};
  const prices = priceTable || loadPriceTable(dataDir || "");

  // 1) 事实层：会话用量优先取 calls（failed=0 AND has_usage=1，每次调用自带 day / hour / model / provider /
  //    token 分量）；legacy 兜底只给「该 session_key 在 calls 表里一行都没有」的旧轮次（迁移来的、文件已不在、
  //    重扫覆盖不到），用 turns 行补（未命中输入 = MAX(input - cache_read, 0)，assistantCount 用 turns.calls，
  //    hour 用 turns.at 的本地小时，day 用 turns.day）；再加账本（kind IN memory/utility）。
  //    判定只用 NOT EXISTS，不看 origin。
  //    后面所有派生（summary/daily/hourly/heatmap/analytics/models/providers/modelOptions/estimatedCost/
  //    assistantCount）= calls + legacy turns + 账本，口径只此一处；明细与流量仍走 turns。
  const tw = turnsWhere({ dayFrom, dayTo, F }); // 明细 / 流量 / turnSize / sessionCount 用的 turns 筛选

  // 1a) calls 事实：day × hour × agent × 类型桶 × model × provider
  const cw = callsWhere({ dayFrom, dayTo, F });
  // 1b) legacy 兜底：会话在 calls 表里没有任何行 → 它的 turns 行补进来（同一会话不会被 calls 与 turns 双算）
  const legacyWhere = (tw.sql ? tw.sql + " AND " : " WHERE ") +
    "NOT EXISTS (SELECT 1 FROM calls c WHERE c.session_key = t.session_key)";
  // 1c) 账本事实：kind 只取 memory / utility
  const lw = ledgerWhere({ dayFrom, dayTo, F });

  // 合并成两张事实表：dayFacts（day 级，所有汇总的底）与 hourFacts（hour 有效的那些，hourly / 热图 / 分时价用）。
  // 三路事实查询逐行流式进 Map，不把查询结果攒成数组。
  const dayFacts = new Map();  // key day\0agent\0bucket\0model\0provider
  const hourFacts = new Map(); // key day\0hour\0agent\0bucket\0model\0provider
  const addFact = (day, hour, agent, bucket, model, provider, total, input, output, cacheRead, cacheWrite, assistantCount) => {
    const tail = agent + "\u0000" + bucket + "\u0000" + model + "\u0000" + provider;
    const dk = day + "\u0000" + tail;
    let d = dayFacts.get(dk);
    if (!d) {
      d = { day, agent, bucket, model, provider, total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
      dayFacts.set(dk, d);
    }
    d.total += total; d.input += input; d.output += output;
    d.cacheRead += cacheRead; d.cacheWrite += cacheWrite; d.assistantCount += assistantCount;
    if (hour == null || !Number.isFinite(hour)) return;
    const hh = Math.floor(hour);
    const hk = day + "\u0000" + hh + "\u0000" + tail;
    let h = hourFacts.get(hk);
    if (!h) {
      h = { day, hour: hh, agent, bucket, model, provider, total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
      hourFacts.set(hk, h);
    }
    h.total += total; h.input += input; h.output += output;
    h.cacheRead += cacheRead; h.cacheWrite += cacheWrite; h.assistantCount += assistantCount;
  };
  eachRow(db,
    "SELECT c.day AS day, c.hour AS hour, c.agent AS agent, " + bucketExpr("c") + " AS bucket, " +
    "c.model AS model, c.provider AS provider, SUM(c.total) AS total, SUM(c.input) AS input, " +
    "SUM(c.output) AS output, SUM(c.cache_read) AS cache_read, SUM(c.cache_write) AS cache_write, COUNT(*) AS assistant " +
    "FROM calls c" + cw.sql + " GROUP BY c.day, c.hour, c.agent, " + bucketExpr("c") + ", c.model, c.provider",
    cw.params,
    (r) => addFact(r.day ?? "", r.hour == null ? null : num(r.hour), r.agent ?? "", r.bucket, r.model ?? "", r.provider ?? "",
      num(r.total), num(r.input), num(r.output), num(r.cache_read), num(r.cache_write), num(r.assistant)));
  eachRow(db,
    "SELECT t.day AS day, t.at AS at, t.agent AS agent, " + bucketExpr("t") + " AS bucket, " +
    "t.model AS model, t.provider AS provider, SUM(t.total) AS total, " +
    "SUM(MAX(COALESCE(t.input, 0) - COALESCE(t.cache_read, 0), 0)) AS input, SUM(COALESCE(t.output, 0)) AS output, " +
    "SUM(COALESCE(t.cache_read, 0)) AS cache_read, SUM(COALESCE(t.cache_write, 0)) AS cache_write, " +
    "SUM(COALESCE(t.calls, 0)) AS assistant FROM turns t" + legacyWhere +
    " GROUP BY t.day, t.at, t.agent, " + bucketExpr("t") + ", t.model, t.provider",
    tw.params,
    (r) => addFact(r.day ?? "", localHourOf(r.at), r.agent ?? "", r.bucket, r.model ?? "", r.provider ?? "",
      num(r.total), num(r.input), num(r.output), num(r.cache_read), num(r.cache_write), num(r.assistant)));
  if (lw) {
    eachRow(db,
      "SELECT l.day AS day, l.hour AS hour, l.agent AS agent, l.model AS model, l.provider AS provider, l.kind AS kind, " +
      "SUM(l.total) AS total, " + LEDGER_INPUT_SQL + " AS input, SUM(l.output) AS output, " +
      "SUM(l.cache_read) AS cache_read, SUM(l.cache_write) AS cache_write, COUNT(*) AS n " +
      "FROM ledger_entries l" + lw.sql + " GROUP BY l.day, l.hour, l.agent, l.model, l.provider, l.kind",
      lw.params,
      (r) => addFact(r.day ?? "", r.hour == null ? null : num(r.hour), r.agent ?? "", "ledger", r.model ?? "", r.provider ?? "",
        num(r.total), num(r.input), num(r.output), num(r.cache_read), num(r.cache_write), num(r.n)));
  }

  // 由 dayFacts 派生 summary / daily / agents / models
  const sums = emptySummary();
  const dailyAgg = new Map();
  const agentAgg = new Map();
  const modelAgg = new Map();
  for (const e of dayFacts.values()) {
    const { day, agent, bucket, model, total, input, output, cacheRead, cacheWrite, assistantCount } = e;

    sums.totalInput += input; sums.totalOutput += output; sums.totalTokens += total;
    sums.totalCacheRead += cacheRead; sums.totalAssistant += assistantCount;
    sums[BUCKET_SUM_KEY[bucket]] += total;

    let d = dailyAgg.get(day);
    if (!d) {
      d = {
        date: day, totalTokens: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0,
        cacheRead: 0, assistantCount: 0,
      };
      dailyAgg.set(day, d);
    }
    d.totalTokens += total; d.cacheRead += cacheRead; d.assistantCount += assistantCount;
    d[bucket] += total;

    let a = agentAgg.get(agent);
    if (!a) {
      a = {
        id: agent, input: 0, output: 0, totalTokens: 0, cacheRead: 0, assistantCount: 0,
        desktopTotal: 0, channelTotal: 0, bridgeTotal: 0, backgroundTotal: 0, subTotal: 0, ledgerTotal: 0, models: {},
      };
      agentAgg.set(agent, a);
    }
    a.input += input; a.output += output; a.totalTokens += total; a.cacheRead += cacheRead; a.assistantCount += assistantCount;
    a[bucket + "Total"] += total;
    if (model !== "") {
      let am = a.models[model];
      if (!am) { am = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }; a.models[model] = am; }
      am.input += input; am.output += output; am.cacheRead += cacheRead; am.cacheWrite += cacheWrite; am.totalTokens += total;
    }

    // 旧 build 的 models 只来自 dailyBreakdown.models（有模型名的才出现）；空模型名的行只进合计。
    if (model !== "") {
      let m = modelAgg.get(model);
      if (!m) { m = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0, totalTokens: 0 }; modelAgg.set(model, m); }
      m.input += input; m.output += output; m.cacheRead += cacheRead; m.cacheWrite += cacheWrite;
      m.assistantCount += assistantCount; m.totalTokens += total;
    }
  }

  // 流量（旧 collectTraffic）：只来自 turns，按同一套 range + 四个筛选
  const trTotal = { upText: 0, upImage: 0, downText: 0, downMedia: 0 };
  const trByDay = new Map();
  eachRow(db,
    "SELECT t.day AS day, SUM(t.up_text) AS up_text, SUM(t.up_image) AS up_image, " +
    "SUM(t.down_text) AS down_text, SUM(t.down_media) AS down_media FROM turns t" + tw.sql + " GROUP BY t.day",
    tw.params,
    (r) => {
      const upText = num(r.up_text), upImage = num(r.up_image);
      const downText = num(r.down_text), downMedia = num(r.down_media);
      trTotal.upText += upText; trTotal.upImage += upImage;
      trTotal.downText += downText; trTotal.downMedia += downMedia;
      const day = r.day ?? "";
      if (day) trByDay.set(day, { upText, upImage, downText, downMedia });
    });

  const daily = [...dailyAgg.keys()].sort().map((d) => {
    const x = dailyAgg.get(d);
    return {
      date: d, totalTokens: x.totalTokens, desktop: x.desktop, channel: x.channel, bridge: x.bridge,
      background: x.background, sub: x.sub, ledger: x.ledger, cacheRead: x.cacheRead, assistantCount: x.assistantCount,
      traffic: shapeTraffic(trByDay.get(d)),
    };
  });

  const agents = [...agentAgg.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const models = [...modelAgg.entries()].map(([id, d]) => ({ id, ...d }))
    .sort((a, b) => (b.input + b.output + (b.cacheRead || 0)) - (a.input + a.output + (a.cacheRead || 0)));

  // 模型下拉选项：不吃 model 筛选（前端下拉要始终列出可用模型），其余筛选与日期照旧；判据与事实层一致
  const moTw = turnsWhere({ dayFrom, dayTo, F, withModel: false });
  const moCw = callsWhere({ dayFrom, dayTo, F, withModel: false });
  const moLw = ledgerWhere({ dayFrom, dayTo, F, withModel: false });
  const moMap = new Map();
  const addModelOption = (id, total) => {
    if (id === "") return;
    moMap.set(id, (moMap.get(id) || 0) + num(total));
  };
  eachRow(db, "SELECT c.model AS model, SUM(c.total) AS total FROM calls c" + moCw.sql + " GROUP BY c.model", moCw.params, (r) => {
    addModelOption(r.model ?? "", r.total);
  });
  const moLegacyWhere = (moTw.sql ? moTw.sql + " AND " : " WHERE ") +
    "NOT EXISTS (SELECT 1 FROM calls c WHERE c.session_key = t.session_key)";
  eachRow(db, "SELECT t.model AS model, SUM(t.total) AS total FROM turns t" + moLegacyWhere + " GROUP BY t.model", moTw.params, (r) => {
    addModelOption(r.model ?? "", r.total);
  });
  if (moLw) {
    eachRow(db, "SELECT l.model AS model, SUM(l.total) AS total FROM ledger_entries l" + moLw.sql + " GROUP BY l.model", moLw.params, (r) => {
      addModelOption(r.model ?? "", r.total);
    });
  }
  const modelOptions = [...moMap.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => ({ id }));

  // 供应商全量列表：不受任何筛选与日期影响（旧 build 遍历全部 sessions 的 providers）；count 与事实层同判据
  const provMap = new Map();
  const addProvider = (provider, model, totalTokens, count) => {
    if (!provider) return;
    const k = provider + "\u0000" + model;
    let p = provMap.get(k);
    if (!p) { p = { provider, model, totalTokens: 0, count: 0 }; provMap.set(k, p); }
    p.totalTokens += num(totalTokens); p.count += num(count);
  };
  eachRow(db,
    "SELECT c.provider AS provider, c.model AS model, SUM(c.total) AS total, COUNT(*) AS cnt " +
    "FROM calls c WHERE c.failed = 0 AND c.has_usage = 1 AND c.provider <> '' GROUP BY c.provider, c.model", [],
    (r) => addProvider(r.provider, r.model ?? "", r.total, r.cnt));
  eachRow(db,
    "SELECT t.provider AS provider, t.model AS model, SUM(t.total) AS total, SUM(COALESCE(t.calls, 0)) AS cnt " +
    "FROM turns t WHERE t.provider <> '' AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.session_key = t.session_key) " +
    "GROUP BY t.provider, t.model", [],
    (r) => addProvider(r.provider, r.model ?? "", r.total, r.cnt));
  eachRow(db,
    "SELECT l.provider AS provider, l.model AS model, SUM(l.total) AS total, COUNT(*) AS n FROM ledger_entries l " +
    `WHERE l.kind IN ('${LEDGER_STAT_KINDS.join("','")}') AND l.provider <> '' GROUP BY l.provider, l.model`, [],
    (r) => addProvider(r.provider, r.model ?? "", r.total, r.n));
  const providers = [...provMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  // ── 今日 / 单日按小时汇总（旧 build 只在 range=today 或 from===to 时给） ──
  let hourly = null;
  let hourlyTargetDay = null;
  if (rangeKey === "today") hourlyTargetDay = today;
  else if (dayFrom && dayTo && dayFrom === dayTo) hourlyTargetDay = dayFrom;
  if (hourlyTargetDay) {
    const hMap = {};
    const hMMap = {};
    for (const f of hourFacts.values()) {
      if (f.day !== hourlyTargetDay) continue;
      const hh = String(f.hour).padStart(2, "0");
      let h = hMap[hh];
      if (!h) {
        h = { totalTokens: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0, cacheRead: 0, assistantCount: 0 };
        hMap[hh] = h;
      }
      h.totalTokens += f.total; h.cacheRead += f.cacheRead; h.assistantCount += f.assistantCount;
      h[f.bucket] += f.total;
      let mm = hMMap[hh];
      if (!mm) { mm = {}; hMMap[hh] = mm; }
      if (f.model !== "") {
        let me = mm[f.model];
        if (!me) { me = { totalTokens: 0, cacheRead: 0 }; mm[f.model] = me; }
        me.totalTokens += f.total; me.cacheRead += f.cacheRead;
      }
    }
    hourly = Array.from({ length: 24 }, (_, h) => {
      const hh = String(h).padStart(2, "0");
      const x = hMap[hh];
      return {
        hour: hh, totalTokens: x?.totalTokens || 0, desktop: x?.desktop || 0, channel: x?.channel || 0,
        bridge: x?.bridge || 0, background: x?.background || 0, sub: x?.sub || 0, ledger: x?.ledger || 0,
        cacheRead: x?.cacheRead || 0, assistantCount: x?.assistantCount || 0, models: hMMap[hh] || {},
      };
    });
  }

  // ── 消费金额估算（口径同旧 build：按日/模型取 token 四量；分时价按小时量结算） ──
  // 日级量与小时量都直接来自事实表（provider 非空才算价）
  const qtyKey = (day, provider, model) => day + "\u0000" + provider + "\u0000" + model;
  const addQty = (map, key, day, provider, model, hour, q) => {
    let e = map.get(key);
    if (!e) {
      e = hour == null
        ? { day, provider, model, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 }
        : { day, provider, model, hour, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
      map.set(key, e);
    }
    e.input += q.input; e.output += q.output; e.cacheRead += q.cacheRead; e.cacheWrite += q.cacheWrite;
    e.assistantCount += q.assistantCount;
  };
  const costDay = new Map();
  for (const f of dayFacts.values()) {
    if (!f.provider) continue;
    addQty(costDay, qtyKey(f.day, f.provider, f.model), f.day, f.provider, f.model, null, f);
  }
  const costHour = new Map();
  for (const f of hourFacts.values()) {
    if (!f.provider) continue;
    addQty(costHour, f.day + "\u0000" + f.hour + "\u0000" + f.provider + "\u0000" + f.model,
      f.day, f.provider, f.model, f.hour, f);
  }

  let estimatedCost = 0;
  for (const q of costDay.values()) {
    const price = prices[q.provider + "/" + q.model] || prices[q.model] || prices[modelLeaf(q.model)];
    if (!price) continue;
    if (Array.isArray(price.timeTiers) && price.timeTiers.length) {
      const slices = [];
      const covered = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assistantCount: 0 };
      for (let h = 0; h < 24; h += 1) {
        const hq = costHour.get(q.day + "\u0000" + h + "\u0000" + q.provider + "\u0000" + q.model);
        if (!hq) continue;
        slices.push([h, hq]);
        covered.input += hq.input; covered.output += hq.output; covered.cacheRead += hq.cacheRead;
        covered.cacheWrite += hq.cacheWrite; covered.assistantCount += hq.assistantCount;
      }
      if (slices.length) {
        const weekday = new Date(q.day + "T00:00:00").getDay();
        let sliceSum = 0;
        for (const [h, hq] of slices) sliceSum += calcCost(price, hq, { minutes: h * 60, weekday });
        estimatedCost += sliceSum;
        // 小时桶没覆盖到的余量（hour 为空的事实：at 无效的 legacy 行 / 没有 hour 的账本行）按基础四价结算 ——
        // 不能因为同一天有有效小时桶就把它丢掉（旧代码是逐会话决定走小时还是日合计）。
        const rest = {
          input: Math.max(0, q.input - covered.input),
          output: Math.max(0, q.output - covered.output),
          cacheRead: Math.max(0, q.cacheRead - covered.cacheRead),
          cacheWrite: Math.max(0, q.cacheWrite - covered.cacheWrite),
          assistantCount: Math.max(0, q.assistantCount - covered.assistantCount),
        };
        if (rest.input || rest.output || rest.cacheRead || rest.cacheWrite || rest.assistantCount) {
          estimatedCost += calcCost(price, rest);
        }
        continue;
      }
      // 该 (day, provider, model) 一个有效小时桶都没有（如 at 无效的 legacy 行）：退回日合计基础四价。
    }
    estimatedCost += calcCost(price, q);
  }

  // 按小时分摊消费金额（旧逻辑：只在 hTotal>0 时写入 cost）
  if (hourly && hourly.length > 0) {
    const hTotal = hourly.reduce((s, h) => s + (h.totalTokens || 0), 0);
    if (hTotal > 0) {
      for (const h of hourly) h.cost = +((h.totalTokens || 0) / hTotal * estimatedCost).toFixed(4);
    }
  }

  // ── analytics（旧 buildVisualAnalytics 形状） ──
  const canSplit = !F.model.length && !F.provider.length;
  const dayMap = new Map();
  const agMap = new Map();
  for (const e of dayFacts.values()) {
    const total = e.total;
    if (!total) continue; // 旧口径：过滤后合计为 0 的会话-日桶不进日表
    let day = dayMap.get(e.day);
    if (!day) { day = { date: e.day, totalTokens: 0, models: {}, kinds: {}, agents: {}, calls: 0 }; dayMap.set(e.day, day); }
    day.totalTokens += total;
    day.calls += e.assistantCount;
    if (e.model !== "") day.models[e.model] = (day.models[e.model] || 0) + total;
    if (canSplit) {
      day.kinds[e.bucket] = (day.kinds[e.bucket] || 0) + total;
      day.agents[e.agent] = (day.agents[e.agent] || 0) + total;
    }
    let ag = agMap.get(e.agent);
    if (!ag) { ag = { id: e.agent, totalTokens: 0, days: {} }; agMap.set(e.agent, ag); }
    ag.totalTokens += total;
    ag.days[e.day] = (ag.days[e.day] || 0) + total;
  }
  const analyticsDaily = [...dayMap.values()].sort((a, b) => a.date.localeCompare(b.date));

  const cellMap = new Map();
  for (const f of hourFacts.values()) {
    const key = f.day + "/" + f.hour;
    let cell = cellMap.get(key);
    if (!cell) { cell = { date: f.day, hour: f.hour, totalTokens: 0, models: {}, kinds: {}, agents: {}, calls: 0 }; cellMap.set(key, cell); }
    cell.totalTokens += f.total;
    cell.calls += f.assistantCount;
    if (f.model !== "") cell.models[f.model] = (cell.models[f.model] || 0) + f.total;
    if (canSplit && f.total) {
      cell.kinds[f.bucket] = (cell.kinds[f.bucket] || 0) + f.total;
      cell.agents[f.agent] = (cell.agents[f.agent] || 0) + f.total;
    }
  }
  const heatmap = [...cellMap.values()].sort((a, b) => a.date.localeCompare(b.date) || a.hour - b.hour);

  const mhMap = new Map();
  for (const cell of heatmap) {
    for (const [id, total] of Object.entries(cell.models)) {
      let m = mhMap.get(id);
      if (!m) { m = { id, totalTokens: 0, hours: Array(24).fill(0) }; mhMap.set(id, m); }
      m.hours[cell.hour] += total;
      m.totalTokens += total;
    }
  }

  // sessionCount（工单约定近似）：过滤范围内有有效用量的不同 turns.session_key 数 + 命中的不同 (agent,kind,day) 账本组合数
  const scTurns = one(db,
    "SELECT COUNT(DISTINCT t.session_key) AS n FROM turns t" + (tw.sql ? tw.sql + " AND " : " WHERE ") + "t.total > 0",
    tw.params);
  let scLedger = 0;
  if (lw) {
    const row = one(db,
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM ledger_entries l" + lw.sql + " GROUP BY l.agent, l.kind, l.day HAVING SUM(l.total) > 0)",
      lw.params);
    scLedger = num(row?.n);
  }
  const sessionCount = num(scTurns?.n) + scLedger;

  // 单轮大小分布：同一筛选集的全部 turns（不吃 minTokens / 排序 / 分页）。
  // 逐行取最小对象，不先 .all() 再整体 map（避免同时留两份行数组）。
  const turnPairs = [];
  eachRow(db, "SELECT t.model AS model, t.total AS totalTokens FROM turns t" + tw.sql, tw.params, (r) => {
    turnPairs.push({ model: r.model ?? "", totalTokens: num(r.totalTokens) });
  });
  const turnSize = summarizeTurns(turnPairs);

  const analytics = {
    granularity: "hour",
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sessionCount,
    daily: analyticsDaily,
    heatmap,
    canSplit,
    agents: [...agMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    modelHours: [...mhMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    hourlyTotal: heatmap.reduce((s, r) => s + r.totalTokens, 0),
    dailyTotal: analyticsDaily.reduce((s, r) => s + r.totalTokens, 0),
    turnSize,
  };

  // 明细（默认第 1 页 50 条）
  const { details } = collectDetailsSql({ db, F, dayFrom, dayTo, agentNames: names, allRows: false });

  return {
    analytics,
    agentNames: names,
    summary: {
      ...sums,
      cacheHitRate: hitRatePercent(sums.totalCacheRead, sums.totalInput + sums.totalCacheRead),
      estimatedCost,
      fxRate: fxRate || null,
      excludedTokens: Math.max(0, sums.totalTokens - (details?.sumTokens || 0)),
      excludedLedgerTokens: sums.totalLedger || 0,
      traffic: { ...shapeTraffic(trTotal), today: shapeTraffic(trByDay.get(today)) },
    },
    agents,
    models,
    modelOptions,
    providers,
    daily,
    hourly,
    details,
  };
}

// ── 只取明细（含 CSV 的 allRows 用法）：与 buildUsageReport 的 details 同口径 ──

export function buildUsageDetails({ store, agentNames = {}, params = {}, allRows = false } = {}) {
  if (!store || typeof store.open !== "function") throw new Error("buildUsageDetails 需要 usage store");
  const db = store.open();
  const p = params && typeof params === "object" ? params : {};
  const F = normalizeReportFilters(p);
  const { from: dayFrom, to: dayTo } = resolveDateRange(p.range || "all", F);
  const out = collectDetailsSql({ db, F, dayFrom, dayTo, agentNames: agentNames || {}, allRows });
  return { details: out.details, rows: out.rows };
}

// ── 逐次调用（替代从会话文件读的 turn-calls.readTurnCalls） ──

function emptyShell(seq, kind, filePath, fileExists) {
  return {
    ok: true,
    seq,
    kind,
    time: null,
    model: null,
    provider: null,
    filePath: filePath ?? null,
    fileExists: !!fileExists,
    totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    calls: 0, failedCalls: 0,
    elapsedMs: null,
    truncated: false,
    traffic: { upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0 },
    callList: [],
    fileSize: null,
    turnCount: null,
  };
}

function callRowToCall(c) {
  const upText = num(c.up_text), upImage = num(c.up_image), downText = num(c.down_text);
  return {
    time: c.at,
    model: c.model === "" ? null : c.model,
    provider: c.provider === "" ? null : c.provider,
    input: num(c.input), output: num(c.output), cacheRead: num(c.cache_read),
    cacheWrite: num(c.cache_write), reasoning: num(c.reasoning),
    totalTokens: num(c.total),
    failed: Number(c.failed) === 1,
    gapMs: c.gap_ms == null ? null : Number(c.gap_ms),
    traffic: { upText, upImage, downText, upload: upText + upImage, download: downText },
  };
}

export function readTurnCallsFromStore({ store, sessionKey, seq, log = () => {} } = {}) {
  try {
    if (!store || typeof store.open !== "function") return { ok: false, code: "NO_SESSION_FILE", message: "会话不存在" };
    const db = store.open();
    const key = sessionKey == null ? "" : String(sessionKey);
    if (!key) return { ok: false, code: "NO_SESSION_FILE", message: "会话不存在" };

    const sf = one(db,
      "SELECT key, agent, type, channel, file_path AS filePath, file_name AS fileName, mtime, size, " +
      "first_at AS firstAt, last_at AS lastAt, title, message_count AS messageCount, assistant_count AS assistantCount, " +
      "skipped_lines AS skippedLines, origin, updated_at AS updatedAt FROM session_files WHERE key = ?", [key]);

    // 账本伪会话：没有会话文件，旧 readTurnCalls 直接给 ledger 空壳
    if ((sf && sf.type === "ledger") || key.startsWith("__ledger__")) {
      return emptyShell(seq, "ledger", sf ? sf.filePath : null, false);
    }

    const turnCount = num(one(db, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ?", [key])?.n);
    if (!sf && turnCount === 0) return { ok: false, code: "NO_SESSION_FILE", message: "会话不存在" };

    const seqNum = Number(seq);
    const turn = Number.isFinite(seqNum) && seqNum >= 1
      ? one(db, "SELECT * FROM turns WHERE session_key = ? AND seq = ?", [key, seqNum])
      : null;
    if (!turn) return { ok: false, code: "TURN_NOT_FOUND", message: `该会话没有第 ${seq} 轮（共 ${turnCount} 轮）` };

    // 旧 legacy 行没有 calls 行：ok:true + callList 空（turns 行自己的汇总照常给）
    const callRows = all(db,
      "SELECT * FROM calls WHERE session_key = ? AND turn_no = ? ORDER BY call_no ASC LIMIT ?",
      [key, seqNum, CALL_LIMIT + 1]);
    const truncated = callRows.length > CALL_LIMIT;
    const callList = callRows.slice(0, CALL_LIMIT).map(callRowToCall);

    const filePath = sf ? sf.filePath : null;
    let fileExists = false;
    if (filePath) { try { fileExists = fs.existsSync(filePath); } catch { fileExists = false; } }

    return {
      ok: true,
      seq: seqNum,
      kind: "session",
      time: turn.at,
      model: turn.model === "" ? null : turn.model,
      provider: turn.provider === "" ? null : turn.provider,
      filePath,
      fileExists,
      totalTokens: num(turn.total), input: num(turn.input), output: num(turn.output),
      cacheRead: num(turn.cache_read), cacheWrite: num(turn.cache_write), reasoning: num(turn.reasoning),
      calls: num(turn.calls), failedCalls: num(turn.failed_calls),
      elapsedMs: turn.elapsed_ms == null ? null : Number(turn.elapsed_ms),
      truncated,
      traffic: shapeTraffic({ upText: turn.up_text, upImage: turn.up_image, downText: turn.down_text, downMedia: turn.down_media }),
      callList,
      fileSize: sf ? Number(sf.size) : null,
      turnCount,
    };
  } catch (e) {
    try { log?.warn?.("[token-tracker] readTurnCallsFromStore 读取失败：", e?.code || "", e?.message || e); } catch {}
    return { ok: false, code: "READ_FAILED", message: e?.message || String(e) };
  }
}

export default {
  buildUsageReport, buildUsageDetails, readTurnCallsFromStore,
  toList, resolveDateRange, normalizeReportFilters, encodeRows, ROW_COLS,
};
