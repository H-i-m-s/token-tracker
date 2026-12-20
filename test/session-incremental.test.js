import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  scanSessionStream, scanSessionIncremental, createSessionScanCache,
} from "../runtime/engine/services/session-scan.js";
import { loadSqliteDriver } from "../runtime/engine/services/cache-store.js";

const SKIP = { skip: !loadSqliteDriver() };
const TMP = (p = "tt-inc-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
const BASE = Date.parse("2026-12-01T10:00:00.000Z");
const T = (ms) => new Date(BASE + ms).toISOString();
const J = (o) => JSON.stringify(o);

function newClaimer() {
  const owned = new Set();
  const claim = (id) => {
    if (owned.has(id)) return false;
    owned.add(id);
    return true;
  };
  return { claim, owned };
}

function mergeChanges(initial, changes) {
  const turns = new Map(initial.turns.map((t) => [t.seq, { ...t }]));
  for (const t of changes.turns) turns.set(t.seq, { ...t });
  const calls = [...initial.calls, ...changes.calls];
  return { turns: [...turns.values()].sort((a, b) => a.seq - b.seq), calls };
}

function scanFresh(filePath, fileName, key, claim) {
  return scanSessionStream({ filePath, fileName, key, agent: "hanako", type: "desktop", claim });
}

test("增量扫描：续扫只产出新增/变化行、半行/尾行/重复 claim/坏行/切换模型，与全量逐字段一致", SKIP, () => {
  const dir = TMP();
  const fileName = "2026-12-01T10-00-00-000Z_inc.jsonl";
  const filePath = path.join(dir, fileName);
  const media = path.join(dir, "gen.bin");
  fs.writeFileSync(media, Buffer.alloc(1234, 3));
  const base = [
    { type: "model_change", id: "mc1", parentId: null, timestamp: T(0), provider: "provA", model: "mPre" },
    { type: "message", id: "sys", parentId: null, timestamp: T(0), message: { role: "system", content: "", sections: { preamble: "你是助手" + "x".repeat(200) }, toolsAdded: [{ name: "read", description: "读" }] } },
    { type: "message", id: "u1", parentId: "sys", timestamp: T(1000), message: { role: "user", content: [{ type: "text", text: "第一问" }, { type: "text", text: "图", hanaImage: { encodedBytes: 300 } }] } },
    { type: "message", id: "a1", parentId: "u1", timestamp: T(2000), message: { role: "assistant", model: "mA", provider: "provA", content: [{ type: "text", text: "第一答" }], usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, reasoning: 2, totalTokens: 120, cost: { total: 0.01 } } } },
  ];
  fs.writeFileSync(filePath, base.map(J).join("\n") + "\n");
  const claimer = newClaimer();
  const full0 = scanFresh(filePath, fileName, "k", claimer.claim);
  assert.equal(full0.ok, true);
  const state = full0.state;
  const initialOffset = state.offset;
  assert.deepEqual(full0.turns.map((t) => t.seq), [1]);
  assert.deepEqual(full0.calls.map((c) => [c.entryId, c.callNo, c.model, c.provider]), [["a1", 1, "mA", "provA"]]);

  // 半行：不消费、不推进 offset、不 claim
  const a2 = { type: "message", id: "a2", parentId: "a1", timestamp: T(5000), message: { role: "assistant", model: "mB", provider: "provB", content: [{ type: "text", text: "工具调用" }], usage: { input: 200, output: 30, cacheRead: 50, cacheWrite: 0, reasoning: 4, totalTokens: 230 } } };
  const a2s = J(a2);
  fs.appendFileSync(filePath, a2s.slice(0, 17));
  let inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.unchanged, true);
  assert.equal(inc.turns.length + inc.calls.length, 0);
  assert.equal(state.offset, initialOffset);
  assert.equal(claimer.owned.has("a2"), false, "半行不能被 claim");

  // 补全 + 新 user / model_change / 延迟媒体回执 / 失败调用 / 重复 a1 / 坏行 / 空行
  const restored = a2s.slice(17);
  const more = [
    { type: "custom", customType: "hana-deferred-result", id: "d1", parentId: "a2", timestamp: T(6000), data: { status: "success", type: "image-generation", result: { sessionFiles: [{ filePath: media }] } } },
    { type: "message", id: "u2", parentId: "d1", timestamp: T(8000), message: { role: "user", content: [{ type: "text", text: "第二问" }] } },
    { type: "model_change", id: "mc2", parentId: "u2", timestamp: T(9000), provider: "provC", model: "mC" },
    { type: "message", id: "a3", parentId: "mc2", timestamp: T(10000), message: { role: "assistant", model: "mC", provider: "provC", content: [{ type: "text", text: "第二答" }], usage: { input: 300, output: 40, cacheRead: 200, cacheWrite: 10, reasoning: 5, totalTokens: 340 } } },
    { type: "message", id: "f1", parentId: "a3", timestamp: T(11000), message: { role: "assistant", model: "mC", provider: "provC", stopReason: "error", content: [{ type: "text", text: "失败" }], usage: { input: 11, output: 3, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 14 } } },
    { type: "message", id: "u2", parentId: "f1", timestamp: T(12000), message: { role: "user", content: [{ type: "text", text: "重复" }] } },
  ];
  fs.appendFileSync(filePath, restored + "\n" + more.map(J).join("\n") + "\n{坏行\n\n");
  inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.unchanged, false);
  assert.deepEqual(inc.calls.map((c) => [c.callNo, c.entryId, c.model, c.provider]), [
    [2, "a2", "mB", "provB"],
    [3, "a3", "mC", "provC"],
    [4, "f1", "mC", "provC"],
  ]);
  assert.deepEqual(inc.turns.map((t) => t.seq), [1, 2], "第 1 轮被追加改写，第 2 轮新建");
  const t1 = inc.turns.find((t) => t.seq === 1);
  assert.equal(t1.model, "mA", "轮模型仍是首个成功 assistant");
  assert.equal(t1.provider, "provA");
  assert.equal(t1.calls, 2, "a1 + a2");
  assert.equal(t1.total, 120 + 230);
  assert.equal(t1.downMedia, 1234, "当前轮延迟回执回填");
  const t2 = inc.turns.find((t) => t.seq === 2);
  assert.equal(t2.model, "mC");
  assert.equal(t2.provider, "provC");
  assert.equal(t2.calls, 1, "a3 成功；f1 失败不计 calls");
  assert.equal(t2.failedCalls, 1);
  assert.equal(state.skippedLines, 1, "只计坏行，空行不算");

  // 合并初始 + 增量，与从头全量逐字段一致
  const merged = mergeChanges({ turns: full0.turns, calls: full0.calls }, inc);
  const fresh = scanFresh(filePath, fileName, "k", newClaimer().claim);
  assert.equal(fresh.ok, true);
  assert.deepEqual(merged.turns, fresh.turns);
  assert.deepEqual(merged.calls, fresh.calls);
  assert.equal(fresh.file.skippedLines, 1);

  // 尾部无换行的完整 JSON 行：增量按全量口径消费；再补 \n 后追加下一行不重复
  const a4 = { type: "message", id: "a4", parentId: "f1", timestamp: T(13000), message: { role: "assistant", model: "mC", provider: "provC", content: [{ type: "text", text: "无换行尾行" }], usage: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 55 } } };
  const a4s = J(a4);
  fs.appendFileSync(filePath, a4s);
  const beforeTail = state.offset;
  inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.unchanged, false);
  assert.equal(inc.calls.length, 1);
  assert.equal(inc.calls[0].entryId, "a4");
  assert.equal(state.tailNoNewline, true);
  assert.equal(state.offset, beforeTail + Buffer.byteLength(a4s));
  // 补一个换行：不产生新行，但推进已消费边界
  const beforeNl = state.offset;
  fs.appendFileSync(filePath, "\n");
  inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.turns.length + inc.calls.length, 0);
  assert.equal(state.tailNoNewline, false);
  assert.equal(state.offset, beforeNl + 1);
  // 再追加正常带换行的调用
  const a5 = { type: "message", id: "a5", parentId: "a4", timestamp: T(14000), message: { role: "assistant", model: "mC", provider: "provC", content: [{ type: "text", text: "下一行" }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 } } };
  fs.appendFileSync(filePath, J(a5) + "\n");
  inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.calls.length, 1);
  assert.equal(inc.calls[0].entryId, "a5");
  assert.equal(inc.calls[0].callNo, 6, "尾部无换行行已占用 callNo=5，续行不能重号");

  // 半行无效尾：再等下一次补齐
  const a6 = { type: "message", id: "a6", parentId: "a5", timestamp: T(15000), message: { role: "assistant", model: "mC", provider: "provC", content: [{ type: "text", text: "分段" }], usage: { input: 7, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 8 } } };
  const a6s = J(a6);
  fs.appendFileSync(filePath, a6s.slice(0, 25));
  const offBefore = state.offset;
  inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.unchanged, true);
  assert.equal(state.offset, offBefore);
  fs.appendFileSync(filePath, a6s.slice(25) + "\n");
  inc = scanSessionIncremental({ state, filePath, fileName, key: "k", agent: "hanako", type: "desktop", claim: claimer.claim });
  assert.equal(inc.ok, true);
  assert.equal(inc.calls.length, 1);
  assert.equal(inc.calls[0].entryId, "a6");
  assert.equal(inc.calls[0].callNo, 7);
});

test("增量校验：touch 不动、截断/替换/指纹变化/无换行尾行被续写都退回 mismatch；LRU 上限", SKIP, () => {
  const dir = TMP();
  const fileName = "2026-12-02T10-00-00-000Z_val.jsonl";
  const filePath = path.join(dir, fileName);
  const entry = (id, ms, text) => J({ type: "message", id, parentId: null, timestamp: T(ms), message: { role: "user", content: [{ type: "text", text }] } });
  fs.writeFileSync(filePath, entry("u1", 0, "hello") + "\n");
  const c1 = newClaimer();
  const full = scanFresh(filePath, fileName, "kv", c1.claim);
  assert.equal(full.ok, true);
  const opts = { state: full.state, filePath, fileName, key: "kv", agent: "hanako", type: "desktop", claim: c1.claim };

  // touch：内容/大小/offset 没变 -> unchanged，offset 不变
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(filePath, t, t);
  let inc = scanSessionIncremental(opts);
  assert.equal(inc.ok, true);
  assert.equal(inc.unchanged, true);
  assert.equal(full.state.offset, fs.statSync(filePath).size);

  // 替换（即使内容相同但 inode/身份变了）
  fs.rmSync(filePath);
  fs.writeFileSync(filePath, entry("u1", 0, "hello") + "\n");
  inc = scanSessionIncremental(opts);
  assert.equal(inc.ok, false);
  assert.equal(inc.code, "INCREMENTAL_MISMATCH");

  // 重建状态后：截断
  const f2 = scanFresh(filePath, fileName, "kv2", c1.claim);
  const opts2 = { ...opts, state: f2.state, key: "kv2" };
  fs.writeFileSync(filePath, entry("u1", 0, "hell") + "\n");
  inc = scanSessionIncremental(opts2);
  assert.equal(inc.code, "INCREMENTAL_MISMATCH");
  assert.match(inc.message, /变小|截断/);

  // 重建状态后：原地改写同长度（前缀/尾部指纹变化）
  fs.writeFileSync(filePath, entry("u1", 0, "hello") + "\n");
  const f3 = scanFresh(filePath, fileName, "kv3", c1.claim);
  const opts3 = { ...opts, state: f3.state, key: "kv3" };
  fs.writeFileSync(filePath, entry("u1", 0, "hallo") + "\n");
  inc = scanSessionIncremental(opts3);
  assert.equal(inc.code, "INCREMENTAL_MISMATCH");
  assert.match(inc.message, /指纹/);

  // 无换行尾行已消费后，直接续写同一行（没有先补 \n）必须退回全量
  fs.writeFileSync(filePath, entry("u1", 0, "hello"));
  const f4 = scanFresh(filePath, fileName, "kv4", c1.claim);
  assert.equal(f4.state.tailNoNewline, true);
  const opts4 = { ...opts, state: f4.state, key: "kv4" };
  fs.appendFileSync(filePath, "x");
  inc = scanSessionIncremental(opts4);
  assert.equal(inc.code, "INCREMENTAL_MISMATCH");
  assert.match(inc.message, /无换行|续写/);

  // LRU 上限
  const cache = createSessionScanCache(2);
  cache.set("a", { n: 1 });
  cache.set("b", { n: 2 });
  cache.get("a");
  cache.set("c", { n: 3 });
  assert.equal(cache.size(), 2);
  assert.ok(cache.get("a"));
  assert.equal(cache.get("b"), null);
  assert.ok(cache.get("c"));
  cache.set("d", { n: 4 });
  assert.equal(cache.get("a"), null, "最久未用的 a 被淘汰");
  cache.set("c", { n: 33 });
  assert.equal(cache.get("c").n, 33, "更新命中项不增 size");
  assert.equal(cache.size(), 2);
  cache.clear();
  assert.equal(cache.size(), 0);
});

test("增量扫描：跨块拼接、旧流量变化触发 mismatch、新状态后可继续追加", SKIP, () => {
  const dir = TMP();
  const fileName = "2026-12-03T10-00-00-000Z_flow.jsonl";
  const filePath = path.join(dir, fileName);
  const u = { type: "message", id: "u1", parentId: null, timestamp: T(0), message: { role: "user", content: [{ type: "text", text: "你好世界".repeat(100) }] } };
  const a = { type: "message", id: "a1", parentId: "u1", timestamp: T(1000), message: { role: "assistant", model: "m", provider: "p", content: [{ type: "text", text: "回答".repeat(80) }], usage: { input: 10, output: 5, totalTokens: 15 } } };
  fs.writeFileSync(filePath, J(u) + "\n");
  const c = newClaimer();
  const full = scanFresh(filePath, fileName, "kf", c.claim);
  const opts = { state: full.state, filePath, fileName, key: "kf", agent: "hanako", type: "desktop", claim: c.claim, chunkSize: 7 };
  fs.appendFileSync(filePath, J(a) + "\n");
  let inc = scanSessionIncremental(opts);
  assert.equal(inc.ok, true);
  assert.equal(inc.calls.length, 1);
  assert.equal(inc.calls[0].entryId, "a1");

  // 追加一条新 system 行：会改变所有旧调用的上传字节 -> mismatch（交由全量）
  const sys2 = { type: "message", id: "sys2", parentId: "a1", timestamp: T(2000), message: { role: "system", sections: { x: "新的系统提示" } } };
  fs.appendFileSync(filePath, J(sys2) + "\n");
  inc = scanSessionIncremental(opts);
  assert.equal(inc.ok, false);
  assert.equal(inc.code, "INCREMENTAL_MISMATCH");

  // 新状态（含 system）后再追加无流量变化的 user：正常增量
  const full2 = scanFresh(filePath, fileName, "kf2", newClaimer().claim);
  const opts2 = { ...opts, state: full2.state, key: "kf2", claim: newClaimer().claim };
  const u2 = { type: "message", id: "u2", parentId: "sys2", timestamp: T(3000), message: { role: "user", content: "继续" } };
  fs.appendFileSync(filePath, J(u2) + "\n");
  inc = scanSessionIncremental(opts2);
  assert.equal(inc.ok, true);
  assert.equal(inc.turns.length, 1);
  assert.equal(inc.turns[0].seq, 2);
});
