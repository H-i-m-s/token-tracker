// 主进程 POST /presence 路由：把租约转给引擎；mock 或引擎不可用时返回 ok，不拖垮界面。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeHost() {
  const routes = new Map();
  const app = {
    get(route, handler) { routes.set(`GET ${route}`, handler); },
    post(route, handler) { routes.set(`POST ${route}`, handler); },
  };
  return { app, routes };
}

function makeC({ query = {}, body = null } = {}) {
  return {
    req: {
      query: (key) => (key in query ? query[key] : undefined),
      json: async () => {
        if (body === null) throw new Error("没有请求体");
        return body;
      },
    },
    json: (payload, status = 200) => ({ status, payload }),
    text: (text, status = 200) => ({ status, text }),
  };
}

async function boot({ requestImpl } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-presence-route-"));
  const host = makeHost();
  const requests = [];
  const client = {
    subscribe() { return () => {}; },
    async request(method, payload) {
      requests.push({ method, payload });
      if (requestImpl) return requestImpl(method, payload);
      return { foreground: true, ensured: false, lastScan: "scan-x" };
    },
    dispose() {},
  };
  const ctx = {
    dataDir,
    logger: { info() {}, warn() {}, error() {} },
    routes: { register(fn) { fn(host.app); return () => {}; } },
    bus: { async request() { return { sessions: [] }; }, subscribe() { return () => {}; }, handle() { return () => {}; }, emit() {} },
  };
  const { apply } = await import("../index.js");
  const dispose = apply(ctx, { clientFactory: () => client });
  return { routes: host.routes, requests, dispose, call: (name, opts) => host.routes.get(name)(makeC(opts)) };
}

test("POST /presence 把 visible/leaseId 转给引擎并返回 ok", async () => {
  const { call, requests, dispose } = await boot();
  try {
    const res = await call("POST /presence", { body: { visible: true, leaseId: "lease-a" } });
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    assert.deepEqual(requests[0], { method: "token-tracker.presence", payload: { visible: true, leaseId: "lease-a" } });
    assert.equal(res.payload.foreground, true, "引擎结果原样带回");
  } finally {
    await dispose();
  }
});

test("POST /presence：引擎不可用或 mock 时仍返回 ok，不拖垮界面", async () => {
  const down = await boot({ requestImpl: async () => { throw new Error("engine down"); } });
  try {
    const res = await down.call("POST /presence", { body: { visible: true, leaseId: "lease-b" } });
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.foreground, false, "降级为后台");
  } finally {
    await down.dispose();
  }
  const mock = await boot();
  try {
    const res = await mock.call("POST /presence", { query: { mock: "1" }, body: { visible: true, leaseId: "lease-c" } });
    assert.equal(res.status, 200);
    assert.equal(res.payload.ok, true);
    assert.equal(mock.requests.length, 0, "mock 不请求引擎");
  } finally {
    await mock.dispose();
  }
});
