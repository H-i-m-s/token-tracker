import test from "node:test";
import assert from "node:assert/strict";
import { stackBands, flatBands, bandPaths } from "../ui/analytics.mjs";
import { normalizeFlowStack, setFlowStack, getFlowStack, stackFromSnapshot } from "../ui/flow-stack.mjs";

// 「用量总览」色带图的堆叠边界：图例自左向右 = 堆叠自上而下，第 0 层在最上面。
// 第 k 层的上边界 = shown[k..末尾] 逐列相加，下边界 = shown[k+1..末尾] 逐列相加；
// 最后一层贴底（bottom 恒 0），第 k 层的下边界就是第 k+1 层的上边界（共享那条缝）。
// 不堆叠（独立成线）时每层 top = 自己、bottom 恒 0。

test("堆叠：第 0 层 top 是全层之和，bottom 是其余层之和", () => {
  const bands = stackBands([[1, 2, 3], [4, 5, 6], [7, 8, 9]], 3);
  assert.deepEqual(bands[0].top, [12, 15, 18]);
  assert.deepEqual(bands[0].bottom, [11, 13, 15]);
  assert.deepEqual(bands[1].top, [11, 13, 15]);
  assert.deepEqual(bands[1].bottom, [7, 8, 9]);
});

test("堆叠：最后一层 bottom 全 0，top 就是它自己；相邻两层共用一条边", () => {
  const bands = stackBands([[1, 2, 3], [4, 5, 6], [7, 8, 9]], 3);
  assert.deepEqual(bands[2].bottom, [0, 0, 0]);
  assert.deepEqual(bands[2].top, [7, 8, 9]);
  assert.deepEqual(bands[0].bottom, bands[1].top, "第 0 层的下边界 = 第 1 层的上边界");
  assert.deepEqual(bands[1].bottom, bands[2].top);
});

test("堆叠：只有一层时 top 是它自己、bottom 全 0", () => {
  const bands = stackBands([[3, 0, 5]], 3);
  assert.deepEqual(bands, [{ top: [3, 0, 5], bottom: [0, 0, 0] }]);
});

test("堆叠：缺项按 0（数组比列数短、格子里是空），不能变成 NaN", () => {
  const bands = stackBands([[1, 2, 3], [4], [undefined, 2], [null, 3]], 3);
  assert.deepEqual(bands[0].top, [5, 7, 3]);
  assert.deepEqual(bands[0].bottom, [4, 5, 0]);
  assert.deepEqual(bands[3].top, [0, 3, 0]);
  assert.deepEqual(bands[3].bottom, [0, 0, 0]);
  assert.deepEqual(stackBands([], 3), []);
  assert.deepEqual(bands.map((b) => b.top.length), [3, 3, 3, 3]);
});

test("独立成线：每层 top 是自己的 values、bottom 全 0", () => {
  const bands = flatBands([[1, 2, 3], [4, 5, 6]], 3);
  assert.deepEqual(bands, [
    { top: [1, 2, 3], bottom: [0, 0, 0] },
    { top: [4, 5, 6], bottom: [0, 0, 0] },
  ]);
});

test("独立成线：缺项按 0，列数补齐到 count", () => {
  const bands = flatBands([[1], [undefined, 4], [null]], 3);
  assert.deepEqual(bands[0].top, [1, 0, 0]);
  assert.deepEqual(bands[1].top, [0, 4, 0]);
  assert.deepEqual(bands[2].top, [0, 0, 0]);
  assert.deepEqual(flatBands([], 2), []);
});

// 命令骨架：堆叠与独立成线必须一致（M + 上边界 n-1 个 C + L + 下边界 n-1 个 C + Z），
// 同一条 path 的 d 才能在开关堆叠时逐点插值；描边只画上边界那一条。
test("几何：堆叠与独立成线的命令骨架一致，描边只有上边界", () => {
  const letters = (d) => d.replace(/[^MLCZ]/g, "");
  const values = [[1, 2, 3, 4], [4, 5, 6, 7]];
  const flat = bandPaths(flatBands(values, 4), 4, 100, 50, 10);
  const stacked = bandPaths(stackBands(values, 4), 4, 100, 50, 10);
  assert.deepEqual(flat.map((p) => letters(p.area)), stacked.map((p) => letters(p.area)));
  assert.equal(letters(stacked[0].area), "MCCCLCCCZ");
  assert.equal(letters(stacked[0].line), "MCCC", "描边只画上边界");
  assert.deepEqual(flat.map((p) => letters(p.line)), stacked.map((p) => letters(p.line)));
  assert.notEqual(flat[0].area, stacked[0].area, "骨架相同但形状不同");
});

test("几何：列数为 0 时两条 d 都是空串；列数为 1 的退化情形不报错", () => {
  assert.deepEqual(bandPaths(flatBands([[1]], 0), 0, 100, 50, 10), [{ area: "", line: "" }]);
  const one = bandPaths(flatBands([[1]], 1), 1, 100, 50, 10)[0];
  assert.match(one.line, /^M[\d.]/);
  assert.match(one.area, /Z$/);
});

// 堆叠开关的口径：只认真正的 true；快照没带这一项就是「没告诉我」，不是「关」。
test("堆叠设置：只认 true，坏值按关", () => {
  assert.equal(normalizeFlowStack(true), true);
  assert.equal(normalizeFlowStack(false), false);
  assert.equal(normalizeFlowStack("true"), false);
  assert.equal(normalizeFlowStack(1), false);
  assert.equal(normalizeFlowStack(undefined), false);
});

test("堆叠设置：当前值默认关，set 之后读回来", () => {
  setFlowStack(false);
  assert.equal(getFlowStack(), false);
  setFlowStack(true);
  assert.equal(getFlowStack(), true);
  setFlowStack("yes");
  assert.equal(getFlowStack(), false);
});

test("堆叠设置：快照没带这一项返回 null，带了布尔就照读", () => {
  assert.equal(stackFromSnapshot({ display: { stack: true } }), true);
  assert.equal(stackFromSnapshot({ display: { stack: false } }), false);
  assert.equal(stackFromSnapshot({ display: {} }), null, "没带就是「这次没告诉我」");
  assert.equal(stackFromSnapshot({ display: { stack: "yes" } }), null);
  assert.equal(stackFromSnapshot({}), null);
  assert.equal(stackFromSnapshot(null), null);
});
