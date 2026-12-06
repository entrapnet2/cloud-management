"use strict";

// Task 5 (TDD RED): Free-tier usage reporting on GET /admin/health.
// Hermetic: memory stores, fake Web PubSub SDK, pre-seeded healthy setup.
// No MySQL, no Azure — node:test + global fetch only.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { createWebPubSubTransport } = require("../src/webpubsub");
const { createSetup } = require("../src/setup");

let app;
let base;
let auth;
let serverStore;
let jobStore;
let sdk;
let adminToken;
let userToken;
let vm;

function makeSdk() {
  const sends = [];
  return {
    sends,
    async sendToGroup(group, message) {
      sends.push({ group, message });
    },
  };
}

async function call(method, path, { token, body } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const opts = { method, headers };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${base}${path}`, opts);
  return { status: res.status, body: await res.json() };
}

before(async () => {
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  jobStore = createMemoryJobStore();
  sdk = makeSdk();
  const setup = createSetup({
    audit: (...args) => auth.audit(...args),
    initial: { configured: true, healthy: true, degraded: false },
  });
  app = createApp({
    auth,
    serverStore,
    jobStore,
    transport: createWebPubSubTransport(sdk),
    setup,
  });
  base = await app.listen(0);

  const adminA = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  const userA = await auth.invite(
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    { userId: adminA.id },
  );
  adminToken = (await auth.issueTokens(adminA)).accessToken;
  userToken = (await auth.issueTokens(userA)).accessToken;

  const s1 = await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-a1",
    plan: "m",
    status: "active",
  });
  vm = s1.id;
});

after(async () => {
  await app.close();
});

test("health reports usage against Free-tier caps with upgrade note", async () => {
  const r = await call("GET", "/admin/health", { token: adminToken });
  assert.equal(r.status, 200);
  const usage = r.body.usage;
  assert.ok(usage && typeof usage === "object", "expected a usage object on health");
  assert.equal(usage.tier, "Free");
  assert.equal(usage.transport, "webpubsub");
  assert.equal(usage.connectionsCap, 20);
  assert.equal(usage.messagesCapPerDay, 20000);
  assert.equal(typeof usage.messagesSent, "number");
  assert.equal(typeof usage.connections, "number");
  assert.match(String(usage.upgradeNote), /Standard/);
});

test("messagesSent grows with each webpubsub dispatch", async () => {
  const before = (await call("GET", "/admin/health", { token: adminToken })).body.usage
    .messagesSent;
  const created = await call("POST", `/servers/${vm}/power`, {
    token: userToken,
    body: { action: "restart", idempotencyKey: "usage-1" },
  });
  assert.equal(created.status, 200);
  const after = (await call("GET", "/admin/health", { token: adminToken })).body.usage
    .messagesSent;
  assert.ok(after > before, `expected messagesSent to grow (before=${before}, after=${after})`);
});

test("health usage falls back to zeros on a transport without counters", async () => {
  const memStore = createMemoryStore();
  const memAuth = createAuth({ store: memStore, jwtSecret: "test-secret" });
  const memSetup = createSetup({
    audit: (...args) => memAuth.audit(...args),
    initial: { configured: true, healthy: true, degraded: false },
  });
  // Memory transport has no usage() — health must still report the caps.
  const { createMemoryTransport } = require("../src/transport");
  const memApp = createApp({
    auth: memAuth,
    serverStore: createMemoryServerStore(),
    jobStore: createMemoryJobStore(),
    transport: createMemoryTransport(),
    setup: memSetup,
  });
  const memBase = await memApp.listen(0);
  try {
    const admin = await memAuth.invite(
      { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
      { userId: null },
    );
    const tok = (await memAuth.issueTokens(admin)).accessToken;
    const res = await fetch(`${memBase}/admin/health`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.usage.messagesSent, 0);
    assert.equal(body.usage.connectionsCap, 20);
    assert.equal(body.usage.messagesCapPerDay, 20000);
  } finally {
    await memApp.close();
  }
});
