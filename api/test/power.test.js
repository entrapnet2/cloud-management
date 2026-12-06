"use strict";

// Task 1 (TDD RED): idempotent power jobs with tenant gate.
// Hermetic: exercises api/src/app.js + api/src/power.js over HTTP on an
// ephemeral port. No MySQL, no real NATS — node:test + global fetch only.
// Fakes: in-memory server/job stores, capturing NATS stub (with down flag),
// Azure stub (success or provider-specific throw that must stay neutral).

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { createSetup } = require("../src/setup");

let app;
let base;
let auth;
let serverStore;
let jobStore;
let nats;
let azure;
let savedTransport;

function makeNats() {
  return {
    published: [],
    down: false,
    async publish(subject, payload) {
      if (this.down) throw new Error("nats connection lost");
      this.published.push({ subject, payload });
    },
  };
}

function publishedSubjects() {
  return nats.published.map((p) => p.subject);
}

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

let tokenUserA; // tenant 1, non-admin
let tokenUserB; // tenant 2, non-admin
let tokenAdminA; // tenant 1, admin
let vm; // hyperv server, tenant 1
let otherTenantVm; // hyperv server, tenant 2
let azureVm; // azure server, tenant 1

before(async () => {
  // This suite exercises the NATS fallback path: opt in explicitly
  // (Task 5 fix round 1: nats is only selected with TRANSPORT=nats).
  savedTransport = process.env.TRANSPORT;
  process.env.TRANSPORT = "nats";
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  jobStore = createMemoryJobStore();
  nats = makeNats();
  // Azure stub: throws a provider-internal error naming subscription/rg —
  // the API must never relay that text to the client (neutral errors).
  azure = async () => {
    throw new Error("subscription abc not found in resource group rg-prod-01");
  };
  // Task 4: power is blocked while setup is not ready. These suites predate
  // setup, so they run against a pre-seeded healthy instance (the restore
  // path: last known-good snapshot passed back via `initial`).
  const setup = createSetup({
    audit: (...args) => auth.audit(...args),
    initial: { configured: true, healthy: true, degraded: false },
  });
  app = createApp({ auth, serverStore, jobStore, nats, azure, setup });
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
  tokenUserA = (await auth.issueTokens(userA)).accessToken;
  tokenUserB = (await auth.issueTokens(userB)).accessToken;
  tokenAdminA = (await auth.issueTokens(adminA)).accessToken;

  const s1 = await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-a1",
    plan: "m",
    status: "active",
  });
  const s2 = await serverStore.create({
    tenantId: 2,
    provider: "hyperv",
    hostId: "host-9",
    vmName: "vm-b1",
    plan: "m",
    status: "active",
  });
  const s3 = await serverStore.create({
    tenantId: 1,
    provider: "azure",
    hostId: "eastus",
    vmName: "vm-az1",
    plan: "m",
    status: "active",
  });
  vm = s1.id;
  otherTenantVm = s2.id;
  azureVm = s3.id;
});

after(async () => {
  await app.close();
  if (savedTransport === undefined) delete process.env.TRANSPORT;
  else process.env.TRANSPORT = savedTransport;
});

test("double click same key makes one job", async () => {
  const k = "idem-123";
  const a = await api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: k }, tokenUserA);
  assert.equal(a.status, 200);
  assert.ok(a.body.jobId, "first request returns a jobId");
  const b = await api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: k }, tokenUserA);
  assert.equal(b.status, 200);
  assert.equal(a.body.jobId, b.body.jobId);
  const hypervPublishes = nats.published.filter((p) => p.payload.idempotencyKey === k);
  assert.equal(hypervPublishes.length, 1);
  assert.equal(hypervPublishes[0].subject, "hyperv.host-1.power");
  assert.deepStrictEqual(hypervPublishes[0].payload, {
    jobId: a.body.jobId,
    tenantId: 1,
    serverId: vm,
    hostId: "host-1",
    vmName: "vm-a1",
    action: "restart",
    idempotencyKey: k,
  });
});

test("concurrent double click makes one job with one publish", async () => {
  const k = "idem-race-1";
  const before = nats.published.length;
  const [a, b] = await Promise.all([
    api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: k }, tokenUserA),
    api.post(`/servers/${vm}/power`, { action: "restart", idempotencyKey: k }, tokenUserA),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(a.body.jobId, b.body.jobId);
  const fresh = nats.published.slice(before).filter((p) => p.payload.idempotencyKey === k);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].subject, "hyperv.host-1.power");
});

test("cross-tenant power is 404 and no NATS publish", async () => {
  nats.published.length = 0;
  const res = await api.post(
    `/servers/${otherTenantVm}/power`,
    { action: "restart", idempotencyKey: "x-cross" },
    tokenUserA,
  );
  assert.equal(res.status, 404);
  assert.deepStrictEqual(publishedSubjects(), []);
});

test("NATS down queues job for retry, retry re-dispatches", async () => {
  nats.down = true;
  let jobId;
  try {
    const r = await api.post(
      `/servers/${vm}/power`,
      { action: "restart", idempotencyKey: "q1" },
      tokenUserA,
    );
    assert.equal(r.status, 503);
    assert.equal(r.body.jobState, "queued");
    assert.ok(r.body.jobId, "queued request still returns a jobId");
    jobId = r.body.jobId;
  } finally {
    nats.down = false;
  }
  // Same key after recovery re-dispatches the same job (no duplicate).
  const retry = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "q1" },
    tokenUserA,
  );
  assert.equal(retry.status, 200);
  assert.equal(retry.body.jobId, jobId);
  const publishes = nats.published.filter((p) => p.payload.idempotencyKey === "q1");
  assert.equal(publishes.length, 1);
  assert.equal(publishes[0].subject, "hyperv.host-1.power");

  // Still down: retry stays 503 with the same jobId.
  nats.down = true;
  try {
    const again = await api.post(
      `/servers/${vm}/power`,
      { action: "restart", idempotencyKey: "q2" },
      tokenUserA,
    );
    assert.equal(again.status, 503);
    const still = await api.post(
      `/servers/${vm}/power`,
      { action: "restart", idempotencyKey: "q2" },
      tokenUserA,
    );
    assert.equal(still.status, 503);
    assert.equal(still.body.jobId, again.body.jobId);
    assert.equal(still.body.jobState, "queued");
  } finally {
    nats.down = false;
  }
});

test("azure error is 502 and stays neutral", async () => {
  const r = await api.post(
    `/servers/${azureVm}/power`,
    { action: "restart", idempotencyKey: "az1" },
    tokenUserA,
  );
  assert.equal(r.status, 502);
  const text = JSON.stringify(r.body);
  assert.ok(
    !/subscription|resource group|rg-/i.test(text),
    `azure internals leaked: ${text}`,
  );
});

test("turnoff without second factor is rejected", async () => {
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "turnoff", idempotencyKey: "t1" },
    tokenUserA,
  );
  assert.equal(r.status, 403);
});

test("turnoff with only the legacy header is rejected", async () => {
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "turnoff", idempotencyKey: "t1-legacy" },
    tokenAdminA,
    { "x-second-verification": "verified" },
  );
  assert.equal(r.status, 403);
});

async function freshSecondFactor(email) {
  const req = await api.post("/auth/request-code", { email });
  assert.equal(req.status, 200);
  return auth.lastCode(email);
}

test("turnoff with admin + fresh second factor is accepted", async () => {
  const secondFactor = await freshSecondFactor("admin@globalconnect.com.my");
  assert.ok(secondFactor);
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "turnoff", idempotencyKey: "t2", secondFactor },
    tokenAdminA,
  );
  assert.equal(r.status, 200);
  assert.ok(r.body.jobId);
});

test("second factor is single-use", async () => {
  const secondFactor = await freshSecondFactor("admin@globalconnect.com.my");
  const first = await api.post(
    `/servers/${vm}/power`,
    { action: "turnoff", idempotencyKey: "t-reuse-1", secondFactor },
    tokenAdminA,
  );
  assert.equal(first.status, 200);
  const second = await api.post(
    `/servers/${vm}/power`,
    { action: "turnoff", idempotencyKey: "t-reuse-2", secondFactor },
    tokenAdminA,
  );
  assert.equal(second.status, 403);
});

test("non-admin with a fresh second factor is still rejected", async () => {
  const secondFactor = await freshSecondFactor("a@client.com");
  const r = await api.post(
    `/servers/${vm}/power`,
    { action: "turnoff", idempotencyKey: "t-nonadmin", secondFactor },
    tokenUserA,
  );
  assert.equal(r.status, 403);
});

test("job status and logs are tenant-scoped", async () => {
  const created = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "idem-status-1" },
    tokenUserA,
  );
  assert.equal(created.status, 200);
  const got = await api.get(`/jobs/${created.body.jobId}`, tokenUserA);
  assert.equal(got.status, 200);
  assert.equal(got.body.job.id, created.body.jobId);
  const logs = await api.get(`/jobs/${created.body.jobId}/logs`, tokenUserA);
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.body.logs));
  const foreign = await api.get(`/jobs/${created.body.jobId}`, tokenUserB);
  assert.equal(foreign.status, 404);
});

test("same key with different action or server is 409", async () => {
  const created = await api.post(
    `/servers/${vm}/power`,
    { action: "restart", idempotencyKey: "mm1" },
    tokenUserA,
  );
  assert.equal(created.status, 200);
  const otherAction = await api.post(
    `/servers/${vm}/power`,
    { action: "shutdown", idempotencyKey: "mm1" },
    tokenUserA,
  );
  assert.equal(otherAction.status, 409);
  const otherServer = await api.post(
    `/servers/${azureVm}/power`,
    { action: "restart", idempotencyKey: "mm1" },
    tokenUserA,
  );
  assert.equal(otherServer.status, 409);
});

test("invalid action and missing key are 400", async () => {
  const bad = await api.post(
    `/servers/${vm}/power`,
    { action: "explode", idempotencyKey: "bad-1" },
    tokenUserA,
  );
  assert.equal(bad.status, 400);
  const missing = await api.post(
    `/servers/${vm}/power`,
    { action: "restart" },
    tokenUserA,
  );
  assert.equal(missing.status, 400);
});
