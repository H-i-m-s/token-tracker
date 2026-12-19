// 「堆叠」开关的唯一口径：用量总览色带图是否按层堆叠（持久化在 App 设置的 display.stack）。
//
// 与 ui/units.mjs / ui/currency.mjs 同一个模式：规范化、当前生效值、从快照读新值都只在这一个文件里。
// 页面渲染任何图之前由 bootstrap 读设置定下来，之后由显示设置菜单拨动、由快照对齐别的页面改的值。

// 只认真正的 true：盘上/快照里是别的类型（字符串 "true"、1、缺省）一律当关。
export function normalizeFlowStack(value) {
  return value === true;
}

let current = false;

export function setFlowStack(value) {
  current = normalizeFlowStack(value);
  return current;
}

export function getFlowStack() {
  return current;
}

// 快照里带的堆叠口径（引擎把设置里的这一项搭在 /snapshot 上）。
// 没有这一项（或不是布尔）就返回 null：「这次没告诉我」不等于「告诉我关掉」——
// 前者不该覆盖当前值（mock、旧引擎都不会带这一项）。
export function stackFromSnapshot(snapshot) {
  const value = snapshot?.display?.stack;
  return typeof value === "boolean" ? value : null;
}
