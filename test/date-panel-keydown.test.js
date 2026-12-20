import test from "node:test";
import assert from "node:assert/strict";
import { datePanelKeydown } from "../ui/date-panel.mjs";

// 日期面板的回车规则：回车 = 点「应用日期」。
// 但面板里的日期格子与「应用日期」按钮各有各的回车语义，那两处不能被这条规则抢走。

const evt = (key, target) => {
  const e = {
    key,
    target,
    prevented: false,
    preventDefault() { this.prevented = true; },
  };
  return e;
};

test("焦点在面板里按回车：直接应用，并拦下默认行为", () => {
  let applied = 0;
  const applyButton = { tagName: "BUTTON" };
  const e = evt("Enter", { tagName: "SPAN" });
  const handled = datePanelKeydown(e, { applyButton, apply: () => { applied += 1; } });
  assert.equal(handled, true);
  assert.equal(applied, 1);
  assert.equal(e.prevented, true, "默认行为被拦下，避免又触发一次提交");
});

test("焦点在「应用日期」按钮上：不重复应用，交给浏览器原生激活", () => {
  let applied = 0;
  const applyButton = { tagName: "BUTTON" };
  const e = evt("Enter", applyButton);
  const handled = datePanelKeydown(e, { applyButton, apply: () => { applied += 1; } });
  assert.equal(handled, false);
  assert.equal(applied, 0);
  assert.equal(e.prevented, false);
});

test("焦点在日期格子上：不插手（格子自己管开合日历）", () => {
  let applied = 0;
  const applyButton = { tagName: "BUTTON" };
  const chip = { tagName: "DIV", className: "tt-date-field", closest: (sel) => (sel === ".tt-date-field" ? chip : null) };
  const e = evt("Enter", chip);
  const handled = datePanelKeydown(e, { applyButton, apply: () => { applied += 1; } });
  assert.equal(handled, false);
  assert.equal(applied, 0);
});

test("不是回车键：一律不管", () => {
  let applied = 0;
  const applyButton = { tagName: "BUTTON" };
  for (const key of ["Escape", "Tab", "a", " "]) {
    const e = evt(key, { tagName: "SPAN" });
    assert.equal(datePanelKeydown(e, { applyButton, apply: () => { applied += 1; } }), false);
  }
  assert.equal(applied, 0);
});
