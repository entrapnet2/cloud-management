"use strict";

// Task 3 (TDD RED): single-use tenant-bound connect tokens for in-browser
// SSH/RDP via Guacamole. Hermetic: exercises api/src/app.js +
// api/src/connect.js over HTTP on an ephemeral port. No MySQL, no Guacamole
// daemon — node:test + global fetch only.
//
// Contract: POST /servers/:id/connect -> { token, protocol } (protocol ssh
// for linux, rdp for windows). Tokens are single-use, 60s TTL, tenant-bound:
// the Guacamole connection is built server-side and the frontend never sees
// VM creds. Redeeming happens through the same endpoint with { reuse }.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createConnect, createMemoryTokenStore, CONNECT_TTL_MS } = require("../src/connect");

let app;
let base;
let auth;
let serverStore;

async function call(method, path, { token, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data };
}

const api = {
  post: (path, body, token) => call("POST", path, { token, body }),
};

// Minimal jest-compatible shim: the brief snippet uses expect().toBe*().
function expect(actual) {
  return {
    toBeDefined() {
      assert.ok(actual !== undefined && actual !== null, "expected value to be defined");
    },
    toBe(expected) {
      assert.equal(actual, expected);
    },
  };
}

let tokenA; // tenant 1
let tokenB; // tenant 2
let vm; // linux server, tenant 1 -> ssh
let winVm; // windows server, tenant 1 -> rdp

before(async () => {
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  app = createApp({ auth, serverStore });
  base = await app.listen(0);

  const adminA = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  const userA = await auth.invite(
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    { userId: adminA.id },
  );
  const userB = await auth.invite(
    { email: "b@client.com", isAdmin: false, tenantId: 2 },
    { userId: adminA.id },
  );
  tokenA = (await auth.issueTokens(userA)).accessToken;
  tokenB = (await auth.issueTokens(userB)).accessToken;

  const s1 = await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-linux-1",
    plan: "m",
    status: "active",
  });
  const s2 = await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-win-1",
    plan: "m",
    status: "active",
  });
  vm = s1.id;
  winVm = s2.id;
});

after(async () => {
  await app.close();
});

test("connect token is single-use and tenant-bound", async () => {
  const c = await api.post(`/servers/${vm}/connect`, {}, tokenA);
  expect(c.body.token).toBeDefined();
  const reuse = await api.post(`/servers/${vm}/connect`, {reuse:c.body.token}, tokenB);
  expect(reuse.status).toBe(404);
});

test("redeemed token cannot be reused by the same tenant", async () => {
  const c = await api.post(`/servers/${vm}/connect`, {}, tokenA);
  assert.equal(c.status, 200);
  const first = await api.post(`/servers/${vm}/connect`, { reuse: c.body.token }, tokenA);
  assert.equal(first.status, 200);
  assert.equal(first.body.protocol, "ssh");
  const second = await api.post(`/servers/${vm}/connect`, { reuse: c.body.token }, tokenA);
  assert.equal(second.status, 404);
});

test("concurrent double-redeem allows exactly one success", async () => {
  const c = await api.post(`/servers/${vm}/connect`, {}, tokenA);
  assert.equal(c.status, 200);
  const attempts = await Promise.all([
    api.post(`/servers/${vm}/connect`, { reuse: c.body.token }, tokenA),
    api.post(`/servers/${vm}/connect`, { reuse: c.body.token }, tokenA),
  ]);
  assert.equal(attempts.filter((r) => r.status === 200).length, 1);
  assert.equal(attempts.filter((r) => r.status === 404).length, 1);
  assert.equal(attempts.find((r) => r.status === 200).body.protocol, "ssh");
});

test("concurrent redeems stay single-use when takes overlap", async () => {
  // Force maximal overlap: gate take() so both redeems are in flight
  // before either claim executes. Atomic take still admits one winner.
  const inner = createMemoryTokenStore();
  let inFlight = 0;
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const racingStore = {
    ...inner,
    async take(token) {
      inFlight += 1;
      if (inFlight >= 2) release();
      else await gate;
      return inner.take(token);
    },
  };
  const svc = createConnect({ auth, serverStore, tokenStore: racingStore });
  const caller = { userId: 1, tenantId: 1, isAdmin: false };
  const issued = await svc.requestConnect(caller, vm, {});
  const results = await Promise.allSettled([
    svc.requestConnect(caller, vm, { reuse: issued.token }),
    svc.requestConnect(caller, vm, { reuse: issued.token }),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 404);
});

test("protocol detects windows variants; darwin/ubuntu stay ssh", async () => {
  const { protocolFor } = require("../src/connect");
  for (const name of [
    "Windows 2022",
    "windows-server",
    "Windows Server 2019 Datacenter",
    "vm-win-1",
    "win10",
    "win2022",
  ]) {
    assert.equal(protocolFor({ vmName: name }), "rdp", name);
  }
  assert.equal(protocolFor({ os: "windows-server" }), "rdp");
  for (const name of ["vm-linux-1", "darwin", "ubuntu-22.04", "twine", "winter"]) {
    assert.equal(protocolFor({ vmName: name }), "ssh", name);
  }
});

test("protocol is ssh for linux and rdp for windows; no creds leak", async () => {
  const linux = await api.post(`/servers/${vm}/connect`, {}, tokenA);
  assert.equal(linux.status, 200);
  assert.equal(linux.body.protocol, "ssh");
  const win = await api.post(`/servers/${winVm}/connect`, {}, tokenA);
  assert.equal(win.status, 200);
  assert.equal(win.body.protocol, "rdp");
  for (const res of [linux, win]) {
    const text = JSON.stringify(res.body);
    assert.ok(!/password|passwd|secret|privatekey/i.test(text), `creds leaked: ${text}`);
    assert.deepEqual(Object.keys(res.body).sort(), ["protocol", "token"]);
  }
});

test("tokens expire after 60s", async () => {
  assert.equal(CONNECT_TTL_MS, 60 * 1000);
  let now = Date.now();
  const svc = createConnect({ auth, serverStore, now: () => now });
  const caller = { userId: 1, tenantId: 1, isAdmin: false };
  const issued = await svc.requestConnect(caller, vm, {});
  assert.ok(issued.token);
  now += 61 * 1000;
  await assert.rejects(svc.requestConnect(caller, vm, { reuse: issued.token }), (err) => {
    assert.equal(err.status, 404);
    return true;
  });
});
