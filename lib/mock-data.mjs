// Mock data shaped exactly like the v1 bus contracts.
// Used for UI development / smoke tests when the v1 bridge is not ready.

export const MOCK_AGENT_NAMES = {
  coding: "coding",
  main: "main",
  backend: "backend",
  frontend: "frontend",
  review: "review",
};

export const NOW = Date.now();

export function snapTimestamp(minutesAgo = 0) {
  return NOW - minutesAgo * 60 * 1000;
}

export function mockRealtime() {
  return {
    lastTps: 847,
    avgTps: 620,
    contextPercent: 68,
    contextTokens: 12400,
    contextWindow: 64000,
    model: "deepseek-v4-flash",
    agentName: "coding",
    agentId: "coding",
    lastTotalTokens: 2048,
    lastCost: 0.0032,
    updatedAt: snapTimestamp(2),
  };
}

export function mockBalances() {
  return [
    { provider: "DeepSeek", status: "ok", type: "deepseek", display: "¥42.50", used: 2150, limit: 5000, remain: 2850, updatedAt: snapTimestamp(5) },
    { provider: "GLM", status: "ok", type: "glm", display: "¥18.20", used: 1820, limit: 5000, remain: 3180, updatedAt: snapTimestamp(5) },
    { provider: "MiniMax", status: "ok", type: "minimax", display: "¥6.40", used: 640, limit: 2000, remain: 1360, updatedAt: snapTimestamp(6) },
    { provider: "商汤 TokenPlan", status: "ok", type: "sensenova", display: "8.2K / 50K 积分", used: 8200, limit: 50000, remain: 41800, updatedAt: snapTimestamp(4) },
    { provider: "火山方舟", status: "ok", type: "volcengine", display: "¥42.50", used: 78300, limit: 100000, remain: 21700, updatedAt: snapTimestamp(5) },
    { provider: "OpenCode Go", status: "ok", type: "opencode-go", display: "$3.12 / $60.00", used: 3.12, limit: 60, remain: 56.88, updatedAt: snapTimestamp(3) },
  ];
}

export function mockSummary() {
  return {
    totalTokens: 1247000,
    inputTokens: 487000,
    outputTokens: 760000,
    cacheHitRate: 32,
    estimatedCost: 8.42,
    agentCount: 6,
    // 流量样例（字节）：与引擎看板的 summary.traffic 同形，含今日一份。
    // mockDashboard 会用真实行重算并覆盖这两组数，这里只是给单独取 summary 的地方一个合理值。
    traffic: {
      ...shapeTraffic({ upText: 612000, upImage: 310432, downText: 23800, downMedia: 1048576 }),
      today: shapeTraffic({ upText: 96000, upImage: 155216, downText: 3200, downMedia: 1048576 }),
    },
  };
}

// ── 流量（上传 / 下载字节）样例 ──
// 上传主要是上下文（几十 KB），下载是模型新写出来的文本（几 KB），偶尔带一张图或一段生成媒体。
const TRAFFIC_KEYS = ["upText", "upImage", "downText", "downMedia"];
function mockTrafficOf(i) {
  return {
    upText: 18400 + (i % 9) * 3200,
    upImage: i % 7 === 0 ? 155216 : 0,
    downText: 900 + (i % 5) * 420,
    downMedia: i % 11 === 0 ? 1048576 : 0,
  };
}
function shapeTraffic(t) {
  const upText = Number(t?.upText) || 0, upImage = Number(t?.upImage) || 0;
  const downText = Number(t?.downText) || 0, downMedia = Number(t?.downMedia) || 0;
  const upload = upText + upImage, download = downText + downMedia;
  return { upText, upImage, downText, downMedia, upload, download, total: upload + download };
}
function sumTraffic(list) {
  const acc = { upText: 0, upImage: 0, downText: 0, downMedia: 0 };
  for (const t of list) for (const k of TRAFFIC_KEYS) acc[k] += Number(t?.[k]) || 0;
  return acc;
}
// 与引擎看板同一个日期口径（Asia/Shanghai 的 en-CA 日期）。
const MOCK_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" });

export function mockSnapshot() {
  return {
    realtime: mockRealtime(),
    balances: mockBalances(),
    agentNames: MOCK_AGENT_NAMES,
    updatedAt: NOW,
  };
}

export function mockDashboardRows(range = "today") {
  const base = range === "today" ? 24 : range === "week" ? 7 * 8 : range === "month" ? 30 : 12;
  const rows = [];
  const models = ["deepseek-v4-flash", "deepseek-v4-pro", "glm-5.2", "minimax-text-01", "sensenova-6.8-flash-lite"];
  const agents = ["coding", "main", "backend", "frontend", "review"];
  const providers = ["DeepSeek", "GLM", "MiniMax", "商汤", "火山方舟"];
  for (let i = 0; i < base; i++) {
    const m = models[i % models.length];
    const a = agents[i % agents.length];
    const p = providers[i % providers.length];
    rows.push({
      time: new Date(NOW - i * 4 * 60 * 1000).toISOString(),
      agent: a,
      agentName: MOCK_AGENT_NAMES[a],
      provider: p,
      model: m,
      totalTokens: 1200 + (i % 5) * 450 + Math.floor(Math.random() * 300),
      inputTokens: 700 + (i % 4) * 200,
      outputTokens: 500 + (i % 4) * 250,
      cost: Number((0.02 + (i % 7) * 0.005).toFixed(4)),
      traffic: shapeTraffic(mockTrafficOf(i)),
    });
  }
  return rows;
}

export function mockDashboard(range = "today") {
  const rows = mockDashboardRows(range);
  const agents = Array.from(new Set(rows.map((r) => r.agent))).map((id) => ({ id, totalTokens: rows.filter((r) => r.agent === id).reduce((s, r) => s + r.totalTokens, 0) }));
  const models = Array.from(new Set(rows.map((r) => r.model)));
  const providers = Array.from(new Set(rows.map((r) => r.provider)));
  // 每日一行：date + totalTokens + 与引擎 daily 同形的空字段 + traffic；日期取与引擎一致的 Asia/Shanghai。
  const byDay = new Map();
  for (const r of rows) {
    const day = MOCK_DAY.format(new Date(r.time));
    if (!byDay.has(day)) byDay.set(day, { date: day, totalTokens: 0, desktop: 0, channel: 0, bridge: 0, background: 0, sub: 0, ledger: 0, cacheRead: 0, assistantCount: 0, traffic: { upText: 0, upImage: 0, downText: 0, downMedia: 0 } });
    const d = byDay.get(day);
    d.totalTokens += r.totalTokens;
    d.desktop += r.totalTokens;
    d.assistantCount += 1;
    for (const k of TRAFFIC_KEYS) d.traffic[k] += r.traffic[k];
  }
  const daily = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).map((d) => ({ ...d, traffic: shapeTraffic(d.traffic) }));
  const todayKey = MOCK_DAY.format(new Date(NOW));
  const summary = mockSummary();
  summary.traffic = {
    ...shapeTraffic(sumTraffic(rows.map((r) => r.traffic))),
    today: shapeTraffic(sumTraffic(rows.filter((r) => MOCK_DAY.format(new Date(r.time)) === todayKey).map((r) => r.traffic))),
  };
  return { summary, rows, agents, models, providers, daily };
}

export function mockBalance() {
  return { balances: mockBalances() };
}

export const DEFAULT_SETTINGS = {
  scanInterval: 60,
  highUsageThreshold: 30000,
  balanceApis: {
    deepseek: { enabled: true },
    glm: { enabled: false },
    minimax: { enabled: false },
    sensenova: { enabled: true, token: "" },
    volcengine: { enabled: false, token: "" },
    opencodeGo: { enabled: true, workspace: "", cookie: "" },
  },
  display: {
    density: "compact",
    // 与设置默认值同形（中文单位制）：mock 预览看到的数字写法跟真机默认一致。
    units: "zh",
    stack: false,
    colorScheme: "auto",
  },
};

export function mockSettings() {
  return { ...DEFAULT_SETTINGS };
}

let mutableMockSettings = mockSettings();

export function readMockSettings() {
  return mutableMockSettings;
}

export function writeMockSettings(patch) {
  mutableMockSettings = { ...mutableMockSettings, ...patch };
  return mutableMockSettings;
}
