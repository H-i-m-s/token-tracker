import test from "node:test";
import assert from "node:assert/strict";
import { beforeEach } from "node:test";

// 轻量假 DOM：只补齐 ui/custom-date.mjs 用到的那几个口子
// （createElement / classList / dataset / replaceChildren / body.appendChild / 事件）。
// 仓里没有 DOM 测试库，这里只求跑通交互分支，不验证样式与布局。

class FakeClassList {
  constructor(node) { this.node = node; this.set = new Set(); }
  add(...names) { for (const n of names) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    const has = this.set.has(name);
    const want = force === undefined ? !has : !!force;
    if (want) this.set.add(name); else this.set.delete(name);
    return want;
  }
  contains(name) { return this.set.has(name); }
}

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.style = {};
    this.dataset = {};
    this.textContent = "";
    this.className = "";
    this.classList = new FakeClassList(this);
    this.nodeType = 1;
    this.offsetHeight = 200;
    this.offsetWidth = 226;
    this.parent = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; }
  hasAttribute(k) { return k in this.attrs; }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  appendChild(n) { if (!n) return n; n.parent = this; this.children.push(n); return n; }
  removeChild(n) {
    const i = this.children.indexOf(n);
    if (i >= 0) this.children.splice(i, 1);
    n.parent = null;
    return n;
  }
  remove() { if (this.parent) this.parent.removeChild(this); }
  replaceChildren(...nodes) {
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  addEventListener(type, fn) { (this._listeners || (this._listeners = {}))[type] = fn; }
  removeEventListener(type) { if (this._listeners) delete this._listeners[type]; }
  dispatch(type, event = {}) {
    const fn = this._listeners && this._listeners[type];
    if (fn) fn({ stopPropagation() {}, preventDefault() {}, ...event });
  }
  getBoundingClientRect() { return { left: 10, top: 10, right: 140, bottom: 34, width: 130, height: 24 }; }
  focus() { this.focused = true; }
  contains(node) {
    if (node === this) return true;
    return this.children.some((c) => c.contains && c.contains(node));
  }
  querySelector(sel) {
    const match = (n) => {
      if (!n || n.nodeType !== 1) return false;
      if (sel.startsWith(".")) return String(n.className || "").split(/\s+/).includes(sel.slice(1));
      return n.tagName === sel.toUpperCase();
    };
    const walk = (n) => {
      for (const c of n.children) {
        if (match(c)) return c;
        const hit = walk(c);
        if (hit) return hit;
      }
      return null;
    };
    return walk(this);
  }
  querySelectorAll(sel) {
    const out = [];
    const match = (n) => sel.startsWith(".") ? String(n.className || "").split(/\s+/).includes(sel.slice(1)) : n.tagName === sel.toUpperCase();
    const walk = (n) => { for (const c of n.children) { if (match(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
}

const body = new FakeNode("body");
const doc = {
  body,
  documentElement: { clientHeight: 800, clientWidth: 1200 },
  createElement: (tag) => new FakeNode(tag),
  addEventListener() {},
  removeEventListener() {},
};
const win = {
  innerHeight: 800,
  innerWidth: 1200,
  addEventListener() {},
  removeEventListener() {},
  setTimeout: (fn) => { fn(); return 1; },
  clearTimeout() {},
};

globalThis.document = doc;
globalThis.window = win;

const { createDateRangePicker } = await import("../ui/custom-date.mjs");

// 每个用例前把 body 里的残留弹层清掉：弹层挂在 body 上，不清会串到下一个用例。
beforeEach(() => { body.children.length = 0; });

const daysOf = (picker) => {
  // body 里可能堆着前几个用例留下的弹层，取最后一个（就是当前这个）。
  const popups = doc.body.children.filter((c) => c.className === "tt-date-popup");
  const popup = popups[popups.length - 1];
  return popup.querySelectorAll(".tt-date-day").filter((b) => b.dataset.date);
};
const clickDay = (picker, iso) => {
  const btn = daysOf(picker).find((b) => b.dataset.date === iso);
  assert.ok(btn, `日历里没有 ${iso}`);
  btn.dispatch("click", { target: btn });
  return btn;
};
const openPopup = () => {
  const popups = doc.body.children.filter((c) => c.className === "tt-date-popup");
  return popups[popups.length - 1];
};

test("起止日期共用一个日历：选完开始不收日历，另一端自动接上", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  picker.open("from");
  assert.ok(openPopup(), "日历已弹出");
  clickDay(picker, "2026-12-10");
  assert.ok(openPopup(), "点完日期日历仍在");
  // 结束还空着时，当前端自动切到结束：再点一下就能补完区间。
  clickDay(picker, "2026-12-20");
  assert.deepEqual(picker.getRange(), { from: "2026-12-10", to: "2026-12-20" });
  assert.ok(openPopup(), "整段选完日历仍然开着");
});

test("只点一次也能得到一个完整区间（结束自动补成同一天）", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  picker.open("from");
  clickDay(picker, "2026-12-11");
  assert.deepEqual(picker.getRange(), { from: "2026-12-11", to: "2026-12-11" });
});

test("已有区间时改开始：结束更早则两头顶齐，不会出现倒挂区间", () => {
  const picker = createDateRangePicker({ from: "2026-12-01", to: "2026-12-05", document: doc });
  picker.open("from");
  clickDay(picker, "2026-12-03");
  assert.deepEqual(picker.getRange(), { from: "2026-12-03", to: "2026-12-05" });
  clickDay(picker, "2026-12-20");
  assert.deepEqual(picker.getRange(), { from: "2026-12-03", to: "2026-12-20" });
});

test("改结束早于开始时，把开始一起前移", () => {
  const picker = createDateRangePicker({ from: "2026-12-10", to: "2026-12-15", document: doc });
  picker.open("to");
  clickDay(picker, "2026-12-05");
  assert.deepEqual(picker.getRange(), { from: "2026-12-05", to: "2026-12-05" });
});

test("两个格子分别表示改哪一端：点结束格子时日历标出区间另一端", () => {
  const picker = createDateRangePicker({ from: "2026-12-10", to: "2026-12-20", document: doc });
  picker.open("to");
  const marked = daysOf(picker).filter((b) => b.classList.contains("selected-alt"));
  assert.equal(marked.length, 1, "区间另一端被标出来");
  assert.equal(marked[0].dataset.date, "2026-12-10");
  const sel = daysOf(picker).filter((b) => b.classList.contains("selected"));
  assert.equal(sel.length, 1);
  assert.equal(sel[0].dataset.date, "2026-12-20", "当前端被标为已选");
});

test("格子上的文字随选择更新，空的那端显示提示文字", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  picker.open("from");
  clickDay(picker, "2026-12-07");
  const label = (chip) => chip.querySelector(".tt-date-field-label").textContent;
  assert.equal(label(picker.chipFrom), "2026-12-07");
  assert.equal(label(picker.chipTo), "2026-12-07");
  assert.ok(picker.chipFrom.classList.contains("empty") === false);
});

test("弹层钉在开它的那一格：选完日期不跳到另一格下方", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  // 两格给不同的位置，否则「跳没跳」看不出来。
  picker.chipFrom.getBoundingClientRect = () => ({ left: 10, top: 10, right: 140, bottom: 34, width: 130, height: 24 });
  picker.chipTo.getBoundingClientRect = () => ({ left: 300, top: 40, right: 430, bottom: 64, width: 130, height: 24 });
  picker.open("from");
  const popup = openPopup();
  assert.equal(popup.style.left, "10px", "从开始格打开时弹层在开始格下方");
  const topBefore = popup.style.top;
  clickDay(picker, "2026-12-12");
  assert.equal(popup.style.left, "10px", "选完日期弹层没跳到结束格下方");
  assert.equal(popup.style.top, topBefore, "垂直位置也没动");
  clickDay(picker, "2026-12-20");
  assert.equal(popup.style.left, "10px", "整个区间选完弹层仍在原处");
});

test("高亮标在打开的那一格，不跟着当前端跑", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  picker.open("from");
  assert.ok(picker.chipFrom.classList.contains("open"), "开始格亮着");
  assert.ok(!picker.chipTo.classList.contains("open"), "结束格不亮");
  clickDay(picker, "2026-12-12");
  assert.ok(picker.chipFrom.classList.contains("open"), "选完开始仍是开始格亮着");
});

test("日历里按回车：选中这一天并立即应用", () => {
  let applied = null;
  const picker = createDateRangePicker({ from: "", to: "", document: doc, onApply: (r) => { applied = r; } });
  picker.open("from");
  const btn = daysOf(picker).find((b) => b.dataset.date === "2026-12-09");
  btn.dispatch("keydown", { key: "Enter", target: btn });
  assert.ok(applied, "回车触发了应用");
  assert.equal(applied.from, "2026-12-09");
  assert.equal(applied.to, "2026-12-09");
});

test("双击某一天：区间缩成单日并立即应用", () => {
  let applied = null;
  const picker = createDateRangePicker({
    from: "2026-12-01",
    to: "2026-12-20",
    document: doc,
    onSingle: (r) => { applied = r; },
  });
  picker.open("from");
  const btn = daysOf(picker).find((b) => b.dataset.date === "2026-12-09");
  btn.dispatch("dblclick", { target: btn });
  assert.deepEqual(picker.getRange(), { from: "2026-12-09", to: "2026-12-09" });
  assert.deepEqual(applied, { from: "2026-12-09", to: "2026-12-09" }, "双击即应用");
});

test("双击用的按钮节点不被重建：同一天按钮是同一个对象", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  picker.open("from");
  const before = daysOf(picker).find((b) => b.dataset.date === "2026-12-09");
  clickDay(picker, "2026-12-09");
  const after = daysOf(picker).find((b) => b.dataset.date === "2026-12-09");
  assert.equal(before, after, "选中后按钮没被换掉，双击才凑得齐");
});

test("日历开着时点另一格：先收起面板，重新点那一格才从那一端开始", () => {
  const picker = createDateRangePicker({ from: "", to: "", document: doc });
  picker.open("from");
  picker.chipTo.dispatch("click", { target: picker.chipTo });
  assert.equal(openPopup(), undefined, "点另一格时日历先收起来");
  picker.open("to");
  assert.ok(picker.chipTo.classList.contains("open"), "重新点结束格，它才亮起来");
  clickDay(picker, "2026-12-18");
  assert.deepEqual(picker.getRange(), { from: "2026-12-18", to: "2026-12-18" });
});
