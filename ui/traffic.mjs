// 「流量」视图、卡片「流量总消耗」格与消费明细轮次详情的纯逻辑层。
// 不碰 DOM、不读全局状态，单测直接覆盖这一层；怎么画、怎么排由调用方决定。
//
// 数据口径（引擎侧 runtime/engine/services/traffic.js）：
//   upText   文本上传（上下文按请求体 JSON 序列化字节 + 图片 data URL 外壳 + 每次调用的系统提示基线）
//   upImage  图片上传（base64 字节 + data URL 外壳）
//   downText 文本下载（模型输出，含思考、工具调用参数与 SSE 流式协议外壳）
//   downMedia 生成媒体下载
//   失败 / 取消 / 被换线的尝试同样计入（按同一口径）
// 这里只做「兜底 + 格式化 + 排版素材」，不重算口径：
// 合计类字段（upload / download / total）以后端给的为准，缺了才由分项相加。

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

// 负值、NaN、非数字一律按 0 —— 页面上没有「-3 B」这种东西。
function bytesOf(value) {
  const v = Number(value);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

function givenBytes(value, fallback) {
  if (value == null) return fallback;
  const v = Number(value);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function trimFixed(size, decimals) {
  let s = size.toFixed(decimals);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s;
}

/**
 * 字节数的展示文本。1024 进制，单位 B / KB / MB / GB / TB。
 *   < 1024     整数 B（0 → "0 B"）
 *   其余       1~2 位小数：不足 10 给两位，10 及以上一位，尾随零去掉（1.20 → 1.2）。
 * 非数字、负数按 0。
 */
export function formatBytes(n) {
  const v = bytesOf(n);
  if (v < 1024) return `${Math.round(v)} B`;
  let unit = 0;
  let size = v;
  while (size >= 1024 && unit < BYTE_UNITS.length - 1) {
    size /= 1024;
    unit++;
  }
  let text = trimFixed(size, size < 10 ? 2 : 1);
  // 四舍五入把 1023.97 KB 顶成 1024 时再进一档，不留 "1024 KB" 这种写法。
  if (Number(text) >= 1024 && unit < BYTE_UNITS.length - 1) {
    size /= 1024;
    unit++;
    text = trimFixed(size, size < 10 ? 2 : 1);
  }
  return `${text} ${BYTE_UNITS[unit]}`;
}

/** 把一份流量对象（summary / daily.traffic / turn.traffic / call.traffic）补齐成七个数值，缺字段按 0。 */
export function trafficOf(raw) {
  const upText = bytesOf(raw?.upText);
  const upImage = bytesOf(raw?.upImage);
  const downText = bytesOf(raw?.downText);
  const downMedia = bytesOf(raw?.downMedia);
  const upload = givenBytes(raw?.upload, upText + upImage);
  const download = givenBytes(raw?.download, downText + downMedia);
  const total = givenBytes(raw?.total, upload + download);
  return { upText, upImage, downText, downMedia, upload, download, total };
}

/**
 * dashboard.summary.traffic 的取数。
 * 旧数据 / 还没有流量字段时返回 null —— 界面据此显示「—」而不是假装是 0。
 */
export function summaryTraffic(summary) {
  const t = summary?.traffic;
  if (!t || typeof t !== "object") return null;
  return trafficOf(t);
}

/**
 * 每日流量序列：与 daily 同日期集合，按日期升序（同日保持原相对顺序，排序稳定）。
 * 缺 traffic 的旧行按全 0 计；脏行（null / 非对象）丢掉。
 */
export function trafficSeries(daily) {
  const rows = Array.isArray(daily) ? daily : [];
  return rows
    .filter((row) => row && typeof row === "object")
    .map((row) => ({ date: row.date == null ? "" : String(row.date), ...trafficOf(row.traffic) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

// 堆叠柱自下而上的四段；color 是 CSS 变量名（值在 token-tracker.css 的 .tt-traffic 上）。
// 上传两类同一色系深浅，下载两类另一色系深浅 —— 一眼分得出上下行。
export const TRAFFIC_SEGMENTS = [
  { key: "upText", label: "文本上传", color: "--tt-tf-up-text" },
  { key: "upImage", label: "图片上传", color: "--tt-tf-up-image" },
  { key: "downText", label: "文本下载", color: "--tt-tf-down-text" },
  { key: "downMedia", label: "生成媒体下载", color: "--tt-tf-down-media" },
];

/** 某一天的四段数值（自下而上的顺序），画柱与图例共用这一份。 */
export function trafficSegments(day) {
  const d = trafficOf(day);
  return TRAFFIC_SEGMENTS.map((seg) => ({ ...seg, value: d[seg.key] }));
}

/** 「上传 X · 下载 Y」：轮次详情与调用行共用一句。 */
export function trafficLine(raw) {
  const t = trafficOf(raw);
  return `上传 ${formatBytes(t.upload)} · 下载 ${formatBytes(t.download)}`;
}

/** 柱子悬停浮层的文案（hover-tip 按行拆）。没数据的天不应调用它。 */
export function trafficTip(day) {
  const t = trafficOf(day);
  const date = day?.date ? String(day.date) : "";
  return [
    date,
    `文本上传 ${formatBytes(t.upText)}`,
    `图片上传 ${formatBytes(t.upImage)}`,
    `文本下载 ${formatBytes(t.downText)}`,
    `生成媒体下载 ${formatBytes(t.downMedia)}`,
    `上传合计 ${formatBytes(t.upload)}`,
    `下载合计 ${formatBytes(t.download)}`,
    `总合计 ${formatBytes(t.total)}`,
  ].filter(Boolean).join("\n");
}

/**
 * 横轴日期刻度的下标抽稀：至多约 maxLabels 个，首日必标；末日离上一个刻度够远才补，
 * 太近就不补（免得两个标签叠在一起）。
 */
export function dateTicks(count, maxLabels = 8) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const cap = Math.max(1, Math.floor(Number(maxLabels) || 1));
  if (!n) return [];
  if (n === 1) return [0];
  const step = Math.max(1, Math.ceil(n / cap));
  const out = [];
  for (let i = 0; i < n; i += step) out.push(i);
  const last = n - 1;
  if (out[out.length - 1] !== last && last - out[out.length - 1] >= Math.ceil(step / 2)) out.push(last);
  return out;
}

// 纵轴上限：往上取到 2 的幂 × 1024 的整数次幂（1/2/4/8/16/…/512 × B/KB/MB/…）。
// 这样四等分后的刻度（3/4、1/2、1/4）仍是整的字节倍数，格式化成字也干净。
const AXIS_STEPS = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
export function trafficAxisMax(peak) {
  const v = bytesOf(peak);
  if (v <= 0) return 1;
  let unit = 1;
  while (unit * 1024 <= v && unit < 1024 ** (BYTE_UNITS.length - 1)) unit *= 1024;
  const mantissa = v / unit;
  const step = AXIS_STEPS.find((s) => s >= mantissa) ?? Math.ceil(mantissa);
  return step * unit;
}
