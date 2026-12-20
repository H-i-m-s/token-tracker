import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJsonlScanLogStore, SCAN_LOG_RETAIN_DAYS } from "../runtime/engine/services/scan-log-store.js";

const DAY = 86400000;
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const row = (at, ms = 300) => ({ at, kind: "incr", ms, cpuUser: 1, cpuSys: 1, files: 1, bytes: 10, changed: 1 });

test("扫描诊断 JSONL：加载与写入时物理清掉超过保留期的行", () => {
  const dir = tmp("tt-scanlog-jsonl-");
  const file = path.join(dir, "scan-log.jsonl");
  const T = Date.parse("2026-12-20T10:00:00.000Z");
  let now = T;
  fs.writeFileSync(file, [row(T - (SCAN_LOG_RETAIN_DAYS + 1) * DAY), row(T - DAY)].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const store = createJsonlScanLogStore({ file, now: () => now, flushRows: 200 });
  const lines = () => fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  try {
    assert.equal(store.count(), 1, "过期行不进入内存");
    assert.equal(lines().length, 1, "启动加载后文件也被物理清理");
    assert.equal(lines()[0].at, T - DAY);

    store.record(row(T, 250), { logAll: true });
    store.flush();
    assert.equal(lines().length, 2);
    assert.equal(lines()[1].ms, 250);

    now = T + (SCAN_LOG_RETAIN_DAYS + 1) * DAY;
    store.record(row(now, 220), { logAll: true });
    store.flush();
    const after = lines();
    assert.equal(after.length, 1, "再次写入时旧保留期行从文件删除");
    assert.equal(after[0].at, now);
    assert.equal(store.count(), 1);
  } finally {
    store.close();
  }
});
