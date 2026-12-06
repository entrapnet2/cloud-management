"use strict";

// Task 2 (TDD RED): Web PubSub transport + Event Handler webhook.
// Hermetic: fake SDK client (no Azure), in-memory stores, HTTP on an
// ephemeral port. No MySQL, no network — node:test + global fetch only.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { createWebPubSubTransport, createWebhook, groupFor, MAX_SEEN_NONCES } = require("../src/webpubsub");
const { createSetup } = require("../src/setup");

const HOOK_SECRET = "test-hook-secret-0123456789";

function makeSdk() {
  return {
    sends: [],
    down: false,
    async sendToGroup(group, message) {
      if (this.down) throw new Error("webpubsub unavailable");
      this.sends.push({ group, message });
    },
  };
}

let app;
let base;
let auth;
let serverStore;
let jobStore;
let sdk;
let savedHookSecret;

let tokenUserA;
let vm;
let jobId;

async function call(method, path, { token, body, headers } = {}) {
  const reqHeaders = { "content-type": "application/json", ...(headers || {}) };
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
  post: (path, body, token, headers) => call("POST", path, { token, body, headers }),
  get: (path, token) => call("GET", path, { token }),
};

function postHook(evt, secret, { viaQuery = false } = {}) {
  if (viaQuery) {
    return call("POST", `/hooks/webpubsub?secret=${encodeURIComponent(secret)}`, { body: evt });
  }
  return call("POST", "/hooks/webpubsub", {
    body: evt,
    headers: { "x-webpubsub-secret": secret },
  });
}

async function stepCount(id, step) {
  const rows = await jobStore.listSteps(id);
  return rows.filter((s) => s.step === Number(step)).length;
}

before(async () => {
  savedHookSecret = process.env.WEBPUBSUB_HOOK_SECRET;
  process.env.WEBPUBSUB_HOOK_SECRET = HOOK_SECRET;
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  jobStore = createMemoryJobStore();
  sdk = makeSdk();
  // Task 4: power is blocked while setup is not ready; this suite exercises
  // the transport/webhook, so it runs against a pre-seeded healthy setup.
  const setup = createSetup({
    audit: (...args) => auth.audit(...args),
    initial: { configured: true, healthy: true, degraded: false },
  });
  // No nats passed: dispatch must go through the Web PubSub transport.
  app = createApp({ auth, serverStore, jobStore, transport: createWebPubSubTransport(sdk), setup });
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

  const s1 = await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-a1",
    plan: "m",
    status: "active",
  });
  vm = s1.id;

  // Seed one job through the API so dispatch flows via the transport.
  const created = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "wps-seed-1" },
    tokenUserA,
  );
  assert.equal(created.status, 200);
  jobId = created.body.jobId;
  sdk.sends.length = 0;
});

after(async () => {
  await app.close();
  if (savedHookSecret === undefined) delete process.env.WEBPUBSUB_HOOK_SECRET;
  else process.env.WEBPUBSUB_HOOK_SECRET = savedHookSecret;
});

test("transport sends power dispatch to the host group with unchanged payload", async () => {
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "wps-k1" },
    tokenUserA,
  );
  assert.equal(r.status, 200);
  assert.equal(sdk.sends.length, 1);
  assert.deepStrictEqual(sdk.sends[0], {
    group: "hyperv.host-1",
    message: {
      jobId: r.body.jobId,
      tenantId: 1,
      serverId: vm,
      hostId: "host-1",
      vmName: "vm-a1",
      action: "restart",
      idempotencyKey: "wps-k1",
    },
  });
});

test("webhook applies step event once despite duplicate delivery", async () => {
  const evt = { jobId, step: 2, state: "done", nonce: "n1" };
  const first = await postHook(evt, HOOK_SECRET);
  assert.equal(first.status, 200);
  const second = await postHook(evt, HOOK_SECRET);
  assert.equal(second.status, 200);
  assert.equal(second.body.deduped, true);
  assert.equal(await stepCount(jobId, 2), 1);
});

test("webhook with wrong secret changes nothing", async () => {
  const deniedBefore = await auth.auditCount("webhook.denied");
  const r = await postHook({ jobId, step: 3 }, "wrong");
  assert.equal(r.status, 403);
  assert.equal(await stepCount(jobId, 3), 0);
  assert.equal(await auth.auditCount("webhook.denied"), deniedBefore + 1);
});

test("transport send failure leaves job queued for retry", async () => {
  sdk.down = true;
  let queuedId;
  try {
    const r = await api.post(
      `/servers/${vm}/power`,
      { action: "restart", idempotencyKey: "q9" },
      tokenUserA,
    );
    assert.equal(r.status, 503);
    assert.equal(r.body.jobState, "queued");
    assert.ok(r.body.jobId, "queued request still returns a jobId");
    queuedId = r.body.jobId;
  } finally {
    sdk.down = false;
  }
  const retry = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "q9" },
    tokenUserA,
  );
  assert.equal(retry.status, 200);
  assert.equal(retry.body.jobId, queuedId);
  const sends = sdk.sends.filter((s) => s.message.idempotencyKey === "q9");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].group, "hyperv.host-1");
});

test("publish maps host events to group send and jobs leg to API-side fan-out", async () => {
  const tx = createWebPubSubTransport(sdk);
  const beforeSends = sdk.sends.length;
  await tx.publish("hyperv.host-1.events", { jobId, step: 1, phase: "done" });
  assert.equal(sdk.sends.length, beforeSends + 1);
  assert.equal(sdk.sends[beforeSends].group, "hyperv.host-1");
  // The jobs.* leg stays API-side: acknowledged, never sent to a group.
  await tx.publish(`jobs.${jobId}.steps`, { jobId, step: 1, phase: "done" });
  assert.equal(sdk.sends.length, beforeSends + 1);
});

test("webhook rejects unknown job and bad body without state change", async () => {
  const missing = await postHook({ jobId: 999999, step: 1, state: "done" }, HOOK_SECRET);
  assert.equal(missing.status, 404);
  const bad = await postHook({ jobId }, HOOK_SECRET);
  assert.equal(bad.status, 400);
});

test("groupFor names host groups", async () => {
  assert.equal(groupFor("host-1"), "hyperv.host-1");
});

test("nonce dedupe set is bounded: evicted nonces re-apply instead of growing forever", async () => {
  let saves = 0;
  const hook = createWebhook({
    jobStore: {
      async findById() {
        return { id: 7, currentStep: 0 };
      },
      async saveStep() {
        saves += 1;
      },
      async setCurrentStep() {},
    },
    audit: async () => {},
    getSecret: () => HOOK_SECRET,
  });
  const evt = (n) => ({ jobId: 7, step: 1, state: "done", nonce: `cap-${n}` });
  for (let i = 0; i < MAX_SEEN_NONCES + 1; i++) {
    const r = await hook.handle(HOOK_SECRET, evt(i));
    assert.equal(r.status, 200);
  }
  assert.equal(saves, MAX_SEEN_NONCES + 1);
  // The first nonce was evicted by the cap: redelivery re-applies (one
  // more save, no deduped flag) while a resident nonce still dedupes.
  const redelivered = await hook.handle(HOOK_SECRET, evt(0));
  assert.equal(redelivered.status, 200);
  assert.equal(redelivered.body.deduped, undefined);
  assert.equal(saves, MAX_SEEN_NONCES + 2);
  const resident = await hook.handle(HOOK_SECRET, evt(MAX_SEEN_NONCES));
  assert.equal(resident.status, 200);
  assert.equal(resident.body.deduped, true);
  assert.equal(saves, MAX_SEEN_NONCES + 2);
});
