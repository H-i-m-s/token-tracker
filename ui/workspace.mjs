import { applyAppearance } from "./appearance.mjs";
import { applyPinnedTheme } from "./theme.mjs";
import { refreshSkins } from "./theme-catalog.mjs";
import { applyBoardLayout } from "./board-layout.mjs";
import { renderAnalytics } from "./analytics.mjs";
import { installKpiFit } from "./kpi-fit.mjs";
import { createFilterStatus } from "./filter-chips.mjs";
import { asList, selectionKey } from "./selection.mjs";
import { saveDetailsCSV } from "./csv-export.mjs";
import { bootstrap } from "./bootstrap.mjs";
import { VALID_VIEWS } from "./app-state.mjs";
import { AppApi } from "./app-api.mjs";
import { h, RANGES, fmt, formatDateTime, createPills, createUnitRow, createCurrencyRow, createThemeRow, installDetailsDismiss, selectOptions, timeAgo } from "./components.mjs";
import { enhanceSelects, closeOpenSelect } from "./custom-select.mjs";
import { getUnitSystem, setUnitSystem, unitsFromSnapshot } from "./units.mjs";
import { getCurrency, setCurrency, setFxRate, getFxRate, currencyFromSnapshot } from "./currency.mjs";
import { getFlowStack, setFlowStack, stackFromSnapshot } from "./flow-stack.mjs";
import { DETAIL_SORTS, DETAIL_THRESHOLDS, viewRows, sumTokens, pageSlice, hitRate, decodeRows } from "./details-view.mjs";
import { formatBytes, trafficOf, trafficSeries, trafficSegments, TRAFFIC_SEGMENTS, dateTicks, trafficAxisMax, trafficLine, trafficBreakdownOf, trafficBreakdownParts, trafficBreakdownBarLabel, trafficBreakdownEach, trafficBreakdownEachCell, trafficBreakdownTop } from "./traffic.mjs";
import { createDateRangePicker, closeOpenDate } from "./custom-date.mjs";
import { datePanelKeydown } from "./date-panel.mjs";
import { createViewGestures } from "./view-track.mjs";
import { drawSparkline, drawRing, drawUsageChart, fmtTokensShort } from "./charts.mjs";
import { upgradeTitles, closeHoverTip } from "./hover-tip.mjs";
import { createPointerHudPlacer } from "./pointer-hud.mjs";
// 展开收起与价格卡同一套曲线（300ms 开、240ms 收，尊重 reduced-motion），
// 两处动效节奏一致，用户不会觉得这是两个东西。
import { expandFromZero, collapseToZero } from "./collapse-anim.mjs";

const PAGE_SIZE = 50;
const POLL_INTERVAL_MS = 5000;
// 工作台可见性租约心跳：每 10 秒续期一次，引擎侧 TTL 30 秒。
const PRESENCE_HEARTBEAT_MS = 10000;
let leaseSeq = 0;
function createLeaseId() {
  leaseSeq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `ws-${Date.now().toString(36)}-${leaseSeq.toString(36)}-${rand}`;
}
// 五块视图的先后顺序：切页签时用它判断方向（往右的页签 = 内容往左滑）。
const VIEW_ORDER = ["overview", "traffic", "balance", "details", "realtime"];

// 「点得开」抽屉里的小组件（模块级：不依赖实例状态）
const turnFact = (label, value) => h("span", { className: "tt-turn-fact" }, h("em", {}, label), value);
// 只取时分秒：同一轮的调用都在同一天里
function clockOf(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
// 行数/次数这类「数了多少个」的整数：要精确可读（17,393），不能像 token 那样缩写成 17.4k。
function fmtInt(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString("en-US") : "—";
}
// 文件大小：MB 以上才像会话文件该有的量级（70.6 MB 这种数要看得见）
function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "—";
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(0) + " KB";
  return v + " B";
}
// 当前选中的字符数（拿不到就当 0）。只用来比较「这一次手势有没有选出新文字」。
function selectedLength() {
  try { return typeof window.getSelection === "function" ? String(window.getSelection() || "").length : 0; } catch { return 0; }
}
// 距上一条消息的间隔。含排队与工具往返，只是间隔，不是生成耗时，所以不叫「耗时」。
function gapText(ms) {
  const s = Number(ms) / 1000;
  if (!Number.isFinite(s) || s <= 0) return "—";
  if (s < 60) return s.toFixed(1) + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m" + Math.round(s - m * 60) + "s";
  return (s / 3600).toFixed(1) + "h";
}
const MAX_SPARK_POINTS = 40;

// 选项里的占位文案曾被当成真实筛选值存进 state（见 components.mjs selectOptions 的注释）。
// 这种值只能来自那个 bug，不可能是真实的 agent / 模型 / 供应商 id，见到即清。
const PLACEHOLDER_VALUES = new Set(["全部 Agent", "全部模型", "全部 Provider", "全部类型"]);

// 名册按显示名排序，且中文按拼音排；只比 id 的话中文名会全部排到英文后面去。
function byLabel(a, b) {
  return String(a.label || a).localeCompare(String(b.label || b), "zh-Hans-CN");
}

// 账单图的窗口起止：写到分钟，跟着图的粒度走。
function dsClock(ts) {
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ── 流量视图的图：每日堆叠柱 ──
// 几何画在固定坐标系的 SVG 里（preserveAspectRatio:none 铺满容器），刻度文字放 HTML 层 ——
// 与官网账单图同一套做法：界面变宽时图形横向铺开，字不跟着被拉宽。
const TRAFFIC_VIEW = { W: 680, H: 220, padL: 50, padR: 8, padT: 10, padB: 22, ticks: 4 };
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, String(v));
  return el;
}
function buildTrafficChart(series) {
  const { W, H, padL, padR, padT, padB, ticks } = TRAFFIC_VIEW;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const max = trafficAxisMax(Math.max(...series.map((d) => d.total), 1));
  const yAt = (v) => padT + plotH - (v / max) * plotH;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", role: "img", "aria-label": "每日流量：上传与下载堆叠柱状图" });
  const axes = h("div", { className: "tt-traffic-axes" });
  const put = (x, y, text, anchor = "end") => {
    const label = h("span", {});
    label.textContent = text;
    label.style.left = ((x / W) * 100).toFixed(3) + "%";
    label.style.top = ((y / H) * 100).toFixed(3) + "%";
    label.style.transform = anchor === "end" ? "translate(-100%,-50%)" : anchor === "middle" ? "translate(-50%,-50%)" : "translate(0,-50%)";
    axes.append(label);
  };
  for (let i = 0; i <= ticks; i++) {
    const y = padT + (i / ticks) * plotH;
    svg.append(svgEl("line", {
      x1: padL, y1: y, x2: padL + plotW, y2: y,
      stroke: "var(--tt-b3)", "stroke-width": 1,
      "stroke-dasharray": i === ticks ? "0" : "2 4", "vector-effect": "non-scaling-stroke",
    }));
    put(padL - 6, y, formatBytes(max * (1 - i / ticks)), "end");
  }

  const slot = plotW / Math.max(1, series.length);
  const barW = Math.max(1, Math.min(26, slot * 0.64));
  series.forEach((day, i) => {
    const x = padL + slot * i + (slot - barW) / 2;
    const col = svgEl("g", { class: "tt-traffic-col" });
    // 整列的透明命中区：柱子很矮的日子也悬停得到
    col.append(svgEl("rect", { x: padL + slot * i, y: padT, width: slot, height: plotH, fill: "transparent" }));
    let acc = 0;
    for (const seg of trafficSegments(day)) {
      if (!(seg.value > 0)) continue;
      const y0 = yAt(acc);
      const y1 = yAt(acc + seg.value);
      col.append(svgEl("rect", { x, y: y1, width: barW, height: Math.max(0.5, y0 - y1), fill: `var(${seg.color})` }));
      acc += seg.value;
    }
    if (day.total > 0) col.setAttribute("data-tt-day", String(day.date || ""));
    svg.append(col);
  });

  for (const i of dateTicks(series.length)) {
    const cx = padL + slot * (i + 0.5);
    put(cx, H - 6, String(series[i].date || "").slice(5), i === 0 ? "start" : i === series.length - 1 ? "end" : "middle");
  }
  const chart = h("div", { className: "tt-traffic-chart", "data-tt-select": "" }, svg, axes);
  // 悬停读数：与色带图共用同一个浮层样式（.tt-flow-hud）与定位器（pointer-hud.mjs）。
  // 之前靠每列 <g> 的 title，浮层贴在整列元素的边框上，柱子矮时会被甩到图表外面；
  // 现在改成跟着指针走，避让规则与色带图一致。
  const hud = h("div", { className: "tt-flow-hud tt-traffic-hud" });
  chart.append(hud);
  const placeHud = createPointerHudPlacer();
  let hudIdx = -1;
  const fillHud = (day) => {
    const t = trafficOf(day);
    hud.replaceChildren(
      h("b", {}, String(day.date || "")),
      ...trafficSegments(day).map((seg) => h("span", {},
        h("i", { style: `background:var(${seg.color})` }),
        seg.label,
        h("em", {}, formatBytes(seg.value)))),
      h("span", {}, "上传合计", h("em", {}, formatBytes(t.upload))),
      h("span", {}, "下载合计", h("em", {}, formatBytes(t.download))),
      h("span", {}, "总合计", h("em", {}, formatBytes(t.total))),
    );
  };
  const hideHud = () => { hud.className = "tt-flow-hud tt-traffic-hud"; hudIdx = -1; };
  chart.addEventListener("mousemove", (event) => {
    const box = chart.getBoundingClientRect ? chart.getBoundingClientRect() : null;
    if (!box || !box.width) return;
    const px = event.clientX - box.left;
    const py = event.clientY - box.top;
    const sx = (px / box.width) * W;
    if (sx < padL || sx > W - padR) { hideHud(); return; }
    const idx = Math.min(series.length - 1, Math.max(0, Math.floor((sx - padL) / slot)));
    const day = series[idx];
    if (!day || !(day.total > 0)) { hideHud(); return; }
    if (idx !== hudIdx) { fillHud(day); hudIdx = idx; }
    hud.className = "tt-flow-hud tt-traffic-hud on";
    placeHud(hud, box, px, py);
  });
  chart.addEventListener("mouseleave", hideHud);
  return chart;
}

// ── 流量视图的卡：「发往上游」（一次请求上传的字节组成）──
// 结构参照 magpie 的请求上传组成卡：一句说明 + 比例条 + 图例 + 按 Agent / 模型的两栏表。
// 数据（normalize 过的 trafficBreakdown）缺省时调用方不画这张卡。
function buildUpCard(bd) {
  const parts = trafficBreakdownParts(bd);
  const bar = h("div", {
    className: "tt-up-bar",
    role: "img",
    "aria-label": trafficBreakdownBarLabel(parts),
  }, ...parts.map((p) => h("i", {
    className: "tt-up-seg",
    style: `background:var(${p.color});flex:0 1 ${(p.share * 100).toFixed(3)}%`,
    title: p.title,
  })));
  const legend = h("div", { className: "tt-up-legend" }, ...parts.map((p) => h("span", { className: "tt-up-leg", title: p.title },
    h("i", { className: "tt-up-dot", style: `background:var(${p.color})` }),
    h("span", { className: "tt-up-leg-name" }, p.label),
    h("b", { className: "tt-up-leg-bytes" }, formatBytes(p.value)),
    h("span", { className: "tt-up-leg-pct" }, p.percentText),
  )));
  const list = (title, rows) => {
    const top = trafficBreakdownTop(rows);
    return h("section", { className: "tt-up-list" },
      h("div", { className: "tt-up-list-title" }, title),
      top.length
        ? h("table", { className: "tt-up-table" },
          h("thead", {}, h("tr", {},
            h("th", { className: "nm" }, "名称"),
            h("th", { className: "num" }, "已发送"),
            h("th", { className: "num" }, "每个请求"),
          )),
          h("tbody", {}, ...top.map((row) => {
            const name = row.name || "—";
            return h("tr", {},
              h("td", { className: "nm" },
                h("span", { className: "tt-up-name", title: name === "—" ? undefined : name }, name),
                h("i", { className: "tt-up-meter", style: `width:${Number(row.barPct.toFixed(1))}%` }),
              ),
              h("td", { className: "num" }, formatBytes(row.upBytes)),
              h("td", { className: "num" }, trafficBreakdownEachCell(row)),
            );
          })),
        )
        : h("div", { className: "tt-up-list-empty" }, "—"),
    );
  };
  return h("div", { className: "tt-up-card", "data-tt-select": "" },
    h("div", { className: "tt-up-hd" },
      h("span", { className: "tt-up-title" }, "发往上游"),
      h("span", { className: "tt-up-each" }, trafficBreakdownEach(bd)),
    ),
    h("p", { className: "tt-up-note" }, "每个请求都会把整段对话连同系统提示词和工具定义重新发送一遍，所以一个请求的字节数随上下文增长。"),
    bar,
    legend,
    h("div", { className: "tt-up-lists" },
      list("Agent", bd.byAgent),
      list("模型", bd.byModel),
    ),
  );
}

export class WorkspaceApp {
  constructor({ hana, api, state, container, mock = false }) {
    this.hana = hana;
    this.api = api;
    this.state = state;
    this.container = container;
    this.mock = mock;

    this.dsSeq = 0;
    this.snapshot = null;
    this.dashboard = null;
    this.balances = [];
    this.dsUsage = null;
    this.sparkHistory = [];
    this.loading = 0;
    this.foregroundLoads = 0;
    this.busyTimer = null;
    this.busyVisible = false;
    this.error = "";
    this.notReady = false;
    this.dashboardRequest = 0;
    this.detailsRequest = 0;   // 单独的计数器：翻页只动明细，不能让先发出的整份请求把它盖回去
    this.disposed = false;
    this.visible = true;
    this.eventController = null;
    this.filterKey = "";
    // 顶部那排控件（范围 pills / 日期 / 显示设置）与筛选条各自记住“上一次画成什么样”。
    // 切页签也会走 onStateChange，若无条件重建，点一次页签就把这两块换一遍 —— 页签切换的“闪”就出在这里。
    this.chromeKey = "";
    // 输入栏状态位卡片的四个开关（card/cache/speed/ttft）。真相在插件侧（input-status.json），
    // 这里只是本地副本；默认全开，GET 回来之前菜单也画得对。
    this.inputStatusPrefs = { card: true, cache: true, speed: true, ttft: true };
    // 范围那排是持久的（只建一次、之后原地更新）：点范围时整排不重建，
    // 底下那块高亮才能从旧位置滑过去。
    this.rangePills = null;
    this.detailsPage = 1;
    // 明细的“看”法：默认跟后端一样的时间倒序；考古时改成按用量倒序 + 设门槛。
    this.detailsSort = "time";
    this.detailsMin = 0;
    this.agentNames = new Map();
    // 「点得开」：展开的那几行按 key（sessionKey#seq）记着；面板数据按同一把 key 缓存。
    this.turnOpen = new Set();
    this.turnDetail = new Map();

    this.pollTimer = null;
    this.presenceTimer = null;
    this.leaseId = createLeaseId();
    this.disposers = [];
    // 体检（只读）：切到体检那一页才取一次；载荷分解要重算一遍看板，所以再单独点一次才量。
    this.diagData = null;
    this.diagError = "";
    this.diagLoading = false;
    // 量过之后那把明细是否展开。量一次是主动动作，量完就给结果；之后它应该能收起来——
    // 不然每次进这一页都顶着几十行柱状图，而那个数字早就不新鲜了。
    this.diagBytesOpen = false;
  }

  async init() {
    this.renderShell();
    // 显示设置那类 <details> 浮层：点外面 / Esc 收起（看板与卡片共用一份行为）。
    installDetailsDismiss();
    const initial = this.state.get();
    this.filterKey = JSON.stringify([initial.range, initial.from, initial.to, selectionKey(initial.agent), selectionKey(initial.model), selectionKey(initial.provider), selectionKey(initial.type)]);
    this.disposers.push(
      this.state.subscribe((s) => this.onStateChange(s)),
      this.subscribeLifecycle(),
    );
    // 先上报可见性并等它完成（引擎可能因过期先补扫一轮），再拉首屏数据，避免看板先拿到旧数据。
    if (this.visible) {
      await this.reportPresence(true);
      this.startPresenceHeartbeat();
    }
    await this.loadInputStatusPrefs();
    await this.initialLoad();
    this.startPolling();
    // 衣橱皮肤清单是异步的：先按内置清单画一版，拿回来再补上那一组。
    // 不阻塞首屏 —— 主题下拉晚半秒多出一组，比整个看板等它强。
    refreshSkins(this.api).then((snapshot) => {
      if (this.disposed || !snapshot.themes.length) return;
      this.chromeKey = "";
      this.renderBoardControls();
    }).catch(() => {});
  }

  dispose() {
    this.disposed = true;
    this.trackDrag?.dispose?.();
    this.stopPolling();
    this.stopPresenceHeartbeat();
    void this.reportPresence(false);
    this.clearBusyTimer();
    for (const d of this.disposers) {
      try { d(); } catch {}
    }
    this.disposers = [];
    this.state.dispose();
  }

  // ---------- presence ----------

  async reportPresence(visible) {
    if (this.mock || typeof this.api?.reportPresence !== "function") return null;
    if (!this.leaseId) this.leaseId = createLeaseId();
    try {
      return await this.api.reportPresence({ visible: !!visible, leaseId: this.leaseId });
    } catch {
      return null;
    }
  }

  startPresenceHeartbeat() {
    this.stopPresenceHeartbeat();
    if (this.disposed) return;
    this.presenceTimer = setInterval(() => { void this.reportPresence(true); }, PRESENCE_HEARTBEAT_MS);
    this.presenceTimer?.unref?.();
  }

  stopPresenceHeartbeat() {
    if (!this.presenceTimer) return;
    clearInterval(this.presenceTimer);
    this.presenceTimer = null;
  }

  // ---------- lifecycle ----------

  subscribeLifecycle() {
    if (!this.hana.lifecycle?.subscribe) return () => {};
    let hiddenAt = 0;
    const off = this.hana.lifecycle.subscribe((life) => {
      if (life?.state === "hidden" || life?.visible === false) {
        hiddenAt = Date.now();
        this.visible = false;
        this.stopPolling();
        this.stopPresenceHeartbeat();
        void this.reportPresence(false);
      } else if (hiddenAt > 0) {
        hiddenAt = 0;
        this.visible = true;
        void this.resumeVisible();
      }
    });
    return off || (() => {});
  }

  // 从隐藏恢复可见：先上报并等待可见性请求完成，再拉数据、开轮询。
  async resumeVisible() {
    await this.reportPresence(true);
    if (this.disposed || !this.visible) return;
    this.startPresenceHeartbeat();
    await this.loadAll();
    if (this.disposed || !this.visible) return;
    this.startPolling();
  }

  startPolling() {
    this.stopPolling();
    if (!this.visible || this.disposed || !this.state.get().autoRefresh) return;
    if (!this.mock && this.api.watchEvents) {
      this.eventController = new AbortController();
      this.api.watchEvents({ signal: this.eventController.signal, onEvent: (event) => {
        if (event.type === "update" && !this.loading && !this.disposed && this.visible) this.loadSnapshot(false, { silent: true });
      } }).catch(() => { /* periodic snapshot remains the reconnect fallback */ });
    }
    this.pollTimer = setInterval(async () => {
      if (this.loading || this.disposed) return;
      await this.loadSnapshot(false, { silent: true });
      if (Date.now() - (this.balanceFetchedAt || 0) > 60000) await this.loadBalances(true, { silent: true });
    }, POLL_INTERVAL_MS);
  }

  stopPolling() {
    this.eventController?.abort();
    this.eventController = null;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // ---------- loading / error ----------

  setLoading(delta, { silent = false } = {}) {
    this.loading = Math.max(0, this.loading + delta);
    if (!silent) this.foregroundLoads = Math.max(0, this.foregroundLoads + delta);
    this.syncStatus();
  }

  // Background refreshes stay invisible. A foreground load only speaks up once
  // the request has had time to answer, so an instant reply never flashes.
  syncStatus() {
    if (!this.statusEl) return;
    const busy = !this.error && this.foregroundLoads > 0;
    if (!busy) {
      this.clearBusyTimer();
      this.busyVisible = false;
      this.statusEl.className = this.error ? "tt-status-bar error" : "tt-status-bar";
      this.statusEl.textContent = this.error || "";
      return;
    }
    if (this.busyVisible || this.busyTimer) return;
    this.busyTimer = setTimeout(() => {
      this.busyTimer = null;
      if (this.foregroundLoads > 0 && !this.error) {
        this.busyVisible = true;
        this.statusEl.className = "tt-status-bar loading";
        this.statusEl.textContent = "加载中…";
      }
    }, 400);
  }

  clearBusyTimer() {
    if (this.busyTimer) {
      clearTimeout(this.busyTimer);
      this.busyTimer = null;
    }
  }

  setError(msg) {
    this.error = msg || "";
    this.syncStatus();
  }

  clearError() {
    this.setError("");
  }

  // ---------- shell ----------

  renderShell() {
    // 整页换节点：正悬停的那个元素被移除时不发 mouseleave，浮层会停在原地。重画前先收掉。
    closeHoverTip();
    this.container.innerHTML = "";
    this.container.className = "tt-app tt-dashboard-app";
    this.statusEl = h("div", { className: "tt-status-bar" });

    const refreshBtn = h("button", { className: "tt-btn ghost tt-icon-btn", title: "刷新", "aria-label": "刷新", onClick: () => this.onRefresh() }, "↻");
    this.boardControls = h("div", { className: "tt-board-controls" });
    this.appearanceControls = h("div", { className: "tt-appearance-controls" });
    const chrome = h("header", { className: "tt-chrome" },
      h("div", { className: "tt-board-heading", "data-tt-select": "" }, h("h1", {}, "Token 消耗看板"), h("p", {}, "本地日志汇总 · Agent 归属 · 会话轮次口径")),
      this.boardControls,
    );
    // 上次停在哪个界面，这次就回到哪个界面（跨实例记住，存在固定 key 里）
    const rememberedView = this.state.get().view;
    this.view = VALID_VIEWS.includes(rememberedView) ? rememberedView : "overview";
    this.viewTabs = h("div", { className: "tt-view-tabs", role: "tablist", "aria-label": "用量视图" },
      ...[["overview", "数据大屏"], ["traffic", "流量"], ["balance", "余额与额度"], ["details", "消费明细"], ["realtime", "实时监控"]].map(([key,label]) =>
        h("button", { type: "button", role: "tab", id: `tab-${key}`, "data-view": key, "aria-controls": `${key}-module`, "aria-selected": String(key === this.view), onClick: () => this.selectView(key) }, label)),
    );
    this.viewTabs.addEventListener("keydown", event => {
      const tabs = [...this.viewTabs.querySelectorAll('[role="tab"]')];
      const index = tabs.indexOf(document.activeElement);
      if (index < 0 || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      this.selectView(tabs[next].dataset.view); tabs[next].focus();
    });
    const nav = h("div", { className: "tt-board-nav" }, this.viewTabs,
      h("div", { className: "tt-toolbar" }, refreshBtn, this.appearanceControls));
    this.mainEl = h("main", { className: "tt-main", "data-view": this.view });
    // 筛选条只建一次（createFilterStatus 返回 root + update），之后一律原地更新：
    // 顶部那排状态因此不会在每次筛选/每次看板重画时被整条换掉，下拉也不会被连带关掉。
    this.filterChips = createFilterStatus({ state: this.state.get(), onPatch: (patchObj) => this.state.patch(patchObj) });
    this.filterStatus = this.filterChips.root;
    this.container.append(chrome, nav, this.filterStatus, this.statusEl, this.mainEl);
    this.renderBoardControls();
    // 五块视图并排进一条轨道（真滑轨）：切换 = 整条轨道平移到位。
    // 首帧先带 tt-no-anim 把位置摆好，免得打开时从第 0 块滑过来。
    this.trackEl = h("div", { className: "tt-track tt-no-anim" });
    for (const id of ["overview", "traffic", "balance", "details", "realtime"]) {
      // 数据大屏那一块由 analytics 把 className 整体换成 tt-board，它自己就是滚动层，
      // 卡片在内部的 .tt-kpi / .tt-board-panel 上，天生分好层，不需要壳。
      //
      // 另四块的卡片就是 section 自己：滚动条永远画在滚动容器自己的 padding box 内侧，
      // 只要容器同时是卡片，拇指就一定压在卡片上。所以这四块加一层壳专门负责滚，
      // 壳不画背景，padding-right 让出的 10px 透出页面底色，拇指正好落在那里。
      //
      // 内层卡片带 data-tt-select：它现在不是 .tt-track 的直接子元素，
      // 手势层会把它当普通区域接管，结果是拖字选不中、点击被吞。标上 select 之后，
      // 这块里的指针事件全部交回浏览器，代价是这四块不再兼作「拖动换页」的落脚面。
      const inner = h("section", {
        id: `${id}-module`,
        className: "tt-module",
        role: "tabpanel",
        "aria-labelledby": `tab-${id}`,
        "data-tt-select": "",
      });
      this.trackEl.append(id === "overview" ? inner : h("section", { className: "tt-module-scroll" }, inner));
    }
    this.mainEl.append(this.trackEl);
    // 拖拽切换：判定全在 view-track.mjs 的纯函数里（那边有单测），
    // 这里只告诉它「现在是第几块」和「要切到第几块」——切换依旧只走 selectView 一条路。
    // 图表里标了 data-tt-pan / data-tt-select 的区域不归它管（见 analytics.mjs 的标记）。
    this.trackDrag = createViewGestures({
      mainEl: this.mainEl,
      trackEl: this.trackEl,
      // 监听扩到整个 App 容器：顶部控件区（范围胶囊、筛选排、页签）在滑轨区外面，
      // 只挂滑轨区的话，在那片空白上按住拖动根本收不到指针事件。
      bindEl: this.container,
      count: VIEW_ORDER.length,
      getIndex: () => Math.max(0, VIEW_ORDER.indexOf(this.view)),
      onChange: (index, opts) => this.selectView(VIEW_ORDER[Math.min(VIEW_ORDER.length - 1, Math.max(0, index))],
        { duration: opts && opts.duration, easing: (opts && opts.easing) || "" }),
      // 接管手势时把还开着的浮层收掉：拖动会让触发器跟着走，浮层留在原地会看着漂。
      onClaim: () => { closeOpenSelect(); closeOpenDate(); },
    });
    this.selectView(this.view);
    // 顶部那排（刷新按钮）是这次新造的节点，摘掉 title 换成自绘浮层。
    upgradeTitles(this.container);
  }

  selectView(view, { persist = true, animate = true, duration = 0, easing = "" } = {}) {
    if (!VALID_VIEWS.includes(view)) view = "overview";
    const from = this.view;
    const changed = view !== from;
    const index = Math.max(0, VIEW_ORDER.indexOf(view));
    this.view = view;
    this.mainEl.dataset.view = view;
    for (const tab of this.viewTabs.children) {
      tab.setAttribute("aria-selected", String(tab.dataset.view === view));
      tab.tabIndex = tab.dataset.view === view ? 0 : -1;
    }
    // 切走那块里可能还留着焦点：先把它交回页签，再标 inert（否则会报“aria-hidden 里有焦点”）。
    if (changed) {
      const still = document.activeElement;
      const owner = still && typeof still.closest === "function" ? still.closest(".tt-track > section") : null;
      if (owner && owner.id !== `${view}-module`) this.viewTabs.querySelector(`#tab-${from}`)?.focus();
    }
    // 真滑轨：一块一屏再加间距，切到第 N 块就是整条轨道往左挪 N 步。
    // 步长写进 calc，引用同一个 CSS 变量（--tt-track-gap），宽度一变也不用改代码。
    const track = this.trackEl;
    if (track) {
      // duration 是“这一次吸附”的时长（拖动松手时按速度和距离算出来）。
      // 同块回流（一次没翻页的拖动）也要滑：它同样是从拖动位置回到休息位，瞬移就是另一处“顿”。
      const glide = animate && (changed || !!duration) && !this.prefersReducedMotion();
      const to = `translateX(calc(${-index} * (100% + var(--tt-track-gap, 0px))))`;
      if (glide) {
        track.classList.remove("tt-no-anim");
        if (duration) {
          track.style.transitionDuration = `${duration}ms`;
          if (easing) track.style.transitionTimingFunction = easing;
          // 只对这一次生效：跑完交还 CSS，别把以后每次切页的时长也带偏。
          // 不用 transitionend 做唯一依靠（它不保证会来），给一个超时兼底。
          clearTimeout(this.settleTimer);
          this.settleTimer = setTimeout(() => {
            track.style.transitionDuration = "";
            track.style.transitionTimingFunction = "";
          }, duration + 120);
        }
        track.style.transform = to;
      } else {
        // 首帧 / 减少动效：这一帧先落位、不滑。
        // 这里用同步回流，刻意不用 rAF：rAF 在后台标签页会被节流甚至不回调，
        // 那个 tt-no-anim 就会一直留在轨道上 —— 之后每次切页都不会滑。
        clearTimeout(this.settleTimer);
        track.style.transitionDuration = "";
        track.style.transitionTimingFunction = "";
        track.classList.add("tt-no-anim");
        track.style.transform = to;
        void track.offsetWidth;   // 让这次落位在“过渡关着”的状态下生效
        track.classList.remove("tt-no-anim");
      }
    }
    // 不在视口里的那几块：inert 挡交互、aria-hidden 挡读屏。
    // 不这么做的话五块内容都在 DOM 里且都算可见，读屏会把五份内容一起念出来。
    for (const section of this.mainEl.querySelectorAll(".tt-track > section")) {
      // 流量/余额/明细/实时四块的卡片外面套了一层滚动壳（.tt-module-scroll），轨道的直接子节点
      // 因此是那层壳本身，它没有 id；当前视图的 id 落在它的子节点上。
      // 只比 section.id 会把**正在看的这一块**判成「不在视口里」，于是它整块 inert +
      // aria-hidden：inert 的子树不参与命中测试，滚轮、滚动条拖拽、点击、选字一起失效，
      // 而 scrollTop 仍能被程序写（滚动容器本身没坏）——看起来就是「滚不动」。
      const active = section.id === `${view}-module` || !!section.querySelector(`#${view}-module`);
      section.toggleAttribute("inert", !active);
      section.setAttribute("aria-hidden", String(!active));
    }
    // 体检挂在实时监控页底部（不占页签位）：只有真的切到这一页才去取一次。
    if (view === "realtime") {
      if (!this.diagData && !this.diagLoading) this.loadDiagnostics();
      else this.renderDiagnostics();
    }
    // 流量页跟实时页一样：切进来时重画一次。平时 loadDashboard 也会画，
    // 但首屏拿数据失败过、或页签被外部记忆切过来时，这里能保证落进来看得到东西。
    if (view === "traffic") this.renderTraffic();
    // 只有用户自己切的才回写；否则 onStateChange 同步过来的会再写一次，绕成环
    if (persist && this.state.get().view !== view) this.state.patch({ view });
  }

  prefersReducedMotion() {
    try { return !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches; } catch { return false; }
  }

  // ---------- data loading ----------

  async loadAll(force = false, { silent = false } = {}) {
    this.clearError();
    this.notReady = false;
    await Promise.all([
      this.loadSnapshot(force, { silent }),
      this.loadDashboard(force, { silent }),
      this.loadBalances(force, { silent }),
      this.loadDsUsage(force, { silent }),
    ]);
  }

  // 首屏加载。runtime 的 HTTP 服务故意比数据扫描先就绪（免得大历史被当成启动失败），
  // 于是打开瞬间的第一波请求经常撞上“数据扫描中”。干等 5 秒轮询周期太久，这里用短间隔顶上去。
  async initialLoad() {
    for (let attempt = 0; attempt < 60; attempt++) {
      await this.loadAll(false, { silent: attempt > 0 });
      if (!this.notReady) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  async loadSnapshot(force = false, { silent = false } = {}) {
    this.setLoading(1, { silent });
    try {
      this.snapshot = await this.api.getSnapshot({ mock: this.mock });
      // 扫描未完成时后端会回 ready:false（不算错误），记下来让 initialLoad 继续重试
      if (this.snapshot && this.snapshot.ready === false) this.notReady = true;
      // 显示口径可能是在别的页面改的（设置页 / 另一张卡的显示设置）：引擎把它搭在快照上，
      // 变了就地换口径并重画本页。只在真的变了才重画 —— 快照每几秒来一次，不能每拍都重画一遍。
      const units = unitsFromSnapshot(this.snapshot);
      const unitsChanged = !!units && units !== getUnitSystem();
      if (unitsChanged) setUnitSystem(units);
      // 堆叠同理：快照带了这一项（布尔）才对齐，没带（旧引擎 / mock）不覆盖当前值。
      const stack = stackFromSnapshot(this.snapshot);
      const stackChanged = stack !== null && stack !== getFlowStack();
      if (stackChanged) setFlowStack(stack);
      // 货币同理：口径或汇率任一变了都要重画（人民币换汇率就是换数值）。
      // 单位 / 堆叠在本地已经对齐过了，所以告诉货币那边不必自己再画一次 —— 几处变动合成一次重画。
      const localChanged = unitsChanged || stackChanged;
      const currencyChanged = this.syncCurrencyFromSnapshot({ repaint: !localChanged });
      if (localChanged && !currencyChanged) this.repaintForDisplay();
      if (this.snapshot?.realtime) {
        this.sparkHistory.push(Number(this.snapshot.realtime.tps) || 0);
        if (this.sparkHistory.length > MAX_SPARK_POINTS) this.sparkHistory.shift();
      }
      this.renderRealtime();
    } catch (err) {
      if (err?.code === "NOT_READY") this.notReady = true;
      else this.setError(`实时数据加载失败：${err.message}`);
    } finally {
      this.setLoading(-1, { silent });
    }
  }

  async loadDashboard(force = false, { silent = false, keepScroll = silent } = {}) {
    if (!force && this.dashboard) return;
    this.setLoading(1, { silent });
    const request = ++this.dashboardRequest;
    this.detailsRequest++;   // 作废还在路上的「只取明细」请求：它带回的可能是旧页旧排序
    try {
      // 明细已服务端分页：页码/排序/门槛跟着一起发；后台静默刷新用当前页，别把读者送回第一页。
      const filters = {
        ...this.state.get(),
        page: this.detailsPage, pageSize: PAGE_SIZE,
        sortKey: this.detailsSort, order: "desc", minTokens: this.detailsMin,
      };
      const dashboard = await this.api.getDashboard(filters, { mock: this.mock });
      if (request !== this.dashboardRequest || this.disposed) return;
      // 行是数组编码来的，在这一层解回对象；下面所有渲染都按对象行读。
      this.dashboard = decodeRows(dashboard);
      // Agent 名单以宿主名册为准（dashboard.agentNames 由后端的 agent:list 覆盖），
      // 账本里有用量但名册里已经没有的（被删掉的 agent）只补名字，不能作为唯一来源。
      for (const [id, name] of Object.entries(dashboard.agentNames || {})) this.agentNames.set(id, name || id);
      for (const agent of dashboard.agents || []) this.agentNames.set(agent.id, agent.name || agent.id);
      this.renderFilterStatus();
      // A background refresh must not send the reader back to page one.
      if (!silent) this.detailsPage = 1;
      // 概览要不要保住读者的位置：静默刷新本来就保（keepScroll 默认跟 silent 走）；
      // 用户在筛选里点了一个模型 / Agent 也要保 —— 他是在看下面的图才点的，
      // 重画完把他送回顶部等于把他正在看的那块抽走（见 onStateChange 的调用）。
      this.renderOverview({ preserveScroll: keepScroll });
      this.renderDetails({ preserveScroll: silent });
      this.renderTraffic({ preserveScroll: keepScroll });
    } catch (err) {
      if (request === this.dashboardRequest && !this.disposed) {
        if (err?.code === "NOT_READY") this.notReady = true;
        else this.setError(`明细加载失败：${err.message}`);
      }
    } finally {
      this.setLoading(-1, { silent });
    }
  }

  // 只看明细这一块。翻个页/换个排序/换个门槛只会动明细，没必要把整份看板（全历史时 329 KB，
  // 其中 analytics.heatmap 占 72%）重取一遍，更不该让引擎把图的数据重算、让前端把概览重画。
  // 拿不到这一块（旧引擎、路由没就绪、网络抖）就退回整份看板，行为与以前完全一致。
  async loadDetails({ silent = true } = {}) {
    if (this.mock || typeof this.api.getDetails !== "function") { await this.loadDashboard(true, { silent }); return; }
    const request = ++this.detailsRequest;
    if (!silent) this.setLoading(1);
    try {
      const filters = {
        ...this.state.get(),
        page: this.detailsPage, pageSize: PAGE_SIZE,
        sortKey: this.detailsSort, order: "desc", minTokens: this.detailsMin,
      };
      const part = await this.api.getDetails(filters, { mock: this.mock });
      if (request !== this.detailsRequest || this.disposed) return;
      // 连整份看板都还没拿到（刚打开、后端刚重启）：退回整份，别把明细留在半路上。
      if (!this.dashboard || !part?.details) { await this.loadDashboard(true, { silent }); return; }
      // 行仍是数组编码，交给 renderDetails 里的 decodeRows 解一次（与整份那条路完全一样）。
      this.dashboard.details = part.details;
      if (part.summary) this.dashboard.summary = { ...this.dashboard.summary, ...part.summary };
      this.renderDetails({ preserveScroll: true });
    } catch {
      if (request !== this.detailsRequest || this.disposed) return;
      // 单独取这一块失败不该让明细卡在半路：退回整份（那条路本来就有完整的错误处理）。
      await this.loadDashboard(true, { silent });
    } finally {
      if (!silent) this.setLoading(-1);
    }
  }

  async loadBalances(force = false, { silent = false } = {}) {
    if (!force && this.balances.length) return;
    this.setLoading(1, { silent });
    try {
      this.balances = await this.api.getBalances({ mock: this.mock });
      this.balanceFetchedAt = Date.now();
      this.renderBalance();
    } catch (err) {
      if (err?.code === "NOT_READY") this.notReady = true;
      else this.setError(`余额加载失败：${err.message}`);
    } finally {
      this.setLoading(-1, { silent });
    }
  }

  // 账单图的时间窗直接跟着顶部那排范围走，不另设一套选择器。
  // 口径必须跟引擎那份对齐（runtime/engine/routes/dashboard.js 的 resolveDateRange）：
  // 「天」是东八区的一天，「本月」是本月的 1 号 00:00 起。
  // 这里曾经把 month 照抄成 last30 —— 于是选「本月」和「近30天」拿到同一个窗口：
  // 看板那边（range 由引擎解释）本来是对的，只有这张图错，两个选项是一回事一眼就看出来了。
  // nowSec 只给测试用：钉住「现在」，不然断言只能是同义反复。
  dsWindowFromState(state = this.state.get(), nowSec = Date.now() / 1000) {
    const day = 86400;
    const cnOffset = 8 * 3600;
    // 东八区的今天零点：先把时钟拨到东八区、按整天取整，再拨回来。
    const todayStart = Math.floor((nowSec + cnOffset) / day) * day - cnOffset;
    switch (state.range) {
      case "today": return { from: todayStart, to: todayStart + day };
      case "last3": return { from: todayStart - 2 * day, to: todayStart + day };
      case "last7": return { from: todayStart - 6 * day, to: todayStart + day };
      case "last30": return { from: todayStart - 29 * day, to: todayStart + day };
      case "month": {
        // 东八区的本月 1 号。前面已经把时钟拨到东八区，用 UTC 字段读就是东八区的日历。
        const c = new Date((todayStart + cnOffset) * 1000);
        const monthStart = Math.floor(Date.UTC(c.getUTCFullYear(), c.getUTCMonth(), 1) / 1000) - cnOffset;
        return { from: monthStart, to: todayStart + day };
      }
      default: {
        if (state.from && state.to) {
          // 自定义日期：与引擎同样按东八区的天算，to 那天整天都算在内。
          const f = Math.floor(new Date(state.from + "T00:00:00+08:00").getTime() / 1000);
          const t = Math.floor(new Date(state.to + "T00:00:00+08:00").getTime() / 1000) + day;
          if (Number.isFinite(f) && Number.isFinite(t) && t > f) return { from: f, to: t };
        }
        // 「全部历史」：不设下限（from=0），由后端交出库里最早到现在的整段。
        // 这里曾经默认成 30 天，于是选了“全部历史”却只看得到一个月。
        return { from: 0, to: todayStart + day };
      }
    }
  }

  async loadDsUsage(force = false, { silent = false, window: win = null } = {}) {
    const w = win || this.dsWindowFromState();
    const key = `${w.from}:${w.to}`;
    // 短窗口（≤ 3 天）每次重新取，别让缓存挡住“你看的这一刻”；长窗口给 2 分钟。
    const ttl = (w.to - w.from) <= 3 * 86400 ? 0 : 120000;
    if (!force && this.dsUsage && this.dsKey === key && Date.now() - (this.dsFetchedAt || 0) < ttl) return;
    // 连续切范围时几个请求会同时飞出去，回来顺序不定；只认最后一次，旧响应直接丢。
    const seq = ++this.dsSeq;
    this.setLoading(1, { silent });
    try {
      const res = await this.api.getDsUsage({ from: w.from, to: w.to, force, mock: this.mock });
      if (seq !== this.dsSeq) return;
      this.dsUsage = res;
      this.dsFetchedAt = Date.now();
      this.dsKey = key;
      this.dsError = "";
      this.renderBalance();
    } catch (err) {
      if (seq !== this.dsSeq) return;
      if (err?.code === "NOT_READY") {
        // 扫描还没完成，别把“稍后再来”当成取数失败落到面板上
        this.notReady = true;
      } else {
        this.dsUsage = this.dsUsage || null;
        this.dsError = err.message || "官网用量加载失败";
        this.renderBalance();
      }
    } finally {
      this.setLoading(-1, { silent });
    }
  }

  // 图表要的序列：服务端已经算好每一点的 tokens / hitRate，这里只挑出所需的几个字段。
  // 粒度（天/小时）原样从后端透传，不自己猜。
  dsSeries() {
    const range = this.dsUsage?.range || null;
    const points = (range?.points || []).map((p) => ({ t: p.t, tokens: Number(p.tokens) || 0, hitRate: p.hitRate == null ? null : p.hitRate }));
    // 窗口行展示“实际有数据的范围”，而不是请求范围：
    // “全部历史”的请求 from 是 0（无下限），直接格式化会变成 1970 年。
    return {
      points,
      bucket: range?.bucket || 86400,
      live: !!range?.live,
      totals: range?.totals || null,
      history: this.dsUsage?.history || null,
      rangeFrom: points.length ? points[0].t : (range?.from ?? null),
      rangeTo: points.length ? points[points.length - 1].t : (range?.to ?? null),
      requestedFrom: range?.from ?? null,
      requestedTo: range?.to ?? null,
    };
  }

  async onRefresh() {
    this.setLoading(1);
    try {
      await this.api.refresh({ force: true, mock: this.mock });
      await this.loadAll(true);
    } catch (err) {
      this.setError(`刷新失败：${err.message}`);
    } finally {
      this.setLoading(-1);
    }
  }

  onStateChange(state) {
    // 只在真的变了才重建顶部那排控件：范围、日期、主题（以及输入栏开关）。切页签会带着同一个值进来，这时什么都不必重建。
    // 范围那排不参与重建：from/to/主题变了只重建日期那块，胶囊整排原地更新。
    const chromeKey = this.chromeSignature(state);
    if (chromeKey !== this.chromeKey) {
      this.chromeKey = chromeKey;
      this.renderBoardControls();
    }
    // 点范围（可能来自别处，比如另一张卡改了共享偏好）：高亮那块滑过去。
    this.rangePills?.update(state.range, { animate: true });
    this.startPolling();
    applyBoardLayout(this.container, state);
    // 界面选择可能来自别处（比如另一张卡改了共享偏好）：跟着切，但不再回写。
    // 只对有视图页签的外壳生效：卡片那种没有 viewTabs 的壳，selectView 会遍历 this.viewTabs.children
    // 直接抛错（被 _notify 静默吞掉），后面这段取数逻辑就整块不执行了。
    if (state.view && this.viewTabs && state.view !== this.view) this.selectView(state.view, { persist: false });
    // 顶部范围变了，账单图也跟着换时间窗
    const w = this.dsWindowFromState(state);
    if (`${w.from}:${w.to}` !== this.dsKey) this.loadDsUsage(false, { silent: true, window: w });
    const key = JSON.stringify([state.range, state.from, state.to, selectionKey(state.agent), selectionKey(state.model), selectionKey(state.provider), selectionKey(state.type)]);
    if (key === this.filterKey) return;
    this.filterKey = key;
    this.detailsPage = 1;
    this.clearError();
    // 这里不再先把看板置空、用空数据画一遍：那正是“整个界面消失再出现”里“消失”的那一下
    // （取数期间会露出一段“正在读取用量统计…”的空白）。旧内容留着，等 loadDashboard 取回新数据一次画成。
    this.renderFilterStatus();
    // 筛选变了（点模型、点 Agent、改范围、改供应商）不是后台刷新，但同样不该把读者送回顶部：把位置保住。
    this.loadDashboard(true, { keepScroll: true });
  }

  // 顶部控件“上一次画成什么样”的摘要。输入栏开关也算进去：它一变，菜单就得跟着重建。
  chromeSignature(state) {
    return JSON.stringify([state.from, state.to, state.appearance, this.inputStatusPrefs]);
  }

  // 偏好变了要立刻重画这份菜单（只在初始化用；用户拨开关走原地更新，见 syncInputStatusSwitches）。
  refreshPrefsMenu() {
    this.chromeKey = this.chromeSignature(this.state.get());
    this.renderBoardControls();
  }

  // 拨开关后原地改这几个控件的状态，不重建菜单：节点一换新，过渡就没了起点，滑块会直接
  // 跳过去（之前就是这么被吞掉的）。顺手把 chromeKey 对齐，免得下一拍白重建一次。
  syncInputStatusSwitches() {
    const menu = this.appearanceControls?.querySelector(".tt-display-menu");
    if (menu) {
      for (const btn of menu.querySelectorAll(".tt-switch[data-pref]")) {
        const key = btn.dataset.pref;
        btn.setAttribute("aria-pressed", String(!!this.inputStatusPrefs[key]));
        // card 关着时后三个不可点；只改可点状态，不动它们各自的开/关。
        if (key !== "card") btn.disabled = !this.inputStatusPrefs.card;
      }
    }
    this.chromeKey = this.chromeSignature(this.state.get());
  }

  // 初始化时拿一次插件侧的真实偏好；拿不到就按全开，不弹错（开关是锦上添花，不该拦住看板）。
  async loadInputStatusPrefs() {
    try {
      const prefs = await this.api.getInputStatusPrefs();
      if (prefs && typeof prefs === "object") {
        this.inputStatusPrefs = {
          card: prefs.card !== false, cache: prefs.cache !== false,
          speed: prefs.speed !== false, ttft: prefs.ttft !== false,
        };
      }
    } catch { /* 读不到就维持全开 */ }
    this.refreshPrefsMenu();
  }

  // 拨一下开关：先乐观更新本地副本并原地刷新（动画与反馈都跟手），再 POST 落盘；回包里以服务端为准，失败则回滚。
  async toggleInputStatusPref(key) {
    const next = { ...this.inputStatusPrefs, [key]: !this.inputStatusPrefs[key] };
    this.inputStatusPrefs = next;
    this.syncInputStatusSwitches();
    try {
      const prefs = await this.api.saveInputStatusPrefs({ [key]: next[key] });
      if (prefs && typeof prefs === "object") {
        this.inputStatusPrefs = { ...this.inputStatusPrefs, ...prefs };
        this.syncInputStatusSwitches();
      }
    } catch (err) {
      this.setError(`输入栏卡片设置保存失败：${err.message}`);
      this.inputStatusPrefs = { ...this.inputStatusPrefs, [key]: !next[key] };
      this.syncInputStatusSwitches();
    }
  }

  // 显示口径（数字单位 + 货币单位）：词表与口径各只有一份（ui/units.mjs / ui/currency.mjs），
  // 显示设置菜单与设置页改的是同一格。两者都是渲染时读的 —— 换完必须把这一页重画。
  // 落盘走 /settings 的 display.units / display.currency。
  // 货币口径与汇率：快照里带了就对齐（可能是别的页面刚改的，也可能是汇率变了），
  // 真变了就记下来。opt.repaint=false 时只对齐不画 —— 让调用方把几处变动合成一次重画，
  // 否则单位与货币同时在快照里变一次，这页会被画两遍。
  syncCurrencyFromSnapshot({ repaint = true } = {}) {
    const picked = currencyFromSnapshot(this.snapshot);
    if (!picked) return false;
    let changed = false;
    if (picked.currency !== getCurrency()) { setCurrency(picked.currency); changed = true; }
    if (picked.fxRate && picked.fxRate !== getFxRate()) { setFxRate(picked.fxRate); changed = true; }
    if (changed && repaint) this.repaintForDisplay();
    return changed;
  }

  async applyUnits(value) {
    try {
      await this.api.saveSettings({ display: { units: value } });
    } catch (err) {
      this.setError?.(`数字单位没能存下来（本次只在当前画面生效）：${err?.message || err}`);
    }
    this.repaintForDisplay();
  }

  async applyCurrency(value) {
    try {
      await this.api.saveSettings({ display: { currency: value } });
    } catch (err) {
      this.setError?.(`货币单位没能存下来（本次只在当前画面生效）：${err?.message || err}`);
    }
    this.repaintForDisplay();
  }

  // 堆叠开关（用量总览色带图）：先落盘，无论成没成都要把当前值换过来再重画 ——
  // 存失败时至少本次画面里开关是管用的，错误文案会说明它没存住。
  async applyFlowStack(on) {
    try {
      await this.api.saveSettings({ display: { stack: !!on } });
    } catch (err) {
      this.setError?.(`堆叠设置没能存下来（本次只在当前画面生效）：${err?.message || err}`);
    }
    setFlowStack(on);
    this.repaintForDisplay();
  }

  // 显示设置菜单里的一行「堆叠」：左标签 + 胶囊开关（与旁边几行同一个结构）。
  // dataset 不写 pref：syncInputStatusSwitches 只认 [data-pref]，那不是这一行的开关。
  // 状态读 ui/flow-stack.mjs 的当前值（菜单重建后不会写死）。
  flowStackRow() {
    return h("div", { className: "tt-inputstatus-row" },
      h("span", { className: "tt-inputstatus-label" }, "堆叠"),
      h("button", {
        type: "button", className: "tt-switch", dataset: { stack: "1" },
        "aria-pressed": String(getFlowStack()), "aria-label": "堆叠",
        onClick: () => this.applyFlowStack(!getFlowStack()),
      }));
  }

  // 口径换了就把读到它们的那几块重画一遍。
  // 两个入口：这个菜单里刚换完、快照里发现别的页面换过。
  repaintForDisplay() {
    this.renderBoardControls();
    this.renderOverview({ preserveScroll: true });
    this.renderDetails({ preserveScroll: true });
    if (this.view === "realtime") {
      this.renderRealtime();
      if (this.diagData) this.renderDiagnostics();
    }
  }

  // ---------- overview module ----------

  renderBoardControls() {
    // 本函数会重建 .tt-board-controls，其中的日期字段随之被替换：先摘掉它自己的浮层。
    // 只关这一块里的：筛选条那三颗下拉不在里面，不该被牵连关掉。
    closeOpenSelect(this.boardControls);
    closeOpenDate();
    // 同上，自绘浮层也得先收：马上要换掉的就是它挂着的那个节点。
    closeHoverTip(this.boardControls);
    closeHoverTip(this.appearanceControls);
    if (!this.boardControls) return;
    const state = this.state.get();
    // 主题取值可能是本卡三档，也可能是指名的主机主题/衣橱皮肤（见 theme-catalog.mjs）。
    // 指名时明暗由那张主题自己声明，不再由宿主当前明暗决定。
    const look = applyAppearance(state.appearance);
    const appearance = look.appearance;
    // 指名主题的表是异步挂的：取不到就保持现状，不在界面上宣称已生效。
    applyPinnedTheme(look.pin ? look.preference : "").catch(() => {});
    const isDark = appearance === "dark" || (appearance === "system" && document.documentElement.classList.contains("hana-dark"));
    // 这份菜单会被重建（主题/输入栏开关一变就重来）：把上一次的展开状态记下来，重画完再撑开，
    // 免得拨一下开关菜单自己就收了。
    const wasOpen = !!this.appearanceControls?.querySelector(".tt-display-settings")?.open;
    const prefs = this.inputStatusPrefs;
    // 每行 = 标签 + 胶囊开关，开关用 aria-pressed 表示开/关（与主题按钮同一套写法）。
    // card 关着时后三行不可点：那张卡片都不显示了，细分开关没有意义。
    const prefRow = (key, label) => {
      const disabled = key !== "card" && !prefs.card;
      return h("div", { className: "tt-inputstatus-row" },
        h("span", { className: "tt-inputstatus-label" }, label),
        h("button", {
          type: "button", className: "tt-switch", dataset: { pref: key },
          "aria-pressed": String(!!prefs[key]), "aria-label": label,
          ...(disabled ? { disabled: "" } : {}),
          onClick: () => this.toggleInputStatusPref(key),
        }));
    };
    const settings = h("details", { className: "tt-display-settings" }, h("summary", { title: "显示设置" }, "显示设置"),
      h("div", { className: "tt-display-menu", role: "group", "aria-label": "看板显示设置" },
        // 主题从三颗按压按钮换成下拉：与下面两行同一个结构，且能列出宿主主题与衣橱皮肤。
        createThemeRow({ value: state.appearance, onChange: (next) => this.state.patch({ appearance: next }) }),
        h("div", { className: "tt-display-sep" }),
        // 单位制是全局口径，跟主题同属「画成什么样」，所以紧跟在主题后面。
        // 货币紧跟其后：两行同一个结构（左标签、下拉整行）。
        createUnitRow((key) => this.applyUnits(key)),
        createCurrencyRow((key) => this.applyCurrency(key)),
        this.flowStackRow(),
        h("div", { className: "tt-display-sep" }),
        prefRow("card", "对话框卡片"),
        prefRow("cache", "缓存"),
        prefRow("speed", "速度"),
        prefRow("ttft", "首字"),
      ));
    if (wasOpen) settings.open = true;
    this.appearanceControls?.replaceChildren(
      h("button", { type: "button", className: "tt-theme-toggle", "aria-label": isDark ? "切换浅色主题" : "切换深黑主题", onClick: () => this.state.patch({ appearance: isDark ? "light" : "dark" }) }, isDark ? "浅色" : "深黑"), settings);
    // 菜单里那颗自绘下拉此时才挂进 DOM（mountSelect 要求先入树）。closeAllPickers 已在上面清过旧的。
    if (this.appearanceControls) enhanceSelects(this.appearanceControls);
    // 自绘日期字段：起止共用一个日历弹层，连着点两下就能把区间选完（见 custom-date.mjs）。
    const applyDates = (range) => {
      const { from, to } = range || picker.getRange();
      if (!from || !to || from > to) { this.setError("请选择有效日期，结束日期不能早于开始日期。"); return; }
      const days = (new Date(to) - new Date(from)) / 86400000;
      if (days > 366) { this.setError("自定义日期范围最多 367 天，请缩小范围。"); return; }
      this.clearError();
      this.state.patch({ range: "all", from, to });
    };
    // 日历里按回车 = 选中这一天并立即应用（与应用日期按钮等价）。
    // 双击某一天 = 只看这一天：区间缩成单日，起止都是那天。
    const picker = createDateRangePicker({
      from: state.from,
      to: state.to,
      onApply: applyDates,
      onSingle: applyDates,
    });
    const apply = h("button", { className: "tt-pill", onClick: () => applyDates() }, "应用日期");
    // 回车等价于点「应用日期」：焦点在面板里按回车即可生效。
    const datesPanel = h("div", { className: "tt-board-dates" }, picker.chipFrom, h("span", {}, "至"), picker.chipTo, apply);
    datesPanel.addEventListener("keydown", (event) => {
      datePanelKeydown(event, { applyButton: apply, apply: applyDates });
    });
    this.boardControls.replaceChildren(
      // 「全部历史」现在就在 RANGES 里，和别的范围同一排、同一套词表。
      this.rangePillRow(state.range),
      h("details", { className: "tt-date-picker" }, h("summary", {}, state.from ? `${state.from} — ${state.to}` : "年 / 月 / 日"), datesPanel),
    );
    // 挪完再让它就位：整排刚被重新挂进容器，这一步放在重挂之后，过渡才不会被“挪动”打断。
    this.rangePills?.update(state.range, { animate: true });
    // 菜单里新造的节点（summary、主题三档、单位行…）的 title 都换成自绘浮层。
    // 必须在 enhanceSelects 之后：自绘下拉的触发器是那一步才插进来的。
    upgradeTitles(this.boardControls);
    upgradeTitles(this.appearanceControls);
    this.renderFilterStatus();
  }

  // 范围胶囊：只建一次，之后原地更新（重建会把“滑”的那条路堵死）。
  rangePillRow(range) {
    if (!this.rangePills) {
      this.rangePills = createPills(RANGES, range, r => this.state.patch({ range: r, from: "", to: "" }));
    }
    return this.rangePills.root;
  }

  // 选项列表里的占位文案曾被当成真实筛选值存进 state（见 components.mjs selectOptions 的注释）。
  // 这种值只可能来自那个 bug，不可能是真实的 agent / 模型 / 供应商 id，见到即清。
  stripPlaceholderFilters(state) {
    const dirty = {};
    for (const key of ["agent", "model", "provider", "type"]) {
      // 现在是多值：只把混进值里的占位项（如“全部模型”那类）摸掉，其余保留。
      const list = asList(state[key]);
      const kept = list.filter((v) => !PLACEHOLDER_VALUES.has(v));
      if (kept.length !== list.length) dirty[key] = kept;
    }
    if (Object.keys(dirty).length) this.state.patch(dirty);
  }

  // Agent 选项以宿主名册为准：dashboard.agentNames（后端用 agent:list 覆盖，含所有现存 agent，
  // 包括一次都没用过的）；账本里还有用量、名册里已消失的（删过的 agent）补在后面，历史才筛得到。
  // 插件里不写死任何 agent 名，换台机器、分享给别人都是对方自己的名册。
  agentOptions() {
    const roster = this.dashboard?.agentNames || {};
    const items = Object.keys(roster).map(id => ({ value: id, label: roster[id] || id }));
    const known = new Set(items.map(item => item.value));
    for (const a of this.dashboard?.agents || []) {
      if (known.has(a.id)) continue;
      items.push({ value: a.id, label: a.name || a.id });
    }
    items.sort(byLabel);
    return [{ value: "", label: "全部 Agent" }, ...items];
  }

  // 模型选项用后端的 modelOptions：它取的是「模型筛选之前」的池子，选中一个之后仍能换別的；
  // 而 models 是按当前筛选算出来的结果集，拿来当下拉源会自我坍缩成一个（选中项）。
  // 没这个字段时（例如 mock 数据）退回 models，行为与之前一致。
  modelOptions() {
    const list = this.dashboard?.modelOptions?.length ? this.dashboard.modelOptions : (this.dashboard?.models || []);
    return [{ value: "", label: "全部模型" }, ...list.map(m => ({ value: m, label: m }))];
  }

  // 供应商选项：后端的 providers 已经是「不受筛选影响的去重供应商名」，直接当下拉源。
  providerOptions() {
    const items = (this.dashboard?.providers || []).map(p => (typeof p === "string" ? p : p?.provider)).filter(Boolean);
    return [{ value: "", label: "全部供应商" }, ...items.map(p => ({ value: p, label: p }))];
  }

  renderFilterStatus() {
    if (!this.filterStatus || !this.filterChips) return;
    const state = this.state.get();
    this.stripPlaceholderFilters(state);
    // 时间范围已交由看板右上角那排统一负责，这里只管 Agent / 供应商 / 模型（以及类型）。
    // 这里不再 closeOpen*：原地更新不会扔下孤儿浮层，也没有需要重建的宿主容器。
    this.filterChips.update({
      state,
      agentOptions: this.agentOptions(),
      providerOptions: this.providerOptions(),
      modelOptions: this.modelOptions(),
    });
  }

  renderOverview({ preserveScroll = false } = {}) {
    const el = this.container.querySelector("#overview-module");
    if (!el) return;
    // 概览整块由 analytics 重建：正悬停的元素反正要被换掉，先收掉它的浮层。
    closeHoverTip(el);
    const keepScroll = preserveScroll ? this.scrollBox(el).scrollTop : 0;
    renderAnalytics(el, this.dashboard, this.state.get(), patch => this.state.patch(patch));
    // KPI 卡的字号不写死：每次重画后按各卡实测内框重算一遍（看板与卡片共用一份）。
    installKpiFit(el);
    // 图表里那几十上百处口径说明（KPI 格、色带图图例、热力格、时段柱…）都是原生 title，
    // 统一换成自绘浮层。扫在这里而不是留给 analytics：那边一帧里会重画很多次，
    // 而且它不仅被看板调、也被卡片调，只在一个地方扫就不会漏。
    upgradeTitles(el);
    if (preserveScroll) this.scrollBox(el).scrollTop = keepScroll;
  }

  // 滚动发生在外壳上（.tt-module-scroll），而具体视图拿到的只是内层卡片。
  // 要读 / 写滚动位置就得往外找那一层；数据大屏没有外壳（自己就是滚动层），closest 回空时用自己。
  scrollBox(el) {
    return el?.closest?.(".tt-module-scroll") || el;
  }

  metricEl(label, value, unit = "") {
    return h("div", { className: "tt-metric" },
      h("div", { className: "tt-metric-label" }, label),
      h("div", { className: "tt-metric-value" },
        h("span", { className: "n" }, value),
        unit ? h("span", { className: "u" }, unit) : null,
      ),
    );
  }

  // ---------- balance module ----------

  renderBalance() {
    let el = this.container.querySelector("#balance-module");
    if (!el) {
      el = h("section", { id: "balance-module", className: "tt-module" });
      this.mainEl.appendChild(el);
    }
    // 这块 rebind 时整块重建（下面 el.innerHTML = ""），先收掉正悬停在这里的浮层。
    closeHoverTip(el);

    const rows = this.balances || [];
    const body = h("div", { className: "tt-module-bd dense", "data-tt-select": "" });
    const ds = this.dsSeries();

    if (!rows.length) {
      body.appendChild(h("div", { className: "tt-empty" }, "未配置余额/余量 API"));
    } else {
      const list = h("div", { className: "tt-bal-list" });
      for (const b of rows) {
        const pctLabel = b.limit > 0 ? `${b.remainPercent.toFixed(0)}% 剩` : "";
        const sub = b.updatedAt ? timeAgo(b.updatedAt) : "";
        list.appendChild(
          h("div", { className: "tt-bal-row" },
            h("div", { className: "tt-bal-main" },
              h("div", { className: "tt-bal-name", title: b.provider },
                b.provider,
                sub ? h("span", { className: "tt-bal-sub" }, sub) : null,
              ),
              h("div", { className: "tt-bal-value" },
                b.display,
                pctLabel ? h("span", { className: "tt-bal-pct", style: `color:${b.barColor}` }, pctLabel) : null,
              ),
            ),
            b.limit > 0 ? h("div", { className: "tt-bal-track" },
              h("div", { className: "tt-bal-fill", style: `width:${b.usedPercent.toFixed(1)}%;background:${b.barColor}` }),
            ) : null,
          ),
        );
      }
      body.appendChild(list);
    }

    el.innerHTML = "";
    el.append(
      h("div", { className: "tt-module-hd", "data-tt-select": "" }, h("span", { className: "tt-module-title" }, "余额与额度")),
      body,
    );

    // ── DeepSeek 官网账单：余额旁的「总消费」 + 一张按打开时间算的趋势图 ──
    const dsPanel = h("div", { className: "tt-ds-panel" });
    const hist = ds.history;
    const dsHead = h("div", { className: "tt-ds-head" },
      h("div", { className: "tt-ds-title" }, "DeepSeek 官网账单"),
      hist && hist.cost > 0
        ? h("div", { className: "tt-ds-total" },
            h("span", { className: "tt-ds-total-label" }, "累计消费"),
            h("span", { className: "tt-ds-total-value" }, "¥" + hist.cost.toFixed(2)),
          )
        : null,
    );
    dsPanel.appendChild(dsHead);

    // 时间窗跟着顶部那排范围走（顶部已有选择器，这里不再重复一套）
    if (!this.dsUsage) {
      dsPanel.appendChild(h("div", { className: "tt-empty" }, this.dsError || "未取到官网用量"));
    } else if (!ds.points.length) {
      // 一无所获（没缓存也没拉到）：把原因说清楚，而不是一句笼统的「没登录态」。
      const diag = this.dsUsage.diagnostics;
      let why = "磁盘上没有可用的 DeepSeek 登录态，请先用内置浏览器登录一次";
      if (diag) {
        if (!diag.partitionsDir) why = "找不到浏览器数据目录（环境变量缺失），插件无法自行定位登录态";
        else if (!diag.exists || !diag.readable) why = "浏览器数据目录读不到（" + (diag.error || "未知") + "），可能是这个 App 的运行沙箱没放行";
        else if (!diag.filesWithTokenKey) why = "浏览器数据目录里没有 DeepSeek 登录记录（共 " + diag.entries + " 个存储区）";
      } else if (this.dsUsage.tokenError === "DS_TOKEN_INVALID") {
        why = "官网登录态已失效，请到内置浏览器重新登录";
      } else if (this.dsUsage.tokenError) {
        why = "取数失败：" + this.dsUsage.tokenError;
      }
      dsPanel.appendChild(h("div", { className: "tt-empty" }, why));
    } else {
      const isHour = ds.bucket === 3600;
      const legend = h("div", { className: "tt-ds-legend" },
        h("span", { className: "tt-ds-leg tt-ds-leg-area" }, "总 token（左轴）"),
        h("span", { className: "tt-ds-leg tt-ds-leg-rate" }, "缓存命中率（右轴）"),
        h("span", { className: "tt-ds-grain" }, isHour ? "按小时" : "按天"),
      );
      const chartBox = h("div", { className: "tt-ds-chart" });
      dsPanel.appendChild(legend);
      dsPanel.appendChild(chartBox);
      drawUsageChart(chartBox, ds.points, { width: 680, height: 190, bucket: ds.bucket, areaColor: "var(--tt-blue)", rateColor: "var(--tt-green)" });

      const tot = ds.totals || {};
      const foot = h("div", { className: "tt-ds-foot" },
        // 把窗口起止写在图上，免得“这到底是几天”只能靠猜
        h("span", { className: "tt-ds-window" }, `${dsClock(ds.rangeFrom)} → ${dsClock(ds.rangeTo)} · ${ds.points.length} 点`),
        h("span", {}, `${fmtTokensShort(tot.tokens || 0)} tokens · ${(tot.request || 0).toLocaleString()} 次请求`),
        h("span", {}, `¥${(tot.cost || 0).toFixed(2)}`),
        tot.hitRate != null ? h("span", {}, `命中率 ${tot.hitRate.toFixed(1)}%`) : null,
      );
      dsPanel.appendChild(foot);
      // 登录态过期：官网已经拒了这枚 token，图上这些点不会再长。把「停在哪天」写出来，
      // 否则你看到的是一张完好的旧图 + 一个刷到「刚刚」的时间戳，看不出数据早就停了。
      if (this.dsUsage.tokenError === "DS_TOKEN_INVALID") {
        const lastT = ds.points[ds.points.length - 1]?.t;
        const stopped = Number.isFinite(lastT)
          ? `，数据停在 ${ds.bucket === 86400 ? dsClock(lastT).slice(0, 5) : dsClock(lastT)}`
          : "";
        dsPanel.appendChild(h("div", { className: "tt-ds-note" }, `官网登录态已失效${stopped}；请到内置浏览器重新登录`));
      } else if (!this.dsUsage.hasToken) {
        dsPanel.appendChild(h("div", { className: "tt-ds-note" }, "显示的是已缓存数据，当前取不到登录态"));
      }
    }
    if (this.dsError && this.dsUsage) {
      dsPanel.appendChild(h("div", { className: "tt-ds-note" }, "上次刷新失败：" + this.dsError));
    }
    body.appendChild(dsPanel);
    // 整块（余额行 + 账单面板）到此才全部成形，所以扫在这一行的位置。
    // 余额行里的供应商名是长名字要截断、全文挂在 title 上的那一处。
    upgradeTitles(el);
  }

  // ---------- details module ----------

  renderDetails({ preserveScroll = false } = {}) {
    // 范围与筛选由页面顶部那两排统一负责（顶右的范围行 + 「当前范围」筛选行），这里只留表格、排序/门槛与翻页。
    // 同一个 state 摆两套控件只会互相打架：顶部选「全部历史」时，这一排的 pills 一个都不亮。
    // 下面两个下拉会让模块重建，钳住已经摊开的浮层，避免面板变孤儿。
    // 只钳这一块里的：顶部筛选条那三颗下拉在模块之外，不能因为这里重画就被关掉。
    let el = this.container.querySelector("#details-module");
    if (!el) {
      // 正常情况下这块由 renderShell 建好并排在轨道里；这里只是兜底重建，属性要跟上当前视图。
      el = h("section", { id: "details-module", className: "tt-module", role: "tabpanel", "aria-labelledby": "tab-details" });
      (this.trackEl || this.mainEl).appendChild(el);
      el.toggleAttribute("inert", this.view !== "details");
      el.setAttribute("aria-hidden", String(this.view !== "details"));
    }
    closeOpenSelect(el);
    // 这块整块重建：先收掉正悬停在这里的浮层（fixed，不收拾就会停在原地）。
    closeHoverTip(el);
    // 两条路：引擎给了 details 就用它（排序/门槛/分页都在数据层做完了，这里只渲染这一页），
    // 拿不到 details（mock 预览、或引擎没拿到 SQLite 驱动）才退回本地这套，语义相同。
    const server = this.dashboard?.details || null;
    const rows = this.dashboard?.rows || [];
    const view = server ? [] : viewRows(rows, { sort: this.detailsSort, minTokens: this.detailsMin });
    const slice = server
      ? { page: server.page, totalPages: server.totalPages, rows: decodeRows({ rows: server.rows, rowCols: server.rowCols }).rows }
      : pageSlice(view, this.detailsPage, PAGE_SIZE);
    const { page, totalPages, rows: pageRows } = slice;
    this.detailsPage = page; // 夹过界的页码写回去，否则输入框会一直显示一个不存在的页
    const total = server ? server.total : view.length;
    const sum = server ? server.sumTokens : sumTokens(view);
    // 顶部合计与表内合计的差额：几乎全是账本用量（没有会话文件，进不了这张表）。
    // 不把差额说出来，就是让「顶部 27.71 B、表内 27.62 B」两个数字默默并存。
    // 差额挂在 summary 上（只有整份看板算得出来），翻页时旧值会被 summary 的合并保住。
    const excluded = Math.max(0, Number(this.dashboard?.summary?.excludedTokens) || 0);
    const excludedLedger = Math.max(0, Number(this.dashboard?.summary?.excludedLedgerTokens) || 0);
    const maxTokens = Math.max(...pageRows.map((r) => r.totalTokens || 0), 1);

    const keepScroll = preserveScroll ? this.scrollBox(el).scrollTop : 0;
    el.innerHTML = "";
    el.append(
      h("div", { className: "tt-module-hd", "data-tt-select": "" },
        h("span", { className: "tt-module-title" }, "消费明细"),
        h("div", { className: "tt-module-actions" },
          h("span", { className: "tt-module-meta" }, `共 ${total.toLocaleString()} 条 · 合计 ${fmt(sum)} tok`),
          excluded > 0 ? h("span", {
            className: "tt-module-meta tt-meta-sub",
            title: excludedLedger > 0
              ? `其中账本用量 ${fmt(excludedLedger)} tok：宿主账本里有调用记录，但没有会话文件，进不了这张表。顶部合计算上了它们。`
              : `顶部合计比表内合计多 ${fmt(excluded)} tok，这部分没有可展开的轮次`,
          }, `另有 ${fmt(excluded)} 未列入`) : null,
          h("select", { id: "details-sort", className: "tt-pill", "aria-label": "明细排序" },
            ...selectOptions(DETAIL_SORTS.map((s) => ({ value: s.key, label: s.label })), this.detailsSort)),
          h("select", { id: "details-min", className: "tt-pill", "aria-label": "按单轮用量过滤" },
            ...selectOptions(DETAIL_THRESHOLDS.map((t) => ({ value: String(t.key), label: t.label })), String(this.detailsMin))),
          h("button", { type: "button", id: "details-export", className: "tt-btn ghost" }, "⤓ 导出"),
        ),
      ),
      h("div", { className: "tt-module-bd dense" },
        this.renderDetailsTable(pageRows, maxTokens,
          total ? "当前门槛之上没有轮次，把门槛放宽些" : "该时间范围内无消费记录"),
        this.renderDetailsPagination(total, page, totalPages),
      ),
    );
    if (preserveScroll) this.scrollBox(el).scrollTop = keepScroll;

    // 原生 select 留着当状态源，换成自绘下拉（幂等）；改完排序/门槛都回到第 1 页。
    enhanceSelects(this.container);
    // 服务端分页时，排序/门槛都得重新取一次（语义在后端）；本地退回那套就地重渲染。
    const refresh = () => {
      this.detailsPage = 1;
      // 服务端分页时，排序/门槛都得重新取一次（语义在后端）；本地退回那套就地重渲染。
      // 只碰得到明细这一块，所以走轻量路；概览不重算也不重画。
      if (this.dashboard?.details) this.loadDetails();
      else this.renderDetails();
    };
    this.container.querySelector("#details-sort")?.addEventListener("change", (e) => {
      this.detailsSort = e.target.value; refresh();
    });
    this.container.querySelector("#details-min")?.addEventListener("change", (e) => {
      this.detailsMin = Number(e.target.value) || 0; refresh();
    });
    this.container.querySelector("#details-export")?.addEventListener("click", () => this.exportCSV());
    this.bindDetailsPagination();
    // 这一页的行、提示文案（差额那一条、行悬停、分页按钮）都是新造的，统一换掉。
    upgradeTitles(el);
  }

  renderDetailsTable(pageRows, maxTokens, emptyText = "该时间范围内无消费记录") {
    if (!pageRows.length) {
      return h("div", { className: "tt-empty" }, emptyText);
    }

    const thead = h("thead", {},
      h("tr", {},
        h("th", { style: "width:17%" }, "时间"),
        h("th", { style: "width:13%" }, "Agent"),
        h("th", { style: "width:13%" }, "Provider"),
        h("th", { style: "width:15%" }, "模型"),
        h("th", { style: "width:42%;text-align:right" }, "Token"),
      ),
    );

    const tbody = h("tbody", {},
      ...pageRows.flatMap((r) => {
        const ratio = maxTokens > 0 ? Math.min(100, ((r.totalTokens || 0) / maxTokens) * 100) : 0;
        const hr = hitRate(r);
        const turnKey = this.turnKey(r);
        const open = !!turnKey && this.turnOpen.has(turnKey);
        let selAtDown = 0;
        return [h("tr", {
          className: (this.dashboard?.summary?.highUsageThreshold > 0 && r.totalTokens >= this.dashboard.summary.highUsageThreshold ? "tt-high-usage " : "") + (open ? "tt-turn-open" : ""),
          "data-turn-row": turnKey || null,
          "data-turn-session": turnKey ? r.sessionKey : null,
          "data-turn-seq": turnKey ? String(r.seq) : null,
          title: turnKey ? (open ? "点一下收起这一轮的调用明细" : "点这一行看它的调用明细") : null,
          // 整行就是「这一轮」的入口。拖动选中文字不该被当成点击，所以按下时记一次选中长度、
          // 抬起时比较；不能拿「当前有没有选中」当条件——页面上残留的选中会让整行永久点不动。
          onMouseDown: turnKey ? () => { selAtDown = selectedLength(); } : null,
          onClick: turnKey ? () => {
            if (selectedLength() > selAtDown) return;
            this.toggleTurn(turnKey, r.sessionKey, r.seq).catch((err) => this.setError(`展开这一轮失败：${err?.message || err}`));
          } : null,
        },
          h("td", { className: "tt-turn-time" }, formatDateTime(r.time)),
          h("td", { title: r.agent }, r.agentName || r.agent || "—"),
          h("td", { title: r.provider }, r.provider || "—"),
          h("td", { title: r.model }, r.model || "—"),
          h("td", { className: "dual" },
            h("div", { style: "display:flex;align-items:baseline;justify-content:flex-end;gap:4px" },
              h("span", { className: "tt-table-unit", style: "margin-right:auto" },
                r.inputTokens != null || r.outputTokens != null
                  ? "输入 " + fmt(r.inputTokens || 0) + " · 输出 " + fmt(r.outputTokens || 0)
                  : "输入 / 输出 —",
                // 缓存拆分与调用次数：这两项才是「这一笔为什么贵」的答案（命中部分单价低一个量级）。
                // 没有口径的记录（老数据）就不显示，不用 0 冒充。
                hr != null ? h("span", { title: "命中缓存的输入占输入总量的比例（命中部分单价低一个量级）" }, ` · 缓存 ${(hr * 100).toFixed(1)}%`) : null,
                r.calls != null ? h("span", { title: "这一轮里的模型调用次数" }, ` · ${r.calls} 次`) : null,
              ),
              h("span", { className: "out" }, fmt(r.totalTokens || 0)),
              h("span", { className: "tt-table-unit" }, "tok"),
            ),
            h("div", { className: "tt-inline-bar", ariaHidden: "true" },
              h("i", { style: `width:${ratio.toFixed(1)}%` }),
            ),
          ),
        ),
        // 抽屉行：关着就只是一条壳（不给高度），点开才去取数
        turnKey ? h("tr", { className: "tt-turn-drawer" + (open ? "" : " tt-turn-closed"), "data-turn-cell": turnKey },
          h("td", { colSpan: 5 }, this.renderTurnPanel(this.turnDetail.get(turnKey))),
        ) : null];
      }),
    );

    return h("div", { className: "tt-table-wrap" },
      h("table", { className: "tt-table" }, thead, tbody),
    );
  }

  // 分页器不再为每一页渲染一个按钮：全部历史 17,345 条 ÷ 50 条/页 = 347 页，
  // 旧写法会把 347 个按钮塞进 DOM（10 条/页时是 1,735 个）。只留首/上/下/末 + 跳页输入。
  renderDetailsPagination(total, page, totalPages) {
    if (total <= PAGE_SIZE) return h("div");
    // 坑：h() 对每一个非 null 的键都走 setAttribute，disabled: false 也会把属性写出去，
    // 而 disable 属性只要存在按钮就是禁用的 —— 所以状态只能在元素建好之后赋值。
    const step = (target, label, title, off) => {
      const btn = h("button", { type: "button", className: "tt-pill", "data-page": target, title }, label);
      btn.disabled = off;
      return btn;
    };
    return h("div", { className: "tt-details-pager" },
      h("div", { className: "tt-pager-ctrl" },
        step("first", "«", "第一页", page <= 1),
        step("prev", "‹", "上一页", page <= 1),
        h("span", { className: "tt-pager-page" }, "第",
          h("input", { id: "details-page-jump", className: "tt-page-jump", type: "text", inputMode: "numeric", value: String(page), "aria-label": "跳转到第几页" }),
          `/ ${totalPages.toLocaleString()} 页`),
        step("next", "›", "下一页", page >= totalPages),
        step("last", "»", "最后一页", page >= totalPages),
      ),
    );
  }

  bindDetailsPagination() {
    const server = this.dashboard?.details || null;
    const totalPages = server ? server.totalPages : Math.max(1, Math.ceil((this.dashboard?.rows || []).length / PAGE_SIZE));
    const go = (next) => {
      const target = Math.min(totalPages, Math.max(1, next));
      this.detailsPage = Number.isFinite(target) ? target : 1;
      // 服务端分页：页码在后端生效，只重取明细这一页（静默，不重建整页控件）；本地模式就地重渲染。
      if (server) this.loadDetails({ silent: true });
      else this.renderDetails();
    };
    this.container.querySelectorAll("[data-page]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.page;
        if (p === "first") go(1);
        else if (p === "prev") go(this.detailsPage - 1);
        else if (p === "next") go(this.detailsPage + 1);
        else if (p === "last") go(totalPages);
      });
    });
    // 跳页：只在回车或失焦时生效。范围一换页数就变，所以每次都重新夹一遍上下界；
    // 输不合法的值时会重建这一块，输入框自己回到当前页，也算给了反馈。
    const jump = this.container.querySelector("#details-page-jump");
    if (jump) {
      const submit = () => {
        const n = Number(String(jump.value).replace(/[^0-9]/g, ""));
        go(n > 0 ? n : this.detailsPage);
      };
      jump.addEventListener("change", submit);
      jump.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); jump.blur(); } });
    }
  }

  async exportCSV() {
    try {
      // 明细服务端分页之后前端只有一页，而导出的语义是「当前筛选 + 当前排序下的全部行」：
      // CSV 只能由引擎拼好（同一套口径，不会出现「导出的和看得见的不一致」）。
      const label = DETAIL_THRESHOLDS.find((t) => t.key === this.detailsMin)?.label || "";
      const suffix = this.detailsMin > 0 ? `-${label.replace("≥", "")}` : "";
      const filters = { ...this.state.get(), sortKey: this.detailsSort, order: "desc", minTokens: this.detailsMin };
      const csv = await this.api.getDetailsCsv(filters, { mock: this.mock });
      await saveDetailsCSV(this.hana, csv, this.state.get().range, { suffix, count: this.dashboard?.details?.total ?? 0 });
    } catch (err) {
      this.setError(`导出失败：${err.message}`);
    }
  }

  // ---------- 体检（只读） ----------
  // 它是「这台机器自己」的状态（扫描 / 落盘 / 库规模 / 载荷），不是用量数据的一个视图，
  // 所以挂在实时监控页底部、不占页签位：切到这一页才取一次，没进来看就一点代价都不花。
  // 那一页每 5 秒重画一次，这个块由 renderRealtime 搬过去、不重建（见那里的注释）。
  // 用词：这里的「写入」指把会话扫描结果写进本地库（派生数据，写入量跟变化量走），
  // 跟模型侧的提示缓存不是一回事——界面里提到「缓存」时默认指后者，别撞名。
  renderDiagnostics() {
    const mod = this.container.querySelector("#realtime-module");
    if (!mod) return;
    let el = mod.querySelector("#realtime-diag");
    if (!el) {
      el = h("section", { id: "realtime-diag" });
      mod.appendChild(el);
    }
    const keepScroll = this.scrollBox(mod).scrollTop;
    // 这块要整体重建：先只收掉挂在这里的那一个浮层（实时监控那一块也在这页上，不连带收掉）。
    closeHoverTip(el);
    el.innerHTML = "";
    el.append(
      h("div", { className: "tt-diag-head" },
        h("span", { className: "tt-module-title" }, "体检"),
        h("span", { className: "tt-module-meta", title: "这里统计的是读取会话文件并写入本地库的过程，与模型侧的提示缓存命中无关" }, "只读 · 本地扫描结果与库统计"),
        h("button", { type: "button", className: "tt-btn ghost", onClick: () => this.loadDiagnostics({ bytes: !!this.diagData?.payload }) }, "刷新"),
      ),
      this.buildDiagnostics(),
    );
    this.scrollBox(mod).scrollTop = keepScroll;
    // 载荷条的每一条都是被截断的键名，全文只能在 title 里看。
    upgradeTitles(el);
    // 体检是数据表，字要能选。只给**装文字的叶子**挂 data-tt-select：手势层在 pointerdown
    // 时看到这个标记就把选中权交回浏览器，按住一拉是选字而不是拖走画布。
    //
    // 不整块挂（.tt-diag-bd 上挂一把也行，别的模块就这么干的）：那样这块面板内部任何地方
    // 都拖不动了，包括行与行之间那些空白。标题里的值、后缀、说明文字、柱状图的名字与字节
    // 都在名单里，剩下的空隙仍然归看板拖动。
    for (const node of el.querySelectorAll(
      ".tt-diag-label, .tt-diag-value, .tt-diag-sub, .tt-diag-bar-name, .tt-diag-bar-bytes, .tt-diag-note, .tt-diag-foot",
    )) node.setAttribute("data-tt-select", "");
  }

  // bytes=true 时后端会把整份看板重算一遍再拆字节，所以那一下就单独点，不跟着这一页一起做。
  // open=true 只给「量一次 / 重量一次」用：那是主动要看结果的动作，量完就该露出来。
  // 左上角那个「刷新」不能带 open，否则收起状态会被一次普通刷新又打开。
  async loadDiagnostics({ bytes = false, open = false } = {}) {
    this.diagLoading = true;
    if (open) this.diagBytesOpen = true;
    this.renderDiagnostics();
    try {
      this.diagData = await this.api.getDiagnostics({ bytes, mock: this.mock });
      this.diagError = "";
    } catch (err) {
      this.diagError = err?.message || "取不到体检数据";
    } finally {
      this.diagLoading = false;
      this.renderDiagnostics();
    }
  }

  buildDiagnostics() {
    const box = h("div", { className: "tt-diag-bd" });
    if (this.diagError) {
      box.appendChild(h("div", { className: "tt-diag-note" }, "取不到体检数据：" + this.diagError,
        h("button", { type: "button", className: "tt-btn ghost", onClick: () => this.loadDiagnostics({ bytes: !!this.diagData?.payload }) }, "重试")));
      return box;
    }
    const d = this.diagData;
    if (!d) { box.appendChild(h("div", { className: "tt-diag-note" }, this.diagLoading ? "正在取…" : "还没取过，点右上角「刷新」取一次。")); return box; }

    // 一行一条，label 在左、数字在右、后面跟一句它是从哪来的（数字没有出处就等于没有可信度）。
    const row = (label, value, note) => h("div", { className: "tt-diag-row" },
      h("span", { className: "tt-diag-label" }, label),
      h("span", { className: "tt-diag-value" }, value),
      // 这一行窄下来会被省略号截断，所以把全文挂在 title 上，悬停能看完整
      note ? h("span", { className: "tt-diag-sub", title: note }, note) : null,
    );
    const t = d.tables || {}, db = d.db || {}, c = d.cache || {}, lg = d.ledger || {}, p = d.persist || null;
    const sl = d.scanLog || {}, usageStore = d.store === "usage";
    box.appendChild(h("div", { className: "tt-diag-grid" },
      row("sessions 行", fmtInt(t.sessions), "整表，含下面的账本行"),
      row("轮次行", fmtInt(t.turns), "turns 表（明细的来源）"),
      row("账本行", fmtInt(t.ledger), "宿主账本按天聚合"),
      row("库文件", fmtBytes(db.bytes), db.walBytes ? "另有 WAL " + fmtBytes(db.walBytes) : "含空闲页"),
      row(usageStore ? "库版本" : "缓存版本", c.version != null ? "v" + c.version : "—", c.scanning ? "正在扫描" : (c.ready === false ? "未就绪" : "已就绪")),
      row("最近扫描", c.lastScan ? formatDateTime(c.lastScan) : "—", this.snapshot?.updatedAt ? "快照 " + clockOf(this.snapshot.updatedAt) : ""),
      row("账本来源", lg.file || lg.source || "—", lg.entries != null ? fmtInt(lg.entries) + " 条" : ""),
      usageStore
        ? row("扫描日志", sl.count != null ? fmtInt(sl.count) + " 条" : "—", "每次扫描写一行；新库按行写入，不再整份落盘")
        : (p
          ? row("累计写入", fmtInt(p.writes) + " 次 / " + fmtBytes(p.bytes), "今天 " + fmtInt(p.dayWrites) + " 次 / " + fmtBytes(p.dayBytes))
          : row("落盘统计", "—", "引擎还没落过盘")),
      p ? row("最近一次落盘", p.lastReason || "—", [
        p.lastAt ? timeAgo(new Date(p.lastAt).getTime()) : "",   // 多久之前：以前这行在实时那块，删了之后搬进来
        p.lastRows != null ? fmtInt(p.lastRows) + " 行 / " + fmtBytes(p.lastBytes) : "",
        p.lastMs != null ? p.lastMs + " ms" : "",
        p.lastDetail || "",
        p.lastScope || "",
      ].filter(Boolean).join(" · ")) : null,
    ));

    box.appendChild(h("div", { className: "tt-diag-payload" },
      h("div", { className: "tt-diag-payload-hd" },
        h("span", { className: "tt-diag-label" }, "整份看板载荷"),
        d.payload ? h("span", { className: "tt-diag-value" }, fmtBytes(d.payload.totalBytes)) : null,
        // 展开/收起就地操作 DOM，不走 renderDiagnostics：那一整块重建会把正在播的过渡直接掐掉。
        // 状态仍记在实例上，所以之后任何一次重建都回到同一个开合态。
        d.payload ? h("button", {
          type: "button", className: "tt-btn ghost",
          onClick: (ev) => this.togglePayloadBytes(ev.currentTarget),
        }, this.diagBytesOpen ? "收起" : "展开") : null,
        h("button", {
          type: "button", className: "tt-btn ghost",
          onClick: () => this.loadDiagnostics({ bytes: true, open: true }),
        }, d.payload ? "重量一次" : "量一次"),
      ),
      d.payload
        ? h("div", { className: "tt-diag-payload-bd", style: this.diagBytesOpen ? "" : "display:none" },
          h("div", { className: "tt-diag-bars" }, ...this.buildPayloadBars(d.payload)),
          h("div", { className: "tt-diag-foot" }, "analytics.xxx 是 analytics 内部的细分，不另计；百分比都是占整份的比例。"),
        )
        : h("div", { className: "tt-diag-note" }, "量这一下会把整份看板重算一遍（几十毫秒），所以不跟着面板常驻。"),
    ));
    return box;
  }

  // 载荷明细的开合。拿按钮当锚点往上找那块明细，不依赖 id，重建后照样能用。
  togglePayloadBytes(btn) {
    const bd = btn.closest(".tt-diag-payload")?.querySelector(".tt-diag-payload-bd");
    if (!bd) return;
    this.diagBytesOpen = !this.diagBytesOpen;
    btn.textContent = this.diagBytesOpen ? "收起" : "展开";
    if (this.diagBytesOpen) {
      // 先让它在自然态参与布局，再从这里展开；带着 display:none 量高度只会得到 0。
      bd.style.display = "";
      expandFromZero(bd);
    } else {
      // 播完再藏：中途 display:none 会把过渡直接掐掉。
      collapseToZero(bd, { onGone: () => { bd.style.display = "none"; } });
    }
  }

  buildPayloadBars(payload) {
    const parts = (Array.isArray(payload.parts) ? payload.parts.slice() : []).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    const max = Math.max(...parts.map((x) => x.bytes || 0), 1);
    const total = payload.totalBytes || parts.reduce((s, x) => s + (x.bytes || 0), 0) || 1;
    return parts.map((x) => h("div", { className: "tt-diag-bar" },
      h("span", { className: "tt-diag-bar-name", title: x.key }, x.key),
      h("div", { className: "tt-diag-bar-track" }, h("i", { style: `width:${(((x.bytes || 0) / max) * 100).toFixed(1)}%` })),
      h("span", { className: "tt-diag-bar-bytes" }, fmtBytes(x.bytes),
        h("em", {}, ((x.bytes || 0) / total * 100).toFixed(0) + "%")),
    ));
  }

  // ---------- 「点得开」：某一轮的调用拆解 ----------
  // 明细行回答「这一轮多贵」，不回答「为什么贵」。展开后由引擎从会话文件重读这一轮，
  // 逐条列出调用（未命中 / 缓存读 / 输出 / 缓存写 / 推理），并给出会话文件的绝对路径。
  // 入口就是行本身（由 renderDetailsTable 直接绑在 <tr> 上），这里不挂代理监听。

  // 这两个字段只有后端给了才点得开（mock 预览的行、老格式的行都没有）。
  turnKey(r) {
    return r && r.sessionKey && r.seq != null ? `${r.sessionKey}#${r.seq}` : "";
  }

  async toggleTurn(key, sessionKey, seq) {
    if (!key) return;
    if (this.turnOpen.has(key)) {
      this.turnOpen.delete(key);
      this.paintTurnRow(key);
      return;
    }
    this.turnOpen.add(key);
    this.paintTurnRow(key);
    const known = this.turnDetail.get(key);
    if (known && known.status === "ready") return; // 同一行反复开合不必重读文件
    await this.loadTurn(key, sessionKey, seq);
  }

  async loadTurn(key, sessionKey, seq) {
    if (!key) return;
    this.rememberTurn(key, { status: "loading", key, sessionKey, seq });
    this.paintTurnRow(key);
    if (this.mock) {
      this.rememberTurn(key, { status: "error", key, sessionKey, seq, message: "预览模式没有会话文件" });
      this.paintTurnRow(key);
      return;
    }
    try {
      const turn = await this.api.getTurn(sessionKey, seq, { mock: this.mock });
      if (turn && turn.ok === false) throw Object.assign(new Error(turn.message || "读取失败"), { code: turn.code });
      this.rememberTurn(key, { status: "ready", key, sessionKey, seq, data: turn || {} });
    } catch (err) {
      this.rememberTurn(key, { status: "error", key, sessionKey, seq, message: err?.message || "读取失败" });
    }
    this.paintTurnRow(key);
  }

  // 面板状态也留一手上限：一行拖一份调用清单，点开几十行不设限会一直涨。
  rememberTurn(key, state) {
    if (this.turnDetail.size >= 40 && !this.turnDetail.has(key)) {
      const oldest = this.turnDetail.keys().next().value;
      this.turnDetail.delete(oldest);
      this.turnOpen.delete(oldest);
    }
    this.turnDetail.set(key, state);
  }

  // 只换这一行的抽屉，不重渲染整张表：否则同屏其他展开的行、滚动位置都会抖一下。
  paintTurnRow(key) {
    try {
      this.paintTurnRowInner(key);
    } catch (err) {
      this.setError(`展开这一轮失败：${err?.message || err}`);
    }
  }

  paintTurnRowInner(key) {
    const open = this.turnOpen.has(key);
    for (const row of this.container.querySelectorAll("tr[data-turn-row]")) {
      if (row.dataset.turnRow !== key) continue;
      row.classList.toggle("tt-turn-open", open);
      break;
    }
    for (const cell of this.container.querySelectorAll("[data-turn-cell]")) {
      if (cell.dataset.turnCell !== key) continue;
      const holder = cell.firstElementChild;
      if (holder) {
        holder.innerHTML = "";
        holder.appendChild(this.renderTurnPanel(this.turnDetail.get(key)));
      }
      cell.classList.toggle("tt-turn-closed", !open);
      break;
    }
  }

  // 抽屉内容的构建兼一层兜底：它出意外只坏这一块，不连累整张明细表。
  renderTurnPanel(state) {
    try {
      const panel = this.buildTurnPanel(state);
      // 抽屉里模型名 / 会话路径 / 文件体量 / 每次调用那两格都是原生 title，
      // 而它是展开、重读时才造的，主列表那次扫描碰不到它。
      upgradeTitles(panel);
      return panel;
    } catch (err) {
      return h("div", { className: "tt-turn-body" }, h("div", { className: "tt-turn-note" }, `展开失败：${err?.message || err}`));
    }
  }

  buildTurnPanel(state) {
    const body = h("div", { className: "tt-turn-body" });
    if (!state || state.status === "loading") {
      body.appendChild(h("div", { className: "tt-turn-note" }, "正在读出这一轮的调用…"));
      return body;
    }
    const { key, sessionKey, seq } = state;
    const reread = () => this.loadTurn(key, sessionKey, seq);
    if (state.status === "error") {
      body.appendChild(h("div", { className: "tt-turn-note" },
        "读不出来：" + (state.message || "未知原因"),
        h("button", { type: "button", className: "tt-btn ghost", onClick: reread }, "重读"),
      ));
      return body;
    }

    const t = state.data || {};
    if (t.kind === "ledger") {
      body.appendChild(h("div", { className: "tt-turn-note" }, "这是宿主账本按天聚合出来的一行（memory / utility 子系统），没有会话文件，也就拆不出单次调用。"));
      return body;
    }
    if (t.fileExists === false) {
      body.appendChild(h("div", { className: "tt-turn-note" }, "会话文件已不在（可能被归档或删掉）：" + (t.filePath || "路径未知")));
      return body;
    }

    body.appendChild(h("div", { className: "tt-turn-hd" },
      h("span", { className: "tt-turn-seq" }, `第 ${t.seq != null ? t.seq : seq} 轮`),
      h("span", { className: "tt-turn-when" }, formatDateTime(t.time)),
      h("span", { className: "tt-turn-model", title: [t.provider, t.model].filter(Boolean).join(" / ") }, t.model || "—"),
      h("span", { className: "tt-turn-spacer" }),
      h("span", { className: "tt-turn-count" }, `${t.calls != null ? t.calls : 0} 次调用`),
      t.failedCalls > 0 ? h("span", { className: "tt-turn-skip" }, `${t.failedCalls} 次失败未计入`) : null,
      h("button", { type: "button", className: "tt-btn ghost", onClick: reread }, "重读"),
    ));

    const filePath = t.filePath || "";
    body.appendChild(h("div", { className: "tt-turn-file" },
      h("span", { className: "tt-turn-file-tag" }, t.fileExists === false ? "文件已不在" : "会话文件"),
      filePath ? h("code", { className: "tt-turn-path", title: filePath }, filePath) : h("span", { className: "tt-turn-path" }, "—"),
      // 文件多大、一共多少轮：70 MB 的会话为什么第一下慢、这一轮排在文件里第几位，看这两个数。
      t.fileSize != null || t.turnCount != null
        ? h("span", { className: "tt-turn-file-meta", title: "会话文件大小 · 这份文件里的总轮数" },
            `${fmtBytes(t.fileSize)} · 共 ${t.turnCount != null ? fmt(t.turnCount) : "—"} 轮`)
        : null,
      filePath ? h("button", { type: "button", className: "tt-btn ghost", onClick: (e) => this.copyText(filePath, e.currentTarget) }, "复制路径") : null,
    ));

    body.appendChild(h("div", { className: "tt-turn-facts" },
      turnFact("输入（含命中）", fmt(t.input)),
      turnFact("其中未命中", fmt(Math.max(0, (Number(t.input) || 0) - (Number(t.cacheRead) || 0)))),
      turnFact("缓存读", fmt(t.cacheRead)),
      turnFact("缓存写", fmt(t.cacheWrite)),
      turnFact("输出", fmt(t.output)),
      turnFact("推理", fmt(t.reasoning)),
      turnFact("合计", fmt(t.totalTokens)),
      turnFact("流量", trafficLine(t.traffic)),
    ));

    const list = Array.isArray(t.callList) ? t.callList : [];
    if (!list.length) {
      body.appendChild(h("div", { className: "tt-turn-note" }, "这一轮里没有成功的调用（可能全部失败或被中断）。"));
      return body;
    }
    body.appendChild(h("div", { className: "tt-table-wrap tt-turn-calls" },
      h("table", { className: "tt-table" },
        h("thead", {}, h("tr", {},
          h("th", { style: "width:34px" }, "#"),
          h("th", { style: "width:132px" }, "时间"),
          h("th", {}, "模型"),
          h("th", { className: "num" }, "未命中输入"),
          h("th", { className: "num" }, "缓存读"),
          h("th", { className: "num" }, "输出"),
          h("th", { className: "num" }, "缓存写"),
          h("th", { className: "num" }, "推理"),
          h("th", { className: "num" }, "合计"),
          h("th", { style: "width:176px", title: "上传 = 本次调用重发的上下文（按请求体 JSON 序列化字节，含系统提示基线与图片 base64）· 下载 = 模型输出（含思考、工具参数与流式协议外壳）；失败与中断的尝试也计入" }, "流量"),
        )),
        h("tbody", {}, ...list.map((c, i) => {
          const line = trafficLine(c.traffic);
          return h("tr", { className: c.failed ? "tt-turn-call is-failed" : "tt-turn-call" },
            h("td", { className: "num" }, String(i + 1)),
            h("td", { title: c.time || "" }, clockOf(c.time) + (c.gapMs == null ? "" : "  ·" + gapText(c.gapMs))),
            h("td", { title: c.model || "" }, c.model || "—"),
            h("td", { className: "num" }, fmt(c.input)),
            h("td", { className: "num" }, fmt(c.cacheRead)),
            h("td", { className: "num" }, fmt(c.output)),
            h("td", { className: "num" }, fmt(c.cacheWrite)),
            h("td", { className: "num" }, fmt(c.reasoning)),
            h("td", { className: "num" }, fmt(c.totalTokens)),
            h("td", { className: "tt-turn-traffic" }, line),
          );
        })),
      ),
    ));
    body.appendChild(h("div", { className: "tt-turn-foot" },
      "读的是会话文件本身（明细行的权威来源）" + (t.truncated ? "，这里只列出前 400 次调用" : "") + "；失败或中断的调用不计入上面的合计与调用次数。",
    ));
    return body;
  }

  async copyText(text, btn) {
    try {
      if (this.hana?.clipboard?.writeText) await this.hana.clipboard.writeText(text);
      else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error("当前环境不支持写剪贴板");
      if (btn) {
        const before = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(() => { if (btn.isConnected) btn.textContent = before; }, 1200);
      }
    } catch (err) {
      this.setError(`复制失败：${err?.message || err}`);
    }
  }

  // ---------- traffic module ----------

  // 数据全从 /dashboard 的 summary.traffic 与 daily[].traffic 取，没有单独接口：
  // loadDashboard 一到就重画，切范围 / 四个筛选也走同一条路（loadDashboard(true)）。
  renderTraffic({ preserveScroll = false } = {}) {
    const el = this.container.querySelector("#traffic-module");
    if (!el) return;
    // 整块重建：先收掉正悬停在这里的浮层（fixed，不收拾会停在原地）。
    closeHoverTip(el);
    const keepScroll = preserveScroll ? this.scrollBox(el).scrollTop : 0;
    const tr = trafficOf(this.dashboard?.summary?.traffic);
    const series = trafficSeries(this.dashboard?.daily);
    const bd = trafficBreakdownOf(this.dashboard);

    const card = (label, value, sub) => h("div", { className: "tt-metric tt-traffic-card" },
      h("div", { className: "tt-metric-label" }, label),
      h("div", { className: "tt-metric-value" }, h("span", { className: "n" }, value)),
      sub ? h("div", { className: "tt-traffic-sub" }, sub) : null,
    );
    const body = h("div", { className: "tt-module-bd dense tt-traffic", "data-tt-select": "" },
      h("div", { className: "tt-traffic-cards" },
        card("总上传", formatBytes(tr.upload), `文本 ${formatBytes(tr.upText)} · 图片 ${formatBytes(tr.upImage)}`),
        card("总下载", formatBytes(tr.download), `文本 ${formatBytes(tr.downText)} · 生成媒体 ${formatBytes(tr.downMedia)}`),
        card("流量合计", formatBytes(tr.total), "上传 + 下载"),
      ),
    );
    // 「发往上游」紧跟在三张数字卡之后、每日堆叠柱之前；数据里没这一块就不画卡。
    if (bd) body.append(buildUpCard(bd));
    if (!this.dashboard) {
      body.append(h("div", { className: "tt-empty" }, "正在读取用量统计…"));
    } else if (!(tr.total > 0)) {
      body.append(h("div", { className: "tt-empty" }, "该时间范围内没有流量记录"));
    } else if (!series.length) {
      body.append(h("div", { className: "tt-empty" }, "该时间范围内没有每日流量明细"));
    } else {
      body.append(h("div", { className: "tt-traffic-panel" },
        h("div", { className: "tt-traffic-legend" },
          ...TRAFFIC_SEGMENTS.map((seg) => h("span", { className: "tt-traffic-leg" }, h("i", { style: `background:var(${seg.color})` }), seg.label)),
          h("span", { className: "tt-traffic-grain" }, `${series.length} 天`),
        ),
        buildTrafficChart(series),
        h("div", { className: "tt-traffic-foot" }, `每日堆叠 · 悬停柱子看当天拆分 · ${series[0].date} → ${series[series.length - 1].date}`),
      ));
    }

    el.innerHTML = "";
    el.append(
      h("div", { className: "tt-module-hd tt-traffic-hd", "data-tt-select": "" },
        h("span", { className: "tt-module-title" }, "流量"),
        h("span", {
          className: "tt-module-meta",
          title: "按会话原文、图片、流式协议外壳与每次调用的系统提示基线估算\n上传 = 文本（含 JSON 序列化字节与系统提示基线）+ 图片（图片按 base64 计）；下载 = 文本（含思考、工具参数与 SSE 流式外壳）+ 生成媒体\n含每次调用重发的上下文与失败尝试，随当前时间范围与筛选变化",
        }, "上传 = 文本（含系统基线）+ 图片 · 下载 = 文本（含流式外壳）+ 生成媒体"),
      ),
      body,
    );
    if (preserveScroll) this.scrollBox(el).scrollTop = keepScroll;
    // 卡头说明与每根柱子的悬停文案都是新造的 title，统一换成自绘浮层。
    upgradeTitles(el);
  }

  // ---------- realtime module ----------

  renderRealtime() {
    let el = this.container.querySelector("#realtime-module");
    if (!el) {
      el = h("section", { id: "realtime-module", className: "tt-module" });
      this.mainEl.appendChild(el);
    }

    const rt = this.snapshot?.realtime || { connected: false, tps: 0, ttft: 0, contextPercent: 0, model: "—", agentName: "—", contextTokens: 0, contextWindow: 0, updatedAt: null };
    const cpShow = rt.contextPercent > 100 ? "99+" : Math.round(rt.contextPercent).toString();
    const ttftShow = rt.ttft > 0 ? (rt.ttft / 1000).toFixed(1) + " s" : "—";

    const keepScroll = this.scrollBox(el).scrollTop;   // 这一页底部还挂着体检块，重建别把人拽回顶部
    const diag = el.querySelector("#realtime-diag");   // 体检不是实时数据：重建时把它排到最后就好
    // 这块每 5 秒重画一次，里面正悬停的元素马上要被换掉：先收掉浮层。
    closeHoverTip(el);
    el.innerHTML = "";
    el.append(
      h("div", { className: "tt-module-hd", "data-tt-select": "" },
        h("span", { className: "tt-module-title" }, "实时监控"),
        h("div", { style: "display:flex;gap:6px;align-items:center" },
          h("span", { className: "tt-live-dot" }),
          h("span", { style: "font-size:9px;font-weight:600;color:var(--tt-green)" }, rt.connected ? "LIVE" : "等待用量"),
        ),
      ),
      h("div", { className: "tt-module-bd dense", "data-tt-select": "" },
        h("div", { className: "tt-ring-wrap" },
          h("div", { id: "realtime-ring", className: "tt-ring" }),
          h("div", { className: "tt-rt-metrics" },
            h("div", { className: "tt-rt-metric" }, h("span", { className: "l" }, "tok/s"), h("span", { className: "v accent" }, fmt(rt.tps))),
            h("div", { className: "tt-rt-metric" }, h("span", { className: "l" }, "首字"), h("span", { className: "v" }, ttftShow)),
            h("div", { className: "tt-rt-metric" }, h("span", { className: "l" }, "上下文"), h("span", { className: "v" }, `${fmt(rt.contextTokens)} / ${fmt(rt.contextWindow)}`)),
            h("div", { className: "tt-rt-metric" }, h("span", { className: "l" }, "当前模型"), h("span", { className: "v" }, rt.model || "—")),
            h("div", { className: "tt-rt-metric" }, h("span", { className: "l" }, "Agent"), h("span", { className: "v" }, rt.agentName || "—")),
          ),
        ),
        h("div", { className: "tt-rt-footer" },
          h("span", { className: "tt-model-chip" },
            h("span", { className: "tt-model-chip-dot" }),
            rt.model || "—",
            h("span", { className: "tt-model-chip-val" }, timeAgo(rt.updatedAt)),
          ),
          h("span", {}, rt.connected ? `上下文占用 ${cpShow}%` : "未连接"),
        ),
        h("div", { id: "realtime-spark", className: "tt-sparkline" }),
        h("div", { className: "tt-spark-labels" },
          h("span", {}, "tps 趋势"),
          h("span", {}, `峰值 ${fmt(Math.max(...this.sparkHistory, 0))}`),
        ),
      ),
    );
    if (diag) el.appendChild(diag);
    this.scrollBox(el).scrollTop = keepScroll;

    const ringContainer = el.querySelector("#realtime-ring");
    if (ringContainer) {
      drawRing(ringContainer, {
        size: 44,
        strokeWidth: 4,
        percent: rt.contextPercent,
        color: "var(--tt-blue)",
        bgColor: "var(--tt-empty)",
        text: cpShow + "%",
        textColor: "var(--tt-blue)",
        fontSize: 12,
      });
    }

    const sparkContainer = el.querySelector("#realtime-spark");
    if (sparkContainer && this.sparkHistory.length > 1) {
      drawSparkline(sparkContainer, this.sparkHistory, { stroke: "var(--tt-blue)", fill: "var(--tt-blue)", fillOpacity: 0.10, dot: false, height: 40 });
    }
    // 体检块是搬过来的、不重建（上面 appendChild），它自己的 title 早已摘过；
    // 这一块重画一次只产生这一块的新节点，所以扫 el 就够了。
    upgradeTitles(el);
  }
}

export async function bootWorkspace(options = {}) {
  const ctx = await bootstrap(options);
  const mock = options.mock || new URLSearchParams(window.location.search).get("mock") === "1";
  const container = document.getElementById("app-root");
  if (!container) throw new Error("#app-root not found");
  const app = new WorkspaceApp({ ...ctx, container, mock });
  await app.init();
  window.addEventListener("pagehide", () => app.dispose(), { once: true });
  return app;
}
