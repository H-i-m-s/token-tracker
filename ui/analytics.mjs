import { splitRow } from './board-layout.mjs';
import { h, fmtPct } from './components.mjs';
import { getCurrency, moneyCode, moneyHint, formatMoney } from './currency.mjs';
import { setValue, setLabel, rollDirection, labelStops } from './digit-roll.mjs';
import { scaleText } from './units.mjs';
import { asList, pickValues, modsOf } from './selection.mjs';
import { splineCurve, splineValueAt } from './curve.mjs';
import { upgradeTitles } from './hover-tip.mjs';
import { getFlowStack } from './flow-stack.mjs';
import { formatBytes, summaryTraffic } from './traffic.mjs';

const COLORS = ['#d1b477', '#7ea3cf', '#81b4a1', '#c68487', '#aa97c8', '#a7b779', '#bd987b', '#8897aa'];

// 减少动效：这条偏好在这份文件里只有图例高度/位置两处动效需要问它，不单独抽工具模块。
const prefersReducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
// 图例高度过渡与逐项位移同长，跟 CSS 那条 height 过渡、曲线那条 d 过渡对齐。
const LEGEND_MS = 260;

// Use one scale for every visible row: equal daily usage gets equal intensity.
export function activityLevel(value, peak) {
  if (!(value > 0) || !(peak > 0)) return 0;
  const ratio = value / peak;
  return ratio < .01 ? 1 : ratio < .05 ? 2 : ratio < .2 ? 3 : ratio < .5 ? 4 : 5;
}

// 这一页的版面：数字与单位之间留一个空格（两套单位制都留）；不够最小档就写原数。
// 单位制见 ui/units.mjs：中文「260.92 亿」，英文「26.09 B」。
export function compact(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return scaleText(n, { space: ' ', plain: (v) => Math.round(v).toLocaleString('zh-CN') });
}

// 日均 = 合计 ÷ 所选范围的日历天数。
//
// 分母取 calendarDays 的跨度（含中间没记录的空白日），不取“有记录的天数”：
// 日图的横轴就是这个跨度，零用量那天在图上占一格，除它才对得上眼前的图；
// 除“有记录的天”会得到一个比屏幕上任何数都大的速率，而那个集合在界面上看不见。
// 天数不合法（0 天、NaN）时返回 null，交给 compact 写「—」，不能吐 Infinity 或 NaN。
export function dailyAverage(total, days) {
  const n = Number(total), d = Number(days);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return null;
  return n / d;
}

// 色带图的堆叠边界：图例自左向右 = 堆叠自上而下，所以第 0 层在最上面。
// 第 k 层的上边界是第 k..末尾各层逐列相加（它的贴顶高度），下边界是第 k+1..末尾各层逐列相加
//（最后一层贴底，下边界恒 0；第 0 层的下边界就是第 1 层的上边界）。
// 某层缺这一列（数组比列数短、或格子里是空）按 0 算，不能变成 NaN 把整条边抹掉。
// 这组边界只用来画几何：hud 读数与图例数值仍取各层自己的量，不是累计坐标。
// 抽成导出函数是为了让测试直接核边界口径——画图那里用的就是它。
const columnValue = (values, k) => {
  const v = values ? values[k] : 0;
  return Number.isFinite(v) ? v : 0;
};

export function stackBands(layerValues, count) {
  const n = Math.max(0, Number(count) || 0);
  const layers = [...layerValues].reverse();
  const bands = new Array(layers.length);
  let below = new Array(n).fill(0);      // 这一层下面各层之和，也就是它的下边界
  for (let i = 0; i < layers.length; i++) {
    const values = layers[i];
    const top = below.map((v, k) => v + columnValue(values, k));
    bands[layers.length - 1 - i] = { top, bottom: below };
    below = top;
  }
  return bands;
}

// 不堆叠（独立成线）：每层各自从基线起，上边界就是它自己的 values，下边界恒 0。
export function flatBands(layerValues, count) {
  const n = Math.max(0, Number(count) || 0);
  return layerValues.map((values) => ({
    top: new Array(n).fill(0).map((_, k) => columnValue(values, k)),
    bottom: new Array(n).fill(0),
  }));
}

function node(tag, attrs = {}, children = []) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k,v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const child of children) el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  return el;
}
function svg(width, height, label) {
  return node('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label, class: 'tt-board-svg' });
}
const title = text => node('title', {}, [text]);
function panel(label, caption, className = '') {
  const body = h('div', { className: 'tt-board-body' });
  // 带图表的卡片整体算“读物”，不参与换页拖拽：里面任何地方按住都能选字。
  // 卡里真正要拖的区域（工作空间活跃分布的整张表、热力图）自己再标 data-tt-pan，更近的那个赢。
  const el = h('section', { className: `tt-board-panel ${className}`, 'data-tt-select': '' },
    h('header', {}, h('h2', {}, label), h('span', {}, caption)), body);
  return { el, body };
}
function empty(body, message) { body.append(h('div', { className: 'tt-board-empty' }, message)); }
function pathFor(values, width, height, logarithmic = false, smooth = false) {
  const scaled = values.map(v => logarithmic ? Math.log1p(v) : v);
  const max = Math.max(1, ...scaled);
  const points = scaled.map((v,i) => [i * width / Math.max(1, values.length - 1), height - v / max * (height - 4)]);
  let path = `M${points[0]?.[0] || 0},${points[0]?.[1] || height}`;
  for (let i = 1; i < points.length; i++) {
    const [x,y] = points[i], [px,py] = points[i-1], mid = (x+px)/2;
    path += smooth ? ` C${mid},${py} ${mid},${y} ${x},${y}` : ` L${x},${y}`;
  }
  return path;
}
export function calendarDays(analytics, state) {
  const dates = analytics.daily.map(d => d.date);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
  let end = state.to || dates.at(-1);
  let start = state.from || dates[0];
  const preset = /^last(3|7|30)$/.exec(state.range);
  if (preset && !state.from) {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
    const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - Number(preset[1]) + 1);
    start = d.toISOString().slice(0,10);
    return enumerate(start, today);
  }
  if (!state.from) {
    if (state.range === 'today') start = end = today;
    if (state.range === 'month') { start = today.slice(0,7) + '-01'; end = today; }
    if (state.range === 'year') { start = today.slice(0,4) + '-01-01'; end = today; }
    if (state.range === 'week') { const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay()+6)%7)); start = d.toISOString().slice(0,10); end = today; }
  }
  return enumerate(start, end);
}
function enumerate(start, end) {
  const out = [], a = new Date(start + 'T12:00:00Z'), b = new Date(end + 'T12:00:00Z');
  if (!Number.isFinite(+a) || !Number.isFinite(+b)) return out;
  for (let t = +a; t <= +b && out.length < 4000; t += 86400000) out.push(new Date(t).toISOString().slice(0,10));
  return out;
}
function legend(models, color, selected, onSelect, totals) {
  const sel = asList(selected);
  return h('div', { className: `tt-board-legend${totals ? ' tt-legend-totals' : ''}` }, ...models.map(id => h('button', {
    type: 'button', title: id, className: sel.includes(id) ? 'selected' : '',
    'aria-pressed': String(sel.includes(id)), onClick: (event) => onSelect(id, event),
  }, h('i', { style: `background:${color(id)}` }), h('span', {}, id), totals ? h('b', {}, compact(totals.get(id) || 0)) : null)));
}

// ── 用量总览（色带图）──
// 全页唯一一张真正按顶部时间范围铺满的图：窗口长就按天，只剩一天就按小时。
// 默认按「来源」叠（对话 / 子代理 / 频道 / 后台 / 账本），可切成按 Agent。
const KIND_LABELS = { desktop: '对话', sub: '子代理', bridge: '频道', background: '后台任务', ledger: '账本', channel: '其他' };
const KIND_ORDER = ['desktop', 'sub', 'bridge', 'background', 'ledger', 'channel'];
// 按模型/供应商筛选时后端不给来源与 Agent 拆分，图退化成这一层总量，不空着。
const TOTAL_LAYER = '__total';
let flowDimension = 'kind'; // 模块级：重绘后仍记得用户上次选的是哪个维度
let flowScale = 'abs';      // 'abs' 绝对量 | 'pct' 每列归一成占比（小层才看得见）
let flowFocus = [];         // 选中的层 id（可多层）：非空时只显示这几层，纵轴按它们重新缩放；全取消即恢复
// 多选的锚点：Shift 点的时候从这里到目标项之间整段加选。
// 它只关系到本次会话的点选手感，不是用户的筛选状态，所以不进 state、不落盘。
const anchors = { model: null, agent: null, focus: null };

// 中点插值的平滑曲线段（不含起笔的 M）。上下边界用同一套算法，层与层之间才不露缝。
const axisX = (i, count, width) => (count <= 1 ? width / 2 : (i * width) / (count - 1));

// 色带的几何：上边界正向样条 → 右下角竖线 → 下边界反序样条（从右往左，splineCurve 收 dx 为负）→ Z 闭合。
// 每层返回两个 d，不是两个几何：
//   area —— 闭合的整条色带。只用来填色。
//   line —— 光秃的上边界曲线，不闭合。只用来描边。
//
// 命令骨架在「独立成线」与「堆叠」下完全一致：独立模式的下边界也走零值样条，不是一条直线 L。
// 段数与命令类型一一对应，同一条 path 的 d 才能逐点插值——开关堆叠时形状是流过去的，不是硬跳。
//
// 为什么填充与描边要拆两条 path：面积图的填充路径必须闭合，闭合会在末点竖直落到底，
// 那条竖边是画法上的收尾边，不是数据。以前 fill 与 stroke 挂同一条 path，
// 描边自然会把它一起描亮，而填充只有 .15 不透明度；最右那一列又正好压在右边框上，
// 于是远处看就成了「用量掉到 0」。拆开后竖边还在（不填色就没这层了），
// 但它不再被描一道亮线，眼睛读的是「图到这里为止」。
// 抽成导出函数是为了让测试直接核命令骨架——堆叠与独立成线必须段段对得上。
export function bandPaths(bands, count, width, height, max) {
  const Y = (v) => height - (v / max) * (height - 6);
  return bands.map((band) => {
    if (!count) return { area: '', line: '' };
    const ptsOf = (values) => values.map((v, i) => [axisX(i, count, width), Y(v)]);
    const top = ptsOf(band.top);
    const bottom = ptsOf(band.bottom).reverse();
    const curve = `M${top[0][0]},${top[0][1]}` + splineCurve(top);
    const area = curve
      + ` L${bottom[0][0]},${bottom[0][1]}` + splineCurve(bottom)
      + ' Z';
    return { area, line: curve };
  });
}

// ── 时间刻度 ──
// 顶部时间选项是唯一的尺子：跨度 ≤7 天按小时，其余按天。看板上所有时间序列图都走这里，
// 不再各画各的刻度。
const SCALE_HOUR_MAX_DAYS = 7;
function scaleFor(days) {
  return days.length >= 1 && days.length <= SCALE_HOUR_MAX_DAYS ? 'hour' : 'day';
}
// 把范围摊成等距的时间格。小时档按「天 × 24」补齐成连续网格：后端的 heatmap 只含有数据的
// 那几个小时（实测没有任何一天是满 24 小时），直接当序列铺开会把时间轴压扁。
function timeSlots(days, scale) {
  if (scale !== 'hour') return days.map((date) => ({ date, hour: null, key: date, label: date.slice(5) }));
  const out = [];
  for (const date of days) {
    for (let hour = 0; hour < 24; hour++) {
      out.push({ date, hour, key: `${date}/${hour}`, label: `${date.slice(5)} ${String(hour).padStart(2, '0')}:00` });
    }
  }
  return out;
}
// 轴刻度文字：天档每 N 天一个；小时档只在 00:00 写日期，免得同一天重复标注。
function slotLabel(slot, index, count, scale) {
  if (scale === 'hour') return slot.hour === 0 ? slot.date.slice(5) : '';
  return index % Math.max(1, Math.ceil(count / 12)) === 0 ? slot.date.slice(5) : '';
}
function hourCells(heatmap, days) {
  const byKey = new Map(heatmap.map((c) => [`${c.date}/${c.hour}`, c]));
  return timeSlots(days, 'hour').map((s) => byKey.get(s.key)
    || { date: s.date, hour: s.hour, totalTokens: 0, models: {}, kinds: {}, agents: {}, calls: 0 });
}
// 面板骨架只建一次，之后只更新内容。
// 以前每次 draw() 都 replaceChildren 重建：元素全是新的，任何过渡都无从谈起（没有“从哪儿来”）。
// 现在曲线沿同一批 path 变过去，颜色跟着过渡，纵轴变化也能滑过去。
function createFlowPanel() {
  // 跨重画要活着的状态：数据、当前画出来的那几层、悬停用的几何参数
  let useHour = false, days = [], cells = [], canSplitKind = false, hasModels = false;
  let DIMS = [['kind', '按来源'], ['agent', '按 Agent']];
  let agentNames = {};
  let shown = [], dots = [], vline = null, span = 1, stepX = 0, max = 1;
  let valueAt = () => 0, fmtValue = () => '';
  const pathEls = new Map();        // 层 id -> { el, columns, top, bottom, max }
  const FLOW_MS = 260;              // 与 CSS 那条 S 形过渡同长，用来安排“降完再淡”
  const W = 1000, H = 300, PAD_L = 90, PAD_B = 40, PAD_T = 8;
  const cw = W - PAD_L - 10, ch = H - PAD_B - PAD_T;
  const chart = svg(W, H, '用量总览：各来源消耗随时间的变化');
  // 曲线与悬停标记跟网格共用一个坐标系（都平移 (PAD_L, PAD_T)），
  // path 从 viewBox 的 (0,0) 起算会整体偏上 8 个单位、偏左 90 个单位。
  const pathsLayer = node('g', { transform: `translate(${PAD_L},${PAD_T})` });
  const hoverLayer = node('g', { transform: `translate(${PAD_L},${PAD_T})` });
  chart.append(pathsLayer, hoverLayer);   // 顺序不能乱：曲线在下、悬停在上
  const hud = h('div', { className: 'tt-flow-hud' });
  const axesBox = h('div', { className: 'tt-flow-axes' });
  // 三条横向网格线做成 HTML，而不是 SVG 的 line：纵轴重算时它要跟旁边的刻度一起滑。
  // 画在 SVG 里时它没有过渡，纵轴一变就瞬跳到新刻度，而标签还在滑、曲线还在变，
  // 看上去就是整张图“突变”（多选相加改纵轴时最容易撞上）。
  const gridRows = ['', '', ''].map(() => {
    const row = h('div', { className: 'tt-flow-gridline' });
    row.style.left = ((PAD_L / W) * 100).toFixed(3) + '%';
    row.style.width = ((cw / W) * 100).toFixed(3) + '%';
    return row;
  });
  // y 轴三个标签常驻：纵轴重算时靠过渡滑过去，而不是硬跳（文本换了、位置过渡）
  const yLabelSpans = ['', '', ''].map(() => h('span', {}));
  for (let i = 0; i < 3; i++) axesBox.append(gridRows[i], yLabelSpans[i]);
  const plot = h('div', { className: 'tt-flow-plot', 'data-tt-select': '' }, chart, axesBox, hud);
  const legendBox = h('div', { className: 'tt-board-legend tt-legend-totals' });
  // ── 图例的换行与高度过渡 ──
  // 模型一多（十几个是常态），图例一行放不下。CSS 那边已经把容器放开成多行，
  // 这里只管把“高度变化”做成过渡：换内容前把高度塌到 0 量出新内容的自然高度，
  // 再回到旧高度、开启过渡放到新高度。这样量得准是因为图例的 overflow 是 visible，
  // 塌到 0 时 scrollHeight 就是内容高度；若锁在旧高度上，内容变短时 scrollHeight 会恒等于旧高。
  // 整段同步跑完，中间没有合成帧，用户看不到塌下去那一下。
  // 高度一变，上面的 .tt-flow-canvas → .tt-board-body → section 与 .tt-board 里的 max-content 行
  // 会逐帧跟着重算，面板因此是滑着长高/回落，而不是“啪”地跳一格。
  let legendTimer = 0, legendDrawn = false;
  const setLegend = (nodes) => {
    const from = legendBox.hidden ? 0 : legendBox.offsetHeight;
    // 首次入画不做过渡：那次没有“从哪儿来”，从 0 滑到满高反而多出一段莫名其妙的抽动。
    if (!legendDrawn || !from || prefersReducedMotion()) { legendBox.replaceChildren(...nodes); legendDrawn = true; return; }
    // 量自然高度：脱开过渡、把高度交回 auto，量到的 offsetHeight 才是带边框与内边距的真值。
    // （不能靠“塔到 0 再读 scrollHeight”：那条路会把边框漏掉 1px。）
    // 这整段同步跑完，中间没有合成帧，用户看不到“先量后放”那个中间态。
    legendBox.style.transition = 'none';
    legendBox.style.height = 'auto';
    legendBox.replaceChildren(...nodes);
    const to = legendBox.offsetHeight;
    legendBox.style.height = from + 'px';
    void legendBox.offsetHeight;                 // 逼一次布局：把旧高度与“无过渡”先落定
    legendBox.style.transition = '';
    legendBox.style.height = Math.abs(to - from) >= 1 ? to + 'px' : '';
    clearTimeout(legendTimer);
    // 过渡完把内联高度交还给 auto：不交回去，窗口一缩图例就只能沿旧高度溢出。
    legendTimer = setTimeout(() => { legendBox.style.height = ''; }, LEGEND_MS + 80);
  };
  // 宽度变化（拖窗口、拉分栏）会让图例重新折行，项与项的位置是瞬跳的。
  // 用 FLIP 补上：行数一变，就拿上一帧稳定时的位置反推偏移，再补间到 0。
  // 只认“行数变化”这一种，不是每帧 resize 都做：拖窗口时每帧都 FLIP 会拖出一条滞后的尾巴。
  // 位置一律取 offsetLeft/offsetTop：它们是布局值，不受自己身上正在跑的 transform 影响。
  // 若用 getBoundingClientRect，过渡进行到一半时量到的是“己经移了一半”的位置，
  // 行数会被误判（一次换行被当成两次），补间也跟着跑偏。
  let legendLayout = snapshotLegend();
  function snapshotLegend() {
    const items = new Map(), tops = new Set();
    for (const btn of legendBox.children) {
      const pos = { left: btn.offsetLeft, top: btn.offsetTop };
      items.set(btn, pos);
      tops.add(pos.top);
    }
    return { items, lines: tops.size };
  }
  function flipLegend(prev) {
    if (prefersReducedMotion()) return;
    for (const btn of legendBox.children) {
      const before = prev.items.get(btn);
      if (!before) continue;
      const dx = before.left - btn.offsetLeft, dy = before.top - btn.offsetTop;
      if (Math.abs(dx) < .5 && Math.abs(dy) < .5) continue;
      btn.style.transition = 'none';
      btn.style.transform = `translate(${dx}px,${dy}px)`;
      requestAnimationFrame(() => {
        btn.style.transition = `transform ${LEGEND_MS}ms cubic-bezier(.4,0,.2,1)`;
        btn.style.transform = '';
        setTimeout(() => { btn.style.transition = ''; }, LEGEND_MS + 60);
      });
    }
  }
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      const lines = snapshotLegend().lines;
      if (lines === legendLayout.lines) return;   // 行数未变：只是同一行里挪了挪，不必补间
      const prev = legendLayout;
      legendLayout = snapshotLegend();
      flipLegend(prev);
    }).observe(legendBox);
  }
  const emptyBox = h('div', { className: 'tt-board-empty' }, '所选范围暂无用量');
  const sw = h('div', { className: 'tt-flow-switch' });
  const body = h('div', { className: 'tt-board-body' });
  const canvas = h('div', { className: 'tt-flow-canvas' });
  const foot = h('footer', {}, '');
  canvas.append(plot, legendBox, emptyBox);
  body.append(canvas, foot);
  const el = h('section', { className: 'tt-board-panel tt-flow-panel', 'data-tt-select': '' },
    h('header', {}, h('h2', {}, '用量总览'), sw), body);

  // Agent 一律显它的中文名（缓存里带 agentNames 映射）；回落到 id 只是兜底。
  const nameOf = (id) => {
    if (id === TOTAL_LAYER) return '总量';
    if (flowDimension === 'kind') return KIND_LABELS[id] || id;
    if (flowDimension === 'agent') return agentNames[id] || id;
    return id;
  };
  const cellLabel = (c) => (useHour ? `${c.date} ${String(c.hour).padStart(2, '0')}:00` : c.date);

  // 把「旧形状按新列数重采样」钉成当前形态：两串 d 段数一样，浏览器才能插值。
  // 收的是「一条形状的两半」（area / line），两半必须一起钉：
  // 只钉一半，另一半会当着你的面突然跳到新形状上去。
  const pinShape = (shape, d) => {
    for (const el of [shape.areaEl, shape.lineEl]) pin(el, d && (el === shape.areaEl ? d.area : d.line));
  };
  const pin = (el, d) => {
    if (!el || !d) return;
    el.style.transition = 'none';
    el.setAttribute('d', d);
    void el.getBoundingClientRect();
    el.style.transition = '';
  };
  const resampleValues = (values, count) => {
    const from = Math.max(1, values.length - 1);
    return new Array(count).fill(0).map((_, k) => splineValueAt(values, (k / Math.max(1, count - 1)) * from));
  };
  // 旧形状按新列数钉住：上、下两条边界都要重采样，只钉一条那条边会当面跳过去。
  const pinResampled = (rec, count) => {
    if (!rec.top.length) return;
    pinShape(rec, buildOne(resampleValues(rec.top, count), resampleValues(rec.bottom, count), count, rec.max));
  };
  // 一条零形状（涨起来 / 降下去用的两端），同样返回两半：上下两条边界都取 0。
  // 上限用调用处当前的 max：零值在哪个上限下都落基线，形状一样，
  // 但传同一个 max 可以保证段数与别的形状一致（与原来那句补零的语义对齐）。
  const buildOne = (top, bottom, count, m) => bandPaths([{ top, bottom }], count, cw, ch, m)[0] || { area: '', line: '' };
  const zeroShape = (count, m) => buildOne(new Array(count).fill(0), new Array(count).fill(0), count, m);
  // 一层 = 一组（填充 + 描边）。两条子 path 共用同一个 d 来源，
  // 但给不同的 paint 属性：一条只管填、一条只管描。
  const makePath = (layer, d) => {
    const color = COLORS[layer.colorIndex % COLORS.length];
    const areaEl = node('path', {
      class: 'tt-flow-line',
      d: d ? d.area : '',
      fill: color,
      stroke: 'none',
      'fill-opacity': .15,
    });
    const lineEl = node('path', {
      class: 'tt-flow-line',
      d: d ? d.line : '',
      fill: 'none',
      stroke: color,
      'stroke-width': 1.4,
    });
    // 悬停说明挂在组上：挂在子元素上时，指到填充那半才出提示，描边那半没有。
    const g = node('g', { class: 'tt-flow-shape' }, [areaEl, lineEl, title(`${nameOf(layer.id)} · ${compact(layer.total)} Token`)]);
    // 淡出 / 透明度一律作用于整组：只改子元素的话，填充淡完了描边还亮着。
    return { el: g, areaEl, lineEl };
  };

  // 悬停用的一套值每次都换，但监听器只挂一次（元素现在是常驻的，重挂会越堆越多）。
  const clearHover = () => {
    if (vline) vline.setAttribute('opacity', '0');
    for (const dot of dots) dot.setAttribute('opacity', '0');
    hud.className = 'tt-flow-hud';
  };
  let hoverMove = null, hoverLeave = null;

  function draw() {
    // 拆分维度由数据决定：后端在按模型 / 供应商筛选时不发 kinds / agents（各分项之和会对不上
    // 筛选后的总量），这时改按模型看：每家自己的模型各一条线。
    if (!DIMS.some(([d]) => d === flowDimension)) flowDimension = DIMS[0][0];
    const field = flowDimension === 'kind' ? 'kinds' : flowDimension === 'agent' ? 'agents' : 'models';
    const totals = new Map();
    for (const c of cells) for (const [id, v] of Object.entries(c[field] || {})) totals.set(id, (totals.get(id) || 0) + v);
    const splittable = totals.size > 0 && cells.length > 0;
    const cellsTotal = cells.reduce((sum, c) => sum + Math.max(0, c.totalTokens || 0), 0);
    // 只有一层总量时「占比」恒为 100%，没有信息量，收回这个选项。
    if (!splittable && flowScale === 'pct') flowScale = 'abs';
    const noSplit = cells.length > 0 && !splittable;
    for (const btn of [...sw.children]) {
      if (btn.dataset.dim) {
        btn.setAttribute('aria-pressed', String(btn.dataset.dim === flowDimension));
        btn.disabled = noSplit;
        btn.title = noSplit ? '所选范围内没有可拆分的用量' : '';
      }
      if (btn.dataset.scale) {
        btn.setAttribute('aria-pressed', String(btn.dataset.scale === flowScale));
        btn.disabled = noSplit && btn.dataset.scale === 'pct';
        btn.title = btn.disabled ? '只有总量一层时，占比恒为 100%' : '';
      }
    }
    // 这三颗按钮的 title 是上面逐帧重算的（可点时是空串）。赋值在扫描之后，
    // 而列表那一层不会再扫它，所以在这里补一次：赋值与升级必须相邻，
    // 顺序反了就只能挂上上一帧的空文案，原生提示会重新冒出来。
    // 空串那条 upgradeTitles 自己会跳过（不给空提示，也不留 aria-label）。
    upgradeTitles(sw);
    // 只清网格与悬停层。曲线层千万不能在这里清：一清，节点就被摘下来了，
    // 之后即使把同一批 path 塞回去，浏览器也当它是新插入的元素——“之前的样子”没了，
    // d 的过渡根本不会建立，看上去就是突然跳变。
    // 只清悬停层（网格线现在是 HTML，见上面 gridRows）
    hoverLayer.replaceChildren();
    const hasData = cells.length > 0 && (splittable || cellsTotal > 0);
    emptyBox.hidden = hasData;
    plot.hidden = !hasData;
    legendBox.hidden = !hasData;
    if (!hasData) {
      foot.textContent = '';
      return;
    }

    const ids = splittable
      ? (flowDimension === 'kind'
          ? KIND_ORDER.filter((k) => totals.has(k))
          : [...totals.keys()].sort((x, y) => totals.get(y) - totals.get(x)))
      : [TOTAL_LAYER];
    const totalOf = (id) => (id === TOTAL_LAYER || !splittable ? cellsTotal : totals.get(id));
    const colTotals = cells.map((c) => Math.max(1, c.totalTokens));
    const layers = ids.map((id, i) => ({
      id, total: totalOf(id), colorIndex: i,
      values: cells.map((c, i2) => {
        const v = id === TOTAL_LAYER
          ? Math.max(0, c.totalTokens || 0)
          : (splittable ? ((c[field] || {})[id] || 0) : Math.max(0, c.totalTokens || 0));
        return flowScale === 'pct' ? v / colTotals[i2] : v;
      }),
    }));
    // 聚焦：点图例只留选中的几层（可多层）。纵轴按这几层自己的量算，否则小层被大层一并压平看不见。
    shown = flowFocus.length ? layers.filter((l) => flowFocus.includes(l.id)) : layers;
    if (flowFocus.length && !shown.length) { flowFocus = []; shown = layers; }
    const solo = shown.length === 1 && flowFocus.length ? shown[0] : null;

    // 纵轴上限 = 画面上真实存在的最高点，只算画出来的这几层。
    // 以前绝对量取的是「各层叠起来的日总量」，于是聚焦选谁都不影响纵轴：只选小层时轴还挂在
    // 全体叠起来的高度上（本机数据 23.52 亿，由 08-13 一天撑着），小层就被压成一条线。
    // 占比模式仍旧固定 1（每列归一才有意义），单选仍是它自己的尺度。
    const shownMax = Math.max(0.01, ...shown.flatMap((l) => l.values));
    // 堆叠开关：读的是显示设置里的持久值（ui/flow-stack.mjs，快照对齐、菜单拨动）。
    // 绝对量与占比两个模式都受它影响：占比下堆叠就是堆到 100%。
    const stackOn = getFlowStack();
    // 图例自左向右 = 堆叠自上而下，shown 的顺序就是图例顺序（经聚焦过滤，顺序不变）。
    // 不堆叠时每层 top = 自己、bottom = 全 0；两种形态的边界都交给同一套色带几何。
    const layerValues = shown.map((l) => l.values);
    const bands = stackOn ? stackBands(layerValues, cells.length) : flatBands(layerValues, cells.length);
    // 堆叠时绝对量上限取最顶层上边界（各层之和，聚焦时是所选几层之和）的峰值。
    // 占比模式仍旧固定 1（每列归一才有意义），单选仍是它自己的尺度。
    max = flowScale === 'pct'
      ? (solo ? Math.max(...solo.values, 0.01) : 1)
      : (stackOn ? Math.max(1, ...bands[0].top) : Math.max(1, shownMax));
    // 两个模式共用同一套几何：占比只是把每层的值换成了“占当列的比例”（见上面 values 那段），
    // 纵轴从 Token 绝对量变成 0–100%。同一批节点、同一套命令结构，切换时就能逐点插值，
    // 是真正的形状变换，而不是两套图叠着淡入淡出。
    const paths = bandPaths(bands, cells.length, cw, ch, max);
    // 轴标签不画进 SVG。SVG 随容器等比缩放，字会一起变大变小；
    // 改成叠一层 HTML，位置用百分比跟着图走，字号是普通 CSS px，永远不变。
    const yTicks = [], xTicks = [];
    for (let i = 0; i <= 2; i++) {
      const v = (max * i) / 2, y = ch - (v / max) * (ch - 6);
      // 网格线与刻度用同一个 top、同一条过渡，任何时刻都对得上
      if (gridRows[i]) gridRows[i].style.top = (((PAD_T + y) / H) * 100).toFixed(3) + '%';
      yTicks.push({ y: PAD_T + y, text: flowScale === 'pct' ? Math.round(v * 1000) / 10 + '%' : compact(v) });
    }
    // ── 曲线 ──
    // 按层 id 复用同一批 path：重画只换 d 与颜色，浏览器就能插值过渡。
    {
      // 配对：先按层 id 认领上一帧的元素（筛选、聚焦时 id 不变，形状就地变化）。
      // id 认不到的再按次序两两补位——典型是从「按来源」切到「按 Agent」，id 全换了，
      // 但同一种颜色的那条河流应当直接流到目标形状，而不是先降成 0 再升回来。
      const keep = new Set(shown.map((l) => l.id));
      const slots = shown.map((layer) => ({ layer, rec: pathEls.get(layer.id) || null }));
      const idle = [...pathEls].filter(([id]) => !keep.has(id)).map(([id, rec]) => ({ id, rec, adopted: false }));
      const free = slots.filter((s) => !s.rec);
      free.forEach((s, k) => { if (idle[k]) { s.rec = idle[k].rec; idle[k].adopted = true; } });
      // ① 真的不再画的层：先缓降到 0（保持自己的颜色），降完再淡掉、移除
      for (const { rec, adopted } of idle) {
        if (adopted) continue;                                  // 这具元素已被认领，别送走
        if (rec.columns !== cells.length) pinResampled(rec, cells.length);
        const flat = zeroShape(cells.length, max);
        rec.areaEl.setAttribute('d', flat.area);
        rec.lineEl.setAttribute('d', flat.line);
        rec.timer = setTimeout(() => {
          rec.el.setAttribute('opacity', '0');   // 淡出交给样式表，不写内联；整组一起淡
          rec.timer2 = setTimeout(() => {
            rec.el.remove();
            for (const [k2, v2] of pathEls) if (v2 === rec) pathEls.delete(k2);   // 被认领过的元素换了 key
          }, 200);
        }, FLOW_MS);
      }
      // ② 这次要画的层：形态对齐 → 换新 d。列数没变就能直接插值；变了先把旧形状重采样钉住。
      pathEls.clear();                                          // 下面按这一帧的 id 重新记账
      shown.forEach((layer, i) => {
        const color = COLORS[layer.colorIndex % COLORS.length];
        let rec = slots[i].rec;
        const fresh = !rec;
        if (fresh) {
          // makePath 返回的是那个组本身（已带子节点），这里把手柄一起记在 rec 上。
          const made = makePath(layer, null);
          rec = { ...made, columns: cells.length, top: [], bottom: [], max: 1 };
        } else {
          // 刚从占比切回来：这具节点是被寄存的。先接回文档，再把旧形状钉住，
          // 顺序不能反——元素不在文档里时逼布局是没用的。
          if (!rec.el.isConnected) {
            pathsLayer.append(rec.el);
            pinShape(rec, rec.held || zeroShape(cells.length, max));
          }
          if (rec.columns !== cells.length) pinResampled(rec, cells.length);
        }
        // 次序：不动。同一帧里把节点摘下来重插（不管 append 还是 insertBefore），
        // 浏览器就把它当成新插入的元素，d 的过渡不会建立。而且叠放先后本来就不该每帧变。
        // 所以只追加（新层落在最后），已有节点永远留在原位——描边/填充谁压谁也随之稳定了。
        if (fresh) pathsLayer.append(rec.el);
        // 上一层刚被判“不画了”、正在降或正在淡，又被选回来了：先撤掉那两个定时器，
        // 否则几百毫秒后它会当着你的面消失。顺手清掉内联 transition（防御）：
        // 它会把样式表里那条 d 过渡整个顶掉。
        if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
        if (rec.timer2) { clearTimeout(rec.timer2); rec.timer2 = 0; }
        if (rec.el.style.transition) rec.el.style.transition = '';
        rec.el.style.opacity = '';
        // 新出现的层先从 0 起：这一帧必须在它挂进文档之后写，并逼一次布局，
        // 否则浏览器没有“之前的样子”，下面那行新 d 会直接落地 = 突然出现。
        if (fresh) {
          const flat = zeroShape(cells.length, max);
          rec.areaEl.setAttribute('d', flat.area);
          rec.lineEl.setAttribute('d', flat.line);
          void rec.el.getBoundingClientRect();
        }
        rec.areaEl.setAttribute('d', paths[i].area);
        rec.lineEl.setAttribute('d', paths[i].line);
        // 颜色画在子元素上（makePath 里已设），这里只在换层身份时跟着换。
        rec.areaEl.setAttribute('fill', color);
        rec.lineEl.setAttribute('stroke', color);
        rec.el.setAttribute('opacity', '1');
        const tip = rec.el.querySelector('title');
        if (tip) tip.textContent = `${nameOf(layer.id)} · ${compact(layer.total)} Token`;   // 换了身份的要改名
        rec.columns = cells.length;
        rec.top = bands[i].top;
        rec.bottom = bands[i].bottom;
        rec.max = max;
        pathEls.set(layer.id, rec);
      });
    }
    // x 轴刻度按列中心摆（而不是数据点位置）：首尾两个刻度才不会把一半压在框外。
    const colW = cw / Math.max(1, cells.length);
    const step = Math.max(1, Math.ceil(cells.length / 9));
    // 跨天的小时轴：00:00 那格写日期（它就是上下两天的分界），其余写整点，
    // 否则「00:00」会在轴上连着出现好几次，看不出是第几天。
    // 步长按「总刻度数不超过 ~12」自己选：2–3 天每 6 小时一格，4 天每 12 小时，
    // 7 天就到 24 小时（一天一个日期，具体小时看悬停读数）。
    const multiDayHour = useHour && days.length > 1;
    const hourStep = multiDayHour
      ? ([6, 12, 24].find((s) => (24 / s) * days.length <= 12) || 24)
      : step;
    cells.forEach((c, i) => {
      if (useHour) {
        if (c.hour % hourStep) return;
        const text = multiDayHour && c.hour === 0 ? c.date.slice(5) : String(c.hour).padStart(2, '0') + ':00';
        xTicks.push({ x: PAD_L + i * colW + colW / 2, y: PAD_T + ch + 26, text });
        return;
      }
      if (i % step) return;
      xTicks.push({ x: PAD_L + i * colW + colW / 2, y: PAD_T + ch + 26, text: c.date.slice(5) });
    });

    // ── 悬停：竖直虚线 + 各层标记点 + 读数浮层 ──
    // 虚线跟着指针的 x 走，取值走插值，所以停在哪都能读出那个位置的值。
    span = Math.max(1, cells.length - 1);
    stepX = cw / span;
    // 悬停取值走同一套三次样条（见 ui/curve.mjs），所以读数和曲线永远对得上：
    // 停在两列之间时读的是曲线上那一点，而不是卡到整列。
    valueAt = (layer, fx) => splineValueAt(layer.values, fx);
    fmtValue = (v) => (flowScale === 'pct' ? (v * 100).toFixed(1) + '%' : compact(v));
    // 「总用量」只对当前显示项（shown）求和：默认全部层都是显示项，聚焦后只剩选中的那几层。
    // 占比模式下各层 values 是比例，读数仍要写成用量，所以另备一份绝对量序列给求和用。
    // 只剩一个显示项时总用量就是这一项，浮层里不再另列一行。
    const shownAbs = flowScale === 'pct'
      ? shown.map((layer) => layer.values.map((v, k) => v * colTotals[k]))
      : shown.map((layer) => layer.values);
    const totalShownAt = (fx) => shown.reduce((sum, _, li) => sum + splineValueAt(shownAbs[li], fx), 0);
    const hover = node('g', { class: 'tt-flow-hover' });
    vline = node('line', { y1: 0, y2: ch, stroke: 'var(--tt-t2)', 'stroke-width': 1, 'stroke-dasharray': '3 3', 'shape-rendering': 'crispEdges', opacity: 0 });
    hover.append(vline);
    dots = shown.map((layer) => node('circle', {
      r: 2.6, cx: 0, cy: 0,
      fill: COLORS[layer.colorIndex % COLORS.length], stroke: 'var(--tt-card)', 'stroke-width': 1, opacity: 0,
    }));
    for (const dot of dots) hover.append(dot);
    hoverLayer.append(hover);

    let lastPx = null, hudSide = 'right'; // 记住指针上一次的位置，用来判断滑向哪边
    hoverMove = (event) => {
      const box = chart.getBoundingClientRect ? chart.getBoundingClientRect() : null;
      if (!box || !box.width) return;
      const gx = ((event.clientX - box.left) / box.width) * W - PAD_L;
      const fx = Math.max(0, Math.min(span, gx / stepX));
      const vx = fx * stepX;
      vline.setAttribute('x1', vx); vline.setAttribute('x2', vx); vline.setAttribute('opacity', '1');
      shown.forEach((layer, li) => {
        // 圆点落在这一层的上边界上：堆叠时是这一层的上沿（top），不堆叠时就是它自己。
        const y = splineValueAt(bands[li].top, fx);
        dots[li].setAttribute('cx', vx);
        dots[li].setAttribute('cy', ch - (y / max) * (ch - 6));
        dots[li].setAttribute('opacity', '1');
      });
      // 日期取最近的一列（半天那种中间值写出来没意义），数值才是插值结果。
      const cell = cells[Math.round(fx)];
      hud.replaceChildren(
        h('b', {}, cellLabel(cell)),
        h('small', {}, `${(cell.calls || 0).toLocaleString()} 次调用`),
        // 总用量：当前显示项之和，与下面各层读数同一套插值；永远列在各层读数之前。
        // 占比模式下写绝对用量，不是百分比。只显示一层时不加（它与那一层相等）。
        ...(shown.length > 1 ? [h('span', {},
          h('i', { style: 'background:var(--tt-t2)' }),
          '总用量',
          h('em', {}, compact(totalShownAt(fx))))] : []),
        ...shown.map((layer, li) => h('span', {},
          h('i', { style: `background:${COLORS[layer.colorIndex % COLORS.length]}` }),
          nameOf(layer.id),
          h('em', {}, fmtValue(valueAt(layer, fx))))),
      );
      hud.className = 'tt-flow-hud on';
      // 尺寸每次现测。display 刚从 none 切过来，缓存下来的值会差很多。
      const hudW = hud.offsetWidth || 160;
      const hudHt = hud.offsetHeight || 60;
      // 浮层贴在虚线旁边，放哪一侧看指针的移动方向：
      // 向右滑放左边，向左滑放右边，于是它不会挡在你正要去看的那一侧。
      const pxPos = ((PAD_L + vx) / W) * box.width;
      if (lastPx != null && Math.abs(pxPos - lastPx) > 2) hudSide = pxPos > lastPx ? 'left' : 'right';
      lastPx = pxPos;
      const hudGap = 14;
      let hudLeft = hudSide === 'right' ? pxPos + hudGap : pxPos - hudGap - hudW;
      if (hudLeft < 0) hudLeft = pxPos + hudGap;                          // 左边放不下就让到右边
      if (hudLeft + hudW > box.width) hudLeft = pxPos - hudGap - hudW;    // 右边放不下就让到左边
      hud.style.left = Math.max(0, Math.min(Math.max(0, box.width - hudW), hudLeft)) + 'px';
      const rectH = box.height || H;
      const py = event.clientY - box.top;
      // 指针落在浮层「从下往上 2/3」处，也就是距顶边 1/3、距底边 2/3。
      // 浮层顶边因此在指针上方 1/3 个浮层高度处。
      const top = py - hudHt * (1 / 3);
      hud.style.top = Math.max(4, Math.min(Math.max(4, rectH - hudHt - 4), top)) + 'px';
    };
    if (hoverMove) chart.removeEventListener('mousemove', hoverMove);
    if (hoverLeave) chart.removeEventListener('mouseleave', hoverLeave);
    chart.addEventListener('mousemove', hoverMove);
    hoverLeave = clearHover;
    chart.addEventListener('mouseleave', hoverLeave);

    // 轴标签层：绝对定位盖在图上。viewBox 坐标换算成百分比，位置跟着图走。
    // 只换内容：y 轴三个标签复用常驻节点（位置过渡），x 轴日期每次重建（列数会变）。
    yTicks.forEach((t, i) => {
      const s = yLabelSpans[i];
      if (!s) return;
      s.textContent = t.text;
      s.style.left = ((PAD_L / W) * 100).toFixed(3) + '%';
      s.style.top = ((t.y / H) * 100).toFixed(3) + '%';
      s.style.transform = 'translate(calc(-100% - 8px),-50%)';
    });
    for (const s of axesBox.querySelectorAll('.tt-flow-xlab')) s.remove();
    for (const t of xTicks) {
      axesBox.append(h('span', {
        className: 'tt-flow-xlab',
        style: `left:${((t.x / W) * 100).toFixed(3)}%;top:${((t.y / H) * 100).toFixed(3)}%;transform:translate(-50%,-50%)`,
      }, t.text));
    }    const grand = (splittable ? [...totals.values()].reduce((s, v) => s + v, 0) : cellsTotal) || 1;
    setLegend(ids.map((id, i) => h('button', {
        type: 'button',
        // 不用原生 title：它长得跟这套深色玻璃不搭，改用自带样式的说明（见 .tt-legend-tip）
        'aria-pressed': String(flowFocus.includes(id)),
        onClick: (event) => {
          flowFocus = pickValues(flowFocus, id, ids, modsOf(event), anchors.focus);
          anchors.focus = id;
          draw();
        },
      },
        h('span', { className: 'tt-legend-name' },
          h('i', { style: `background:${COLORS[i % COLORS.length]}` }),
          h('span', {}, nameOf(id))),
        h('b', {}, compact(totalOf(id))),
        h('span', { className: 'tt-legend-tip' },
          h('span', { className: 'tt-tip-head' },
            h('b', {}, nameOf(id)),
            splittable
              ? h('small', {}, `占总量 ${((totalOf(id) / grand) * 100).toFixed(1)}%`)
              : h('small', {}, '只有总量')),
          splittable ? h('small', {}, '点一下只看这一层 · Shift / Ctrl 点可多看几层 · 再点取消') : null))));
    legendLayout = snapshotLegend();
    // 叠加模式下各层独立成线，叠满不等于总量，页脚不能再那么写；堆叠时叠满就是顶边。
    const scaleNote = !splittable
      ? '按模型或供应商筛选时只显示总量'
      : solo
        ? `只看「${nameOf(solo.id)}」，纵轴已按这层重新缩放`
        : flowDimension === 'model' && ids.length === 1
          ? '只看所选模型自己的用量'
          : (flowScale === 'pct'
            ? (stackOn
              ? '各层按占比堆叠，纵轴 0–100%'
              : '每条线是这一层占当列的比例，纵轴 0–100%')
            : (stackOn
              ? (flowFocus.length > 1
                ? `按图例顺序堆叠所选的 ${flowFocus.length} 层，纵轴按这几层之和缩放`
                : '按图例顺序自上而下堆叠，顶边是各层之和，纵轴按合计峰值缩放')
              : (flowFocus.length > 1
                ? `各层独立成线，纵轴按所选的 ${flowFocus.length} 层里最高的一条缩放`
                : '各层独立成线，重叠处自然加深')));
    const lastCell = cells[cells.length - 1];
    foot.textContent = useHour
      ? `按小时 · ${cells[0].date}${lastCell.date === cells[0].date ? '' : ' → ' + lastCell.date} · 共 ${cells.length} 小时 · ${scaleNote}`
      : `${cells[0].date} → ${lastCell.date} · 共 ${cells.length} 天 · ${scaleNote}`;
    // 图例是这一帧才重建的（每项都带一个 title），而 draw() 不只被整体重画调：
    // 点图例、切维度、切绝对量/占比也直接调它，那些路上没有外层扫描。
    // 所以这里补一次 —— 幂等，外层再扫也不会重挂。
    upgradeTitles(el);
  }

  function buildSwitch() {
    sw.replaceChildren();
    for (const [dim, label] of DIMS) {
      // 自带 aria-label：下面 draw() 会给不可点的按钮挂一段「为什么点不了」的说明，
      // 升级成浮层时那段说明会变成可及名；先把真名钉住，读屏才不是只听到理由。
      sw.append(h('button', { type: 'button', dataset: { dim }, 'aria-label': label, 'aria-pressed': String(flowDimension === dim),
        onClick: () => { flowDimension = dim; flowFocus = ''; draw(); } }, label));
    }
    sw.append(h('span', { className: 'tt-flow-sep' }));
    for (const [sc, label] of [['abs', '绝对量'], ['pct', '占比']]) {
      sw.append(h('button', { type: 'button', dataset: { scale: sc }, 'aria-label': label, 'aria-pressed': String(flowScale === sc),
        onClick: () => { flowScale = sc; draw(); } }, label));
    }
  }

  // 面板不再每次重建，改成外面拿到实例后调 update。
  function update(next, dayList, names) {
    agentNames = names || {};
    days = dayList || [];
    useHour = scaleFor(days) === 'hour' && next.heatmap.length > 0;
    cells = useHour ? hourCells(next.heatmap, days) : next.daily;
    // 有来源 / Agent 拆分就用它们；后端因为模型、供应商筛选把这两项撤掉时，改按模型看：
    // 供应商筛选下每格 models 仍然齐全（已按筛选过滤），所以各家模型自己的线加起来就是总量。
    canSplitKind = cells.some((c) => Object.keys(c.kinds || {}).length || Object.keys(c.agents || {}).length);
    hasModels = cells.some((c) => Object.keys(c.models || {}).length);
    DIMS = canSplitKind || !hasModels ? [['kind', '按来源'], ['agent', '按 Agent']] : [['model', '按模型']];
    buildSwitch();
    draw();
  }

  return { root: el, update };
}

const flowPanels = new WeakMap();   // container -> 常驻面板实例。换范围不能重建它，否则没有“从哪儿来”
// 跨渲染的状态都不能挂在 container 上。
// 看板视图把 board 当容器、一直复用，卡片视图却是每次渲染都新建一个 board div
// （renderOverview 里 h('div')），一挂 WeakMap 就随风飘走。结果就是：卡片里
// 数字从来不滚、今日用量从来不进出，因为它永远以为自己刚出生、没有“上一次”。
// 所以改挂在 document 上，按 scope 分组（容器用 data-tt-kpi-scope 声明自己属于哪一组，
// 默认 'board'）：同一个 document 里两个视图各记各的，互不串。
const kpiMemory = new WeakMap();   // document -> Map<string, any>
function kpiMem(container) {
  const doc = container.ownerDocument || document;
  let map = kpiMemory.get(doc);
  if (!map) { map = new Map(); kpiMemory.set(doc, map); }
  const scope = container.dataset?.ttKpiScope || 'board';
  const prefix = `${scope}\u0000`;
  return {
    get: key => map.get(prefix + key),
    set: (key, value) => map.set(prefix + key, value),
  };
}

export function renderAnalytics(container, dashboard, state, patch) {
  container.replaceChildren(); container.className = 'tt-board';
  if (!dashboard) { empty(container, '正在读取用量统计…'); return; }
  const a = dashboard.analytics, summary = dashboard.summary;
  // 金额一律按「这份数据自带的汇率」写：它与这一份 estimatedCost 出自同一次计算。
  // 拿别处的汇率会出现「数字按 6.69 算、界面按 7.1 写」；拿不到就交给 currency.mjs 的当前值。
  const moneyRate = Number(summary.fxRate) > 0 ? Number(summary.fxRate) : undefined;
  const days = a ? calendarDays(a, state) : [];
  const total = summary.totalTokens || 0;  const input = (summary.inputTokens || 0) + (summary.cacheRead || 0);
  // ── KPI 分三级 ──
  // 以前是七个等宽等高的格子平铺。问题不在好不好看，在于它宣称七个数同等重要 ——
  // 而真正左右判断的只有三个：总量（其余数的分母）、命中率（输入侧的折扣）、
  // 单轮尾部（单次花费的上限）。会话数 / 轮次 / 轮均 / 输入输出比只描述使用习惯，
  // 扫一眼就够，占着卡片位等于让背景噪声和主指标同权。
  // 所以：一级一个主数，二级两个诊断，三级一行不带框的注脚，费用单独一格留给以后。
  const assistantCount = summary.assistantCount || 0;
  const turns = a?.turnSize?.overall || null;
  // 真正的轮数：turns 表一行 = 一条 user 消息切出的一段对话。
  // 別拿 assistantCount 当轮次 —— 那是「带 usage 的 assistant 消息数」，即 API 请求数：
  // 一轮里每跑一次工具就再加一条消息，整位数会比真实轮数大好几倍。
  const turnCount = a?.turnSize?.turnCount || turns?.count || 0;
  // 费用：引擎给 0 就是“价格表里没有可用单价”，不是“花了 0 元”。这两种情况不能写成一个样子。
  const costKnown = total > 0 ? !!summary.estimatedCost : true;
  // 同一年的区间把年份只写一次（只进 title，不上屏）。
  const startDay = days[0], endDay = days.at(-1);
  const endLabel = startDay && endDay && startDay.slice(0, 4) === endDay.slice(0, 4) ? endDay.slice(5) : endDay;
  // 只看一天时，日均恒等于合计（同一块地方把同一个数印两遍），主卡悬停里也不再写它。
  const singleDay = days.length === 1;
  // 流量总消耗（字节）：旧数据没有 summary.traffic 时写「—」，不假装是 0。
  const traffic = summaryTraffic(summary);
  const trafficText = traffic ? formatBytes(traffic.total) : '—';
  const trafficHint = traffic
    ? `上传 ${formatBytes(traffic.upload)} · 下载 ${formatBytes(traffic.download)}。按本机会话原文、图片与生成媒体文件大小估算的网络体积`
    : '这份数据里没有流量字段（旧版本扫描的数据不含流量）';
  const primaryHint = !days.length
    ? '所选范围没有记录'
    : singleDay
      ? `所选范围累计用量；${startDay}`
      : `所选范围累计用量；${startDay} → ${endLabel}，${days.length} 天`;
  // 今日用量：只在「全部历史」里才有意义。
  // 其他区间（今日 / 近7天 / 本月 …）里，合计与今天的关系已经包含在那个窗口里，
  // 再摆一个今日是在说一件已知的事。自定义日期同理。
  //
  // 取不到的那格是 0 不是 —：这条分支只在全部历史下走，那时今天一定在范围内。
  const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const todayRow = a?.daily?.find(d => d.date === todayKey);
  const showToday = state.range === 'all' && !state.from && !state.to;
  const todayText = todayRow ? compact(todayRow.totalTokens || 0) : '0';
  const todayHint = todayRow
    ? `今天（${todayKey}）的用量；与左侧合计的范围无关，合计是全部历史`
    : `今天（${todayKey}）还没有记录`;
  // 三级：派生比值与轮次。轮次降到这里 —— 它是个背景量，不回答“贵不贵”。
  const footprint = [
    turnCount ? ['轮次', compact(turnCount), '一条 user 消息到下一次 user 消息之间算一轮；不是 API 请求数'] : null,
    turnCount && total ? ['平均每轮', compact(total / turnCount), '合计 Token ÷ 轮次；含该轮全部工具调用与缓存读'] : null,
    summary.outputTokens > 0 ? ['输入输出比', `${Math.round(input / summary.outputTokens)}:1`, '输入含缓存读取，所以这个比值主要反映上下文有多长，不是模型在喷字'] : null,
  ].filter(Boolean);
  // 数值节点。
  //
  // 为什么不能直接 h('strong', {}, value)：看板每帧都 replaceChildren，
  // 新节点天生不知道“自己刚才显示的是几”，滚动就没有起点（只能从 9 掉下来或直接闪现）。
  // 所以把上一帧的显示值记在文档上（kpiMem('values')，key=标签文字），
  // 新节点出生时先落到旧值（不带动画），等它进了文档再滚到新值。
  // 这跟今日用量那份状态是同一套手法：把“上一帧的状态”从 DOM 里拿出来。
  const mem = kpiMem(container);
  const prevValues = mem.get('values') || new Map();
  const nextValues = new Map();
  const pendingRolls = [];
  const valueNode = (labelText, text, opts) => {
    const strong = h('strong', {});
    const str = String(text ?? '');
    nextValues.set(labelText, str);
    const prev = prevValues.get(labelText);
    if (prev !== undefined && prev !== str) {
      setValue(strong, prev, { animate: false });   // 先站到旧刻度
      pendingRolls.push({ strong, text: str, reel: !!opts?.reel });  // 进文档后再滚过去
    } else {
      setValue(strong, str, { animate: false });    // 首帧/未变：直接落位，不滚
    }
    return strong;
  };

  // 格子内只留标签和数字。口径全部退到 title（悬停可见），不上屏。
  const tile = (className, label, value, hint) => h('div', {
    className: `tt-kpi ${className}`, title: hint, 'data-tt-select': '',
  }, h('span', {}, label), valueNode(label, value));
  // 三级：长条形，标签与数字横排，不换行。形状本身就说明它比块状轻一档。
  const strip = (label, value, hint) => h('div', {
    className: 'tt-kpi tt-kpi-strip', title: hint, 'data-tt-select': '',
  }, h('span', {}, label), valueNode(label, value));

  // 会换名字的那一格（二级第二格：单轮 P90 ↔ 日均消耗）。
  //
  // 三个地方要一起动，否则“换指标”看起来就是内容被换掉而不是一个表盘转过一格：
  //   数字走 setValue({reel:true}) — 两个值分属不同的量（一个是尾部、一个是均值），
  //   逐位滚会把它们当成一次进位，那是假动态；
  //   标签走 setLabel — 名字也必须滚，只有数字滚、名字瞬移，看着像两张卡叠了一下；
  //   两边方向用同一个 rollDirection（跟屏上那个数变大变小走），不能各转各的。
  // 上一帧的标签存在 slotMem 里（而不是 values 的“标签作 key”那套）：
  // 名字变了 key 就变了，新节点就找不到自己的上一帧，于是每次换名都是硬跳。
  const slotMem = mem.get('secondSlot') || null;
  const pendingLabelRolls = [];
  const swapTile = (label, value, hint) => {
    const text = String(value ?? '');
    const labelEl = h('span', { className: 'tt-label' });
    const renamed = !!slotMem && slotMem.label !== label;
    // 方向只看数字：上一个值在 values 那份记录里（key 固定为 #second-slot），
    // 与数字那边用的 rollDirection 同一个函数、同一对输入，两边不可能转反。
    const dir = renamed ? rollDirection(prevValues.get('#second-slot'), text) : 1;
    // 两帧共用同一张档位表：静态那一帧也把旧名摆到它在表里的那一格，
    // 否则起始位置对不上，动画头一帧会先跳一下（实测）。
    const order = renamed ? labelStops(slotMem.label, label, dir) : [label];
    // 先站到上一次的名字上（带子铺好、不滚），进文档后再滚到新名字。
    setLabel(labelEl, renamed ? slotMem.label : label, { animate: false, order });
    if (renamed) pendingLabelRolls.push({ el: labelEl, text: label, order });
    const strong = valueNode('#second-slot', text, { reel: renamed });
    return h('div', {
      className: 'tt-kpi', title: hint, 'data-tt-select': '', 'data-tt-slot': 'second',
    }, labelEl, strong);
  };
  // 主卡：合计 + （只在全部历史下出现的）今日用量。
  const primaryCard = () => {
    const prev = mem.get('today');
    const main = h('div', { className: 'tt-kpi-main', 'data-tt-fit-box': '' },
      h('span', {}, '合计 Token'), valueNode('合计 Token', compact(total)));
    const card = h('div', { className: 'tt-kpi tt-kpi-primary', title: primaryHint, 'data-tt-select': '' }, main);

    // 该收起时仍然把这一列渲染出来（用上次的文字），否则新节点上没东西可淡出，
    // 就还是硬生生消失。
    const show = showToday || prev?.show === true;
    if (show) {
      const txt = showToday ? todayText : (prev?.text ?? todayText);
      const hint = showToday ? todayHint : (prev?.hint ?? todayHint);
      card.append(h('div', { className: 'tt-kpi-today', title: hint, 'data-tt-select': '', 'data-tt-fit-box': '' },
        h('span', {}, '今日用量'), valueNode('今日用量', txt)));
      // 只在“状态真的变了”时才放过渡；否则每次换筛选都会重放一遍进出。
      if (prev && prev.show !== showToday) card.dataset[showToday ? 'ttEnter' : 'ttLeave'] = '';
    }
    mem.set('today', {
      show: showToday,
      text: showToday ? todayText : null,
      hint: showToday ? todayHint : null,
    });
    return card;
  };
  const kpiBlock = h('div', { className: 'tt-board-kpis' },
    // 一级：左侧竖直整块，高度自动等于右侧两行之和（grid 跨行撑开，不写死像素）。
    // 内部再分两列：左“合计”右“今日用量”，中间一条竖线。
    //
    // 「今日用量」只在全部历史下出现，且进出要有过程。难点在：
    // 看板每帧都 replaceChildren 全量重建，新节点天生没有“上一个状态”——
    // 直接挂上去就是硬生生闪现。所以把“上一帧有没有”记在容器上，
    // 新节点出生时就知道这次该进场还是该退场，过渡由 kpi-fit.mjs 分两帧驱动。
    primaryCard(),
    // 二级：右侧上行，块状卡片。
    h('div', { className: 'tt-kpi-row tt-kpi-row-secondary' },
      tile('', '缓存命中率', fmtPct(summary.cacheHitRate, 1),
        '缓存读取 Token / 总 Token；命中部分按折后单价计'),
      // 这一格在两个量之间换，跟着“选了几天的窗口”走：
      // 只看一天时日均恒等于左边的合计，摆上去就是同一个数印两遍，而那一刻真正想知道的是
      // “最贵的一轮有多贵”（尾部风险）。窗口一长，日均才开始回答真问题 —— 一天烧多少。
      singleDay
        ? swapTile('单轮 P90', turns ? compact(turns.p90) : '—',
          '一轮对话累计用量（含该轮全部工具调用）的 90 分位，不是单次 API 请求')
        : swapTile('日均消耗', compact(dailyAverage(total, days.length)),
          '合计 Token ÷ 所选范围的日历天数（含没有记录的空白日）'),
      tile('', '会话数', a?.sessionCount ? compact(a.sessionCount) : '—',
        '有记录用量的日志会话数量（含桌面、子代理、后台、桥接四类）'),
      h('div', {
        className: 'tt-kpi tt-kpi-cost',
        title: costKnown ? moneyHint(getCurrency(), { rate: moneyRate }) : '价格表里还没有可用单价，费用无法估算',
        'data-tt-select': '',
        ...(costKnown ? {} : { 'data-unpriced': '' }),
      }, h('span', {}, `预估费用 · ${moneyCode()}`),
        // 键用固定的 'cost' 而不是标签文字：货币一换（USD→CNY）标签就变了，
        // 拿标签当键会让新节点找不到自己的上一帧，金额只能硬跳。
        valueNode('cost', costKnown ? formatMoney(summary.estimatedCost, { rate: moneyRate }) : '—')),
    ),
    // 三级：右侧下行，长条形。流量总消耗排第一列（列宽见 CSS：它比另外三条字长）；
    // 键固定用 'traffic'，不拿标签文字当 key。
    h('div', { className: 'tt-kpi-row tt-kpi-row-tertiary' },
      h('div', {
        className: 'tt-kpi tt-kpi-strip tt-kpi-traffic',
        title: trafficHint,
        'data-tt-select': '',
        ...(traffic ? {} : { 'data-empty': '' }),
      }, h('span', {}, '流量总消耗'), valueNode('traffic', trafficText)),
      ...footprint.map(([label, value, hint]) => strip(label, value, hint))),
  );
  container.append(kpiBlock);

  // 节点已进文档，现在才能起滚。
  // 必须先在文档里逼一次布局：建节点时 setValue 写的是“旧刻度”，但那会儿元素还脱着文档，
  // 那次逼布局量到的是 0、什么都没落地。不补这一下，浏览器会把“旧刻度→新刻度”看成
  // 一次性赋值，过渡不会建立（实测就是直接跳到终值，看不到滚动）。
  // 用同步逼布局而不是 rAF：headless 下 rAF 会被节流，探针里量到的就是错的。
  if (pendingRolls.length || pendingLabelRolls.length) {
    kpiBlock.getBoundingClientRect();
    for (const r of pendingRolls) setValue(r.strong, r.text, { animate: true, reel: r.reel });
    for (const r of pendingLabelRolls) setLabel(r.el, r.text, { animate: true, order: r.order });
  }
  mem.set('values', nextValues);
  // 这一格上一帧叫什么名字。值不另存一份：它在 values 的 '#second-slot' 里。
  mem.set('secondSlot', { label: singleDay ? '单轮 P90' : '日均消耗' });
  if (!a) { empty(container, '小时分布尚未就绪，请稍后刷新。'); return; }
  // 全宽色带图：紧随 KPI，位于下面的细分图之前。它是唯一一张完整响应顶部时间范围的图。
  let flowPanel = flowPanels.get(container);
  if (!flowPanel) { flowPanel = createFlowPanel(); flowPanels.set(container, flowPanel); }
  // 顺序很重要：先把面板挂回容器，再更新内容。
  // 上面那句 replaceChildren 会把它整块摘下文档，而 update 里要改曲线的 d——
  // 元素不在文档里时写 d，浏览器就没有“之前的样子”，过渡不会建立（换日期看着就是硬跳）。
  // pin() 里那次逼布局同理，脱着文档时等于没逼。
  container.append(flowPanel.root);
  flowPanel.update(a, days, dashboard.agentNames || {});
  const totals = new Map();
  for (const day of a.daily) for (const [id, n] of Object.entries(day.models)) totals.set(id, (totals.get(id) || 0) + n);
  // 空 id = 会话里没记 model 的那批（引擎归到 ''）。它不能当筛选值：点了既筛不出东西，
  // 界面上又看不出选了什么（asList 会把空串丢掉），人就卡在「已筛选」里出不来。
  // 图里照旧显示这一层，只是不给它点选。
  const named = (id) => (String(id ?? '').trim() ? id : '未记录模型');
  const allModels = [...totals].filter(([id]) => String(id ?? '').trim()).sort((x,y) => y[1]-x[1]).map(([id]) => id);
  const color = id => COLORS[Math.max(0, allModels.indexOf(id)) % COLORS.length];
  const selectModel = (id, event, ordered = allModels) => {
    if (!String(id ?? '').trim()) return;
    const picked = pickValues(state.model, id, ordered, modsOf(event), anchors.model);
    anchors.model = id;
    patch({ model: picked });
  };
  const grid = h('div', { className: 'tt-board-grid' }); container.append(grid);
  const scale = scaleFor(days);
  const agent = panel('工作空间活跃分布', '当前按 Agent 归属 · 点击筛选', 'tt-agent-panel');
  const topRow = splitRow('boardTopSplit', '调整上方面板宽度', state, patch);
  const bottomRow = splitRow('boardBottomSplit', '调整下方面板宽度', state, patch);
  grid.append(topRow.row, bottomRow.row);
  if (!a.agents.length) empty(agent.body, '所选范围暂无 Agent 用量');
  // Agent 的小时拆分只有后端 canSplit 时才有（按模型 / 供应商筛选会整块撤掉），拿不到就退回按天。
  const agentHours = new Map();
  for (const c of a.heatmap) for (const [id, v] of Object.entries(c.agents || {})) {
    const key = `${id}/${c.date}/${c.hour}`;
    agentHours.set(key, (agentHours.get(key) || 0) + v);
  }
  const agentScale = scale === 'hour' && agentHours.size ? 'hour' : 'day';
  const agentSlots = timeSlots(days, agentScale);
  const agentValue = (item, s) => (agentScale === 'hour'
    ? (agentHours.get(`${item.id}/${s.key}`) || 0)
    : (item.days[s.date] || 0));
  const activityPeak = a.agents.reduce((peak, item) => agentSlots.reduce((max, s) => Math.max(max, agentValue(item, s)), peak), 0);
  const agentIds = a.agents.map((x) => x.id);   // Shift 整段加选的顺序：按这张表里从上到下的排列
  const intensityLabels = ['无用量', '低：低于峰值 1%', '较低：峰值 1%–5%', '中：峰值 5%–20%', '较高：峰值 20%–50%', '高：峰值 50% 及以上'];
  const unit = agentScale === 'hour' ? '小时' : '日';
  agent.body.append(h('div', { className: 'tt-agent-intensity-key', 'aria-label': `每${unit}用量强度图例：无用量和五档蓝色，同屏统一标尺` },
    h('span', {}, `${unit}用量`), h('span', {}, '无'),
    ...intensityLabels.map((label, level) => h('i', { 'data-intensity': level, title: `${label}；同屏最高${unit}用量 ${compact(activityPeak)} Token`, style: `background:var(--tt-activity-${level})` })), h('span', {}, '高'),
    h('span', { className: 'tt-agent-scale-note' }, '同屏统一标尺')));
  // 整张表按“块”标成可拖：手的落点大多不在那一条条小色块上，标细了就会“拖不动”。
  // 真正要选字的几列（名称/Token/占比）在下面单独标 data-tt-select，更近的那个赢。
  const agentList = h('div', { className: 'tt-agent-list', 'data-tt-pan': '', style: `--timeline-columns:${Math.max(1, agentSlots.length)}` }); agent.body.append(agentList);
  agentList.append(h('div', { className: 'tt-agent-axis' }, h('span', {}, '名称'), h('span', {}, 'Token'), h('span', {}, '占比'),
    h('span', { className: 'tt-agent-axis-dates', 'data-tt-pan': '' }, ...agentSlots.map((s, i) => h('small', { title: s.label }, slotLabel(s, i, agentSlots.length, agentScale))))));
  for (const item of a.agents) {
    const name = dashboard.agents.find(x => x.id === item.id)?.name || item.id;
    const cells = h('span', { className: 'tt-agent-cells', 'data-tt-pan': '', style: `grid-template-columns:repeat(${Math.max(1, agentSlots.length)},minmax(2px,1fr))` },
      ...agentSlots.map(s => {
        const value = agentValue(item, s), level = activityLevel(value, activityPeak);
        return h('i', { 'data-intensity': level, title: `${s.label} · ${compact(value)} Token · ${intensityLabels[level]}`, style: `background:var(--tt-activity-${level})` });
      }));
    agentList.append(h('button', { className: 'tt-agent-row', type: 'button', title: name, 'data-tt-pan': '',
      'aria-label': `筛选 Agent ${name}`, 'aria-pressed': String(asList(state.agent).includes(item.id)),
      onClick: (event) => {
        const picked = pickValues(state.agent, item.id, agentIds, modsOf(event), anchors.agent);
        anchors.agent = item.id;
        patch({ agent: picked });
      } },
      h('span', { className: 'tt-agent-name', 'data-tt-select': '' }, name), h('b', { 'data-tt-select': '' }, compact(item.totalTokens)),
      h('small', { 'data-tt-select': '' }, `${(item.totalTokens / Math.max(1,total) * 100).toFixed(1)}%`), cells));
  }
  agent.body.append(h('footer', {}, !days.length ? '暂无记录'
    : `${days[0]} — ${days.at(-1)} · ${agentScale === 'hour' ? '每小时一条' : '每日一条'}${scale === 'hour' && agentScale === 'day' ? ' · 该筛选下无小时级 Agent 拆分' : ''}`));

  const heat = panel('日活分布', '24 小时 × 日期', 'tt-heat-panel'); topRow.append(agent.el, heat.el);
  heat.el.querySelector('header').append(h('div', { className: 'tt-heat-legend', 'aria-label': '热力图图例：由少到多' },
    h('span', {}, '少'), ...[.12,.3,.5,.7,1].map(opacity => h('i', { style: `opacity:${opacity}` })), h('span', {}, '多')));
  const periods = [0,0,0,0]; for (const cell of a.heatmap) periods[Math.floor(cell.hour/6)] += cell.totalTokens;
  heat.body.append(h('div', { className: 'tt-time-bands' }, ...periods.map((n,i) => h('div', {},
    h('span', {}, ['凌晨 0–6','上午 6–12','下午 12–18','晚间 18–24'][i]), h('b', {}, fmtPct(n / Math.max(1,a.hourlyTotal) * 100,1))))));
  if (!a.heatmap.length || !days.length) empty(heat.body, '所选范围没有小时级记录');
  else {
    // 横轴 24 小时、纵轴日期，最新一天排在最上面（要翻更早的自己往下滚）。格子按可用宽度做成
    // 方块：这个面板是横长的，格子一旦被拉成细长条，深浅就看不出差别了。
    const byCell = new Map(a.heatmap.map(c => [`${c.date}/${c.hour}`, c.totalTokens]));
    const max = Math.max(1, ...a.heatmap.map(c => c.totalTokens));
    const grid = h('div', { className: 'tt-heat-grid', 'data-tt-pan': '' }, h('span', { className: 'tt-heat-corner' }),
      ...Array.from({ length: 24 }, (_, hour) => h('span', { className: 'tt-heat-hour' }, hour % 3 === 0 ? String(hour).padStart(2, '0') : '')));
    for (const date of [...days].reverse()) {
      grid.append(h('span', { className: 'tt-heat-day' }, date.slice(5)));
      for (let hour = 0; hour < 24; hour++) {
        const n = byCell.get(`${date}/${hour}`) || 0;
        const alpha = n ? .15 + .85 * Math.log1p(n) / Math.log1p(max) : .06;
        grid.append(h('i', { className: 'tt-heat-cell',
          style: `background:color-mix(in srgb, var(--tt-heat) ${(alpha * 100).toFixed(1)}%, transparent)`,
          title: `${date} ${String(hour).padStart(2, '0')}:00–${String(hour + 1).padStart(2, '0')}:00 · ${compact(n)} Token` }));
      }
    }
    heat.body.append(h('div', { className: 'tt-heat-scroll', 'data-tt-pan': '' }, grid));
  }
  heat.body.append(h('footer', {}, `小时记录覆盖 ${fmtPct(a.hourlyTotal / Math.max(1,a.dailyTotal) * 100,1)} · ${a.timeZone || '日志本地时间'} · ${days.length} 天 · 最新在上`));

  const dist = panel('单轮请求大小分布', `会话轮次口径 · ${(a?.turnSize?.turnCount || 0).toLocaleString()} 轮`, 'tt-dist-panel');
  // 摘要是引擎侧算好的（次数 / P50 / P90 / 32 桶），前端不再搬明细自己算。
  const samples = a?.turnSize?.models || [];
  if (!samples.length) empty(dist.body, '该范围没有轮次明细');
  else {
    dist.body.append(h('div',{className:'tt-dist-head'},h('span',{},'模型 / 轮次'),h('span',{},'P50'),h('span',{},'P90'),h('span',{},'分布 · 横轴为 Token 对数')));
    const list = h('div', { className: 'tt-dist-list' }); dist.body.append(list);
    const shownSamples = samples.slice(0, 8);
    const shownIds = shownSamples.map((s) => s.id);   // Shift 整段加选的顺序：按这张表里从上到下的排列
    for (const sample of shownSamples) {
      const shown = named(sample.id);
      const chart=svg(240,38,`${shown} 会话轮次分布`), d=pathFor(sample.bins,240,34,false,true);
      chart.append(node('path',{d:`${d} L240,38 L0,38 Z`,fill:color(sample.id),'fill-opacity':.23,stroke:color(sample.id),'stroke-width':1},[title(`${sample.count} 轮 · P50 ${compact(sample.p50)} · P90 ${compact(sample.p90)}`)]));
      list.append(h('button',{type:'button',className:'tt-dist-row',title:shown,
        'aria-pressed': String(asList(state.model).includes(sample.id)),
        onClick:(event)=>selectModel(sample.id,event,shownIds)},
        h('span',{},h('b',{},shown),h('small',{},`${sample.count.toLocaleString()} 轮`)),h('b',{},compact(sample.p50)),h('b',{},compact(sample.p90)),chart));
    }
  }
  dist.body.append(h('footer',{},'按一轮对话累计用量统计（含该轮的全部工具调用），不是单次 API 请求。'));

  const right=h('div',{className:'tt-board-right'});bottomRow.append(dist.el, right);
  const ridge=panel('0–24 时分布 · 按模型','每条曲线独立缩放 · 平滑显示');right.append(ridge.el);
  const hourModels=a.modelHours.filter(m => String(m?.id ?? '').trim()).slice(0,7);
  if (!hourModels.length) empty(ridge.body,'该范围暂无小时模型数据');
  else {
    const chart=svg(500,114,'各模型小时用量曲线');
    for (let i=0;i<=4;i++) { const x=12+i*118; chart.append(node('line',{x1:x,x2:x,y1:4,y2:90,stroke:'var(--tt-b2)','stroke-dasharray':'2 4'}));chart.append(node('text',{x,y:109,class:'tt-axis'},[String(i*6)])); }
    const ridgeIds = hourModels.map(m => m.id);   // Shift 整段加选的顺序：按曲线上画的顺序
    for (const model of hourModels) {
      const on = asList(state.model).includes(model.id);   // 选中的曲线加粗加重，多选后一眼看得出选了哪几条
      const path=node('path',{d:`${pathFor(model.hours,472,84,false,true)} L472,88 L0,88 Z`,transform:'translate(12,2)',fill:color(model.id),'fill-opacity':on?.3:.15,stroke:color(model.id),'stroke-width':on?2.2:1.4,tabindex:0,role:'button','aria-label':`筛选模型 ${model.id}`},[title(`${model.id} · ${compact(model.totalTokens)} Token`)]);
      path.addEventListener('click',(e)=>selectModel(model.id,e,ridgeIds));path.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();selectModel(model.id,e,ridgeIds);}});chart.append(path);
    }
    ridge.body.append(chart,legend(hourModels.map(m=>m.id),color,state.model,selectModel));
  }
  const daily=panel(scale === 'hour' ? '每小时模型用量比例' : '每日模型用量比例','柱高为总量 · 分段为模型占比');right.append(daily.el);
  const barSlots = timeSlots(days, scale);
  if (!barSlots.length) empty(daily.body, `所选范围暂无${scale === 'hour' ? '小时级' : '日'}汇总`);
  else {
    // 小时档的每格模型量取 heatmap（后端一直给 models）；天档取日汇总。
    const byHourModels = new Map(a.heatmap.map(c => [`${c.date}/${c.hour}`, c.models || {}]));
    const byDay = new Map(a.daily.map(d => [d.date, d]));
    const modelsAt = (s) => (scale === 'hour' ? (byHourModels.get(s.key) || {}) : (byDay.get(s.date)?.models || {}));
    const slotTotal = (s) => { const m = modelsAt(s); let n = 0; for (const id of Object.keys(m)) n += m[id] || 0; return n; };
    const max = Math.max(1, ...barSlots.map(slotTotal)), step = 480 / barSlots.length;
    const chart = svg(500, 118, '模型 Token 堆叠柱状图');
    barSlots.forEach((s, i) => {
      const models = modelsAt(s); let y = 90;
      for (const id of allModels) {
        const n = models[id] || 0; if (!n) continue;
        const height = n / max * 82; y -= height;
        const bar = node('rect', { x: 10 + i * step + 1, y, width: Math.max(1, step - 3), height, fill: color(id), rx: .8 }, [title(`${s.label} · ${id} · ${compact(n)} Token`)]);
        bar.addEventListener('click', () => patch({ range: 'all', from: s.date, to: s.date }));
        chart.append(bar);
      }
      const label = slotLabel(s, i, barSlots.length, scale);
      if (label) chart.append(node('text', { x: 10 + i * step + step / 2, y: 109, class: 'tt-axis', 'text-anchor': 'middle' }, [label]));
    });
    daily.body.append(chart,legend(allModels,color,state.model,selectModel,totals));
  }
  container.append(h('p',{className:'tt-board-note'},'数据来自 HanaAgent 本地日志汇总；图表沿用日志日期。模型颜色仅用于区分数据序列。'));
}
