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
// createManager so no Azure SDK or network is ever touched. Its
// testRoundTrip mirrors the real manager's contract: the registered
// handler URL must be signed (non-empty `secret` query param) and must
// match the URL setup just registered.
function makeManager(flags = {}) {
  const state = {
    hubExists: Boolean(flags.hubExists),
    subscriptionOk: flags.subscriptionOk !== false,
    roundTripOk: flags.roundTripOk !== false,
    stripSecret: Boolean(flags.stripSecret),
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
      // stripSecret simulates a hub whose handler was registered without
      // the secret query param (must fail the round trip, hermetically).
      state.eventHandlerUrl = state.stripSecret ? String(url).split("?")[0] : url;
      return { updated: true };
    },
    async testRoundTrip(expectedUrl) {
      state.calls.push("testRoundTrip");
      if (!state.roundTripOk) throw new Error("round trip failed");
      const stored = state.eventHandlerUrl || "";
      if (!/[?&]secret=[^&]+/.test(stored)) {
        throw new Error("event handler url is not signed: missing secret query parameter");
      }
      if (expectedUrl !== undefined && stored !== expectedUrl) {
        throw new Error("event handler url does not match the expected signed url");
      }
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
  return app.setup.reset();
}

function forceUnhealthy() {
  return app.setup.markUnhealthy("test forced");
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
  await forceUnhealthy();
  assert.equal((await api.get("/servers", token)).status, 200);
  assert.equal(
    (await api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: "d1" }, token)).status,
    503,
  );
});

test("unconfigured instance sends admin to setup", async () => {
  await resetSetup();
  assert.equal((await api.get("/admin/health", firstAdminToken)).body.configured, false);
  assert.equal(
    (await api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: "d2" }, token)).status,
    503,
  );
});

test("setup requires all fields with plain-language errors", async () => {
  await resetSetup();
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
  await resetSetup();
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
  await resetSetup();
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
    "usage",
  ]);
  // Task 5: usage reports Free-tier caps (20 connections / 20k msgs/day).
  assert.equal(health.usage.connectionsCap, 20);
  assert.equal(health.usage.messagesCapPerDay, 20000);
  assert.match(String(health.usage.upgradeNote), /Standard/);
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
  await forceUnhealthy();
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "d3" },
    token,
  );
  assert.equal(r.status, 503);
  assert.equal(r.body.degraded, true);
});

test("degraded mode blocks provision and retry with the same 503 shape", async () => {
  await forceUnhealthy();
  const deniedBefore = await auth.auditCount("provision.degraded");
  const p = await api.post("/admin/provision", {}, firstAdminToken);
  assert.equal(p.status, 503);
  assert.equal(p.body.degraded, true);
  assert.equal(p.body.error, "service unavailable: setup incomplete or unhealthy");
  const retry = await api.post("/jobs/999/retry", {}, firstAdminToken);
  assert.equal(retry.status, 503);
  assert.equal(retry.body.degraded, true);
  assert.equal(await auth.auditCount("provision.degraded"), deniedBefore + 2);
  // Viewing stays available while degraded.
  assert.equal((await api.get("/servers", token)).status, 200);
});

test("healthy setup lets provision through the gate", async () => {
  const r = await api.post("/admin/setup", validCredsNoHub, firstAdminToken);
  assert.equal(r.status, 200);
  // {} fails provision validation (400), which proves the 503 gate passed.
  const p = await api.post("/admin/provision", {}, firstAdminToken);
  assert.notEqual(p.status, 503);
});

test("secret-less handler url fails the round trip and stays degraded", async () => {
  // Hermetic: the hub registers the handler WITHOUT the secret query
  // param (stripSecret). Setup must reject (400) and stay degraded —
  // going live deaf is worse than staying down.
  const unsigned = createSetup({
    audit: (...args) => auth.audit(...args),
    createManager: () => makeManager({ hubExists: true, stripSecret: true }),
    generateSecret: () => HOOK_SECRET,
  });
  await assert.rejects(
    () => unsigned.setupCredentials(validCredsNoHub, { userId: 1, tenantId: 1 }),
    /not signed/,
  );
  assert.equal(unsigned.isReady(), false);
  assert.equal(unsigned.getHealth(true).configured, false);
  assert.equal(unsigned.getHealth(true).degraded, true);
  assert.equal(unsigned.getHealth(true).checks.roundTrip, "failed");
});

test("reset clears the hook secret from the environment", async () => {
  const r = await api.post("/admin/setup", validCredsNoHub, firstAdminToken);
  assert.equal(r.status, 200);
  assert.equal(process.env.WEBPUBSUB_HOOK_SECRET, HOOK_SECRET);
  await resetSetup();
  assert.equal(process.env.WEBPUBSUB_HOOK_SECRET, undefined);
  assert.equal(app.setup.getHookSecret(), null);
  const health = (await api.get("/admin/health", firstAdminToken)).body;
  assert.equal(health.configured, false);
  assert.equal(health.degraded, true);
});

test("setup persists state and hook secret; restore brings both back", async () => {
  function makeStore() {
    return {
      kind: "fake",
      saved: [],
      rows: null,
      async load() {
        return this.rows;
      },
      async save(snap) {
        this.saved.push(snap);
        this.rows = snap ? { state: { ...snap.state }, hookSecret: snap.hookSecret } : null;
      },
    };
  }
  const fakeStore = makeStore();
  const fakeManager = () =>
    makeManager({ hubExists: false, subscriptionOk: true, roundTripOk: true });
  const svc = createSetup({
    audit: (...args) => auth.audit(...args),
    createManager: fakeManager,
    generateSecret: () => "persist-secret-0002",
    store: fakeStore,
  });
  const before = await auth.auditCount("setup.ok");
  const r = await svc.setupCredentials(validCredsNoHub, { userId: 1, tenantId: 1 });
  assert.equal(r.healthy, true);
  assert.equal(await auth.auditCount("setup.ok"), before + 1);
  // Snapshot saved: state + hook secret together.
  assert.ok(fakeStore.saved.length >= 1);
  const snap = fakeStore.saved[fakeStore.saved.length - 1];
  assert.equal(snap.state.configured, true);
  assert.equal(snap.hookSecret, "persist-secret-0002");
  assert.equal(process.env.WEBPUBSUB_HOOK_SECRET, "persist-secret-0002");

  // A fresh instance over the same store restores both on boot.
  delete process.env.WEBPUBSUB_HOOK_SECRET;
  const svc2 = createSetup({ audit: (...args) => auth.audit(...args), store: fakeStore });
  assert.equal(svc2.isReady(), false);
  assert.equal(await svc2.restore(), true);
  assert.equal(svc2.isReady(), true);
  assert.equal(svc2.getHookSecret(), "persist-secret-0002");
  assert.equal(process.env.WEBPUBSUB_HOOK_SECRET, "persist-secret-0002");
  assert.equal(svc2.getHealth(true).configured, true);

  // Restore with an empty store is a no-op (never throws).
  const svc3 = createSetup({ audit: async () => {}, store: makeStore() });
  assert.equal(await svc3.restore(), false);
  assert.equal(svc3.isReady(), false);
});

test("default manager fails fast without resource group, no network needed", async () => {
  const savedRg = process.env.WEBPUBSUB_RESOURCE_GROUP;
  const savedName = process.env.WEBPUBSUB_NAME;
  delete process.env.WEBPUBSUB_RESOURCE_GROUP;
  delete process.env.WEBPUBSUB_NAME;
  try {
    const { createSetup: createSetupFresh, defaultCreateManager } = require("../src/setup");
    assert.equal(typeof defaultCreateManager, "function");
    const svc = createSetupFresh({ audit: async () => {} });
    await assert.rejects(
      () => svc.setupCredentials(validCredsNoHub, { userId: 1, tenantId: 1 }),
      /WEBPUBSUB_RESOURCE_GROUP/,
    );
    assert.equal(svc.isReady(), false);
  } finally {
    if (savedRg === undefined) delete process.env.WEBPUBSUB_RESOURCE_GROUP;
    else process.env.WEBPUBSUB_RESOURCE_GROUP = savedRg;
    if (savedName === undefined) delete process.env.WEBPUBSUB_NAME;
    else process.env.WEBPUBSUB_NAME = savedName;
  }
});
