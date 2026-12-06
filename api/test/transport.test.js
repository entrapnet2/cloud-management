"use strict";

// Task 1 (WebPubSub migration): transport interface with NATS adapter.
// Hermetic: exercises api/src/transport.js directly plus api/src/app.js over
// HTTP on an ephemeral port. No MySQL, no real NATS — node:test only.
// Fakes: in-memory server/job stores, memory transport (no nats passed, so a
// power dispatch that still used nats directly would 503 instead of 200).

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const {
  createTransport,
  createMemoryTransport,
  createNatsTransport,
} = require("../src/transport");
const { createSetup } = require("../src/setup");

test("memory transport records sends per host group", async () => {
  const t = createMemoryTransport();
  await t.sendToHost({ hostId: "host-2", message: { jobId: "j1" } });
  assert.deepStrictEqual(t.sentFor("host-2"), [{ jobId: "j1" }]);
  assert.deepStrictEqual(t.sentFor("host-1"), []);
});

test("sentFor is exact: no host-1/host-10 prefix match, no publish-leg mixing", async () => {
  const t = createMemoryTransport();
  await t.sendToHost({ hostId: "host-10", message: { jobId: "j10" } });
  assert.deepStrictEqual(t.sentFor("host-1"), []);
  assert.deepStrictEqual(t.sentFor("host-10"), [{ jobId: "j10" }]);
  await t.publish("hyperv.host-1.events", { jobId: "e1" });
  assert.deepStrictEqual(t.sentFor("host-1"), []);
  assert.deepStrictEqual(t.publishedFor("hyperv.host-1.events"), [{ jobId: "e1" }]);
  assert.deepStrictEqual(t.publishedFor("hyperv.host-1.power"), []);
});

test("sendToHost validates hostId on both adapters", async () => {
  const mem = createMemoryTransport();
  await assert.rejects(() => mem.sendToHost({ message: {} }), /requires hostId/);
  const nats = createNatsTransport({
    async publish() {
      throw new Error("must not publish with a missing hostId");
    },
  });
  await assert.rejects(() => nats.sendToHost({ message: {} }), /requires hostId/);
});

test("createTransport builds memory and nats kinds", async () => {
  const mem = createTransport("memory");
  await mem.sendToHost({ hostId: "host-1", message: { jobId: "j1" } });
  assert.deepStrictEqual(mem.sentFor("host-1"), [{ jobId: "j1" }]);

  const published = [];
  const nats = createTransport("nats", {
    async publish(subject, payload) {
      published.push({ subject, payload });
    },
  });
  await nats.sendToHost({ hostId: "host-1", message: { jobId: "j9" } });
  assert.deepStrictEqual(published, [
    { subject: "hyperv.host-1.power", payload: { jobId: "j9" } },
  ]);
});

test("createNatsTransport wraps the current publish behavior verbatim", async () => {
  const published = [];
  const stub = {
    async publish(subject, payload) {
      published.push({ subject, payload });
    },
  };
  const t = createNatsTransport(stub);
  await t.sendToHost({ hostId: "host-3", message: { jobId: "j2" } });
  assert.deepStrictEqual(published, [
    { subject: "hyperv.host-3.power", payload: { jobId: "j2" } },
  ]);
});

let app;
let base;
let auth;
let tokenUserA;
let vm;

async function call(method, path, { token, body } = {}) {
  const reqHeaders = { "content-type": "application/json" };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: reqHeaders,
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
  get: (path, token) => call("GET", path, { token }),
};

let memTransport;

before(async () => {
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  // No nats stub is passed: dispatch must go through the injected transport.
  memTransport = createMemoryTransport();
  // Task 4: power is blocked while setup is not ready; this suite exercises
  // the transport seam, so it runs against a pre-seeded healthy setup.
  const setup = createSetup({
    audit: (...args) => auth.audit(...args),
    initial: { configured: true, healthy: true, degraded: false },
  });
  app = createApp({
    auth,
    serverStore: createMemoryServerStore(),
    jobStore: createMemoryJobStore(),
    transport: memTransport,
    setup,
  });
  // Seed one server on host-1 through the app's own server store.
  const created = await app.serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-a1",
    plan: "m",
    status: "active",
  });
  vm = created.id;
  base = await app.listen(0);

  const adminA = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  const userA = await auth.invite(
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    { userId: adminA.id },
  );
  tokenUserA = (await auth.issueTokens(userA)).accessToken;
});

after(async () => {
  await app.close();
});

test("power dispatch uses injected transport, not nats directly", async () => {
  const res = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "k1" },
    tokenUserA,
  );
  assert.equal(res.status, 200);
  assert.ok(res.body.jobId, "dispatch returns a jobId");
  const got = await api.get(`/jobs/${res.body.jobId}`, tokenUserA);
  assert.equal(got.body.job.state, "dispatched");
  assert.equal(memTransport.sentFor("host-1").length, 1);
  assert.deepStrictEqual(memTransport.sentFor("host-1")[0], {
    jobId: res.body.jobId,
    tenantId: 1,
    serverId: vm,
    hostId: "host-1",
    vmName: "vm-a1",
    action: "restart",
    idempotencyKey: "k1",
  });
});

test("provision step events flow through the injected transport", async () => {
  const adminToken = (
    await auth.issueTokens(
      await auth.invite(
        { email: "admin2@globalconnect.com.my", isAdmin: true, tenantId: 1 },
        { userId: null },
      ),
    )
  ).accessToken;
  const r = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "tport", domain: "tport.local" },
    adminToken,
  );
  assert.equal(r.status, 201);
  assert.equal(memTransport.publishedFor(`hyperv.${r.body.job.hostId}.events`).length, 7);
  assert.equal(memTransport.publishedFor(`jobs.${r.body.jobId}.steps`).length, 7);
});
