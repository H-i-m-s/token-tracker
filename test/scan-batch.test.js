// 单会话扫描的批次写入合并：同窗口多个会话一个外层事务提交、每批一次收尾、单会话失败隔离。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tt-batch-home-"));
process.env.HANA_HOME = home;
const log = { info() {}, warn() {}, error() {} };
const sessDir = path.join(home, "agents", "hanako", "sessions");
fs.mkdirSync(sessDir, { recursive: true });

const line = (id, ts, message) => JSON.stringify({ type: "message", id, timestamp: ts, message });
const usage = (input) => ({ input, output: 10, totalTokens: input + 10 });
function sessionContent(p, input) {
  return [
    line(`${p}-u1`, "2026-11-02T10:00:00.000Z", { role: "user", content: "问" }),
    line(`${p}-a1`, "2026-11-02T10:00:05.000Z", { role: "assistant", model: "m", provider: "p", usage: usage(input) }),
  ].join("\n") + "\n";
}
function appendedTurn(p, input) {
  return [
    line(`${p}-u2`, "2026-11-02T10:00:08.000Z", { role: "user", content: "再问" }),
    line(`${p}-a2`, "2026-11-02T10:00:09.000Z", { role: "assistant", model: "m", provider: "p", usage: usage(input) }),
  ].join("\n") + "\n";
}
function bump(file, n) {
  const t = new Date(Date.now() + n * 60_000);
  fs.utimesSync(file, t, t);
}
function writeNew(p, input, n) {
  const file = path.join(sessDir, `${p}.jsonl`);
  fs.writeFileSync(file, sessionContent(p, input));
  bump(file, n);
  return file;
}

const { default: Engine } = await import("../runtime/engine/index.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(batchMs = 50) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-batch-data-"));
  const disposers = [];
  const engine = new Engine();
  engine.ctx = {
    dataDir,
    config: { get: (k) => (k === "scanBatchMs" ? batchMs : undefined) },
    log,
    bus: { async request() { return { agents: [] }; }, subscribe: () => () => {}, handle: () => () => {}, emit() {} },
  };
  engine.register = (fn) => disposers.push(fn);
  await engine.onload();
  const shared = engine.ctx._tokenCache;
  await shared.scanPromise;
  const dispose = () => { for (const fn of disposers.reverse()) { try { fn(); } catch {} } };
  return { shared, store: shared.usageStore, dispose };
}

const keyOf = (p) => `hanako::desktop::::${p}.jsonl`;
const totalOf = (shared, p) => Number(
  shared.usageStore.open().prepare("SELECT COALESCE(SUM(total), 0) AS n FROM turns WHERE session_key = ?")
    .get(keyOf(p)).n,
) || 0;

function countBegins(store) {
  const db = store.open();
  const rawExec = db.exec.bind(db);
  let begins = 0;
  let commits = 0;
  db.exec = (sql) => {
    const s = String(sql).trim().toUpperCase();
    if (s === "BEGIN") begins += 1;
    else if (s === "COMMIT") commits += 1;
    return rawExec(sql);
  };
  return { get begins() { return begins; }, get commits() { return commits; } };
}

test("批次：同窗口两个会话在同一个外层事务提交，last_scan 每批一次", async () => {
  const pa = "batch-trans-a";
  const pb = "batch-trans-b";
  const fileA = writeNew(pa, 100, 1);
  const fileB = writeNew(pb, 200, 2);
  const { shared, store, dispose } = await boot(50);
  try {
    const tx = countBegins(store);
    const origSetMeta = store.setMeta.bind(store);
    let lastScanWrites = 0;
    store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
    let appendCalls = 0;
    const origAppend = store.appendSession.bind(store);
    store.appendSession = (args) => { appendCalls += 1; return origAppend(args); };

    fs.appendFileSync(fileA, appendedTurn(pa, 300));
    bump(fileA, 10);
    fs.appendFileSync(fileB, appendedTurn(pb, 400));
    bump(fileB, 11);

    const pA = shared.scanSession({ agentId: "hanako", sessionId: `${pa}` });
    const pB = shared.scanSession({ agentId: "hanako", sessionId: `${pb}` });
    const vals = await Promise.all([pA, pB]);
    assert.deepEqual(vals, [true, true], "两个会话都扫到");
    assert.equal(appendCalls, 2, "两个会话都走增量追加");
    assert.equal(totalOf(shared, pa), 110 + 310, "A 扫到新内容");
    assert.equal(totalOf(shared, pb), 210 + 410, "B 扫到新内容");
    assert.equal(tx.begins, 1, "两个会话合并成一个外层 BEGIN，不是每会话各自 COMMIT");
    assert.equal(tx.commits, 1, "只提交一次");
    assert.equal(lastScanWrites, 1, "last_scan 每批只写一次");
    assert.equal(shared.data.lastScan, store.getMeta("last_scan", null), "shared.data.lastScan 同步更新");
  } finally {
    dispose();
  }
});

test("批次：同 key 重复请求保留最新 query，只扫一次", async () => {
  const p1 = "batch-latest-a";
  const p2 = "batch-latest-b";
  const file1 = writeNew(p1, 100, 1);
  const file2 = writeNew(p2, 200, 2);
  const { shared, store, dispose } = await boot(60);
  try {
    let writes = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (a) => { writes += 1; return origAppend(a); };
    store.replaceSession = (a) => { writes += 1; return origReplace(a); };

    fs.appendFileSync(file1, appendedTurn(p1, 333));
    bump(file1, 20);
    fs.appendFileSync(file2, appendedTurn(p2, 444));
    bump(file2, 21);

    // 相同 agentId + sessionId 落在同一个 key；filePath 不同，最新 query 指向第二个文件。
    const q1 = shared.scanSession({ agentId: "hanako", sessionId: "shared-session-id", filePath: file1 });
    const q2 = shared.scanSession({ agentId: "hanako", sessionId: "shared-session-id", filePath: file2 });
    await Promise.all([q1, q2]);
    assert.equal(writes, 1, "同 key 只扫一次");
    assert.equal(totalOf(shared, p1), 110, "旧 query 对应的文件不被扫");
    assert.equal(totalOf(shared, p2), 210 + 454, "最新 query 对应的文件被扫到");
  } finally {
    dispose();
  }
});

test("批次：一个坏会话失败只回滚自己，同批另一个照常提交", async () => {
  const good = "batch-isolate-good";
  const bad = "batch-isolate-bad";
  const goodFile = writeNew(good, 100, 1);
  const badFile = writeNew(bad, 200, 2);
  const { shared, store, dispose } = await boot(50);
  try {
    const tx = countBegins(store);
    const origSetMeta = store.setMeta.bind(store);
    let lastScanWrites = 0;
    store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
    const origAppend = store.appendSession.bind(store);
    store.appendSession = (args) => {
      if (args.key === keyOf(bad)) throw new Error("injected bad session");
      return origAppend(args);
    };

    const beforeGood = totalOf(shared, good);
    const beforeBad = totalOf(shared, bad);
    fs.appendFileSync(goodFile, appendedTurn(good, 300));
    bump(goodFile, 30);
    fs.appendFileSync(badFile, appendedTurn(bad, 400));
    bump(badFile, 31);

    const pGood = shared.scanSession({ agentId: "hanako", sessionId: good });
    const pBad = shared.scanSession({ agentId: "hanako", sessionId: bad });
    const [okGood, okBad] = await Promise.all([pGood, pBad]);
    assert.equal(okGood, true, "好会话成功");
    assert.equal(okBad, false, "坏会话失败但不拖垮批次");
    assert.equal(totalOf(shared, good), beforeGood + 310, "好会话的增量已提交");
    assert.equal(totalOf(shared, bad), beforeBad, "坏会话回滚回旧值");
    assert.equal(store.claimExists(`${bad}-a2`), false, "坏会话的新 claim 随 SAVEPOINT 回滚");
    assert.equal(tx.begins, 1, "外层事务仍只开一次");
    assert.equal(tx.commits, 1, "外层提交成功");
    assert.equal(lastScanWrites, 1, "好会话仍推进一次 last_scan");
    assert.equal(shared._sessionScanCache.get(keyOf(bad)), null, "坏会话状态缓存已清掉，下次回退全量");
  } finally {
    dispose();
  }
});

test("批次：显式 scan 立即执行并收掉待批请求，取消批次窗口 timer", async () => {
  const p = "batch-explicit";
  const file = writeNew(p, 100, 1);
  const { shared, store, dispose } = await boot(150);
  try {
    const origSetMeta = store.setMeta.bind(store);
    let lastScanWrites = 0;
    store.setMeta = (k, v) => { if (k === "last_scan") lastScanWrites += 1; return origSetMeta(k, v); };
    let writes = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (a) => { writes += 1; return origAppend(a); };
    store.replaceSession = (a) => { writes += 1; return origReplace(a); };

    fs.appendFileSync(file, appendedTurn(p, 250));
    bump(file, 40);
    const pSess = shared.scanSession({ agentId: "hanako", sessionId: p });
    assert.equal(writes, 0, "窗口内还没有写库");
    assert.equal(lastScanWrites, 0);

    await shared.scan(false);
    assert.equal(lastScanWrites, 1, "显式 scan 立即执行，没有被 150ms 窗口拖延");
    const writesAfterScan = writes;
    const settled = await Promise.race([pSess, sleep(500).then(() => "timeout")]);
    assert.equal(settled, true, "待批请求的 waiter 随显式全扫结束");
    assert.equal(totalOf(shared, p), 110 + 260, "会话内容被显式全扫捞到");

    await sleep(250);
    assert.equal(writes, writesAfterScan, "批次窗口 timer 已取消，不再补扫一次");
    assert.equal(lastScanWrites, 1, "last_scan 不会多写一轮");
  } finally {
    dispose();
  }
});

test("批次：dispose 清 timer 并 resolve 未完成 waiters", async () => {
  const p = "batch-dispose";
  const file = writeNew(p, 100, 1);
  const { shared, store, dispose } = await boot(60);
  let writes = 0;
  const origAppend = store.appendSession.bind(store);
  const origReplace = store.replaceSession.bind(store);
  store.appendSession = (a) => { writes += 1; return origAppend(a); };
  store.replaceSession = (a) => { writes += 1; return origReplace(a); };

  fs.appendFileSync(file, appendedTurn(p, 250));
  bump(file, 50);
  const pSess = shared.scanSession({ agentId: "hanako", sessionId: p });
  dispose();
  const value = await Promise.race([pSess, sleep(500).then(() => "timeout")]);
  assert.equal(value, false, "dispose 时未完成 waiter 被 resolve(false)，不悬挂");
  await sleep(120);
  assert.equal(writes, 0, "窗口 timer 已清掉，dispose 后不再扫描写库");
});

test("批次：外层提交失败时清掉续扫缓存，下次从头补回", async () => {
  const p = "batch-commit-fail";
  const file = writeNew(p, 100, 1);
  const { shared, store, dispose } = await boot(50);
  try {
    const db = store.open();
    const rawExec = db.exec.bind(db);
    let failOnce = true;
    db.exec = (sql) => {
      if (failOnce && String(sql).trim().toUpperCase() === "COMMIT") {
        failOnce = false;
        throw new Error("injected batch commit failure");
      }
      return rawExec(sql);
    };
    fs.appendFileSync(file, appendedTurn(p, 250));
    bump(file, 70);

    const first = await shared.scanSession({ agentId: "hanako", sessionId: p });
    assert.equal(first, false, "整批提交失败时 waiter 返回 false");
    assert.equal(totalOf(shared, p), 110, "失败的批次整体回滚");
    assert.equal(shared._sessionScanCache.get(keyOf(p)), null, "提交失败后清掉进程内续扫状态");

    const second = await shared.scanSession({ agentId: "hanako", sessionId: p });
    assert.equal(second, true, "重试能够重新扫到未提交的尾部");
    assert.equal(totalOf(shared, p), 110 + 260, "从头重扫补回内容");
  } finally {
    dispose();
  }
});

test("批次：非法 scanBatchMs 回落 30000ms，不会按短窗口提前触发", async () => {
  const p = "batch-invalid-window";
  const file = writeNew(p, 100, 1);
  const { shared, store, dispose } = await boot("not-a-number");
  try {
    let writes = 0;
    const origAppend = store.appendSession.bind(store);
    const origReplace = store.replaceSession.bind(store);
    store.appendSession = (a) => { writes += 1; return origAppend(a); };
    store.replaceSession = (a) => { writes += 1; return origReplace(a); };
    fs.appendFileSync(file, appendedTurn(p, 250));
    bump(file, 60);
    const pSess = shared.scanSession({ agentId: "hanako", sessionId: p });
    await sleep(100);
    assert.equal(writes, 0, "非法窗口值回落到 30 秒，不会在 100ms 内写库");
    dispose();
    const value = await Promise.race([pSess, sleep(500).then(() => "timeout")]);
    assert.equal(value, false, "dispose 结束未完成 waiter");
  } catch (e) {
    try { dispose(); } catch {}
    throw e;
  }
});
