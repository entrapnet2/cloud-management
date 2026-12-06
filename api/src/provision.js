"use strict";

// Task 3: resumable provisioning job runner (fix round 1).
//
// Consumes the jobs/job_steps tables (foundation schema, Task 1 stores in
// api/src/power.js), the servers table (api/src/servers.js) and
// `requireAuth` + `audit` from api/src/auth.js. Produces the service layer
// behind `POST /admin/provision` and `POST /jobs/:id/retry` (route wiring
// lives in api/src/app.js per the foundation-plan ruling: app.js owns
// wiring only, all logic here).
//
// Step machine (1-based step numbers in job_steps): ensure-switch ->
// create-vm -> attach-vhd -> set-ip -> start -> health-poll -> domain-join.
// Each step checks existence first (idempotent: an already-provisioned
// resource is marked `skipped`, never rebuilt), writes its job_steps row,
// and publishes a lifecycle event. Retry resumes from the first step whose
// state is neither `done` nor `skipped`, so completed steps never re-run.
//
// Tenant-scoped derivation (fix round: cross-tenant collision): vmName,
// subnet, gateway and hostId all derive from tenantId + clientKey —
// `makeVmName` embeds the tenant (`{tenantId}-{clientKey}-vm`, within the
// Task 2 allowlist regex `^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$`), and
// `assignNetwork` hashes `tenantId:clientKey` (FNV-1a) into a 4000-subnet
// pool (second octet 10..25, third 1..250). Two tenants sharing a clientKey
// therefore get disjoint names and (barring a 1-in-4000 hash collision)
// disjoint subnets, so the global Hyper-V backend can never alias one
// tenant's VM onto another's. As defence in depth, provision also checks
// the server table any-tenant for a (hostId, vmName) row owned by a
// *different* tenant and fails closed (409) if one ever appears.
//
// Idempotency key `provision:{tenantId}:{clientKey}:{domain}` carries the
// request params (none of which may contain `:`), so a retry can rebuild
// its context from the job row alone, even on the MySQL store where jobs
// carry no extra columns. A duplicate POST while the job is `done`
// replays; while `failed` it auto-retries inline from the first non-done
// step and returns `resumedFromStep` (never a stale failed replay); while
// still in flight it replays the in-flight row rather than double-running.
//
// Server lifecycle: the provisioned server row is created `provisioning`,
// set `active` on `provision.done`, and `failed` when a step fails, so no
// row stays `provisioning` forever.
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
// invites). A cross-tenant body tenantId is 403 `tenant mismatch`
// (distinct from the non-admin `admin only`); a retry for another tenant's
// job (or a missing id) is 404 with a `provision.access-denied` audit row.
// A non-provision job id on retry is 400; retrying a job that is not
// `failed` is 409 unless it is already `done` (pure replay).
//
// Existence-check errors fail the step (fix round): an `hv.exists` throw
// means "unknown", never "missing" — running the step anyway could rebuild
// or duplicate a resource whose state we could not read. Only an explicit
// `false` proceeds to `hv.run`.
//
// Failure neutrality: a Hyper-V backend error is logged server-side only;
// the client sees `provision step failed` (502) with { jobId,
// jobState: "failed", failedStep } so it can fix the cause and retry.
//
// Read limitation (documented, not hidden): `GET /jobs/:id` is served by
// the Task 1 power service and returns the raw job row (no provision
// context fields). The enriched view (subnet/domain/vmName/...) lives on
// the `POST /admin/provision` and `POST /jobs/:id/retry` responses.

const { HttpError } = require("./auth");
const { createNatsTransport } = require("./transport");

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
// Task 2 agent allowlist: names must satisfy this. makeVmName stays inside
// it by construction (digits, lowercase, hyphens, well under 64 chars).
const VM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

function eventsSubject(hostId) {
  return `hyperv.${hostId}.events`;
}

function jobStepsSubject(jobId) {
  return `jobs.${jobId}.steps`;
}

function hashScope(tenantId, clientKey) {
  let h = 0x811c9dc5;
  const s = `${Number(tenantId)}:${String(clientKey)}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Deterministic pool per (tenant, clientKey): 16 second-octets x 250
// third-octets = 4000 subnets under 10.10-25/16, plus a 3-host pool.
function assignNetwork(tenantId, clientKey) {
  const h = hashScope(tenantId, clientKey);
  const second = 10 + (h % 16);
  const third = 1 + ((h >>> 8) % 250);
  return {
    subnet: `10.${second}.${third}.0/24`,
    gateway: `10.${second}.${third}.1`,
    hostId: `host-${(h % 3) + 1}`,
  };
}

// Tenant-scoped VM name: embeds the tenant so two tenants sharing a
// clientKey never alias the same backend resource. Inputs are already
// validated (digits + CLIENT_KEY_RE), so the shape is allowlist-safe;
// truncate defensively to the 64-char limit.
function makeVmName(tenantId, clientKey) {
  const base = `${Number(tenantId)}-${String(clientKey)}-vm`;
  const name = base.length <= 64 ? base : base.slice(0, 64).replace(/-+$/, "");
  if (!VM_NAME_RE.test(name)) throw new HttpError(400, "invalid clientKey");
  return name;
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

function buildCtx(tenantId, clientKey, domain, actorId) {
  const net = assignNetwork(tenantId, clientKey);
  return {
    clientKey,
    domain,
    subnet: net.subnet,
    gateway: net.gateway,
    hostId: net.hostId,
    vmName: makeVmName(tenantId, clientKey),
    actorId,
  };
}

function createProvision({ auth, serverStore, jobStore, nats, hyperv, transport } = {}) {
  if (!auth) throw new Error("createProvision requires auth");
  if (!serverStore) throw new Error("createProvision requires serverStore");
  if (!jobStore) throw new Error("createProvision requires jobStore");
  for (const m of ["findById", "findByKey", "create", "setState", "listSteps", "saveStep", "setCurrentStep"]) {
    if (typeof jobStore[m] !== "function") throw new Error(`createProvision requires jobStore.${m}`);
  }
  for (const m of ["listByTenant", "listAll", "findById", "create", "setStatus"]) {
    if (typeof serverStore[m] !== "function") throw new Error(`createProvision requires serverStore.${m}`);
  }

  // Task 1 (WebPubSub migration): step events go through the injected
  // transport, defaulting to the NATS adapter around `nats`. The default
  // still throws so a missing bus skips notifications, never steps.
  const tx = transport || createNatsTransport(nats);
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
      await tx.publish(eventsSubject(ctx.hostId), payload);
      await tx.publish(jobStepsSubject(job.id), payload);
    } catch {
      // Best-effort notification only; job_steps is the source of truth.
    }
    return payload;
  }

  // Shared step-failure path: record, notify, park the server row, audit,
  // and surface a neutral 502. The server update must not mask the 502, so
  // it is attempted but never allowed to throw past it.
  async function failStepAt(job, ctx, n, name, err) {
    // eslint-disable-next-line no-console
    console.error(`provision step failed: job ${job.id} step ${n} (${name}): ${err && err.message}`);
    await jobStore.saveStep(job.id, n, "failed", "provision step failed");
    await jobStore.setState(job.id, "failed");
    try {
      if (job.serverId != null) await serverStore.setStatus(job.serverId, "failed");
    } catch (statusErr) {
      // eslint-disable-next-line no-console
      console.error(`provision status update failed: job ${job.id}: ${statusErr && statusErr.message}`);
    }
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

  async function runSteps(job, ctx, fromStep) {
    const rows = await jobStore.listSteps(job.id);
    const stateByStep = new Map(rows.map((r) => [Number(r.step), r.state]));
    for (let n = fromStep; n <= STEPS.length; n++) {
      const name = STEPS[n - 1];
      const known = stateByStep.get(n);
      if (known === "done" || known === "skipped") continue;
      const stepCtx = { ...ctx, step: n };
      // "Unknown" is not "missing": an existence-check error fails the
      // step instead of running it blind.
      let already = false;
      try {
        already = await hv.exists(name, stepCtx);
      } catch (err) {
        await failStepAt(job, ctx, n, name, err);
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
        await failStepAt(job, ctx, n, name, err);
      }
      await jobStore.saveStep(job.id, n, "done", "");
      await jobStore.setCurrentStep(job.id, n);
      await publishStep(job, ctx, n, "done");
    }
    return await jobStore.setState(job.id, "done");
  }

  function firstPendingStep(listRows) {
    const stateByStep = new Map(listRows.map((s) => [Number(s.step), s.state]));
    for (let n = 1; n <= STEPS.length; n++) {
      const st = stateByStep.get(n);
      if (st !== "done" && st !== "skipped") return n;
    }
    return null;
  }

  // Resume a failed job inline from its first non-done step. Shared by
  // POST /admin/provision (duplicate key on a failed job) and
  // POST /jobs/:id/retry.
  async function resumeFailedJob(job, ctx, caller) {
    const steps = await jobStore.listSteps(job.id);
    const resumedFromStep = firstPendingStep(steps);
    if (resumedFromStep === null) {
      const finished = await jobStore.setState(job.id, "done");
      if (job.serverId != null) await serverStore.setStatus(job.serverId, "active");
      return { job: toPublicJob(finished, ctx), replayed: true, resumedFromStep: null };
    }
    await auth.audit("provision.retry", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${job.id}`,
    });
    await jobStore.setState(job.id, "running");
    const finished = await runSteps({ ...job, state: "running" }, ctx, resumedFromStep);
    if (finished.serverId != null) await serverStore.setStatus(finished.serverId, "active");
    await auth.audit("provision.done", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${job.id}`,
    });
    return { job: toPublicJob(finished, ctx), replayed: false, resumedFromStep };
  }

  async function findServer(tenantId, hostId, vmName) {
    const rows = await serverStore.listByTenant(tenantId);
    return rows.find((r) => r.hostId === hostId && r.vmName === vmName) || null;
  }

  // Defence in depth: tenant-scoped names should make this unreachable, but
  // a (hostId, vmName) row owned by another tenant fails closed instead of
  // being adopted.
  async function rejectCrossTenantCollision(tenantId, hostId, vmName, caller) {
    const rows = await serverStore.listAll();
    const clash = rows.find(
      (r) => r.hostId === hostId && r.vmName === vmName && Number(r.tenantId) !== Number(tenantId),
    );
    if (clash) {
      await auth.audit("provision.collision", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `server:${clash.id}`,
      });
      throw new HttpError(409, "provisioning resource collision across tenants");
    }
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
      throw new HttpError(403, "tenant mismatch");
    }
    const clientKey = cleanClientKey(body.clientKey);
    const domain = cleanDomain(body.domain, clientKey);
    const ctx = buildCtx(tenantId, clientKey, domain, caller.userId);
    const key = makeKey(tenantId, clientKey, domain);

    await rejectCrossTenantCollision(tenantId, ctx.hostId, ctx.vmName, caller);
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
      if (existing.state === "failed") {
        // Duplicate click on a failed job resumes it inline instead of
        // returning the stale failed row.
        return await resumeFailedJob({ ...existing, serverId: existing.serverId }, ctx, caller);
      }
      // Done or still in flight: replay the original row (an in-flight job
      // must not be double-run by a concurrent duplicate).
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
    await serverStore.setStatus(server.id, "active");
    await auth.audit("provision.done", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${job.id}`,
    });
    return { job: toPublicJob(finished, ctx), replayed: false, resumedFromStep: null };
  }

  function ctxFromJob(row, server, actorId) {
    const parsed = parseKey(row.idempotencyKey);
    if (!parsed) throw new HttpError(400, "job has an unrecognized idempotency key");
    const net = assignNetwork(parsed.tenantId, parsed.clientKey);
    return {
      clientKey: parsed.clientKey,
      domain: parsed.domain,
      subnet: net.subnet,
      gateway: net.gateway,
      hostId: (server && server.hostId) || net.hostId,
      vmName: (server && server.vmName) || makeVmName(parsed.tenantId, parsed.clientKey),
      actorId,
    };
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
      const server = await serverStore.findById(row.serverId);
      const ctx = ctxFromJob(row, server, caller.userId);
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
    const server = await serverStore.findById(row.serverId);
    const ctx = ctxFromJob(row, server, caller.userId);
    return await resumeFailedJob(row, ctx, caller);
  }

  return { provisionJob, retryJob, STEPS, assignNetwork, makeVmName, eventsSubject, jobStepsSubject };
}

module.exports = {
  STEPS,
  assignNetwork,
  makeVmName,
  eventsSubject,
  jobStepsSubject,
  createProvision,
};
