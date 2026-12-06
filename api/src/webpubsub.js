"use strict";

// Task 2 (WebPubSub migration): Azure Web PubSub transport + Event Handler
// webhook receiver.
//
// Transport: `createWebPubSubTransport(sdkClient)` implements the Task 1
// interface (`sendToHost` + `publish`) over the Web PubSub server SDK:
//   - `sendToHost({ hostId, message })` sends to group `hyperv.{hostId}`.
//   - `publish(subject, payload)` maps the provision host leg
//     (`hyperv.{hostId}.events`) to the same group send; the
//     `jobs.{jobId}.steps` leg stays API-side (web clients read
//     `GET /jobs/:id[/logs]`, fed by this webhook), so it is acknowledged
//     without a group send. Anything else throws.
// `sdkClient` is the injected SDK surface `{ sendToGroup(group, message) }`
// (real client: WebPubSubServiceClient). Hermetic tests inject a fake;
// with no client, sends throw so power dispatch stays `queued` (503 path).
// `usage()` reports counters for the Task 5 health/caps report.
//
// Webhook: `createWebhook({ jobStore, audit, getSecret })` validates the
// shared hook secret (env `WEBPUBSUB_HOOK_SECRET`, timing-safe compare,
// fail-closed when unconfigured) and applies agent step events via
// `saveStep` + monotonic `setCurrentStep`. Dedupe is on
// `(jobId, step, nonce)` in a process-local set (bounded by
// MAX_SEEN_NONCES with FIFO eviction); the store upsert keeps
// nonce-less redelivery to one row per step. The API remains the only
// writer to job state. Multi-instance deployments need a DB-backed nonce
// store (Task 4/5 concern).

const crypto = require("node:crypto");
const { requireHostId } = require("./transport");

const HOOK_SECRET_ENV = "WEBPUBSUB_HOOK_SECRET";
const HOOK_SECRET_HEADER = "x-webpubsub-secret";
const CONNECTION_STRING_ENV = "WEBPUBSUB_CONNECTION_STRING";
const HUB_ENV = "WEBPUBSUB_HUB";
// Process-local dedupe cap: a Set grows one entry per distinct nonce, so
// bound it (FIFO eviction — Set preserves insertion order). Evicted nonces
// only lose the in-memory fast path; the store upsert still keeps step
// rows singular. Multi-instance deployments need a DB-backed nonce store.
const MAX_SEEN_NONCES = 5000;

function groupFor(hostId) {
  return `hyperv.${requireHostId(hostId)}`;
}

// Task 5 fix round 1: real data-plane send client behind the transport's
// `{ sendToGroup(group, message) }` surface. Reads connection config at
// call time (not construction) so late-set env still applies. The SDK is
// lazily required, mirroring negotiate.js: without `@azure/web-pubsub`
// installed or without env configured, construction throws a
// plain-language error (fail fast at boot, never a silent no-op sender).
// Sends carry the dispatch payload object; the SDK serializes it as JSON.
function connectionFromEnv(env = process.env) {
  const connectionString =
    env && typeof env[CONNECTION_STRING_ENV] === "string"
      ? env[CONNECTION_STRING_ENV].trim()
      : "";
  const hub =
    env && typeof env[HUB_ENV] === "string" ? env[HUB_ENV].trim() : "";
  return { connectionString, hub };
}

function hasWebPubSubConfig(env = process.env) {
  return connectionFromEnv(env).connectionString !== "";
}

function createServiceSendClient(env = process.env) {
  const { connectionString, hub } = connectionFromEnv(env);
  if (!connectionString || !hub) {
    throw new Error(
      "webpubsub unavailable: WEBPUBSUB_CONNECTION_STRING/WEBPUBSUB_HUB not configured",
    );
  }
  let SDK;
  try {
    // eslint-disable-next-line global-require, import/no-unresolved
    SDK = require("@azure/web-pubsub");
  } catch {
    throw new Error("webpubsub unavailable: @azure/web-pubsub not installed");
  }
  const client = new SDK.WebPubSubServiceClient(connectionString, hub);
  return {
    async sendToGroup(group, message) {
      await client.group(String(group)).sendToAll(message);
    },
  };
}

function createWebPubSubTransport(sdkClient) {
  const sdk = sdkClient || {
    async sendToGroup() {
      throw new Error("webpubsub unavailable");
    },
  };
  if (typeof sdk.sendToGroup !== "function") {
    throw new Error("createWebPubSubTransport requires a client with sendToGroup");
  }
  const counters = { groupSends: 0, apiFanout: 0 };

  async function sendToGroup(group, message) {
    await sdk.sendToGroup(group, message);
    counters.groupSends += 1;
  }

  return {
    kind: "webpubsub",
    async sendToHost({ hostId, message } = {}) {
      await sendToGroup(groupFor(hostId), message);
    },
    async publish(subject, payload) {
      const name = String(subject);
      const hostLeg = /^hyperv\.(.+)\.events$/.exec(name);
      if (hostLeg) {
        await sendToGroup(groupFor(hostLeg[1]), payload);
        return { delivered: "group" };
      }
      if (/^jobs\.[^.]+\.steps$/.test(name)) {
        counters.apiFanout += 1;
        return { delivered: "api" };
      }
      throw new Error(`unsupported webpubsub subject: ${name}`);
    },
    usage() {
      return { ...counters };
    },
  };
}

function hookSecretFromEnv(env = process.env) {
  const value = env ? env[HOOK_SECRET_ENV] : "";
  return typeof value === "string" ? value : "";
}

// Azure Event Handler delivery shapes (Task 4 carried ruling 1):
//
//   - Validation handshake: Azure sends `OPTIONS /hooks/webpubsub` with a
//     `WebHook-Request-Origin` header and requires a 200 echoing it back
//     via `WebHook-Allowed-Origin` (no secret — handled in app.js, not
//     here, because this handle() only sees POST bodies).
//   - CloudEvents envelope: `{ eventName, data }` (or `{ type, data }` for
//     spec-shaped deliveries). `data` is unwrapped and applied as the step
//     event; a string `data` is JSON-parsed. System events whose name
//     mentions `connected`/`disconnected`
//     (e.g. `Microsoft.SignalRService.ClientConnectionConnected`) are
//     connection lifecycle noise, not step events: they are acknowledged
//     (200 `ignored:true`) BEFORE the secret check — they carry no state
//     change, so answering them without a secret is safe and avoids 403
//     noise against Azure's own traffic.
//   - Raw `{ jobId, step, state }` bodies (no envelope) keep working for
//     tests and back-compat.

function unwrapEnvelope(evt) {
  if (!evt || typeof evt !== "object") return { kind: "raw", event: evt };
  const name =
    typeof evt.eventName === "string"
      ? evt.eventName
      : typeof evt.type === "string"
        ? evt.type
        : null;
  if (name === null) return { kind: "raw", event: evt };
  if (/connected|disconnected/i.test(name)) return { kind: "system", name };
  if (evt.data === undefined) return { kind: "raw", event: evt };
  let data = evt.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return { kind: "bad", name, error: "event data is not valid JSON" };
    }
  }
  return { kind: "data", name, event: data };
}

// Timing-safe equality that never throws on length mismatch: compare
// sha256 digests (fixed length). An empty expected secret never matches
// (fail closed when unconfigured).
function secretsEqual(provided, expected) {
  const a = String(provided === undefined || provided === null ? "" : provided);
  const b = String(expected === undefined || expected === null ? "" : expected);
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return b.length > 0 && crypto.timingSafeEqual(digestA, digestB);
}

function createWebhook({ jobStore, audit, getSecret } = {}) {
  if (!jobStore) throw new Error("createWebhook requires jobStore");
  if (typeof jobStore.saveStep !== "function") {
    throw new Error("createWebhook requires jobStore.saveStep");
  }
  const doAudit =
    audit ||
    (async () => {
      throw new Error("audit unavailable");
    });
  const readSecret = typeof getSecret === "function" ? getSecret : () => hookSecretFromEnv();
  // Process-local dedupe set. Survives duplicate Event Handler delivery
  // within one instance; DB upsert keeps step rows singular regardless.
  const seen = new Set();

  async function handle(providedSecret, event = {}) {
    const raw = event && typeof event === "object" ? event : {};
    const unwrapped = unwrapEnvelope(raw);
    if (unwrapped.kind === "system") {
      // Connection lifecycle noise: acknowledge without touching the secret
      // or the job store (no state change is possible here).
      return { status: 200, body: { ok: true, ignored: true, event: unwrapped.name } };
    }
    if (unwrapped.kind === "bad") {
      return { status: 400, body: { error: unwrapped.error, message: unwrapped.error } };
    }
    const evt = unwrapped.event && typeof unwrapped.event === "object" ? unwrapped.event : {};
    const expected = readSecret();
    if (!secretsEqual(providedSecret, expected)) {
      await doAudit("webhook.denied", {
        actorId: null,
        target: `job:${evt.jobId === undefined ? "unknown" : String(evt.jobId)}`,
      });
      return { status: 403, body: { error: "forbidden", message: "forbidden" } };
    }
    const jobId = Number(evt.jobId);
    const step = Number(evt.step);
    if (
      !Number.isInteger(jobId) ||
      jobId <= 0 ||
      !Number.isInteger(step) ||
      step < 0 ||
      typeof evt.state !== "string" ||
      evt.state.length === 0
    ) {
      return {
        status: 400,
        body: { error: "jobId, step and state are required", message: "jobId, step and state are required" },
      };
    }
    const job = typeof jobStore.findById === "function" ? await jobStore.findById(jobId) : null;
    if (!job) {
      return { status: 404, body: { error: "job not found", message: "job not found" } };
    }
    const nonce = evt.nonce === undefined || evt.nonce === null ? "" : String(evt.nonce);
    const dedupeKey = nonce ? `${jobId}:${step}:${nonce}` : null;
    if (dedupeKey) {
      if (seen.has(dedupeKey)) {
        return { status: 200, body: { ok: true, deduped: true, jobId, step, state: evt.state } };
      }
      // Reserve synchronously: concurrent same-nonce deliveries collapse to
      // one apply even though the awaits below yield. Released on failure so
      // a failed apply can be retried by redelivery.
      seen.add(dedupeKey);
      if (seen.size > MAX_SEEN_NONCES) {
        // FIFO eviction: the oldest inserted key is first in iteration order.
        const oldest = seen.values().next().value;
        seen.delete(oldest);
      }
    }
    try {
      await jobStore.saveStep(jobId, step, evt.state, evt.log === undefined ? "" : String(evt.log));
      if (Number(job.currentStep ?? 0) < step && typeof jobStore.setCurrentStep === "function") {
        await jobStore.setCurrentStep(jobId, step);
      }
    } catch (err) {
      if (dedupeKey) seen.delete(dedupeKey);
      throw err;
    }
    return { status: 200, body: { ok: true, jobId, step, state: evt.state } };
  }

  return { handle };
}

module.exports = {
  HOOK_SECRET_ENV,
  HOOK_SECRET_HEADER,
  MAX_SEEN_NONCES,
  groupFor,
  createWebPubSubTransport,
  connectionFromEnv,
  hasWebPubSubConfig,
  createServiceSendClient,
  hookSecretFromEnv,
  secretsEqual,
  createWebhook,
};
