// 首次全量扫描写 calls / turns / entry_claims；增量扫描只动改过的文件。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 引擎顶层按 HANA_HOME 解析 agents 路径，必须先设好再 import。
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-store-scan-home-"));
process.env.HANA_HOME = home;

const sessDir = path.join(home, "agents", "hanako", "sessions");
fs.mkdirSync(sessDir, { recursive: true });

const line = (id, ts, message) => JSON.stringify({ type: "message", id, timestamp: ts, message });
const usage = (input, output) => ({ input, output, totalTokens: input + output });
const FILE_A = "2026-10-24T10-00-00-000Z_a.jsonl";
const FILE_B = "2026-10-24T11-00-00-000Z_b.jsonl";
const KEY_A = `hanako::desktop::::${FILE_A}`;
const KEY_B = `hanako::desktop::::${FILE_B}`;

function content(prefix, input) {
  return [
    line(`${prefix}-u1`, "2026-10-24T10:00:00.000Z", { role: "user", content: "问" }),
    line(`${prefix}-a1`, "2026-10-24T10:00:05.000Z", { role: "assistant", model: "m", provider: "p", usage: usage(input, 10) }),
  ].join("\n") + "\n";
}

const fileA = path.join(sessDir, FILE_A);
const fileB = path.join(sessDir, FILE_B);
fs.writeFileSync(fileA, content("a", 100));
fs.writeFileSync(fileB, content("b", 200));
// 固定 mtime，避免写入太快落在同一毫秒
const tA = new Date(Date.now() + 10_000);
fs.utimesSync(fileA, tA, tA);
const tB = new Date(Date.now() + 20_000);
fs.utimesSync(fileB, tB, tB);

const { default: Engine } = await import("../runtime/engine/index.js");
const { loadSqliteDriver } = await import("../runtime/engine/services/cache-store.js");
const { hashSessionKey } = await import("../runtime/engine/services/usage-schema.js");
const hasSqlite = !!loadSqliteDriver();
const log = { info() {}, warn() {}, error() {} };

test("首次全量写 calls/turns/entry_claims；增量只动改过的文件", { skip: !hasSqlite }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-store-scan-data-"));
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir, config: { get: () => undefined }, log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  try {
    await engine.onload();
    const shared = engine.ctx._tokenCache;
    await shared.scanPromise;

    const db = shared.usageStore.open();
    const count = (sql, ...params) => Number(db.prepare(sql).get(...params).n) || 0;

    // 首次全量：两个会话的登记、轮次、调用与去重认领都在
    assert.equal(count("SELECT COUNT(*) AS n FROM session_files"), 2);
    assert.equal(count("SELECT COUNT(*) AS n FROM turns"), 2);
    assert.equal(count("SELECT COUNT(*) AS n FROM calls"), 2);
    assert.equal(count("SELECT COUNT(*) AS n FROM entry_claims"), 4, "两个会话各两条 message entry 的认领");
    assert.equal(Number(db.prepare("SELECT SUM(total) AS s FROM usage_facts").get().s), 320, "首次扫描后汇总已回填");
    assert.equal(count("SELECT COUNT(*) AS n FROM summary_pending"), 0, "扫描收尾已清 pending");
    assert.ok(count("SELECT COUNT(*) AS n FROM traffic_daily") >= 1, "流量汇总也已回填");
    const claimsA = db.prepare("SELECT entry_id FROM entry_claims WHERE owner = ? ORDER BY entry_id").all(hashSessionKey(KEY_A)).map((r) => r.entry_id);
    assert.deepEqual(claimsA, ["a-a1", "a-u1"], "认领按会话归属（owner = session_key 指纹）");
    assert.equal(count("SELECT COUNT(DISTINCT owner) AS n FROM entry_claims"), 2, "两个会话两个 owner");
    assert.equal(Number(db.prepare("SELECT total FROM turns WHERE session_key = ? AND seq = 1").get(KEY_A).total), 110);
    assert.equal(Number(db.prepare("SELECT total FROM turns WHERE session_key = ? AND seq = 1").get(KEY_B).total), 210);
    const callA = db.prepare("SELECT * FROM calls WHERE session_key = ?").get(KEY_A);
    assert.equal(callA.model, "m");
    assert.equal(callA.provider, "p");
    assert.equal(callA.failed, 0);
    assert.equal(callA.has_usage, 1);
    assert.equal(callA.duration_ms, 5000);
    assert.equal(callA.total, 110);

    const rowB0 = shared.usageStore.getSessionFile(KEY_B);

    // 只改 A（内容 + mtime 往前推），B 不动
    fs.writeFileSync(fileA, content("a2", 500));
    const tA2 = new Date(Date.now() + 40_000);
    fs.utimesSync(fileA, tA2, tA2);
    await shared.scan(false);

    const rowA1 = shared.usageStore.getSessionFile(KEY_A);
    const rowB1 = shared.usageStore.getSessionFile(KEY_B);
    assert.equal(rowA1.mtime, tA2.getTime(), "A 的登记跟着更新");
    assert.equal(Number(db.prepare("SELECT total FROM turns WHERE session_key = ? AND seq = 1").get(KEY_A).total), 510, "A 的轮次按新内容重建");
    assert.equal(rowB1.mtime, rowB0.mtime, "B 没改，登记不动");
    assert.equal(rowB1.updatedAt, rowB0.updatedAt, "B 没改，连更新时间都不会被重写");
    assert.equal(Number(db.prepare("SELECT total FROM turns WHERE session_key = ? AND seq = 1").get(KEY_B).total), 210, "B 的轮次保持原样");
    const claimsA2 = db.prepare("SELECT entry_id FROM entry_claims WHERE owner = ? ORDER BY entry_id").all(hashSessionKey(KEY_A)).map((r) => r.entry_id);
    assert.deepEqual(claimsA2, ["a2-a1", "a2-u1"], "A 重扫后旧认领被退回、新认领写入");
    assert.equal(count("SELECT COUNT(*) AS n FROM entry_claims"), 4, "B 的认领未受影响");
    assert.equal(Number(db.prepare("SELECT SUM(total) AS s FROM usage_facts").get().s), 720, "增量扫描后汇总同步到新值");
    assert.equal(count("SELECT COUNT(*) AS n FROM summary_pending"), 0, "增量扫描后 pending 清空");

    // 全量扫描：清空汇总后重建，结果与明细一致。
    await shared.scan(true);
    assert.equal(Number(db.prepare("SELECT SUM(total) AS s FROM usage_facts").get().s), 720, "全量扫描重建后汇总仍一致");
    assert.equal(count("SELECT COUNT(*) AS n FROM summary_pending"), 0, "全量重建不残留 pending");
  } finally {
    for (const fn of disposers.reverse()) { try { fn(); } catch {} }
  }
});
