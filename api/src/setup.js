"use strict";

// Task 4 (WebPubSub migration): first setup with health check + auto-fix,
// degraded mode.
//
// `createSetup({ audit, createManager, generateSecret, initial })` owns the
// singleton setup state behind `POST /admin/setup` and `GET /admin/health`
// (route wiring lives in api/src/app.js per the foundation-plan ruling:
// app.js owns wiring only, all logic here).
//
// Flow (`setupCredentials(body)`):
//   1. Validate `subscriptionId`, `tenantId`, `clientSecret`, `apiPublicUrl`
//      (all required; `apiPublicUrl` must be an http(s) URL) -> 400 with a
//      plain-language message otherwise. `hostSecret` provisioning is NOT
//      this task's scope (Task 3 owns it: docs/webpubsub-host-install.md) —
//      only these four Azure-side values are accepted or stored.
//   2. `checkSubscription()` — the subscription must be reachable, else 400.
//   3. `ensureHub(hub)` — creates the hub when missing (fix `hub-created`).
//   4. Generate the Event Handler hook secret, `ensureEventHandler(url)`
//      for `{apiPublicUrl}/hooks/webpubsub?secret=<hookSecret>` (fix
//      `event-handler-updated`), and store the secret to
//      `process.env.WEBPUBSUB_HOOK_SECRET` (the env half of "env/vault";
//      a real vault write is a follow-up — the value is never echoed back
//      in any response or audit row).
//   5. `testRoundTrip()` — failure is 400, plain language.
//   Every applied fix writes a `setup.fixed` audit row; success writes
//   `setup.ok`, failure `setup.failed`, non-admin attempts `setup.denied`.
//   `clientSecret` and the hook secret never appear in responses or audits.
//
// `createManager({ subscriptionId, tenantId, clientSecret })` is the
// injected Azure management seam (`checkSubscription`, `ensureHub`,
// `ensureEventHandler`, `testRoundTrip`). The default is fail-closed
// (plain-language error — the management SDK is a follow-up wire-up, same
// lazy-require pattern as negotiate.js); hermetic tests inject a fake.
//
// Degraded mode: `isReady()` is `configured && healthy`. While not ready,
// app.js answers power requests with 503 (viewing stays available) so a
// half-configured instance cannot dispatch into a broken transport. The web
// power components consume the 503 `degraded` flag; the setup component
// routes admins to /setup while `configured` is false.
//
// Persistence: v1 keeps this state process-local (memory — single VPS, one
// api replica). `initial` is the restore path: on boot, pass back the last
// known-good snapshot (from vault/env) instead of starting unconfigured.
// A multi-instance deployment needs a DB-backed row (follow-up).
// Shape: every health/setup response carries the same keys
// (`configured`, `healthy`, `degraded`, plus `checks`/`fixed`/`hub`) so
// unknown/unhealthy states never change shape on clients.

const crypto = require("node:crypto");
const { HttpError } = require("./auth");

const HUB_ENV = "WEBPUBSUB_HUB";
const HOOK_SECRET_ENV = "WEBPUBSUB_HOOK_SECRET";
const DEFAULT_HUB = "hyperv-hub";

function hubFromEnv(env = process.env) {
  const raw = env ? env[HUB_ENV] : "";
  return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : DEFAULT_HUB;
}

function blankState() {
  return {
    configured: false,
    healthy: false,
    degraded: true,
    subscriptionId: null,
    tenantId: null,
    hasClientSecret: false,
    apiPublicUrl: null,
    hub: null,
    eventHandlerConfigured: false,
    fixed: [],
    checks: {
      subscription: "unknown",
      hub: "unknown",
      eventHandler: "unknown",
      roundTrip: "unknown",
    },
    lastError: null,
    updatedAt: null,
  };
}

// Fail-closed default manager: without a wired management client (or the
// management SDK) setup cannot verify anything, so every step reports a
// plain-language error instead of pretending to check.
function defaultCreateManager() {
  const unavailable = async () => {
    throw new Error(
      "azure management client is not configured: wire createManager (or install the management SDK)",
    );
  };
  return {
    checkSubscription: unavailable,
    ensureHub: unavailable,
    ensureEventHandler: unavailable,
    testRoundTrip: unavailable,
  };
}

function defaultGenerateSecret() {
  return crypto.randomBytes(32).toString("hex");
}

function cleanField(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

function normalizePublicUrl(raw) {
  const text = cleanField(raw);
  if (!text) throw new HttpError(400, "apiPublicUrl is required");
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new HttpError(400, "apiPublicUrl must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, "apiPublicUrl must be a valid http(s) URL");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function createSetup({ audit, createManager, generateSecret, initial } = {}) {
  const doAudit =
    typeof audit === "function"
      ? audit
      : async () => {
          // Bare unit use: no audit sink. app.js always wires the store.
        };
  const makeManager =
    typeof createManager === "function" ? createManager : defaultCreateManager;
  const mintSecret =
    typeof generateSecret === "function" ? generateSecret : defaultGenerateSecret;

  const state = { ...blankState(), ...(initial && typeof initial === "object" ? initial : {}) };
  let hookSecret = null;

  function publicHealth(isAdmin = false) {
    const base = {
      configured: state.configured,
      healthy: state.healthy,
      degraded: state.degraded,
      hub: state.hub,
      checks: { ...state.checks },
      fixed: [...state.fixed],
      // lastError names the subscription under repair: admins see it (they
      // are configuring it); other callers get the degraded flag + checks
      // only (Azure-neutral responses, per the power.js precedent).
      lastError: isAdmin ? state.lastError : null,
      updatedAt: state.updatedAt,
    };
    return base;
  }

  function isReady() {
    return state.configured === true && state.healthy === true && state.degraded === false;
  }

  function getHookSecret() {
    return hookSecret;
  }

  function markUnhealthy(reason) {
    state.healthy = false;
    state.degraded = true;
    state.lastError = cleanField(reason) || "marked unhealthy";
    state.updatedAt = new Date().toISOString();
  }

  function reset() {
    const fresh = blankState();
    for (const key of Object.keys(fresh)) state[key] = fresh[key];
    hookSecret = null;
  }

  async function setupCredentials(body = {}, actor = {}) {
    const src = body && typeof body === "object" ? body : {};
    const actorId = actor.userId ?? null;
    const tenantIdOf = actor.tenantId ?? 1;
    const subscriptionId = cleanField(src.subscriptionId);
    const tenantId = cleanField(src.tenantId);
    const clientSecret = cleanField(src.clientSecret);
    if (!subscriptionId) throw new HttpError(400, "subscriptionId is required");
    if (!tenantId) throw new HttpError(400, "tenantId is required");
    if (!clientSecret) throw new HttpError(400, "clientSecret is required");
    // apiPublicUrl is required: the Event Handler URL is derived from it.
    const apiPublicUrl = normalizePublicUrl(src.apiPublicUrl);

    const hub = hubFromEnv();
    const manager = makeManager({ subscriptionId, tenantId, clientSecret });
    const fixed = [];
    const checks = { subscription: "unknown", hub: "unknown", eventHandler: "unknown", roundTrip: "unknown" };

    async function fail(check, message, cause) {
      checks[check] = "failed";
      if (cause) {
        // eslint-disable-next-line no-console
        console.error(`setup ${check} failed: ${cause && cause.message}`);
      }
      state.configured = false;
      state.healthy = false;
      state.degraded = true;
      state.fixed = [...fixed];
      state.checks = { ...checks };
      state.lastError = message;
      state.updatedAt = new Date().toISOString();
      await doAudit("setup.failed", { tenantId: tenantIdOf, actorId, target: `subscription:${subscriptionId}` });
      throw new HttpError(400, message);
    }

    // 1. Subscription reachable (never echo the secret, only the id the
    // operator supplied — the caller is the admin doing the configuring).
    try {
      await manager.checkSubscription();
      checks.subscription = "ok";
    } catch (err) {
      await fail(
        "subscription",
        `subscription ${subscriptionId} is not reachable: check the subscription ID and credentials`,
        err,
      );
    }

    // 2. Hub exists (auto-create when missing).
    try {
      const res = await manager.ensureHub(hub);
      checks.hub = "ok";
      if (res && res.created === true) {
        fixed.push("hub-created");
        await doAudit("setup.fixed", { tenantId: tenantIdOf, actorId, target: `hub:${hub}` });
      }
    } catch (err) {
      await fail("hub", `could not ensure the web pubsub hub "${hub}": ${err && err.message}`, err);
    }

    // 3. Event Handler URL points at this API, carrying a fresh hook secret.
    const secret = await mintSecret();
    const eventHandlerUrl = `${apiPublicUrl}/hooks/webpubsub?secret=${encodeURIComponent(secret)}`;
    try {
      const res = await manager.ensureEventHandler(eventHandlerUrl);
      checks.eventHandler = "ok";
      if (!res || res.updated !== false) {
        fixed.push("event-handler-updated");
        await doAudit("setup.fixed", { tenantId: tenantIdOf, actorId, target: `event-handler:${hub}` });
      }
    } catch (err) {
      await fail(
        "eventHandler",
        `could not set the event handler URL to ${apiPublicUrl}/hooks/webpubsub: ${err && err.message}`,
        err,
      );
    }

    // 4. End-to-end round trip.
    try {
      await manager.testRoundTrip();
      checks.roundTrip = "ok";
    } catch (err) {
      await fail("roundTrip", `setup test round-trip failed: ${err && err.message}`, err);
    }

    // Commit only after every check passes: a failed setup never flips the
    // instance to configured (it stays degraded/blocking).
    hookSecret = secret;
    // Env half of "env/vault": the Task 2 webhook reads
    // WEBPUBSUB_HOOK_SECRET at call time, so mirroring keeps verification
    // working in this process. A real vault write is a follow-up.
    try {
      process.env[HOOK_SECRET_ENV] = secret;
    } catch {
      // Non-writable env (locked down runtime): the in-process secret above
      // still applies via getHookSecret(); verification does not depend on
      // this write succeeding.
    }
    state.configured = true;
    state.healthy = true;
    state.degraded = false;
    state.subscriptionId = subscriptionId;
    state.tenantId = tenantId;
    state.hasClientSecret = true;
    state.apiPublicUrl = apiPublicUrl;
    state.hub = hub;
    state.eventHandlerConfigured = true;
    state.fixed = [...fixed];
    state.checks = { ...checks };
    state.lastError = null;
    state.updatedAt = new Date().toISOString();
    await doAudit("setup.ok", { tenantId: tenantIdOf, actorId, target: `subscription:${subscriptionId}` });

    return {
      configured: true,
      healthy: true,
      degraded: false,
      hub,
      fixed: [...fixed],
      checks: { ...checks },
    };
  }

  return {
    setupCredentials,
    getHealth: publicHealth,
    isReady,
    getHookSecret,
    markUnhealthy,
    reset,
  };
}

module.exports = {
  HUB_ENV,
  HOOK_SECRET_ENV,
  DEFAULT_HUB,
  hubFromEnv,
  defaultGenerateSecret,
  createSetup,
};
