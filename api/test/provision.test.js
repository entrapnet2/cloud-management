"use strict";

// Task 3 (TDD RED): resumable provisioning jobs.
// Hermetic: exercises api/src/app.js + api/src/provision.js over HTTP on an
// ephemeral port. No MySQL, no real NATS — node:test + global fetch only.
// Fakes: in-memory server/job stores, capturing NATS stub, controllable
// Hyper-V stub (exists/run per step with injected failure).

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { STEPS, assignNetwork } = require("../src/provision");

let app;
let base;
let auth;
let serverStore;
let jobStore;
let nats;
let hyperv;

function makeNats() {
  return {
    published: [],
    async publish(subject, payload) {
      this.published.push({ subject, payload });
    },
  };
}

// Controllable Hyper-V backend: `exists` models already-provisioned
// resources (idempotency), `run` records executed 1-based step numbers and
// throws when `failAt` matches. `executed` is the current run's log.
function makeHyperv() {
  return {
    provisioned: new Set(),
    executed: [],
    failAt: null,
    async exists(step) {
      return this.provisioned.has(step);
    },
    async run(step, ctx) {
      this.executed.push(ctx.step);
      if (this.failAt === ctx.step) throw new Error(`injected failure at step ${ctx.step}`);
      this.provisioned.add(step);
      return { ok: true };
    },
  };
}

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

// Test helper: simulate a crash after step 1 by marking `step` failed,
// resetting later steps to pending, rolling back resources for step..7 so
// existence checks do not skip the re-run, and clearing the run log so
// `executedSteps` only reflects the retry.
async function failStep(jobId, step) {
  await jobStore.saveStep(jobId, step, "failed", "injected failure");
  for (let s = step + 1; s <= STEPS.length; s++) {
    await jobStore.saveStep(jobId, s, "pending", "");
  }
  await jobStore.setState(jobId, "failed");
  await jobStore.setCurrentStep(jobId, step - 1);
  for (const name of STEPS.slice(step - 1)) hyperv.provisioned.delete(name);
  hyperv.executed.length = 0;
  hyperv.failAt = null;
}

function executedSteps() {
  return [...hyperv.executed];
}

let tokenAdminA; // tenant 1, admin
let tokenUserA; // tenant 1, non-admin
let tokenAdminB; // tenant 2, admin

before(async () => {
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  jobStore = createMemoryJobStore();
  nats = makeNats();
  hyperv = makeHyperv();
  app = createApp({ auth, serverStore, jobStore, nats, hyperv });
  base = await app.listen(0);

  const adminA = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  const userA = await auth.invite(
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    { userId: adminA.id },
  );
  const adminB = await auth.invite(
    { email: "admin2@globalconnect.com.my", isAdmin: true, tenantId: 2 },
    { userId: adminA.id },
  );
  tokenAdminA = (await auth.issueTokens(adminA)).accessToken;
  tokenUserA = (await auth.issueTokens(userA)).accessToken;
  tokenAdminB = (await auth.issueTokens(adminB)).accessToken;
});

after(async () => {
  await app.close();
});

test("provisions a stepped job with auto-assigned subnet", async () => {
  const r = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "ntpm", domain: "ntpm.local" },
    tokenAdminA,
  );
  assert.equal(r.status, 201);
  assert.ok(r.body.jobId, "provision returns a jobId");
  assert.equal(r.body.job.type, "provision");
  assert.equal(r.body.job.state, "done");
  assert.match(r.body.job.subnet, /^10\.\d+\.\d+\.0\/24$/);

  const logs = await api.get(`/jobs/${r.body.jobId}/logs`, tokenAdminA);
  assert.equal(logs.status, 200);
  const done = logs.body.logs.filter((l) => l.state === "done").map((l) => l.step);
  assert.deepEqual(done, [1, 2, 3, 4, 5, 6, 7]);
});

test("subnet assignment is deterministic per clientKey", async () => {
  assert.deepEqual(assignNetwork("ntpm"), assignNetwork("ntpm"));
  assert.notDeepEqual(assignNetwork("ntpm").subnet, assignNetwork("acme").subnet);
});

test("NATS step events conform to the T1 power contract shape", async () => {
  nats.published.length = 0;
  hyperv.provisioned.clear();
  const r = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "events", domain: "events.local" },
    tokenAdminA,
  );
  assert.equal(r.status, 201);
  const jobId = r.body.jobId;
  assert.ok(nats.published.length > 0, "step events published");
  for (const { subject, payload } of nats.published) {
    assert.ok(
      subject === `hyperv.${payload.hostId}.events` || subject === `jobs.${jobId}.steps`,
      `unexpected subject: ${subject}`,
    );
    // T1 contract base fields, plus step/phase.
    for (const f of ["jobId", "tenantId", "serverId", "hostId", "vmName", "action", "idempotencyKey"]) {
      assert.ok(payload[f] !== undefined && payload[f] !== null, `event missing ${f}`);
    }
    assert.equal(payload.jobId, jobId);
    assert.equal(payload.tenantId, 1);
  }
});

test("failed provision resumes from last good step", async () => {
  hyperv.provisioned.clear();
  const created = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "resume", domain: "resume.local" },
    tokenAdminA,
  );
  assert.equal(created.status, 201);
  const jobId = created.body.jobId;

  await failStep(jobId, 2);
  const r = await api.post(`/jobs/${jobId}/retry`, {}, tokenAdminA);
  assert.equal(r.status, 200);
  assert.equal(r.body.resumedFromStep, 2);
  assert.ok(!executedSteps().includes(1), "completed step 1 is not re-executed");
  assert.deepEqual(executedSteps(), [2, 3, 4, 5, 6, 7]);

  const got = await api.get(`/jobs/${jobId}`, tokenAdminA);
  assert.equal(got.body.job.state, "done");
});

test("provision requires admin", async () => {
  const denied = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "nope", domain: "nope.local" },
    tokenUserA,
  );
  assert.equal(denied.status, 403);
  const anon = await api.post("/admin/provision", { tenantId: 1, clientKey: "nope", domain: "nope.local" });
  assert.equal(anon.status, 401);
});

test("provision validates input", async () => {
  const badKey = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "bad key!!", domain: "ntpm.local" },
    tokenAdminA,
  );
  assert.equal(badKey.status, 400);
  const badDomain = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "ntpm", domain: "not a domain!!" },
    tokenAdminA,
  );
  assert.equal(badDomain.status, 400);
});

test("retry is tenant-scoped and admin-only", async () => {
  hyperv.provisioned.clear();
  const created = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "scoped", domain: "scoped.local" },
    tokenAdminA,
  );
  const jobId = created.body.jobId;
  const foreign = await api.post(`/jobs/${jobId}/retry`, {}, tokenAdminB);
  assert.equal(foreign.status, 404);
  const nonAdmin = await api.post(`/jobs/${jobId}/retry`, {}, tokenUserA);
  assert.equal(nonAdmin.status, 403);
});
