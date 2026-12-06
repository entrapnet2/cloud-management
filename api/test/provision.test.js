"use strict";

// Task 3 (fix round 1): resumable provisioning jobs.
// Hermetic: exercises api/src/app.js + api/src/provision.js over HTTP on an
// ephemeral port. No MySQL, no real NATS — node:test + global fetch only.
// Fakes: in-memory server/job stores, capturing NATS stub, controllable
// Hyper-V stub (exists/run per step with injected failure). The stub keys
// resources by vmName like the real global backend, so cross-tenant
// isolation is exercised, not assumed.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { createSetup } = require("../src/setup");
const { STEPS, assignNetwork, makeVmName } = require("../src/provision");

let app;
let base;
let auth;
let serverStore;
let jobStore;
let nats;
let hyperv;
let savedTransport;

function makeNats() {
  return {
    published: [],
    async publish(subject, payload) {
      this.published.push({ subject, payload });
    },
  };
}

// Controllable Hyper-V backend: resources are keyed by vmName (the backend
// is global across tenants), `run` records executed 1-based step numbers.
// `failAt` throws from run; `existsFailAt` throws from exists.
function makeHyperv() {
  return {
    provisioned: new Set(),
    executed: [],
    failAt: null,
    existsFailAt: null,
    async exists(step, ctx) {
      if (this.existsFailAt === ctx.step) throw new Error(`injected exists failure at step ${ctx.step}`);
      return this.provisioned.has(`${ctx.vmName}:${step}`);
    },
    async run(step, ctx) {
      this.executed.push(ctx.step);
      if (this.failAt === ctx.step) throw new Error(`injected failure at step ${ctx.step}`);
      this.provisioned.add(`${ctx.vmName}:${step}`);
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
// resetting later steps to pending, rolling back this job's resources for
// step..7 so existence checks do not skip the re-run, and clearing the run
// log so `executedSteps` only reflects the retry.
async function failStep(jobId, step) {
  await jobStore.saveStep(jobId, step, "failed", "injected failure");
  for (let s = step + 1; s <= STEPS.length; s++) {
    await jobStore.saveStep(jobId, s, "pending", "");
  }
  await jobStore.setState(jobId, "failed");
  await jobStore.setCurrentStep(jobId, step - 1);
  for (const k of [...hyperv.provisioned]) {
    if (STEPS.slice(step - 1).includes(k.split(":").pop())) hyperv.provisioned.delete(k);
  }
  hyperv.executed.length = 0;
  hyperv.failAt = null;
  hyperv.existsFailAt = null;
}

function executedSteps() {
  return [...hyperv.executed];
}

async function serverStatus(serverId, token) {
  const r = await api.get(`/servers/${serverId}`, token);
  assert.equal(r.status, 200);
  return r.body.server.status;
}

let tokenAdminA; // tenant 1, admin
let tokenUserA; // tenant 1, non-admin
let tokenAdminB; // tenant 2, admin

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
  hyperv = makeHyperv();
  // Task 4: provision is blocked while setup is not ready; this suite
  // exercises the provision flow, so it runs against a pre-seeded healthy
  // setup (the restore path).
  const setup = createSetup({
    audit: (...args) => auth.audit(...args),
    initial: { configured: true, healthy: true, degraded: false },
  });
  app = createApp({ auth, serverStore, jobStore, nats, hyperv, setup });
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
  if (savedTransport === undefined) delete process.env.TRANSPORT;
  else process.env.TRANSPORT = savedTransport;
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
  assert.equal(r.body.job.vmName, "1-ntpm-vm");

  const logs = await api.get(`/jobs/${r.body.jobId}/logs`, tokenAdminA);
  assert.equal(logs.status, 200);
  const done = logs.body.logs.filter((l) => l.state === "done").map((l) => l.step);
  assert.deepStrictEqual(done, [1, 2, 3, 4, 5, 6, 7]);

  assert.equal(await serverStatus(r.body.job.serverId, tokenAdminA), "active");
});

test("allocation is deterministic per tenant+key and vmName is allowlisted", async () => {
  assert.deepStrictEqual(assignNetwork(1, "ntpm"), assignNetwork(1, "ntpm"));
  assert.notDeepEqual(assignNetwork(1, "ntpm").subnet, assignNetwork(1, "acme").subnet);
  assert.match(makeVmName(1, "ntpm"), /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/);
});

test("same clientKey in two tenants gets disjoint resources", async () => {
  const a = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "shared", domain: "shared.local" },
    tokenAdminA,
  );
  assert.equal(a.status, 201);
  const b = await api.post(
    "/admin/provision",
    { tenantId: 2, clientKey: "shared", domain: "shared.local" },
    tokenAdminB,
  );
  assert.equal(b.status, 201);
  assert.notEqual(a.body.job.vmName, b.body.job.vmName);
  assert.notEqual(a.body.job.subnet, b.body.job.subnet);
  // Both tenants fully execute: no existence-check aliasing across tenants.
  const logsB = await api.get(`/jobs/${b.body.jobId}/logs`, tokenAdminB);
  const doneB = logsB.body.logs.filter((l) => l.state === "done").map((l) => l.step);
  assert.deepStrictEqual(doneB, [1, 2, 3, 4, 5, 6, 7]);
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
  assert.deepStrictEqual(executedSteps(), [2, 3, 4, 5, 6, 7]);

  const got = await api.get(`/jobs/${jobId}`, tokenAdminA);
  assert.equal(got.body.job.state, "done");
});

test("real backend failure marks job failed and parks the server", async () => {
  hyperv.provisioned.clear();
  hyperv.failAt = 3;
  const r = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "boom", domain: "boom.local" },
    tokenAdminA,
  );
  hyperv.failAt = null;
  assert.equal(r.status, 502);
  assert.equal(r.body.jobState, "failed");
  assert.equal(r.body.failedStep, 3);
  assert.deepStrictEqual(executedSteps().slice(-3), [1, 2, 3]);
  const logs = await api.get(`/jobs/${r.body.jobId}/logs`, tokenAdminA);
  const failed = logs.body.logs.filter((l) => l.state === "failed").map((l) => l.step);
  assert.deepStrictEqual(failed, [3]);
  const job = await jobStore.findById(r.body.jobId);
  assert.equal(await serverStatus(job.serverId, tokenAdminA), "failed");
});

test("duplicate POST on a failed job auto-retries inline", async () => {
  hyperv.provisioned.clear();
  hyperv.failAt = 2;
  const first = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "dupfail", domain: "dupfail.local" },
    tokenAdminA,
  );
  hyperv.failAt = null;
  assert.equal(first.status, 502);
  const jobId = first.body.jobId;
  hyperv.executed.length = 0;
  const second = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "dupfail", domain: "dupfail.local" },
    tokenAdminA,
  );
  assert.equal(second.status, 200);
  assert.equal(second.body.jobId, jobId);
  assert.equal(second.body.resumedFromStep, 2);
  assert.equal(second.body.job.state, "done");
  assert.deepStrictEqual(executedSteps(), [2, 3, 4, 5, 6, 7]);
});

test("exists failure fails the step instead of running blind", async () => {
  hyperv.provisioned.clear();
  hyperv.existsFailAt = 2;
  hyperv.executed.length = 0;
  const r = await api.post(
    "/admin/provision",
    { tenantId: 1, clientKey: "unknowable", domain: "unknowable.local" },
    tokenAdminA,
  );
  hyperv.existsFailAt = null;
  assert.equal(r.status, 502);
  assert.equal(r.body.failedStep, 2);
  assert.ok(!executedSteps().includes(2), "step with unknown existence is not run");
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

test("cross-tenant body tenantId is a distinct 403", async () => {
  const r = await api.post(
    "/admin/provision",
    { tenantId: 2, clientKey: "nope", domain: "nope.local" },
    tokenAdminA,
  );
  assert.equal(r.status, 403);
  assert.match(r.body.error || r.body.message || "", /tenant mismatch/);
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
