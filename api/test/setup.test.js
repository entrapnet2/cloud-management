"use strict";

// Task 4 (TDD RED): first setup with health check + auto-fix, degraded mode.
// Hermetic: fake Azure management client (no network), in-memory stores,
// HTTP on an ephemeral port. No MySQL — node:test + global fetch only.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { createMemoryTransport } = require("../src/transport");
const { createSetup } = require("../src/setup");

const HOOK_SECRET = "test-generated-hook-secret-0001";

// Controllable fake Azure management client. Tests inject it via
// createManager so no Azure SDK or network is ever touched.
function makeManager(flags = {}) {
  const state = {
    hubExists: Boolean(flags.hubExists),
    subscriptionOk: flags.subscriptionOk !== false,
    roundTripOk: flags.roundTripOk !== false,
    calls: [],
    eventHandlerUrl: null,
  };
  const manager = {
    state,
    async checkSubscription() {
      state.calls.push("checkSubscription");
      if (!state.subscriptionOk) throw new Error("subscription not found");
    },
    async ensureHub(hub) {
      state.calls.push(`ensureHub:${hub}`);
      if (state.hubExists) return { created: false };
      state.hubExists = true;
      return { created: true };
    },
    async ensureEventHandler(url) {
      state.calls.push("ensureEventHandler");
      state.eventHandlerUrl = url;
      return { updated: true };
    },
    async testRoundTrip() {
      state.calls.push("testRoundTrip");
      if (!state.roundTripOk) throw new Error("round trip failed");
    },
  };
  return manager;
}

let app;
let base;
let auth;
let serverStore;
let jobStore;
let transport;
let setup;
let manager;
let savedHookSecret;

const validCredsNoHub = {
  subscriptionId: "sub-123",
  tenantId: "tenant-abc",
  clientSecret: "secret-xyz",
  apiPublicUrl: "https://portal.example.com",
};

let firstAdminToken; // admin, tenant 1
let token; // non-admin, tenant 1
let vm;

function resetSetup() {
  app.setup.reset();
}

function forceUnhealthy() {
  app.setup.markUnhealthy("test forced");
}

async function call(method, path, { token: tok, body, headers } = {}) {
  const reqHeaders = { "content-type": "application/json", ...(headers || {}) };
  if (tok) reqHeaders.authorization = `Bearer ${tok}`;
  const opts = { method, headers: reqHeaders };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(`${base}${path}`, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data, headers: res.headers };
}

const api = {
  post: (path, body, tok, headers) => call("POST", path, { token: tok, body, headers }),
  get: (path, tok, headers) => call("GET", path, { token: tok, headers }),
};

before(async () => {
  savedHookSecret = process.env.WEBPUBSUB_HOOK_SECRET;
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  jobStore = createMemoryJobStore();
  transport = createMemoryTransport();
  manager = makeManager({ hubExists: false });
  setup = createSetup({
    audit: (...args) => auth.audit(...args),
    createManager: () => manager,
    generateSecret: () => HOOK_SECRET,
  });
  app = createApp({ auth, serverStore, jobStore, transport, setup });
  base = await app.listen(0);

  const adminA = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  const userA = await auth.invite(
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    { userId: adminA.id },
  );
  firstAdminToken = (await auth.issueTokens(adminA)).accessToken;
  token = (await auth.issueTokens(userA)).accessToken;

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
  if (savedHookSecret === undefined) delete process.env.WEBPUBSUB_HOOK_SECRET;
  else process.env.WEBPUBSUB_HOOK_SECRET = savedHookSecret;
});

test("setup auto-creates missing hub and unblocks", async () => {
  const r = await api.post("/admin/setup", validCredsNoHub, firstAdminToken);
  assert.equal(r.status, 200);
  assert.ok(r.body.fixed.includes("hub-created"), `expected hub-created in ${JSON.stringify(r.body.fixed)}`);
  assert.equal(r.body.healthy, true);
});

test("degraded mode blocks power but allows viewing", async () => {
  forceUnhealthy();
  assert.equal((await api.get("/servers", token)).status, 200);
  assert.equal(
    (await api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: "d1" }, token)).status,
    503,
  );
});

test("unconfigured instance sends admin to setup", async () => {
  resetSetup();
  assert.equal((await api.get("/admin/health", firstAdminToken)).body.configured, false);
  assert.equal(
    (await api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: "d2" }, token)).status,
    503,
  );
});

test("setup requires all fields with plain-language errors", async () => {
  resetSetup();
  const missing = await api.post("/admin/setup", { subscriptionId: "s" }, firstAdminToken);
  assert.equal(missing.status, 400);
  assert.match(String(missing.body.error), /required/);
  const noUrl = await api.post(
    "/admin/setup",
    { subscriptionId: "s", tenantId: "t", clientSecret: "c" },
    firstAdminToken,
  );
  assert.equal(noUrl.status, 400);
  assert.match(String(noUrl.body.error), /apiPublicUrl/);
  const badUrl = await api.post(
    "/admin/setup",
    { subscriptionId: "s", tenantId: "t", clientSecret: "c", apiPublicUrl: "not-a-url" },
    firstAdminToken,
  );
  assert.equal(badUrl.status, 400);
  assert.match(String(badUrl.body.error), /apiPublicUrl/);
  // Failed validation leaves the instance degraded.
  assert.equal((await api.get("/admin/health", firstAdminToken)).body.degraded, true);
});

test("non-admin setup is denied and audited", async () => {
  const before = await auth.auditCount("setup.denied");
  const r = await api.post("/admin/setup", validCredsNoHub, token);
  assert.equal(r.status, 403);
  assert.equal(await auth.auditCount("setup.denied"), before + 1);
});

test("unreachable subscription fails plainly and stays degraded", async () => {
  resetSetup();
  manager.state.subscriptionOk = false;
  try {
    const r = await api.post("/admin/setup", validCredsNoHub, firstAdminToken);
    assert.equal(r.status, 400);
    assert.match(String(r.body.error), /not reachable/);
    const health = (await api.get("/admin/health", firstAdminToken)).body;
    assert.equal(health.configured, false);
    assert.equal(health.degraded, true);
    assert.equal(health.checks.subscription, "failed");
    // Admins see the repair detail; other callers get the flag, not the
    // subscription name (Azure-neutral responses).
    assert.match(String(health.lastError), /not reachable/);
    const userHealth = (await api.get("/admin/health", token)).body;
    assert.equal(userHealth.degraded, true);
    assert.equal(userHealth.checks.subscription, "failed");
    assert.equal(userHealth.lastError, null);
    // Secrets never echoed.
    assert.ok(!JSON.stringify(r.body).includes("secret-xyz"));
  } finally {
    manager.state.subscriptionOk = true;
  }
});

test("existing hub is reused and every fix is audited", async () => {
  resetSetup();
  const fixedBefore = await auth.auditCount("setup.fixed");
  const r = await api.post("/admin/setup", validCredsNoHub, firstAdminToken);
  assert.equal(r.status, 200);
  assert.ok(!r.body.fixed.includes("hub-created"), `no recreate expected: ${JSON.stringify(r.body.fixed)}`);
  assert.equal(r.body.healthy, true);
  assert.equal(await auth.auditCount("setup.fixed"), fixedBefore + 1); // event-handler-updated only
  // Hook secret stored to env and usable by the webhook from here on.
  assert.equal(process.env.WEBPUBSUB_HOOK_SECRET, HOOK_SECRET);
  assert.equal(app.setup.getHookSecret(), HOOK_SECRET);
  const health = (await api.get("/admin/health", firstAdminToken)).body;
  assert.deepStrictEqual(Object.keys(health).sort(), [
    "checks",
    "configured",
    "degraded",
    "fixed",
    "healthy",
    "hub",
    "lastError",
    "updatedAt",
  ]);
});

test("validation handshake echoes the origin without a secret", async () => {
  const res = await fetch(`${base}/hooks/webpubsub`, {
    method: "OPTIONS",
    headers: { "webhook-request-origin": "https://webpubsub.azure.com" },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("webhook-allowed-origin"), "https://webpubsub.azure.com");
});

test("system connection events are ignored without a secret", async () => {
  const r = await api.post(
    "/hooks/webpubsub",
    { eventName: "Microsoft.SignalRService.ClientConnectionConnected", data: {} },
    undefined,
    { "x-webpubsub-secret": "wrong" },
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.ignored, true);
});

test("cloudevents data envelope applies the step event", async () => {
  // Seed a job while healthy, then deliver its step event as an envelope.
  const created = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "ce-1" },
    token,
  );
  assert.equal(created.status, 200);
  const r = await api.post(
    "/hooks/webpubsub",
    { eventName: "message", data: { jobId: created.body.jobId, step: 1, state: "done" } },
    undefined,
    { "x-webpubsub-secret": HOOK_SECRET },
  );
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  const logs = await api.get(`/jobs/${created.body.jobId}/logs`, token);
  assert.ok(logs.body.logs.some((l) => l.step === 1 && l.state === "done"));
});

test("degraded power carries the degraded flag for web clients", async () => {
  forceUnhealthy();
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "d3" },
    token,
  );
  assert.equal(r.status, 503);
  assert.equal(r.body.degraded, true);
});
