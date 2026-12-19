import test from "node:test";
import assert from "node:assert/strict";
import {
  formatBytes, trafficOf, summaryTraffic, trafficSeries, trafficSegments, TRAFFIC_SEGMENTS,
  trafficLine, trafficTip, dateTicks, trafficAxisMax,
} from "../ui/traffic.mjs";
import { VALID_VIEWS } from "../ui/app-state.mjs";

// 流量视图与卡片「流量总消耗」格共用 ui/traffic.mjs 的纯函数：字节格式化、每日序列、取数与文案。
// 这里钉住边界与兜底，DOM 怎么画由 workspace/analytics 自己负责。

test("formatBytes：0 与取值不合法时都是 0 B，不出负数或 NaN", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-1), "0 B");
  assert.equal(formatBytes(-1024 * 1024), "0 B");
  assert.equal(formatBytes(NaN), "0 B");
  assert.equal(formatBytes(undefined), "0 B");
  assert.equal(formatBytes(null), "0 B");
  assert.equal(formatBytes("abc"), "0 B");
  assert.equal(formatBytes(Infinity), "0 B");
});

test("formatBytes：<1024 显示整数 B", () => {
  assert.equal(formatBytes(1), "1 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1023.4), "1023 B");
  assert.equal(formatBytes("512"), "512 B");
});

test("formatBytes：1024 进位，KB / MB / GB / TB 逐档对齐", () => {
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1024 ** 2), "1 MB");
  assert.equal(formatBytes(1024 ** 3), "1 GB");
  assert.equal(formatBytes(1024 ** 4), "1 TB");
});

test("formatBytes：小数位——不足 10 给两位、10 及以上一位，尾随零去掉", () => {
  assert.equal(formatBytes(1280), "1.25 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(2048), "2 KB");
  assert.equal(formatBytes(Math.round(13.4 * 1024 ** 2)), "13.4 MB");
  assert.equal(formatBytes(Math.round(1.28 * 1024 ** 3)), "1.28 GB");
  assert.equal(formatBytes(Math.round(2.3 * 1024 ** 4)), "2.3 TB");
  // 10 以上只留一位：10.24 KB → 10.2 KB
  assert.equal(formatBytes(Math.round(10.24 * 1024)), "10.2 KB");
});

test("formatBytes：四舍五入顶到 1024 时进到下一档，不留「1024 KB」", () => {
  assert.equal(formatBytes(1024 ** 2 - 1), "1 MB");
  assert.equal(formatBytes(1024 ** 3 - 1), "1 GB");
});

test("trafficOf：缺字段按 0，合计缺失时由分项求和；给出的合计为准", () => {
  assert.deepEqual(trafficOf(undefined), { upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0, total: 0 });
  assert.deepEqual(trafficOf(null), { upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 0, total: 0 });
  // 只有分项：upload = upText + upImage，download = downText + downMedia，total = 两者之和
  assert.deepEqual(
    trafficOf({ upText: 100, upImage: 50, downText: 30, downMedia: 20 }),
    { upText: 100, upImage: 50, downText: 30, downMedia: 20, upload: 150, download: 50, total: 200 },
  );
  // 给了合计就照给的（口径在后端，前端不重算）
  const given = trafficOf({ upText: 1, upImage: 1, downText: 1, downMedia: 1, upload: 10, download: 20, total: 30 });
  assert.deepEqual([given.upload, given.download, given.total], [10, 20, 30]);
  // 脏值不传染：非数字/负数按 0，缺省（null / undefined）用分项兜底
  const dirty = trafficOf({ upText: "x", upImage: -5, downText: undefined, downMedia: NaN, upload: null, download: "7", total: -1 });
  assert.deepEqual(dirty, { upText: 0, upImage: 0, downText: 0, downMedia: 0, upload: 0, download: 7, total: 7 });
});

test("summaryTraffic：旧数据没有 summary.traffic 时返回 null（界面写「—」），有字段才给数", () => {
  assert.equal(summaryTraffic(undefined), null);
  assert.equal(summaryTraffic({}), null);
  assert.equal(summaryTraffic({ traffic: null }), null);
  assert.equal(summaryTraffic({ traffic: "bad" }), null);
  assert.deepEqual(
    summaryTraffic({ traffic: { upText: 1024, upImage: 0, downText: 2048, downMedia: 0 } }),
    { upText: 1024, upImage: 0, downText: 2048, downMedia: 0, upload: 1024, download: 2048, total: 3072 },
  );
  // 有对象但全空 → 0，不是 null
  assert.equal(summaryTraffic({ traffic: {} }).total, 0);
});

test("trafficSeries：缺 traffic 的旧行给 0，脏行丢掉，日期集合不变", () => {
  const daily = [
    { date: "2026-12-17", totalTokens: 10 },
    { date: "2026-12-18", totalTokens: 20, traffic: { upText: 2048, upImage: 0, downText: 1024, downMedia: 0 } },
    null,
    { date: "2026-12-19", totalTokens: 5, traffic: { upText: 0, upImage: 0, downText: 0, downMedia: 0 } },
  ];
  const series = trafficSeries(daily);
  assert.deepEqual(series.map((d) => d.date), ["2026-12-17", "2026-12-18", "2026-12-19"]);
  assert.deepEqual(
    series.map((d) => [d.upText, d.upImage, d.downText, d.downMedia, d.upload, d.download, d.total]),
    [
      [0, 0, 0, 0, 0, 0, 0],
      [2048, 0, 1024, 0, 2048, 1024, 3072],
      [0, 0, 0, 0, 0, 0, 0],
    ],
  );
  assert.deepEqual(trafficSeries(undefined), []);
  assert.deepEqual(trafficSeries("bad"), []);
});

test("trafficSeries：乱序输入按日期升序；同日期保持原相对顺序（排序稳定）", () => {
  const series = trafficSeries([
    { date: "2026-12-19", traffic: { upText: 3 } },
    { date: "2026-12-17", traffic: { upText: 1 } },
    { date: "2026-12-19", traffic: { upText: 4 } },
    { date: "2026-12-18", traffic: { upText: 2 } },
  ]);
  assert.deepEqual(series.map((d) => d.date), ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-19"]);
  assert.deepEqual(series.map((d) => d.upText), [1, 2, 3, 4], "同日两行的先后不该被排序打乱");
});

test("trafficSegments：自下而上固定四段（文本上传 / 图片上传 / 文本下载 / 生成媒体下载）", () => {
  assert.deepEqual(TRAFFIC_SEGMENTS.map((s) => s.label), ["文本上传", "图片上传", "文本下载", "生成媒体下载"]);
  const segs = trafficSegments({ upText: 1, upImage: 2, downText: 3, downMedia: 4, total: 10 });
  assert.deepEqual(segs.map((s) => [s.key, s.value]), [["upText", 1], ["upImage", 2], ["downText", 3], ["downMedia", 4]]);
  // 颜色变量名各不相同（图例与柱子都按它取色）
  assert.equal(new Set(segs.map((s) => s.color)).size, 4);
  assert.deepEqual(trafficSegments(undefined).map((s) => s.value), [0, 0, 0, 0]);
});

test("trafficLine：轮次 / 调用行共用一句「上传 X · 下载 Y」，缺字段按 0", () => {
  assert.equal(trafficLine({ upText: 1024, downText: 2048 }), "上传 1 KB · 下载 2 KB");
  assert.equal(trafficLine({ upload: 1536, download: 1024 }), "上传 1.5 KB · 下载 1 KB");
  assert.equal(trafficLine(undefined), "上传 0 B · 下载 0 B");
  // 失败调用给的全 0 对象
  assert.equal(trafficLine({ upText: 0, upImage: 0, downText: 0, upload: 0, download: 0 }), "上传 0 B · 下载 0 B");
});

test("trafficTip：悬停浮层列出日期与七项数值，换行分隔", () => {
  const lines = trafficTip({ date: "2026-12-18", upText: 1024, upImage: 512, downText: 2048, downMedia: 1024 ** 2 }).split("\n");
  assert.deepEqual(lines, [
    "2026-12-18",
    "文本上传 1 KB",
    "图片上传 512 B",
    "文本下载 2 KB",
    "生成媒体下载 1 MB",
    "上传合计 1.5 KB",
    "下载合计 1 MB",
    "总合计 1 MB",
  ]);
  // 没有日期时不写空行
  assert.ok(!trafficTip({ upText: 1 }).startsWith("\n"));
});

test("dateTicks：首日必标、数量有上限、不重复、不超过末日", () => {
  assert.deepEqual(dateTicks(0), []);
  assert.deepEqual(dateTicks(1), [0]);
  assert.deepEqual(dateTicks(3), [0, 1, 2]);
  for (const n of [7, 30, 31, 90, 365, 1000]) {
    const ticks = dateTicks(n, 8);
    assert.equal(ticks[0], 0, `${n} 天：首日要标`);
    assert.ok(ticks.length <= 9, `${n} 天：刻度过密（${ticks.length}）`);
    assert.equal(new Set(ticks).size, ticks.length, `${n} 天：刻度不能重复`);
    for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1], `${n} 天：刻度要递增`);
    assert.ok(ticks[ticks.length - 1] < n, `${n} 天：刻度下标不能越界`);
  }
  // 天数少的时候整段都在，末日是刻度；末日离上一个刻度太近时不补（免得两个标签叠字）
  assert.equal(dateTicks(7, 8).at(-1), 6);
  assert.equal(dateTicks(30, 8).at(-1), 28);
});

test("trafficAxisMax：单调覆盖峰值，取 2 的幂 × 1024 的整数次幂", () => {
  assert.equal(trafficAxisMax(0), 1);
  assert.equal(trafficAxisMax(-5), 1);
  assert.equal(trafficAxisMax(1), 1);
  assert.equal(trafficAxisMax(3), 4);
  assert.equal(trafficAxisMax(1024), 1024);
  assert.equal(trafficAxisMax(1024 * 3), 1024 * 4);
  assert.equal(trafficAxisMax(1025), 1024 * 2);
  assert.equal(trafficAxisMax(Math.round(13.4 * 1024 ** 2)), 16 * 1024 ** 2);
  // 抽几档通用性质：上限 ≥ 峰值，四等分后每格仍是整字节
  for (const peak of [7, 900, 5000, 123456, 1024 ** 2 * 5, 1024 ** 3 * 2.2]) {
    const max = trafficAxisMax(peak);
    assert.ok(max >= peak, `上限 ${max} 没盖住峰值 ${peak}`);
    assert.equal(max % 4, 0);
  }
});

test("视图注册表里有 traffic，且排在数据大屏之后（切页签的方向与轨道下标都按它算）", () => {
  assert.ok(VALID_VIEWS.includes("traffic"));
  assert.equal(VALID_VIEWS.indexOf("traffic"), VALID_VIEWS.indexOf("overview") + 1);
});

// ── 轻量假 DOM 上的渲染冒烟 ───────────────────────────────────────────────
// 仓里没有 DOM 测试库（零依赖），这里只搭到「能跑一遍节点构造」的程度：
// 确认 renderTraffic / renderTurnPanel 拿到真实形状的数据时不抱错、关键内容存在。
// 它不验证样式与布局。
class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.dataset = {};
    this.className = "";
    this.nodeType = 1;
    this.textContent = "";
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  appendChild(n) { if (n && typeof n === "object") this.children.push(n); return n; }
  replaceChildren(...nodes) { this.children = nodes.filter((n) => n != null); }
  addEventListener(type, fn) { (this._listeners || (this._listeners = {}))[type] = fn; }
  removeEventListener(type) { if (this._listeners) delete this._listeners[type]; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 680, height: 220 }; }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  contains() { return false; }
  closest() { return null; }
  set innerHTML(v) { if (v === "") this.children = []; }
  get innerHTML() { return ""; }
  get isConnected() { return false; }
}
class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.children = []; }
}
globalThis.Node = FakeNode;
globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (_ns, tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
};
const { WorkspaceApp } = await import("../ui/workspace.mjs");

const walk = (node, out = []) => { for (const c of node.children || []) { out.push(c); walk(c, out); } return out; };
const classOf = (n) => String(n.className || n.attrs?.class || "");
const byClass = (root, cls) => walk(root).filter((n) => n.nodeType === 1 && classOf(n).split(/\s+/).includes(cls));
const plainText = (node) => node.nodeType === 3 ? node.textContent : (node.children || []).map(plainText).join("");
const renderTrafficInto = (dashboard) => {
  const root = new FakeNode("section");
  const scope = { dashboard, container: { querySelector: (sel) => (sel === "#traffic-module" ? root : null) } };
  WorkspaceApp.prototype.renderTraffic.call(scope, {});
  return root;
};

test("renderTraffic：有流量数据时画出三张卡与每日堆叠柱，悬停浮层跟着指针显示当天拆分", () => {
  const root = renderTrafficInto({
    summary: { traffic: { upText: 1024, upImage: 512, downText: 2048, downMedia: 1048576 } },
    daily: [
      { date: "2026-12-17", traffic: { upText: 1024, upImage: 0, downText: 2048, downMedia: 0 } },
      { date: "2026-12-18" },
      { date: "2026-12-19", traffic: { upText: 512, upImage: 512, downText: 0, downMedia: 1048576 } },
    ],
  });
  assert.equal(byClass(root, "tt-traffic-card").length, 3);
  const cards = byClass(root, "tt-traffic-card").map(plainText);
  assert.ok(cards[0].includes("总上传") && cards[0].includes("1.5 KB") && cards[0].includes("文本 1 KB · 图片 512 B"));
  assert.ok(cards[1].includes("总下载") && cards[1].includes("1 MB") && cards[1].includes("文本 2 KB · 生成媒体 1 MB"));
  assert.ok(cards[2].includes("流量合计") && cards[2].includes("1 MB"));
  assert.equal(byClass(root, "tt-traffic-chart").length, 1);
  const cols = byClass(root, "tt-traffic-col");
  assert.equal(cols.length, 3);
  assert.equal(byClass(root, "tt-traffic-leg").length, 4, "图例四项");
  // 柱子不再挂原生 title；浮层改成跟着指针走（与色带图同一个 .tt-flow-hud）。
  assert.equal(cols[0].attrs.title, undefined);
  const chart = byClass(root, "tt-traffic-chart")[0];
  const hud = byClass(root, "tt-flow-hud")[0];
  assert.ok(hud, "图表内有悬停浮层节点");
  const move = chart._listeners && chart._listeners.mousemove;
  assert.equal(typeof move, "function");
  const slot = (680 - 50 - 8) / 3;
  move({ clientX: 50 + slot * 0.5, clientY: 100 });
  assert.ok(hud.className.includes("on"), "有数据的天悬停时浮层显示");
  const tipText = plainText(hud);
  assert.ok(tipText.includes("2026-12-17") && tipText.includes("文本上传") && tipText.includes("1 KB") && tipText.includes("总合计"), `浮层内容缺失：${tipText}`);
  assert.ok(hud.style.left && hud.style.top, "浮层位置跟着指针算");
  move({ clientX: 50 + slot * 1.5, clientY: 100 });
  assert.ok(!hud.className.includes("on"), "没有数据的天不弹");
  move({ clientX: 50 + slot * 2.5, clientY: 100 });
  assert.ok(hud.className.includes("on"));
  assert.ok(plainText(hud).includes("生成媒体下载") && plainText(hud).includes("1 MB"));
  const leave = chart._listeners && chart._listeners.mouseleave;
  leave();
  assert.ok(!hud.className.includes("on"), "移出图表收起浮层");
});

test("renderTraffic：total 为 0 时给占位文案，图表区不画空轴", () => {
  const root = renderTrafficInto({
    summary: { traffic: { upText: 0, upImage: 0, downText: 0, downMedia: 0 } },
    daily: [{ date: "2026-12-19", traffic: { upText: 0, upImage: 0, downText: 0, downMedia: 0 } }],
  });
  assert.ok(plainText(root).includes("该时间范围内没有流量记录"));
  assert.equal(byClass(root, "tt-traffic-chart").length, 0);
  assert.equal(byClass(root, "tt-traffic-card").length, 3, "数字卡还在，显示 0 B");
});

test("renderTraffic：旧数据没有 traffic 字段不抛错，走空状态", () => {
  const root = renderTrafficInto({ summary: {}, daily: [{ date: "2026-12-19", totalTokens: 10 }] });
  assert.ok(plainText(root).includes("该时间范围内没有流量记录"));
  assert.equal(byClass(root, "tt-traffic-chart").length, 0);
});

test("renderTraffic：dashboard 还没到时写加载占位", () => {
  const root = renderTrafficInto(null);
  assert.ok(plainText(root).includes("正在读取用量统计…"));
});

test("buildTurnPanel：轮次汇总带流量 fact，逐次调用表带流量列（失败调用也显示其流量）", () => {
  const turn = {
    seq: 3, time: "2026-12-19T10:00:00Z", model: "m", provider: "p", calls: 2,
    input: 100, cacheRead: 10, cacheWrite: 0, output: 20, reasoning: 0, totalTokens: 120,
    traffic: { upText: 2048, upImage: 512, downText: 1264, downMedia: 0 },
    callList: [
      { time: "2026-12-19T10:00:00Z", model: "m", input: 100, output: 20, totalTokens: 120, traffic: { upText: 1024, upImage: 512, downText: 1024, upload: 1536, download: 1024 } },
      { time: "2026-12-19T10:00:05Z", model: "m", failed: true, input: 0, output: 0, totalTokens: 0, traffic: { upText: 1024, upImage: 0, downText: 240, upload: 1024, download: 240 } },
    ],
  };
  const panel = WorkspaceApp.prototype.renderTurnPanel.call(WorkspaceApp.prototype, { status: "ready", key: "k", sessionKey: "s", seq: 3, data: turn });
  const facts = byClass(panel, "tt-turn-fact").map(plainText);
  assert.ok(facts.some((t) => t.startsWith("流量") && t.includes("上传 2.5 KB · 下载 1.23 KB")), `轮次流量 fact 缺失：${facts.join(" | ")}`);
  const cells = byClass(panel, "tt-turn-traffic").map(plainText);
  assert.deepEqual(cells, ["上传 1.5 KB · 下载 1 KB", "上传 1 KB · 下载 240 B"]);
});

test("buildTurnPanel：旧轮次没有 traffic 字段时流量列按 0 兜底，不抛错", () => {
  const turn = {
    seq: 1, time: "2026-12-19T10:00:00Z", model: "m", input: 10, output: 5, totalTokens: 15,
    callList: [{ time: "2026-12-19T10:00:00Z", model: "m", input: 10, output: 5, totalTokens: 15 }],
  };
  const panel = WorkspaceApp.prototype.renderTurnPanel.call(WorkspaceApp.prototype, { status: "ready", key: "k", sessionKey: "s", seq: 1, data: turn });
  assert.deepEqual(byClass(panel, "tt-turn-traffic").map(plainText), ["上传 0 B · 下载 0 B"]);
  const facts = byClass(panel, "tt-turn-fact").map(plainText);
  assert.ok(facts.some((t) => t === "流量上传 0 B · 下载 0 B"));
});
