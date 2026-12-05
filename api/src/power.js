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
// NATS exactly once. The key is bound to (tenant, server, action): reusing
// it for a different server or action is a 409, never a silent replay of
// the original. A key that already exists under a *different* tenant is
// also a 409 (the caller supplied the key, so this reveals nothing).
//
// Race rule: concurrent same-key requests can both miss the pre-read. The
// global UNIQUE(idempotency_key) admits exactly one create — the loser
// catches the duplicate-key error, re-reads, and replays. Exactly-once
// dispatch is enforced by claimDispatch (queued -> dispatching CAS): only
// the claim winner publishes; every loser pure-replays.
//
// Retry rule: a job stuck in `queued` (e.g. NATS was down on first attempt)
// is re-dispatched best-effort on retry with the same key. If NATS is still
// down the answer is 503 with the SAME jobId. A job already `dispatched`
// (or `dispatching` — hand-off in flight, possibly crashed) pure-replays
// and never publishes twice.
//
// Validation order: tenant gate (404) runs before action/key validation
// (400), so a foreign server never gets past the gate no matter what is
// posted. The 400 for a bad action is identical for every server id, so
// ordering action-then-key after the gate leaks nothing.
//
// Follow-up (schema): UNIQUE(idempotency_key) is global while replay scope
// is (tenantId, key). Cross-tenant key collision therefore 409s instead of
// creating an independent job. A future migration could scope the index per
// tenant (uq_jobs_tenant_key); until then this is fail-closed and safe.
//
// Action rule: clients may request `restart`, `shutdown`, `poweron`.
// `turnoff` (destructive) requires an admin caller AND a fresh step-up
// second factor: body.secondFactor is a recent OTP for the caller (see
// auth.verifySecondFactor — 10-min window, single-use, 5-try lock).
// The legacy `x-second-verification: verified` header is client-asserted
// and no longer grants anything: it is ignored, so a request carrying
// only the header is 403 unless a fresh secondFactor is also supplied.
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
// replay, `power.redispatch` when a queued job is re-dispatched on retry,
// `power.denied` on turnoff-gate refusal, `power.mismatch` on
// key-reuse-with-different-params, `power.access-denied` on tenant denial,
// `power.queued-retry` when NATS is down, `power.failed` when the Azure
// branch fails. Reads (`getJob`, `getJobLogs`) write no audit rows —
// denials still do — so log tailing cannot flood the audit table.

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
// create() enforces the global UNIQUE(idempotency_key) like MySQL (throws
// with code ER_DUP_ENTRY) so race handling can be exercised hermetically.
function duplicateKeyError() {
  return Object.assign(new Error("duplicate idempotency_key"), { code: "ER_DUP_ENTRY" });
}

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
      if (jobs.some((j) => j.idempotencyKey === String(idempotencyKey))) {
        throw duplicateKeyError();
      }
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
    // Atomic claim: only the queued -> dispatching transition succeeds, so
    // exactly one concurrent request owns the hand-off. Bodies are
    // synchronous (no awaits) so the check-and-set cannot interleave.
    async claimDispatch(jobId) {
      const row = jobs.find((j) => j.id === Number(jobId));
      if (!row || row.state !== "queued") return false;
      row.state = "dispatching";
      return true;
    },
    async setState(jobId, state) {
      const row = jobs.find((j) => j.id === Number(jobId));
      if (!row) return null;
      row.state = state;
      return { ...row };
    },
    async listSteps(jobId) {
      return steps
        .filter((s) => s.jobId === Number(jobId))
        .sort((a, b) => a.step - b.step)
        .map((s) => ({ ...s }));
    },
    // Task 3 (control-plane): upsert one job_steps row. Additive — power
    // flows never call it. UNIQUE(job_id, step) semantics: re-marking a
    // step overwrites instead of duplicating.
    async saveStep(jobId, step, state, log = "") {
      const num = Number(step);
      let row = steps.find((s) => s.jobId === Number(jobId) && s.step === num);
      if (!row) {
        row = { id: nextStepId++, jobId: Number(jobId), step: num, state, log: String(log ?? "") };
        steps.push(row);
      } else {
        row.state = state;
        row.log = String(log ?? "");
      }
      return { ...row };
    },
    async setCurrentStep(jobId, n) {
      const row = jobs.find((j) => j.id === Number(jobId));
      if (!row) return null;
      row.currentStep = Number(n);
      return { ...row };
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
  async function findById(id) {
    const [rows] = await pool.query(
      "SELECT id, tenant_id, server_id, type, state, current_step, idempotency_key" +
        " FROM jobs WHERE id = ?",
      [id],
    );
    return jobRowFromDb(rows[0]);
  }

  return {
    kind: "mysql",
    findById,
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
    async create({ tenantId, serverId, type, idempotencyKey, state = "queued" }) {
      const [res] = await pool.query(
        "INSERT INTO jobs (tenant_id, server_id, type, state, idempotency_key)" +
          " VALUES (?, ?, ?, ?, ?)",
        [tenantId, serverId, type, state, idempotencyKey],
      );
      await pool.query("INSERT INTO job_steps (job_id, step, state) VALUES (?, 0, 'pending')", [
        res.insertId,
      ]);
      return await findById(res.insertId);
    },
    // Atomic claim across processes: the UPDATE only matches a queued row,
    // so exactly one concurrent request owns the hand-off.
    async claimDispatch(jobId) {
      const [res] = await pool.query(
        "UPDATE jobs SET state = 'dispatching' WHERE id = ? AND state = 'queued'",
        [jobId],
      );
      return res.affectedRows === 1;
    },
    async setState(jobId, state) {
      await pool.query("UPDATE jobs SET state = ? WHERE id = ?", [state, jobId]);
      return await findById(jobId);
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
    // Task 3 (control-plane): upsert one job_steps row over the foundation
    // UNIQUE(job_id, step) index. Additive — power flows never call it.
    async saveStep(jobId, step, state, log = "") {
      await pool.query(
        "INSERT INTO job_steps (job_id, step, state, log) VALUES (?, ?, ?, ?)" +
          " ON DUPLICATE KEY UPDATE state = VALUES(state), log = VALUES(log)",
        [jobId, step, state, String(log ?? "")],
      );
      const [rows] = await pool.query(
        "SELECT id, job_id, step, state, log FROM job_steps WHERE job_id = ? AND step = ?",
        [jobId, step],
      );
      const r = rows[0];
      return {
        id: Number(r.id),
        jobId: Number(r.job_id),
        step: Number(r.step),
        state: r.state,
        log: r.log == null ? "" : String(r.log),
      };
    },
    async setCurrentStep(jobId, n) {
      await pool.query("UPDATE jobs SET current_step = ? WHERE id = ?", [n, jobId]);
      return await findById(jobId);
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

  function isDuplicateKeyError(err) {
    if (!err) return false;
    if (err.code === "ER_DUP_ENTRY" || err.errno === 1062) return true;
    return (
      typeof err.message === "string" &&
      /duplicate/i.test(err.message) &&
      /idempotency/i.test(err.message)
    );
  }

  function keyMismatch(existing, server, action) {
    return existing.serverId !== Number(server.id) || existing.type !== action;
  }

  async function rejectKeyMismatch(caller, existing) {
    await auth.audit("power.mismatch", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${existing.id}`,
    });
    throw new HttpError(409, "idempotencyKey already in use for a different request");
  }

  function failQueued(job) {
    const retry = new HttpError(503, "queue unavailable; job queued for retry", "queued-retry");
    retry.detail = { jobId: job.id, jobState: "queued" };
    throw retry;
  }

  // Single dispatch attempt for a claimed job. Leaves the job `queued` on
  // transport failure (retryable) and marks it `dispatched` once handed to
  // NATS/Azure. Azure errors are neutral by construction: provider
  // internals are logged server-side only.
  async function runDispatch(caller, job, server, action, key) {
    if (server.provider === "azure") {
      try {
        await azureCall({ job, server, action });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`azure power failed: ${err && err.message}`);
        await auth.audit("power.failed", {
          tenantId: caller.tenantId,
          actorId: caller.userId,
          target: `job:${job.id}`,
        });
        await jobStore.setState(job.id, "queued");
        throw new HttpError(502, "power request failed");
      }
      await jobStore.setState(job.id, "dispatched");
      return {
        job: { ...toPublicJob(job), state: "dispatched" },
        replayed: false,
        dispatch: "azure",
      };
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
      await jobStore.setState(job.id, "queued");
      failQueued(job);
    }
    await jobStore.setState(job.id, "dispatched");
    return {
      job: { ...toPublicJob(job), state: "dispatched" },
      replayed: false,
      dispatch: "nats",
    };
  }

  async function auditReplay(caller, existing) {
    await auth.audit("power.replay", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${existing.id}`,
    });
  }

  // Idempotent return for an already-known key: pure replay when the job
  // left `queued` (or another request owns the claim), best-effort
  // re-dispatch when it is still `queued`.
  async function redispatch(caller, existing, server, action, key) {
    if (existing.state !== "queued") {
      await auditReplay(caller, existing);
      return { job: toPublicJob(existing), replayed: true, dispatch: "replayed" };
    }
    const claimed = await jobStore.claimDispatch(existing.id);
    if (!claimed) {
      await auditReplay(caller, existing);
      return { job: toPublicJob(existing), replayed: true, dispatch: "replayed" };
    }
    const result = await runDispatch(caller, existing, server, action, key);
    await auth.audit("power.redispatch", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `job:${existing.id}`,
    });
    return { ...result, replayed: true };
  }

  async function requestPower(caller, serverId, { action, idempotencyKey, secondFactor } = {}) {
    // 1. Tenant gate FIRST: a foreign (or missing) server is 404 before any
    // other validation runs, and before any NATS publish or Azure call.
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

    // 2. Request validation (identical outcome for every server id, so the
    // gate-first order leaks nothing).
    if (!ALL_ACTIONS.has(action)) {
      throw new HttpError(400, `unsupported action: ${String(action)}`);
    }
    const key = cleanKey(idempotencyKey);

    // 3. Destructive-action gate: anything outside CLIENT_ACTIONS (i.e.
    // `turnoff`) needs an admin caller AND a fresh step-up second factor
    // (body.secondFactor, verified via auth.verifySecondFactor). The
    // legacy client-asserted header grants nothing and is ignored.
    if (!CLIENT_ACTIONS.has(action)) {
      let secondFactorOk = false;
      if (typeof auth.verifySecondFactor === "function") {
        try {
          await auth.verifySecondFactor(caller.userId, secondFactor);
          secondFactorOk = true;
        } catch (err) {
          if (err && err.status === 429) throw err;
          secondFactorOk = false;
        }
      }
      if (!caller.isAdmin || !secondFactorOk) {
        await auth.audit("power.denied", {
          tenantId: caller.tenantId,
          actorId: caller.userId,
          target: `server:${server.id}`,
        });
        throw new HttpError(403, "turnoff requires admin and fresh second factor");
      }
    }

    // 4. Idempotent replay — the key is bound to (tenant, server, action).
    const existing = await jobStore.findByKey(caller.tenantId, key);
    if (existing) {
      if (keyMismatch(existing, server, action)) await rejectKeyMismatch(caller, existing);
      return await redispatch(caller, existing, server, action, key);
    }
    const foreign = await jobStore.findByKeyAnyTenant(key);
    if (foreign && foreign.tenantId !== Number(caller.tenantId)) {
      throw new HttpError(409, "idempotencyKey already in use");
    }
    if (foreign) {
      // Same-tenant row created between the two reads (concurrent
      // double-click): fall through to the replay path.
      if (keyMismatch(foreign, server, action)) await rejectKeyMismatch(caller, foreign);
      return await redispatch(caller, foreign, server, action, key);
    }

    // 5. Create. Concurrent same-key requests can both pass step 4; the
    // global UNIQUE(idempotency_key) admits exactly one — the loser catches
    // the duplicate, re-reads, and replays without a second publish.
    let job;
    try {
      job = await jobStore.create({
        tenantId: caller.tenantId,
        serverId: server.id,
        type: action,
        idempotencyKey: key,
        state: "queued",
      });
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      const raced = await jobStore.findByKey(caller.tenantId, key);
      if (!raced) {
        throw new HttpError(409, "idempotencyKey already in use");
      }
      if (keyMismatch(raced, server, action)) await rejectKeyMismatch(caller, raced);
      return await redispatch(caller, raced, server, action, key);
    }
    await auth.audit("power.request", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `server:${server.id}:job:${job.id}`,
    });

    // 6. Dispatch exactly once: the claim admits a single owner even if a
    // racing request re-found this row first (it dispatches; we replay).
    const claimed = await jobStore.claimDispatch(job.id);
    if (!claimed) {
      await auditReplay(caller, job);
      const current = (await jobStore.findById(job.id)) || job;
      return { job: toPublicJob(current), replayed: true, dispatch: "replayed" };
    }
    return await runDispatch(caller, job, server, action, key);
  }

  async function getJob(caller, id) {
    const numId = Number(id);
    const row = Number.isInteger(numId) && numId > 0 ? await jobStore.findById(numId) : null;
    if (!row || row.tenantId !== Number(caller.tenantId)) {
      // Malformed ids (non-numeric, negative) audit here exactly like
      // missing jobs: fail-closed without revealing which. Flood risk is
      // bounded because requireAuth rejects unauthenticated callers before
      // this point, so only valid JWT holders can write these rows.
      await auth.audit("power.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `job:${String(id)}`,
      });
      throw new HttpError(404, "job not found");
    }
    // No success audit: job/log reads are high-frequency (polling, log
    // tailing) and must not flood the audit table. Denials still audit.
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
