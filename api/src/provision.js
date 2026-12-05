"use strict";

// Task 3: resumable provisioning job runner.
//
// Consumes the jobs/job_steps tables (foundation schema, Task 1 stores in
// api/src/power.js) and `requireAuth` + `audit` from api/src/auth.js.
// Produces the service layer behind `POST /admin/provision` and
// `POST /jobs/:id/retry` (route wiring lives in api/src/app.js per the
// foundation-plan ruling: app.js owns wiring only, all logic here).
//
// Step machine (1-based step numbers in job_steps): ensure-switch ->
// create-vm -> attach-vhd -> set-ip -> start -> health-poll -> domain-join.
// Each step checks existence first (idempotent: an already-provisioned
// resource is marked `skipped`, never rebuilt), writes its job_steps row,
// and publishes a lifecycle event. Retry resumes from the first step whose
// state is neither `done` nor `skipped`, so completed steps never re-run.
//
// Network assignment: deterministic pool per clientKey — the same key always
// maps to the same /24, host and vmName, so a retry (or a duplicate
// request) converges on the same resources and the existence checks hold.
// The idempotency key `provision:{tenantId}:{clientKey}:{domain}` carries
// the request params (none of which may contain `:`), so a retry can
// rebuild its context from the job row alone, even on the MySQL store where
// jobs carry no extra columns.
//
// NATS event shape conforms to the Task 1 power contract: every step event
// carries the base fields { jobId, tenantId, serverId, hostId, vmName,
// action, idempotencyKey } (action = step name) plus { step, phase }, and is
// published to both `hyperv.{hostId}.events` and `jobs.{jobId}.steps` — the
// same two subjects the Task 2 agent publishes to. Publishing is
// best-effort: a NATS outage marks nothing and fails no step (the agent
// reconciles from job_steps), it only skips the notification.
//
// Tenancy rule: both endpoints are admin-only, and the job's tenant must
// equal the caller's tenant (v1: admins act within their own tenant, same as
// invites). A retry for another tenant's job (or a missing id) is 404 with a
// `provision.access-denied` audit row. A non-provision job id on retry is
// 400; retrying a job that is not `failed` is 409 unless it is already
// `done` (pure replay).
//
// Failure neutrality: a Hyper-V backend error is logged server-side only;
// the client sees `provision step failed` (502) with { jobId,
// jobState: "failed", failedStep } so it can fix the cause and retry.

const { HttpError } = require("./auth");

const STEPS = [
  "ensure-switch",
  "create-vm",
  "attach-vhd",
  "set-ip",
  "start",
  "health-poll",
  "domain-join",
];

const CLIENT_KEY_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{1,63}$/;

function eventsSubject(hostId) {
  return `hyperv.${hostId}.events`;
}

function jobStepsSubject(jobId) {
  return `jobs.${jobId}.steps`;
}

function assignNetwork(clientKey) {
  let sum = 0;
  for (const ch of String(clientKey)) sum = (sum + ch.charCodeAt(0)) >>> 0;
  const third = (sum % 250) + 1;
  return {
    subnet: `10.20.${third}.0/24`,
    gateway: `10.20.${third}.1`,
    hostId: `host-${(sum % 3) + 1}`,
  };
}

function makeKey(tenantId, clientKey, domain) {
  return `provision:${tenantId}:${clientKey}:${domain}`;
}

function parseKey(key) {
  const parts = String(key).split(":");
  if (parts.length !== 4 || parts[0] !== "provision") return null;
  return { tenantId: Number(parts[1]), clientKey: parts[2], domain: parts[3] };
}

function toPublicJob(row, ctx) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    serverId: row.serverId,
    type: row.type,
    action: row.type,
    state: row.state,
    currentStep: row.currentStep,
    idempotencyKey: row.idempotencyKey,
    clientKey: ctx.clientKey,
    domain: ctx.domain,
    subnet: ctx.subnet,
    gateway: ctx.gateway,
    hostId: ctx.hostId,
    vmName: ctx.vmName,
  };
}

function createProvision({ auth, serverStore, jobStore, nats, hyperv } = {}) {
  if (!auth) throw new Error("createProvision requires auth");
  if (!serverStore) throw new Error("createProvision requires serverStore");
  if (!jobStore) throw new Error("createProvision requires jobStore");
  for (const m of ["findById", "findByKey", "create", "setState", "listSteps", "saveStep", "setCurrentStep"]) {
    if (typeof jobStore[m] !== "function") throw new Error(`createProvision requires jobStore.${m}`);
  }

  // Same convention as power.js: publish(subject, objectPayload). The
  // default throws so a missing bus skips notifications, never steps.
  const bus = nats || {
    async publish() {
      throw new Error("nats unavailable");
    },
  };
  // Default backend: no-op success. Tests inject a controllable fake;
  // production wires the Hyper-V executor here.
  const hv = hyperv || {
    async exists() {
      return false;
    },
    async run() {
      return { ok: true };
    },
  };

  function requireAdmin(caller) {
    if (!caller || !caller.isAdmin) throw new HttpError(403, "admin only");
  }

  function cleanClientKey(value) {
    const key = String(value === undefined ? "" : value).trim().toLowerCase();
    if (!CLIENT_KEY_RE.test(key)) throw new HttpError(400, "invalid clientKey");
    return key;
  }

  function cleanDomain(value, clientKey) {
    if (value === undefined || value === null || String(value).trim() === "") {
      return `${clientKey}.local`;
    }
    const domain = String(value).trim().toLowerCase();
    if (!DOMAIN_RE.test(domain)) throw new HttpError(400, "invalid domain");
    return domain;
  }

  async function publishStep(job, ctx, step, phase) {
    const payload = {
      jobId: job.id,
      tenantId: job.tenantId,
      serverId: job.serverId,
      hostId: ctx.hostId,
      vmName: ctx.vmName,
      action: STEPS[step - 1],
      idempotencyKey: job.idempotencyKey,
      step,
      phase,
    };
    try {
      await bus.publish(eventsSubject(ctx.hostId), payload);
      await bus.publish(jobStepsSubject(job.id), payload);
    } catch {
      // Best-effort notification only; job_steps is the source of truth.
    }
    return payload;
  }

  async function runSteps(job, ctx, fromStep) {
    const rows = await jobStore.listSteps(job.id);
    const stateByStep = new Map(rows.map((r) => [Number(r.step), r.state]));
    for (let n = fromStep; n <= STEPS.length; n++) {
      const name = STEPS[n - 1];
      const known = stateByStep.get(n);
      if (known === "done" || known === "skipped") continue;
      const stepCtx = { ...ctx, step: n };
      let already = false;
      try {
        already = await hv.exists(name, stepCtx);
      } catch {
        already = false;
      }
      if (already) {
        await jobStore.saveStep(job.id, n, "skipped", "resource already exists");
        await jobStore.setCurrentStep(job.id, n);
        await publishStep(job, ctx, n, "skipped");
        continue;
      }
      try {
        await hv.run(name, stepCtx);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`provision step failed: job ${job.id} step ${n} (${name}): ${err && err.message}`);
        await jobStore.saveStep(job.id, n, "failed", "provision step failed");
        await jobStore.setState(job.id, "failed");
        await publishStep({ ...job, state: "failed" }, ctx, n, "error");
        await auth.audit("provision.failed", {
          tenantId: job.tenantId,
          actorId: ctx.actorId,
          target: `job:${job.id}`,
        });
        const retry = new HttpError(502, `provision step failed: ${name}`, "provision-failed");
        retry.detail = { jobId: job.id, jobState: "failed", failedStep: n };
        throw retry;
      }
      await jobStore.saveStep(job.id, n, "done", "");
      await jobStore.setCurrentStep(job.id, n);
      await publishStep(job, ctx, n, "done");
    }
    return await jobStore.setState(job.id, "done");
  }

  async function findServer(tenantId, hostId, vmName) {
    const rows = await serverStore.listByTenant(tenantId);
    return rows.find((r) => r.hostId === hostId && r.vmName === vmName) || null;
  }

  async function provisionJob(caller, body = {}) {
    requireAdmin(caller);
    const tenantId = Number(body.tenantId);
    if (!Number.isInteger(tenantId) || tenantId <= 0) {
      throw new HttpError(400, "tenantId is required");
    }
    if (tenantId !== Number(caller.tenantId)) {
      await auth.audit("provision.denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `tenant:${String(body.tenantId)}`,
      });
      throw new HttpError(403, "admin only");
    }
    const clientKey = cleanClientKey(body.clientKey);
    const domain = cleanDomain(body.domain, clientKey);
    const net = assignNetwork(clientKey);
    const ctx = {
      clientKey,
      domain,
      subnet: net.subnet,
      gateway: net.gateway,
      hostId: net.hostId,
      vmName: `${clientKey}-vm`,
      actorId: caller.userId,
    };
    const key = makeKey(tenantId, clientKey, domain);

    let server = await findServer(tenantId, ctx.hostId, ctx.vmName);
    if (!server) {
      server = await serverStore.create({
        tenantId,
        provider: "hyperv",
        hostId: ctx.hostId,
        vmName: ctx.vmName,
        plan: "m",
        status: "provisioning",
      });
    }

    const existing = await jobStore.findByKey(tenantId, key);
    if (existing) {
      if (existing.type !== "provision") {
        await auth.audit("provision.mismatch", {
          tenantId: caller.tenantId,
          actorId: caller.userId,
          target: `job:${existing.id}`,
        });
        throw new HttpError(409, "idempotencyKey already in use for a different request");
      }
      // Same params: replay the original job (a duplicate provision click
      // converges on the same resources via the existence checks).
      await auth.audit("provision.replay", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${existing.id}`,
      });
      return { job: toPublicJob(existing, ctx), replayed: true, resumedFromStep: null };
    }

    let job = await jobStore.create({
      tenantId,
      serverId: server.id,
      type: "provision",
      idempotencyKey: key,
      state: "queued",
    });
    await auth.audit("provision.request", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `server:${server.id}:job:${job.id}`,
    });
    job = await jobStore.setState(job.id, "running");
    const finished = await runSteps(job, ctx, 1);
    await auth.audit("provision.done", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${job.id}`,
    });
    return { job: toPublicJob(finished, ctx), replayed: false, resumedFromStep: null };
  }

  async function retryJob(caller, id) {
    requireAdmin(caller);
    const numId = Number(id);
    const row = Number.isInteger(numId) && numId > 0 ? await jobStore.findById(numId) : null;
    if (!row || row.tenantId !== Number(caller.tenantId)) {
      await auth.audit("provision.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${String(id)}`,
      });
      throw new HttpError(404, "job not found");
    }
    if (row.type !== "provision") {
      throw new HttpError(400, "job is not a provision job");
    }
    if (row.state === "done") {
      const parsed = parseKey(row.idempotencyKey) || {};
      const server = await serverStore.findById(row.serverId);
      const net = assignNetwork(parsed.clientKey || "");
      const ctx = {
        clientKey: parsed.clientKey,
        domain: parsed.domain,
        subnet: net.subnet,
        gateway: net.gateway,
        hostId: (server && server.hostId) || net.hostId,
        vmName: (server && server.vmName) || `${parsed.clientKey}-vm`,
        actorId: caller.userId,
      };
      await auth.audit("provision.replay", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${row.id}`,
      });
      return { job: toPublicJob(row, ctx), replayed: true, resumedFromStep: null };
    }
    if (row.state !== "failed") {
      throw new HttpError(409, "job is not in a retryable state");
    }
    const parsed = parseKey(row.idempotencyKey);
    if (!parsed) throw new HttpError(400, "job has an unrecognized idempotency key");
    const server = await serverStore.findById(row.serverId);
    const net = assignNetwork(parsed.clientKey);
    const ctx = {
      clientKey: parsed.clientKey,
      domain: parsed.domain,
      subnet: net.subnet,
      gateway: net.gateway,
      hostId: (server && server.hostId) || net.hostId,
      vmName: (server && server.vmName) || `${parsed.clientKey}-vm`,
      actorId: caller.userId,
    };

    const steps = await jobStore.listSteps(row.id);
    const stateByStep = new Map(steps.map((s) => [Number(s.step), s.state]));
    let resumedFromStep = null;
    for (let n = 1; n <= STEPS.length; n++) {
      const st = stateByStep.get(n);
      if (st !== "done" && st !== "skipped") {
        resumedFromStep = n;
        break;
      }
    }
    if (resumedFromStep === null) {
      const finished = await jobStore.setState(row.id, "done");
      return { job: toPublicJob(finished, ctx), replayed: true, resumedFromStep: null };
    }
    await auth.audit("provision.retry", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${row.id}`,
    });
    await jobStore.setState(row.id, "running");
    const finished = await runSteps({ ...row, state: "running" }, ctx, resumedFromStep);
    await auth.audit("provision.done", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${row.id}`,
    });
    return { job: toPublicJob(finished, ctx), replayed: false, resumedFromStep };
  }

  return { provisionJob, retryJob, STEPS, assignNetwork, eventsSubject, jobStepsSubject };
}

module.exports = {
  STEPS,
  assignNetwork,
  eventsSubject,
  jobStepsSubject,
  createProvision,
};
