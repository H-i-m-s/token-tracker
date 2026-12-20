// usage.sqlite 的预聚合层：把明细 calls / turns / ledger_entries 压成看板直接读的小表。
//
// 口径必须与 services/usage-report.js 的事实层一致：
//   · usage_facts：calls 合格行（failed=0 AND has_usage=1）+ 只属于“无 calls 的会话”的
//     legacy turns + ledger_entries（kind IN memory/utility），按
//     (day, hour, agent, bucket, model, provider) 聚合；hour 无值记 -1。
//   · traffic_daily：turns 的流量四列按 (day, agent, bucket, model, provider) 聚合。
//   · ledger_daily：ledger_entries（kind IN memory/utility）按
//     (day, agent, kind, model, provider) 聚合，供看板 sessionCount 的账本组数直接读；
//     增量由表上的触发器维护，这里的重建路径负责全量 / 按日回填。
// 本模块不导入 usage-schema，避免与 schema 迁移互相循环依赖。

const BUCKET_EXPR = (alias) =>
  `CASE ${alias}.type WHEN 'desktop' THEN 'desktop' WHEN 'bridge' THEN 'bridge' ` +
  `WHEN 'background' THEN 'background' WHEN 'sub' THEN 'sub' WHEN 'ledger' THEN 'ledger' ELSE 'channel' END`;

const LEDGER_INPUT_SQL =
  "SUM(CASE WHEN l.cache_read > 0 AND l.input >= l.cache_read THEN l.input - l.cache_read ELSE l.input END)";

const FACT_INSERT_SQL =
  "INSERT INTO usage_facts (day, hour, agent, bucket, model, provider, total, input, output, cache_read, cache_write, assistant) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

const TRAFFIC_INSERT_SQL =
  "INSERT INTO traffic_daily (day, agent, bucket, model, provider, up_text, up_image, down_text, down_media, " +
  "up_system, up_tools, up_conversation, up_requests) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

const LEDGER_DAILY_INSERT_SQL =
  "INSERT INTO ledger_daily (day, agent, kind, model, provider, total) VALUES (?, ?, ?, ?, ?, ?)";

const FACT_UPSERT_SQL =
  "INSERT INTO usage_facts (day, hour, agent, bucket, model, provider, total, input, output, cache_read, cache_write, assistant) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(day, hour, agent, bucket, model, provider) DO UPDATE SET " +
  "total = total + excluded.total, input = input + excluded.input, output = output + excluded.output, " +
  "cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write, " +
  "assistant = assistant + excluded.assistant";

const TRAFFIC_UPSERT_SQL =
  "INSERT INTO traffic_daily (day, agent, bucket, model, provider, up_text, up_image, down_text, down_media, " +
  "up_system, up_tools, up_conversation, up_requests) " +
  "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(day, agent, bucket, model, provider) DO UPDATE SET " +
  "up_text = up_text + excluded.up_text, up_image = up_image + excluded.up_image, " +
  "down_text = down_text + excluded.down_text, down_media = down_media + excluded.down_media, " +
  "up_system = up_system + excluded.up_system, up_tools = up_tools + excluded.up_tools, " +
  "up_conversation = up_conversation + excluded.up_conversation, up_requests = up_requests + excluded.up_requests";

const TRAFFIC_DELETE_IF_ZERO_SQL =
  "DELETE FROM traffic_daily WHERE day = ? AND agent = ? AND bucket = ? AND model = ? AND provider = ? " +
  "AND up_text = 0 AND up_image = 0 AND down_text = 0 AND down_media = 0 " +
  "AND up_system = 0 AND up_tools = 0 AND up_conversation = 0 AND up_requests = 0";

// 类型 → 事实/流量桶；与 BUCKET_EXPR 同映射。
export function bucketOfType(type) {
  switch (type) {
    case "desktop": return "desktop";
    case "bridge": return "bridge";
    case "background": return "background";
    case "sub": return "sub";
    case "ledger": return "ledger";
    default: return "channel";
  }
}

const DELETE_FACT_DAY_SQL = "DELETE FROM usage_facts WHERE day = ?";
const DELETE_TRAFFIC_DAY_SQL = "DELETE FROM traffic_daily WHERE day = ?";
const DELETE_LEDGER_DAY_SQL = "DELETE FROM ledger_daily WHERE day = ?";
const MARK_ALL_PENDING_SQL = [
  "INSERT OR IGNORE INTO summary_pending (day) SELECT DISTINCT day FROM turns",
  "INSERT OR IGNORE INTO summary_pending (day) SELECT DISTINCT day FROM calls",
  "INSERT OR IGNORE INTO summary_pending (day) SELECT DISTINCT day FROM ledger_entries",
];
const DELETE_PENDING_DAY_SQL = "DELETE FROM summary_pending WHERE day = ?";
const DAY_CHUNK = 400;

// v3 库（还没升级到 v4）没有 ledger_daily：重建路径遇到时只重建 v3 两张表，
// 等 3→4 迁移再从 ledger_entries 回填小表。
function hasLedgerDaily(db) {
  try {
    return !!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'ledger_daily'").get();
  } catch {
    return false;
  }
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function localHourOf(ts) {
  const d = ts ? new Date(ts) : null;
  return d && !isNaN(d.getTime()) ? d.getHours() : null;
}

// 与 buildUsageReport 旧实现相同：null 表示无小时（入库 -1）；非数字归 0（与 num(v) 同口径）。
function rawHour(v) {
  if (v == null) return -1;
  const n = Number(v);
  return Number.isFinite(n) ? Math.floor(n) : 0;
}

const text = (v) => (v == null ? "" : String(v));
const cleanDays = (days) => [...new Set(
  (Array.isArray(days) ? days : []).map((d) => (d == null ? "" : String(d))).filter((d) => d !== ""),
)];

function addFact(map, day, hour, agent, bucket, model, provider, total, input, output, cacheRead, cacheWrite, assistant) {
  const d = text(day);
  const b = text(bucket);
  const a = text(agent);
  const m = text(model);
  const p = text(provider);
  const key = d + "\u0000" + hour + "\u0000" + a + "\u0000" + b + "\u0000" + m + "\u0000" + p;
  let e = map.get(key);
  if (!e) {
    e = {
      day: d, hour, agent: a, bucket: b, model: m, provider: p,
      total: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, assistant: 0,
    };
    map.set(key, e);
  }
  e.total += num(total); e.input += num(input); e.output += num(output);
  e.cache_read += num(cacheRead); e.cache_write += num(cacheWrite); e.assistant += num(assistant);
}

function addTraffic(map, day, agent, bucket, model, provider, upText, upImage, downText, downMedia, upSystem, upTools, upConversation, upRequests) {
  const d = text(day);
  const a = text(agent);
  const b = text(bucket);
  const m = text(model);
  const p = text(provider);
  const key = d + "\u0000" + a + "\u0000" + b + "\u0000" + m + "\u0000" + p;
  let e = map.get(key);
  if (!e) {
    e = {
      day: d, agent: a, bucket: b, model: m, provider: p,
      up_text: 0, up_image: 0, down_text: 0, down_media: 0,
      up_system: 0, up_tools: 0, up_conversation: 0, up_requests: 0,
    };
    map.set(key, e);
  }
  e.up_text += num(upText); e.up_image += num(upImage);
  e.down_text += num(downText); e.down_media += num(downMedia);
  e.up_system += num(upSystem); e.up_tools += num(upTools);
  e.up_conversation += num(upConversation); e.up_requests += num(upRequests);
}

function addLedger(map, day, agent, kind, model, provider, total) {
  const d = text(day);
  const a = text(agent);
  const k = text(kind);
  const m = text(model);
  const p = text(provider);
  const key = d + "\u0000" + a + "\u0000" + k + "\u0000" + m + "\u0000" + p;
  let e = map.get(key);
  if (!e) {
    e = { day: d, agent: a, kind: k, model: m, provider: p, total: 0 };
    map.set(key, e);
  }
  e.total += num(total);
}

function scopeCond(alias, days, hasWhere) {
  if (days === null) return { sql: "", params: [] };
  return {
    sql: (hasWhere ? " AND " : " WHERE ") + `${alias}.day IN (` + days.map(() => "?").join(",") + ")",
    params: days.slice(),
  };
}

// 拆账列只在 v5 库里存在；v2→v3 重建路径可能面对还没升到 v5 的旧 turns 表，缺列时按 0 计（未测量）。
function turnsHaveBreakdown(db) {
  try {
    const cols = new Set(db.prepare("PRAGMA table_info(turns)").all().map((r) => String(r.name)));
    return cols.has("up_system") && cols.has("up_tools") && cols.has("up_conversation") && cols.has("up_requests");
  } catch {
    return false;
  }
}

// days === null 全量；否则只读取这些 day 的原始行并返回对应汇总 Map。
function buildSummaryScope(db, days) {
  const facts = new Map();
  const traffic = new Map();
  const ledger = new Map();

  // 1) calls 合格事实
  {
    const w = scopeCond("c", days, true);
    const st = db.prepare(
      "SELECT c.day AS day, c.hour AS hour, c.agent AS agent, " + BUCKET_EXPR("c") + " AS bucket, " +
      "c.model AS model, c.provider AS provider, SUM(c.total) AS total, SUM(c.input) AS input, " +
      "SUM(c.output) AS output, SUM(c.cache_read) AS cache_read, SUM(c.cache_write) AS cache_write, COUNT(*) AS assistant " +
      "FROM calls c WHERE c.failed = 0 AND c.has_usage = 1" + w.sql +
      " GROUP BY c.day, c.hour, c.agent, " + BUCKET_EXPR("c") + ", c.model, c.provider",
    );
    for (const r of st.iterate(...w.params)) {
      addFact(facts, r.day, rawHour(r.hour), r.agent, r.bucket, r.model, r.provider,
        r.total, r.input, r.output, r.cache_read, r.cache_write, r.assistant);
    }
  }

  // 2) legacy turns 兜底：只给 calls 表里完全没有该 session_key 的会话
  {
    const w = scopeCond("t", days, true);
    const st = db.prepare(
      "SELECT t.day AS day, t.at AS at, t.agent AS agent, " + BUCKET_EXPR("t") + " AS bucket, " +
      "t.model AS model, t.provider AS provider, SUM(t.total) AS total, " +
      "SUM(MAX(COALESCE(t.input, 0) - COALESCE(t.cache_read, 0), 0)) AS input, SUM(COALESCE(t.output, 0)) AS output, " +
      "SUM(COALESCE(t.cache_read, 0)) AS cache_read, SUM(COALESCE(t.cache_write, 0)) AS cache_write, " +
      "SUM(COALESCE(t.calls, 0)) AS assistant " +
      "FROM turns t WHERE NOT EXISTS (SELECT 1 FROM calls c WHERE c.session_key = t.session_key)" + w.sql +
      " GROUP BY t.day, t.at, t.agent, " + BUCKET_EXPR("t") + ", t.model, t.provider",
    );
    for (const r of st.iterate(...w.params)) {
      const hour = localHourOf(r.at);
      addFact(facts, r.day, hour == null ? -1 : hour, r.agent, r.bucket, r.model, r.provider,
        r.total, r.input, r.output, r.cache_read, r.cache_write, r.assistant);
    }
  }

  // 3) 账本 memory / utility
  {
    const w = scopeCond("l", days, true);
    const st = db.prepare(
      "SELECT l.day AS day, l.hour AS hour, l.agent AS agent, l.model AS model, l.provider AS provider, " +
      "SUM(l.total) AS total, " + LEDGER_INPUT_SQL + " AS input, SUM(l.output) AS output, " +
      "SUM(l.cache_read) AS cache_read, SUM(l.cache_write) AS cache_write, COUNT(*) AS assistant " +
      "FROM ledger_entries l WHERE l.kind IN ('memory', 'utility')" + w.sql +
      " GROUP BY l.day, l.hour, l.agent, l.model, l.provider",
    );
    for (const r of st.iterate(...w.params)) {
      addFact(facts, r.day, rawHour(r.hour), r.agent, "ledger", r.model, r.provider,
        r.total, r.input, r.output, r.cache_read, r.cache_write, r.assistant);
    }
    // 账本分组小表：不吃 hour，带上 kind 作为维度（与看板 sessionCount 的 (agent,kind,day) 分组口径一致）。
    const stL = db.prepare(
      "SELECT l.day AS day, l.agent AS agent, l.kind AS kind, l.model AS model, l.provider AS provider, " +
      "SUM(l.total) AS total FROM ledger_entries l WHERE l.kind IN ('memory', 'utility')" + w.sql +
      " GROUP BY l.day, l.agent, l.kind, l.model, l.provider",
    );
    for (const r of stL.iterate(...w.params)) {
      addLedger(ledger, r.day, r.agent, r.kind, r.model, r.provider, r.total);
    }
  }

  // 4) 流量：只来自 turns
  {
    const w = scopeCond("t", days, false);
    const breakdownCols = turnsHaveBreakdown(db)
      ? "SUM(t.up_system) AS up_system, SUM(t.up_tools) AS up_tools, " +
        "SUM(t.up_conversation) AS up_conversation, SUM(t.up_requests) AS up_requests "
      : "0 AS up_system, 0 AS up_tools, 0 AS up_conversation, 0 AS up_requests ";
    const st = db.prepare(
      "SELECT t.day AS day, t.agent AS agent, " + BUCKET_EXPR("t") + " AS bucket, " +
      "t.model AS model, t.provider AS provider, SUM(t.up_text) AS up_text, SUM(t.up_image) AS up_image, " +
      "SUM(t.down_text) AS down_text, SUM(t.down_media) AS down_media, " + breakdownCols +
      "FROM turns t" + w.sql +
      " GROUP BY t.day, t.agent, " + BUCKET_EXPR("t") + ", t.model, t.provider",
    );
    for (const r of st.iterate(...w.params)) {
      addTraffic(traffic, r.day, r.agent, r.bucket, r.model, r.provider,
        r.up_text, r.up_image, r.down_text, r.down_media,
        r.up_system, r.up_tools, r.up_conversation, r.up_requests);
    }
  }

  return { facts, traffic, ledger };
}

function insertMaps(db, facts, traffic, ledger) {
  const insF = db.prepare(FACT_INSERT_SQL);
  let factRows = 0;
  for (const e of facts.values()) {
    insF.run(e.day, e.hour, e.agent, e.bucket, e.model, e.provider,
      e.total, e.input, e.output, e.cache_read, e.cache_write, e.assistant);
    factRows += 1;
  }
  const insT = db.prepare(TRAFFIC_INSERT_SQL);
  let trafficRows = 0;
  for (const e of traffic.values()) {
    // 全零流量组不落行（看板按缺省 0 展示）；增量加减后归零也会删行，保证两边表形态一致。
    if (!e.up_text && !e.up_image && !e.down_text && !e.down_media &&
        !e.up_system && !e.up_tools && !e.up_conversation && !e.up_requests) continue;
    insT.run(e.day, e.agent, e.bucket, e.model, e.provider,
      e.up_text, e.up_image, e.down_text, e.down_media,
      e.up_system, e.up_tools, e.up_conversation, e.up_requests);
    trafficRows += 1;
  }
  let ledgerRows = 0;
  if (ledger.size) {
    const insL = db.prepare(LEDGER_DAILY_INSERT_SQL);
    for (const e of ledger.values()) {
      // 组内合计为 0 不落行（与触发器归零删行同口径）。
      if (!e.total) continue;
      insL.run(e.day, e.agent, e.kind, e.model, e.provider, e.total);
      ledgerRows += 1;
    }
  }
  return { facts: factRows, traffic: trafficRows, ledger: ledgerRows };
}

/**
 * 事务内把若干条事实增量按主键 UPSERT 累加（只加不重建）。
 * rows: {day,hour,agent,bucket,model,provider,total,input,output,cacheRead,cacheWrite,assistant}
 */
export function applyFactDeltasTx(db, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const up = db.prepare(FACT_UPSERT_SQL);
  let n = 0;
  for (const r of rows) {
    up.run(
      text(r.day), r.hour == null ? -1 : num(r.hour), text(r.agent), text(r.bucket), text(r.model), text(r.provider),
      num(r.total), num(r.input), num(r.output), num(r.cacheRead), num(r.cacheWrite), num(r.assistant),
    );
    n += 1;
  }
  return n;
}

/**
 * 事务内把流量增减量按主键 UPSERT 累加；任何键八列归零就删行（与全量重建跳过全零组一致）。
 * rows: {day,agent,bucket,model,provider,upText,upImage,downText,downMedia,upSystem,upTools,upConversation,upRequests}（值可负）
 */
export function applyTrafficDeltasTx(db, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  const up = db.prepare(TRAFFIC_UPSERT_SQL);
  const del = db.prepare(TRAFFIC_DELETE_IF_ZERO_SQL);
  let n = 0;
  for (const r of rows) {
    const upText = num(r.upText), upImage = num(r.upImage), downText = num(r.downText), downMedia = num(r.downMedia);
    const upSystem = num(r.upSystem), upTools = num(r.upTools), upConversation = num(r.upConversation), upRequests = num(r.upRequests);
    if (!upText && !upImage && !downText && !downMedia &&
        !upSystem && !upTools && !upConversation && !upRequests) continue;
    const day = text(r.day), agent = text(r.agent), bucket = text(r.bucket), model = text(r.model), provider = text(r.provider);
    up.run(day, agent, bucket, model, provider, upText, upImage, downText, downMedia,
      upSystem, upTools, upConversation, upRequests);
    del.run(day, agent, bucket, model, provider);
    n += 1;
  }
  return n;
}

/**
 * 在调用方已经开启的事务里全量重建汇总表（usage_facts / traffic_daily / ledger_daily），并清空 summary_pending。
 * @returns {{facts: number, traffic: number, ledger: number, days: number|null}}
 */
export function rebuildSummaryAllTx(db) {
  const withLedger = hasLedgerDaily(db);
  db.exec("DELETE FROM usage_facts");
  db.exec("DELETE FROM traffic_daily");
  if (withLedger) db.exec("DELETE FROM ledger_daily");
  db.exec("DELETE FROM summary_pending");
  const { facts, traffic, ledger } = buildSummaryScope(db, null);
  const counts = insertMaps(db, facts, traffic, withLedger ? ledger : new Map());
  return { ...counts, days: null };
}

/**
 * 在调用方已经开启的事务里按日重建：先删这些天的汇总行，再从原始表明细重算。
 * @returns {{facts: number, traffic: number, ledger: number, days: number}}
 */
export function rebuildSummaryDaysTx(db, days) {
  const clean = cleanDays(days);
  if (!clean.length) return { facts: 0, traffic: 0, ledger: 0, days: 0 };
  const withLedger = hasLedgerDaily(db);
  const delF = db.prepare(DELETE_FACT_DAY_SQL);
  const delT = db.prepare(DELETE_TRAFFIC_DAY_SQL);
  const delL = withLedger ? db.prepare(DELETE_LEDGER_DAY_SQL) : null;
  let facts = 0;
  let traffic = 0;
  let ledger = 0;
  for (let i = 0; i < clean.length; i += DAY_CHUNK) {
    const chunk = clean.slice(i, i + DAY_CHUNK);
    for (const d of chunk) {
      delF.run(d);
      delT.run(d);
      delL?.run(d);
    }
    const maps = buildSummaryScope(db, chunk);
    const counts = insertMaps(db, maps.facts, maps.traffic, withLedger ? maps.ledger : new Map());
    facts += counts.facts;
    traffic += counts.traffic;
    ledger += counts.ledger;
  }
  return { facts, traffic, ledger, days: clean.length };
}

/** 把某个会话替换/删除后受影响的 day 标进 pending（调用方负责事务）。 */
export function markAllSummaryPendingTx(db) {
  for (const sql of MARK_ALL_PENDING_SQL) db.exec(sql);
}

/** store 级入口：全量重建汇总，单事务。 */
export function rebuildSummaryAll(store) {
  if (!store || typeof store.transaction !== "function" || typeof store.open !== "function") {
    throw new Error("rebuildSummaryAll 需要 usage store");
  }
  return store.transaction(() => rebuildSummaryAllTx(store.open()));
}

/** store 级入口：按日重建并清掉这些天的 pending，单事务。 */
export function rebuildSummaryDays(store, days) {
  if (!store || typeof store.transaction !== "function" || typeof store.open !== "function") {
    throw new Error("rebuildSummaryDays 需要 usage store");
  }
  const clean = cleanDays(days);
  if (!clean.length) return { facts: 0, traffic: 0, ledger: 0, days: 0 };
  return store.transaction(() => {
    const db = store.open();
    const res = rebuildSummaryDaysTx(db, clean);
    const del = db.prepare(DELETE_PENDING_DAY_SQL);
    for (const d of clean) del.run(d);
    return res;
  });
}

export default { rebuildSummaryAll, rebuildSummaryDays, rebuildSummaryAllTx, rebuildSummaryDaysTx, markAllSummaryPendingTx, applyFactDeltasTx, applyTrafficDeltasTx, bucketOfType };
