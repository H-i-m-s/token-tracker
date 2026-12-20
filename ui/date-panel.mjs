// 日期面板里的回车处理。
//
// 面板上是两个日期格子加一个「应用日期」按钮：回车应当等价于点「应用日期」，
// 免得选完日期还要把鼠标挪过去点一下。
//
// 但面板里还有两类元素不能被这条规则抢走：
//   · 日期格子：回车是「打开/收起日历」，由格子自己处理；
//   · 「应用日期」按钮：回车是浏览器原生的按钮激活，交给它自己。
// 所以这里只处理「焦点在面板里的其他地方」的回车，其余一律放行。
export function datePanelKeydown(event, { applyButton, apply }) {
  if (!event || event.key !== "Enter") return false;
  const target = event.target;
  // 已经是「应用日期」按钮：让浏览器原生触发点击，别重复应用一次。
  if (target === applyButton) return false;
  // 焦点在日期格子上：格子自己管（开合日历），这里不插手。
  if (typeof target?.closest === "function" && target.closest(".tt-date-field")) return false;
  if (typeof event.preventDefault === "function") event.preventDefault();
  if (typeof apply === "function") apply();
  return true;
}
