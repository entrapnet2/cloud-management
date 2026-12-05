"use strict";

// Task 1: idempotent power jobs with tenant gate.
//
// Consumes `requireAuth` + `audit` from api/src/auth.js and the server table
// (api/src/servers.js). Produces the service layer behind
// `POST /servers/:id/power`, `GET /jobs/:id`, `GET /jobs/:id/logs`
// (route wiring lives in api/src/app.js per the foundation-plan ruling:
// app.js owns wiring only, all logic here).
//
// Tenancy rule: the server lookup filters by tenant. A power request for a
// server in another tenant (or a missing id) returns 404 — never 403 — and
// writes a `power.access-denied` audit row, before any NATS publish or Azure
// call, so cross-tenant probes neither fan out nor reveal the row exists.
// Job reads are tenant-scoped the same way.
//
// Idempotency rule: (tenantId, idempotencyKey) replays the original job — a
// double-click with the same key returns the same jobId and publishes to
// NATS exactly once. A key that already exists under a *different* tenant
// is a 409 (the caller supplied the key, so this reveals nothing).
//
// Action rule: clients may request `restart`, `shutdown`, `poweron`.
// `turnoff` (destructive) requires an admin caller AND the
// `x-second-verification: verified` header (second factor / confirm step);
// anything else is 403 and audited as `power.denied`.
//
// Dispatch rule (NATS subject + payload contract — owned by this task;
// agent/provision tasks conform):
//   subject: `hyperv.{hostId}.power`
//   payload: { jobId, tenantId, serverId, hostId, vmName, action,
//              idempotencyKey }
// NATS failures never lose the job: the row stays `queued` and the API
// answers 503 { jobId, jobState: "queued" } so the client retries with the
// same key (which then replays instead of duplicating).
// `provider=azure` servers go through the injected Azure function with the
// same job model; provider-internal errors are mapped to the neutral
// `power request failed` message (502) — subscription ids, resource groups
// and `rg-*` names must never reach the client.
//
// Audit rule: `power.request` on accept, `power.replay` on idempotent
// replay, `power.denied` on turnoff-gate refusal, `power.access-denied` on
// tenant denial, `power.queued-retry` when NATS is down, `power.failed`
// when the Azure branch fails.

const { HttpError } = require("./auth");

const CLIENT_ACTIONS = new Set(["restart", "shutdown", "poweron"]);
const ALL_ACTIONS = new Set(["restart", "shutdown", "poweron", "turnoff"]);

const SECOND_VERIFICATION_HEADER = "x-second-verification";
const SECOND_VERIFICATION_VALUE = "verified";

function powerSubject(hostId) {
  return `hyperv.${hostId}.power`;
}

function toPublicJob(row) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    serverId: row.serverId,
    type: row.type,
    action: row.type,
    state: row.state,
    currentStep: row.currentStep,
    idempotencyKey: row.idempotencyKey,
  };
}

// In-memory job table: same interface as the MySQL store. Test/dev only.
function createMemoryJobStore() {
  const jobs = [];
  const steps = [];
  let nextJobId = 1;
  let nextStepId = 1;
  return {
    kind: "memory",
    async findByKey(tenantId, key) {
      const row = jobs.find(
        (j) => j.tenantId === Number(tenantId) && j.idempotencyKey === String(key),
      );
      return row ? { ...row } : null;
    },
    async findByKeyAnyTenant(key) {
      const row = jobs.find((j) => j.idempotencyKey === String(key));
      return row ? { ...row } : null;
    },
    async findById(id) {
      const row = jobs.find((j) => j.id === Number(id));
      return row ? { ...row } : null;
    },
    async create({ tenantId, serverId, type, idempotencyKey, state = "queued" }) {
      const row = {
        id: nextJobId++,
        tenantId: Number(tenantId),
        serverId: Number(serverId),
        type,
        state,
        currentStep: 0,
        idempotencyKey: String(idempotencyKey),
      };
      jobs.push(row);
      steps.push({ id: nextStepId++, jobId: row.id, step: 0, state: "pending", log: "" });
      return { ...row };
    },
    async listSteps(jobId) {
      return steps
        .filter((s) => s.jobId === Number(jobId))
        .sort((a, b) => a.step - b.step)
        .map((s) => ({ ...s }));
    },
  };
}

function jobRowFromDb(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tenantId: Number(row.tenant_id),
    serverId: row.server_id == null ? null : Number(row.server_id),
    type: row.type,
    state: row.state,
    currentStep: Number(row.current_step),
    idempotencyKey: row.idempotency_key,
  };
}

// MySQL-backed job table over the foundation `jobs`/`job_steps` tables.
function createMysqlJobStore(pool) {
  return {
    kind: "mysql",
    async findByKey(tenantId, key) {
      const [rows] = await pool.query(
        "SELECT id, tenant_id, server_id, type, state, current_step, idempotency_key" +
          " FROM jobs WHERE tenant_id = ? AND idempotency_key = ?",
        [tenantId, key],
      );
      return jobRowFromDb(rows[0]);
    },
    async findByKeyAnyTenant(key) {
      const [rows] = await pool.query(
        "SELECT id, tenant_id, server_id, type, state, current_step, idempotency_key" +
          " FROM jobs WHERE idempotency_key = ?",
        [key],
      );
      return jobRowFromDb(rows[0]);
    },
    async findById(id) {
      const [rows] = await pool.query(
        "SELECT id, tenant_id, server_id, type, state, current_step, idempotency_key" +
          " FROM jobs WHERE id = ?",
        [id],
      );
      return jobRowFromDb(rows[0]);
    },
    async create({ tenantId, serverId, type, idempotencyKey, state = "queued" }) {
      const [res] = await pool.query(
        "INSERT INTO jobs (tenant_id, server_id, type, state, idempotency_key)" +
          " VALUES (?, ?, ?, ?, ?)",
        [tenantId, serverId, type, state, idempotencyKey],
      );
      await pool.query("INSERT INTO job_steps (job_id, step, state) VALUES (?, 0, 'pending')", [
        res.insertId,
      ]);
      return await this.findById(res.insertId);
    },
    async listSteps(jobId) {
      const [rows] = await pool.query(
        "SELECT id, job_id, step, state, log FROM job_steps WHERE job_id = ? ORDER BY step",
        [jobId],
      );
      return rows.map((r) => ({
        id: Number(r.id),
        jobId: Number(r.job_id),
        step: Number(r.step),
        state: r.state,
        log: r.log == null ? "" : String(r.log),
      }));
    },
  };
}

function createPower({ auth, serverStore, jobStore, nats, azure }) {
  if (!auth) throw new Error("createPower requires auth");
  if (!serverStore) throw new Error("createPower requires serverStore");
  if (!jobStore) throw new Error("createPower requires jobStore");

  // Default transports: no real NATS/Azure client is a dependency of this
  // task, so production wires them in via createApp options. With no NATS
  // the publish throws and the job stays queued (503 path); with no Azure
  // function the azure branch fails neutral (502 path).
  const bus = nats || {
    async publish() {
      throw new Error("nats unavailable");
    },
  };
  const azureCall =
    azure ||
    (async () => {
      throw new Error("azure unavailable");
    });

  function cleanKey(value) {
    const key = String(value === undefined ? "" : value).trim();
    if (!key) throw new HttpError(400, "idempotencyKey is required");
    if (key.length > 64) throw new HttpError(400, "idempotencyKey too long");
    return key;
  }

  async function requestPower(caller, serverId, { action, idempotencyKey } = {}, opts = {}) {
    if (!ALL_ACTIONS.has(action)) {
      throw new HttpError(400, `unsupported action: ${String(action)}`);
    }
    const key = cleanKey(idempotencyKey);

    const numId = Number(serverId);
    const server =
      Number.isInteger(numId) && numId > 0 ? await serverStore.findById(numId) : null;
    if (!server || server.tenantId !== Number(caller.tenantId)) {
      await auth.audit("power.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `server:${String(serverId)}`,
      });
      throw new HttpError(404, "server not found");
    }

    if (action === "turnoff") {
      const secondFactor = opts.secondVerification === true;
      if (!caller.isAdmin || !secondFactor) {
        await auth.audit("power.denied", {
          tenantId: caller.tenantId,
          actorId: caller.userId,
          target: `server:${server.id}`,
        });
        throw new HttpError(403, "turnoff requires admin and second verification");
      }
    }

    const existing = await jobStore.findByKey(caller.tenantId, key);
    if (existing) {
      await auth.audit("power.replay", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${existing.id}`,
      });
      return { job: toPublicJob(existing), replayed: true, dispatch: "replayed" };
    }
    const foreign = await jobStore.findByKeyAnyTenant(key);
    if (foreign) {
      throw new HttpError(409, "idempotencyKey already in use");
    }

    const job = await jobStore.create({
      tenantId: caller.tenantId,
      serverId: server.id,
      type: action,
      idempotencyKey: key,
      state: "queued",
    });
    await auth.audit("power.request", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `server:${server.id}:job:${job.id}`,
    });

    if (server.provider === "azure") {
      try {
        await azureCall({ job, server, action });
      } catch (err) {
        // Neutral by construction: provider internals (subscription ids,
        // resource groups, rg-* names) are logged server-side only.
        // eslint-disable-next-line no-console
        console.error(`azure power failed: ${err && err.message}`);
        await auth.audit("power.failed", {
          tenantId: caller.tenantId,
          actorId: caller.userId,
          target: `job:${job.id}`,
        });
        throw new HttpError(502, "power request failed");
      }
      return { job: toPublicJob(job), replayed: false, dispatch: "azure" };
    }

    const payload = {
      jobId: job.id,
      tenantId: job.tenantId,
      serverId: server.id,
      hostId: server.hostId,
      vmName: server.vmName,
      action,
      idempotencyKey: key,
    };
    try {
      await bus.publish(powerSubject(server.hostId), payload);
    } catch (err) {
      await auth.audit("power.queued-retry", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${job.id}`,
      });
      const retry = new HttpError(
        503,
        "queue unavailable; job queued for retry",
        "queued-retry",
      );
      retry.detail = { jobId: job.id, jobState: "queued" };
      throw retry;
    }
    return { job: toPublicJob(job), replayed: false, dispatch: "nats" };
  }

  async function getJob(caller, id) {
    const numId = Number(id);
    const row = Number.isInteger(numId) && numId > 0 ? await jobStore.findById(numId) : null;
    if (!row || row.tenantId !== Number(caller.tenantId)) {
      await auth.audit("power.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${String(id)}`,
      });
      throw new HttpError(404, "job not found");
    }
    await auth.audit("power.get", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${row.id}`,
    });
    return toPublicJob(row);
  }

  async function getJobLogs(caller, id) {
    const job = await getJob(caller, id);
    const rows = await jobStore.listSteps(job.id);
    return rows.map((s) => ({ step: s.step, state: s.state, log: s.log }));
  }

  return {
    requestPower,
    getJob,
    getJobLogs,
    powerSubject,
    SECOND_VERIFICATION_HEADER,
    SECOND_VERIFICATION_VALUE,
  };
}

module.exports = {
  CLIENT_ACTIONS,
  ALL_ACTIONS,
  SECOND_VERIFICATION_HEADER,
  SECOND_VERIFICATION_VALUE,
  powerSubject,
  createMemoryJobStore,
  createMysqlJobStore,
  createPower,
};
