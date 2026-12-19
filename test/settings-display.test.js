import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSettingsService } from "../runtime/engine/services/settings.js";

// 数字单位落在 app-settings.json 的 display.units 上，跟表格密度同一格。
// 这里只管一件事：读出来的形状稳不稳、写进去的坏值拦不拦、只改密度时会不会把单位抹掉。
function freshDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tt-settings-"));
}
const settingsPath = (dir) => path.join(dir, "app-settings.json");

test("没写过的时候：中文单位 + 紧凑密度", () => {
  const dir = freshDir();
  const service = createSettingsService({ dataDir: dir });
  const read = service.read();
  assert.deepEqual(read.display, { density: "compact", units: "zh", currency: "cny", stack: false, colorScheme: "auto" });
  assert.equal(read.scanInterval, 60);
  assert.equal(read.highUsageThreshold, 30000);
});

test("写入后读回来一致，换个实例读同一份盘也一致", () => {
  const dir = freshDir();
  const service = createSettingsService({ dataDir: dir });
  const saved = service.write({ display: { density: "comfortable", units: "en" } });
  assert.deepEqual(saved.display, { density: "comfortable", units: "en", currency: "cny", stack: false, colorScheme: "auto" });
  const fresh = createSettingsService({ dataDir: dir }).read();
  assert.equal(fresh.display.units, "en");
  assert.equal(fresh.display.density, "comfortable");
});

test("只发一项时另一项保持不动（菜单里只换单位，设置页两项一起发）", () => {
  const dir = freshDir();
  const service = createSettingsService({ dataDir: dir });
  service.write({ display: { density: "comfortable", units: "en" } });

  const byDensity = service.write({ display: { density: "compact" } });
  assert.equal(byDensity.display.units, "en");
  assert.equal(byDensity.display.density, "compact");

  const byUnits = service.write({ display: { units: "zh" } });
  assert.equal(byUnits.display.units, "zh");
  assert.equal(byUnits.display.density, "compact", "只换单位不能把密度带走");
});

// 用户实际踩到的那条：从没在设置页存过（盘上没有 display），在显示设置菜单里只发单位，
// 当时那段兜底沿用的是「盘上那份」= undefined，于是一律判成「无效的显示密度」。
test("从没存过 display 时，只发单位也存得下来（密度按默认兜）", () => {
  const service = createSettingsService({ dataDir: freshDir() });
  const saved = service.write({ display: { units: "en" } });
  assert.deepEqual(saved.display, { density: "compact", units: "en", currency: "cny", stack: false, colorScheme: "auto" });
  assert.equal(service.read().display.units, "en", "读回来也得是英文");
});

test("空补丁拿到的是默认值，与 read() 同一个答案", () => {
  const service = createSettingsService({ dataDir: freshDir() });
  assert.deepEqual(service.write({ display: {} }).display, { density: "compact", units: "zh", currency: "cny", stack: false, colorScheme: "auto" });
});

test("坏值拦下来，且不落盘", () => {
  const dir = freshDir();
  const service = createSettingsService({ dataDir: dir });
  service.write({ display: { density: "compact", units: "en" } });

  assert.throws(() => service.write({ display: { density: "compact", units: "pt" } }), /数字单位/);
  assert.throws(() => service.write({ display: { units: "宽宽松松" } }), /数字单位/);
  assert.throws(() => service.write({ display: { density: "宽宽松松" } }), /显示密度/);
  const after = service.read();
  assert.equal(after.display.units, "en", "被拒的写入不能改动盘上那份");
  assert.equal(after.display.density, "compact");

  // 区间那两项的既有约束也顺手盯一眼，别在改这一块时被带松。
  assert.throws(() => service.write({ scanInterval: 5 }), /超出范围/);
  assert.throws(() => service.write({ highUsageThreshold: -1 }), /超出范围/);
});

test("设置文件被手改坏了：读出来回默认，不倒灌回盘", () => {
  const dir = freshDir();
  fs.writeFileSync(settingsPath(dir), JSON.stringify({ display: { density: "weird", units: "pt" } }));
  const read = createSettingsService({ dataDir: dir }).read();
  assert.deepEqual(read.display, { density: "compact", units: "zh", currency: "cny", stack: false, colorScheme: "auto" });
  assert.equal(JSON.parse(fs.readFileSync(settingsPath(dir), "utf8")).display.units, "pt", "读的时候不改盘");
});

// 货币与数字单位是两个独立的开关，但不能互相把对方抹掉：
// 显示设置菜单只发一项，设置页三项一起发，服务端按份合并。
test("货币单位：默认人民币，写入后能读回，只换货币不带走另外两项", () => {
  const dir = freshDir();
  const service = createSettingsService({ dataDir: dir });
  assert.equal(service.read().display.currency, "cny", "没写过就是人民币");

  const saved = service.write({ display: { currency: "usd" } });
  assert.equal(saved.display.currency, "usd");
  assert.equal(saved.display.units, "zh", "只换货币不能把数字单位带走");
  assert.equal(saved.display.density, "compact");
  assert.equal(createSettingsService({ dataDir: dir }).read().display.currency, "usd", "落盘了");
});

test("货币单位：坏值拦下来，别的两项照样能写", () => {
  const service = createSettingsService({ dataDir: freshDir() });
  service.write({ display: { currency: "usd" } });
  assert.throws(() => service.write({ display: { currency: "jpy" } }), /货币单位/);
  assert.equal(service.read().display.currency, "usd", "被拒的写入不能改动盘上那份");

  const byUnits = service.write({ display: { units: "en" } });
  assert.equal(byUnits.display.currency, "usd", "换数字单位不会把货币打回默认");
});

// 堆叠开关（用量总览色带图）：默认关，写入后能读回，只改别的项不把它带走，不是布尔就拒。
test("堆叠：默认关，写入后能读回，只改别的项不把它带走", () => {
  const dir = freshDir();
  const service = createSettingsService({ dataDir: dir });
  assert.equal(service.read().display.stack, false, "没写过就是关");

  const saved = service.write({ display: { stack: true } });
  assert.equal(saved.display.stack, true);
  assert.equal(saved.display.units, "zh", "只换堆叠不能把数字单位带走");
  assert.equal(saved.display.currency, "cny");
  assert.equal(saved.display.density, "compact");
  assert.equal(createSettingsService({ dataDir: dir }).read().display.stack, true, "落盘了");

  const byUnits = service.write({ display: { units: "en" } });
  assert.equal(byUnits.display.stack, true, "换数字单位不会把堆叠打回关");
  const off = service.write({ display: { stack: false } });
  assert.equal(off.display.stack, false);
});

test("堆叠：不是布尔就拒，且不落盘", () => {
  const service = createSettingsService({ dataDir: freshDir() });
  service.write({ display: { stack: true } });
  assert.throws(() => service.write({ display: { stack: "true" } }), /堆叠设置/);
  assert.throws(() => service.write({ display: { stack: 1 } }), /堆叠设置/);
  assert.equal(service.read().display.stack, true, "被拒的写入不能改动盘上那份");
});
