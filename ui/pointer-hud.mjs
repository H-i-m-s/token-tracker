// 悬停读数浮层（.tt-flow-hud）的定位：水平贴着指针、垂直跟着指针走。
//
// 色带图（analytics.mjs）与流量柱图（workspace.mjs）共用这一份 —— 两处的浮层
// 用的是同一个 CSS 类和同一套避让规则，手写两份迟早会漂。
//
// 规则：
//   · 浮层放指针的哪一侧，看指针滑动的方向：向右滑放左边、向左滑放右边，
//     它就不会挡在正要看的那一侧；
//   · 左右放不下就翻到另一侧，最后再夹进容器里；
//   · 垂直以指针为基准，浮层顶边放在指针上方 1/3 个浮层高度处（指针落在
//     浮层「从下往上 2/3」的位置），上下夹进容器内，不溢出。
//
// 返回一个带记忆的定位函数：每次调用传 (hud, box, px, py)，px/py 是相对 box
// 左上角的像素坐标。box 需要 width / height。
export function createPointerHudPlacer({ gap = 14, edge = 4 } = {}) {
  let lastPx = null;
  let side = "right";
  return function placePointerHud(hud, box, px, py) {
    const hudW = hud.offsetWidth || 160;
    const hudHt = hud.offsetHeight || 60;
    if (lastPx != null && Math.abs(px - lastPx) > 2) side = px > lastPx ? "left" : "right";
    lastPx = px;
    let left = side === "right" ? px + gap : px - gap - hudW;
    if (left < 0) left = px + gap;                           // 左边放不下就让到右边
    if (left + hudW > box.width) left = px - gap - hudW;     // 右边放不下就让到左边
    const maxLeft = Math.max(0, box.width - hudW);
    hud.style.left = Math.max(0, Math.min(maxLeft, left)) + "px";
    const rectH = box.height || 0;
    const top = py - hudHt / 3;
    const maxTop = Math.max(edge, rectH - hudHt - edge);
    hud.style.top = Math.max(edge, Math.min(maxTop, top)) + "px";
  };
}
