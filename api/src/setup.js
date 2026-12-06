"use strict";

// Task 4 (WebPubSub migration): first setup with health check + auto-fix,
// degraded mode. Fix round 1: MySQL persistence, provision/retry gating,
// real Azure management SDK default, env cleanup on reset.
//
// `createSetup({ audit, createManager, generateSecret, initial, store })`
// owns the singleton setup state behind `POST /admin/setup` and
// `GET /admin/health` (route wiring lives in api/src/app.js per the
// foundation-plan ruling: app.js owns wiring only, all logic here).
//
// Flow (`setupCredentials(body, actor)`):
//   1. Validate `subscriptionId`, `tenantId`, `clientSecret`, `apiPublicUrl`
//      (all required; `apiPublicUrl` must be an http(s) URL) -> 400 with a
//      plain-language message otherwise. `hostSecret` provisioning is NOT
//      this task's scope (Task 3 owns it: docs/webpubsub-host-install.md) —
//      only these four Azure-side values are accepted or stored.
//   2. `checkSubscription()` — the subscription must be reachable, else 400.
//   3. `ensureHub(hub)` — creates the hub when missing (fix `hub-created`).
//      With the real manager the *service* is ensured and the logical hub
//      named `hub` is addressed by the handler step below.
//   4. Generate the Event Handler hook secret, `ensureEventHandler(url)`
//      for `{apiPublicUrl}/hooks/webpubsub?secret=<hookSecret>` (fix
//      `event-handler-updated`). The secret is mirrored to
//      `process.env.WEBPUBSUB_HOOK_SECRET` (the env half of "env/vault"; a
//      real vault write is a follow-up) — the value is never echoed back in
//      any response or audit row. Rotation is a re-run of this setup: a
//      fresh secret is minted, registered, and verified every time.
//   5. `testRoundTrip(expectedUrl)` — asserts the hub's handler URL is
//      SIGNED (carries a non-empty `secret` query param) and exactly
//      matches the URL just registered (secret-less or mismatched handler
//      -> 400, instance stays degraded). Failure is 400, plain language.
//   Every applied fix writes a `setup.fixed` audit row; success writes
//   `setup.ok`, failure `setup.failed`, non-admin attempts `setup.denied`.
//   `clientSecret` is never persisted anywhere and never appears in
//   responses or audits.
//
// `createManager({ subscriptionId, tenantId, clientSecret, hub })` is the
// injected Azure management seam (`checkSubscription`, `ensureHub`,
// `ensureEventHandler`, `testRoundTrip`); hermetic tests inject a fake.
// The default is the REAL management client (`@azure/arm-webpubsub` +
// `@azure/identity`, lazily required so a pruned install fails with a
// plain-language error instead of crashing at require time):
//   - Credential: `ClientSecretCredential(tenantId, AZURE_CLIENT_ID,
//     clientSecret)` when `AZURE_CLIENT_ID` is set, else
//     `DefaultAzureCredential()` (managed identity / env / CLI).
//   - Service resource: `WEBPUBSUB_NAME` (default: the hub name), resource
//     group `WEBPUBSUB_RESOURCE_GROUP` (required — missing RG fails fast
//     with a plain message before any network call), location
//     `WEBPUBSUB_LOCATION` (default `eastus`), SKU `WEBPUBSUB_SKU`
//     (default `Standard_S1`).
//   - The handler entry owns the hub's `eventHandlers` list (single entry:
//     `urlTemplate` = the API URL, all user events + connected/disconnected
//     system events, which the webhook acknowledges and ignores).
//
// Degraded mode: `isReady()` is `configured && healthy`. While not ready,
// app.js answers power/provision/retry with 503 (viewing stays available)
// so a half-configured instance cannot dispatch into a broken transport.
// The web power components consume the 503 `degraded` flag; the setup
// component routes admins to /setup while `configured` is false.
//
// Persistence: `store` follows the existing store pattern
// (`createMemorySetupStore` / `createMysqlSetupStore(pool)`). Every
// mutation (setup success, setup failure, markUnhealthy, reset) is saved;
// `restore()` loads the last snapshot (state AND hookSecret) back on boot,
// re-mirroring the secret to env. app.js uses the MySQL store whenever the
// auth pool is present and calls `restore()` at construction (index.js
// awaits `setup.restored` before listening); without a pool the memory
// store applies — single-process only, state lost on restart (v1 limit,
// documented). The operator clientSecret is never written to any store.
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

// In-memory setup snapshot store. Test/dev fallback only: single-process,
// lost on restart — which is why app.js prefers the MySQL store whenever
// the auth pool is present.
function createMemorySetupStore() {
  let snapshot = null;
  return {
    kind: "memory",
    async load() {
      return snapshot
        ? { state: { ...snapshot.state }, hookSecret: snapshot.hookSecret }
        : null;
    },
    async save(next) {
      snapshot = next
        ? { state: { ...next.state }, hookSecret: next.hookSecret ?? null }
        : null;
    },
  };
}

function rowToSnapshot(row) {
  if (!row) return null;
  let checks = null;
  let fixed = null;
  try {
    checks = row.checks_json == null ? null : JSON.parse(row.checks_json);
  } catch {
    checks = null;
  }
  try {
    fixed = row.fixed_json == null ? null : JSON.parse(row.fixed_json);
  } catch {
    fixed = null;
  }
  return {
    state: {
      configured: row.configured === 1,
      healthy: row.healthy === 1,
      degraded: row.degraded !== 0,
      subscriptionId: row.subscription_id,
      tenantId: row.tenant_id,
      apiPublicUrl: row.api_public_url,
      hub: row.hub,
      eventHandlerConfigured: row.event_handler_configured === 1,
      fixed: Array.isArray(fixed) ? fixed : [],
      checks:
        checks && typeof checks === "object"
          ? { ...blankState().checks, ...checks }
          : { ...blankState().checks },
      lastError: row.last_error,
      updatedAt:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : (row.updated_at ?? null),
    },
    hookSecret: typeof row.hook_secret === "string" ? row.hook_secret : null,
  };
}

// MySQL-backed setup snapshot over the `setup_state` singleton row
// (api/src/db/migrate-setup.js). Same interface as the memory store.
function createMysqlSetupStore(pool) {
  if (!pool) throw new Error("createMysqlSetupStore requires a pool");
  return {
    kind: "mysql",
    async load() {
      const [rows] = await pool.query(
        "SELECT configured, healthy, degraded, subscription_id, tenant_id," +
          " api_public_url, hub, hook_secret, event_handler_configured," +
          " checks_json, fixed_json, last_error, updated_at" +
          " FROM setup_state WHERE id = 1",
      );
      return rowToSnapshot(rows[0] || null);
    },
    async save(snapshot) {
      if (!snapshot) {
        await pool.query("DELETE FROM setup_state WHERE id = 1");
        return;
      }
      const s = snapshot.state || {};
      await pool.query(
        "INSERT INTO setup_state (id, configured, healthy, degraded," +
          " subscription_id, tenant_id, api_public_url, hub, hook_secret," +
          " event_handler_configured, checks_json, fixed_json, last_error, updated_at)" +
          " VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)" +
          " ON DUPLICATE KEY UPDATE configured = VALUES(configured)," +
          " healthy = VALUES(healthy), degraded = VALUES(degraded)," +
          " subscription_id = VALUES(subscription_id), tenant_id = VALUES(tenant_id)," +
          " api_public_url = VALUES(api_public_url), hub = VALUES(hub)," +
          " hook_secret = VALUES(hook_secret)," +
          " event_handler_configured = VALUES(event_handler_configured)," +
          " checks_json = VALUES(checks_json), fixed_json = VALUES(fixed_json)," +
          " last_error = VALUES(last_error), updated_at = VALUES(updated_at)",
        [
          s.configured ? 1 : 0,
          s.healthy ? 1 : 0,
          s.degraded ? 1 : 0,
          s.subscriptionId ?? null,
          s.tenantId ?? null,
          s.apiPublicUrl ?? null,
          s.hub ?? null,
          snapshot.hookSecret ?? null,
          s.eventHandlerConfigured ? 1 : 0,
          JSON.stringify(s.checks ?? {}),
          JSON.stringify(s.fixed ?? []),
          s.lastError ?? null,
          s.updatedAt ?? null,
        ],
      );
    },
  };
}

function isNotFound(err) {
  if (!err) return false;
  return err.statusCode === 404 || err.code === "ResourceNotFound";
}

// Production management client over the real Azure SDK (lazy-required: a
// pruned install fails with a plain-language error, never a require crash).
// `creds.hub` is the logical hub; the service resource name is
// WEBPUBSUB_NAME (default: the hub name) in WEBPUBSUB_RESOURCE_GROUP.
function defaultCreateManager(creds = {}) {
  const resourceGroup = cleanField(process.env.WEBPUBSUB_RESOURCE_GROUP);
  if (!resourceGroup) {
    throw new Error(
      "web pubsub resource group is not configured: set WEBPUBSUB_RESOURCE_GROUP",
    );
  }
  const subscriptionId = cleanField(creds.subscriptionId);
  const tenantId = cleanField(creds.tenantId);
  const clientSecret = cleanField(creds.clientSecret);
  const hub = cleanField(creds.hub) || DEFAULT_HUB;
  const serviceName = cleanField(process.env.WEBPUBSUB_NAME) || hub;

  async function loadClient() {
    let mgmt;
    let identity;
    try {
      // eslint-disable-next-line global-require, import/no-unresolved
      mgmt = require("@azure/arm-webpubsub");
      // eslint-disable-next-line global-require, import/no-unresolved
      identity = require("@azure/identity");
    } catch {
      throw new Error(
        "azure management SDK is not installed: npm install @azure/arm-webpubsub @azure/identity",
      );
    }
    const clientId = cleanField(process.env.AZURE_CLIENT_ID);
    const credential = clientId
      ? new identity.ClientSecretCredential(tenantId, clientId, clientSecret)
      : new identity.DefaultAzureCredential();
    return new mgmt.WebPubSubManagementClient(credential, subscriptionId);
  }

  return {
    async checkSubscription() {
      const client = await loadClient();
      // Read one page: auth/subscription failures throw here, before any
      // mutation is attempted.
      const iter = client.webPubSub.listBySubscription();
      await iter.next();
    },
    async ensureHub() {
      const client = await loadClient();
      try {
        await client.webPubSub.get(resourceGroup, serviceName);
        return { created: false };
      } catch (err) {
        if (!isNotFound(err)) throw err;
        const location = cleanField(process.env.WEBPUBSUB_LOCATION) || "eastus";
        const skuName = cleanField(process.env.WEBPUBSUB_SKU) || "Standard_S1";
        await client.webPubSub.beginCreateOrUpdateAndWait(resourceGroup, serviceName, {
          location,
          sku: {
            name: skuName,
            tier: skuName.toLowerCase().startsWith("free") ? "Free" : "Standard",
            capacity: 1,
          },
        });
        return { created: true };
      }
    },
    async ensureEventHandler(url) {
      const client = await loadClient();
      let current = null;
      try {
        current = await client.webPubSubHubs.get(hub, resourceGroup, serviceName);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      const existing =
        (current && current.properties && current.properties.eventHandlers) || [];
      if (
        current &&
        existing.some((h) => h && h.urlTemplate === url)
      ) {
        return { updated: false };
      }
      // Setup owns the hub's eventHandlers list (single entry): the URL
      // carries a fresh secret per setup, so stale entries are replaced,
      // not merged.
      await client.webPubSubHubs.beginCreateOrUpdateAndWait(hub, resourceGroup, serviceName, {
        properties: {
          eventHandlers: [
            {
              urlTemplate: url,
              userEventPattern: "*",
              systemEvents: ["connected", "disconnected"],
            },
          ],
        },
      });
      return { updated: true };
    },
    // The handler URL must be SIGNED: it carries the fresh hook secret as
    // a `secret` query param (urlTemplate may contain {hub}/{event}
    // placeholders, so the check is a query-param regex, not a URL parse),
    // and — when the caller passes the URL it just registered — it must
    // match it exactly. A secret-less or mismatched handler fails the
    // round trip so setup stays degraded instead of going live deaf.
    async testRoundTrip(expectedUrl) {
      const client = await loadClient();
      const hubSettings = await client.webPubSubHubs.get(hub, resourceGroup, serviceName);
      const handlers =
        (hubSettings && hubSettings.properties && hubSettings.properties.eventHandlers) || [];
      const ours = handlers.filter(
        (h) =>
          h &&
          typeof h.urlTemplate === "string" &&
          h.urlTemplate.includes("/hooks/webpubsub"),
      );
      if (ours.length === 0) {
        throw new Error("event handler url is not set on the hub after configuration");
      }
      const signed = ours.filter((h) => /[?&]secret=[^&]+/.test(h.urlTemplate));
      if (signed.length === 0) {
        throw new Error("event handler url is not signed: missing secret query parameter");
      }
      if (expectedUrl !== undefined && !signed.some((h) => h.urlTemplate === expectedUrl)) {
        throw new Error("event handler url does not match the expected signed url");
      }
    },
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

function mirrorHookSecretEnv(secret) {
  try {
    if (secret) process.env[HOOK_SECRET_ENV] = secret;
  } catch {
    // Non-writable env (locked down runtime): the in-process secret still
    // applies via getHookSecret(); verification does not depend on this
    // write succeeding.
  }
}

function clearHookSecretEnv() {
  try {
    delete process.env[HOOK_SECRET_ENV];
  } catch {
    // Best effort: the in-process secret is cleared regardless.
  }
}

function createSetup({ audit, createManager, generateSecret, initial, store } = {}) {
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
  const setupStore = store || createMemorySetupStore();

  const state = { ...blankState(), ...(initial && typeof initial === "object" ? initial : {}) };
  // `initial` is the non-DB restore path (last known-good snapshot passed
  // back on boot): pick up its hookSecret too, not just the state fields.
  let hookSecret =
    initial && typeof initial.hookSecret === "string" && initial.hookSecret !== ""
      ? initial.hookSecret
      : null;
  if (hookSecret) mirrorHookSecretEnv(hookSecret);

  function snapshot() {
    return { state: { ...state }, hookSecret };
  }

  // Best-effort persistence: a DB blip must never turn a healthy setup into
  // a 500 — in-memory truth wins for this process, the next mutation (or
  // boot restore) reconciles.
  async function persist() {
    try {
      await setupStore.save(snapshot());
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`setup persist failed: ${err && err.message}`);
    }
  }

  function applySnapshot(snap) {
    if (!snap || typeof snap !== "object") return false;
    const src = snap.state && typeof snap.state === "object" ? snap.state : null;
    if (!src) return false;
    const fresh = blankState();
    for (const key of Object.keys(fresh)) {
      if (src[key] !== undefined) state[key] = src[key];
    }
    state.checks = { ...fresh.checks, ...(src.checks || {}) };
    state.fixed = Array.isArray(src.fixed) ? [...src.fixed] : [];
    hookSecret = typeof snap.hookSecret === "string" && snap.hookSecret !== "" ? snap.hookSecret : null;
    if (hookSecret) {
      mirrorHookSecretEnv(hookSecret);
    }
    return true;
  }

  // Boot restore: load the last snapshot (state AND hookSecret) from the
  // store. Returns true when a snapshot was applied. Never throws — a
  // missing row or down DB boots unconfigured (blocking) instead of
  // crashing the process.
  async function restore() {
    let snap = null;
    try {
      snap = await setupStore.load();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`setup restore failed: ${err && err.message}`);
      return false;
    }
    if (!snap) return false;
    return applySnapshot(snap);
  }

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

  async function markUnhealthy(reason) {
    state.healthy = false;
    state.degraded = true;
    state.lastError = cleanField(reason) || "marked unhealthy";
    state.updatedAt = new Date().toISOString();
    await persist();
  }

  async function reset() {
    const fresh = blankState();
    for (const key of Object.keys(fresh)) state[key] = fresh[key];
    hookSecret = null;
    // Explicit reset drops the credential everywhere: in-process, store,
    // and env (a stale env secret must not keep verifying deliveries for
    // an unconfigured instance).
    clearHookSecretEnv();
    await persist();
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
    let manager;
    try {
      manager = makeManager({ subscriptionId, tenantId, clientSecret, hub });
    } catch (err) {
      await failEarly(
        `setup cannot reach azure: ${err && err.message}`,
        err,
        actorId,
        tenantIdOf,
        subscriptionId,
      );
    }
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
      await persist();
      await doAudit("setup.failed", { tenantId: tenantIdOf, actorId, target: `subscription:${subscriptionId}` });
      throw new HttpError(400, message);
    }

    async function failEarly(message, cause, failActorId, failTenantId, failSubscriptionId) {
      if (cause) {
        // eslint-disable-next-line no-console
        console.error(`setup failed: ${cause && cause.message}`);
      }
      state.configured = false;
      state.healthy = false;
      state.degraded = true;
      state.lastError = message;
      state.updatedAt = new Date().toISOString();
      await persist();
      await doAudit("setup.failed", {
        tenantId: failTenantId,
        actorId: failActorId,
        target: `subscription:${failSubscriptionId}`,
      });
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

    // 4. End-to-end round trip: the registered handler URL must read back
    // signed and identical to what was just registered.
    try {
      await manager.testRoundTrip(eventHandlerUrl);
      checks.roundTrip = "ok";
    } catch (err) {
      await fail("roundTrip", `setup test round-trip failed: ${err && err.message}`, err);
    }

    // Commit only after every check passes: a failed setup never flips the
    // instance to configured (it stays degraded/blocking).
    hookSecret = secret;
    mirrorHookSecretEnv(secret);
    state.configured = true;
    state.healthy = true;
    state.degraded = false;
    state.subscriptionId = subscriptionId;
    state.tenantId = tenantId;
    state.apiPublicUrl = apiPublicUrl;
    state.hub = hub;
    state.eventHandlerConfigured = true;
    state.fixed = [...fixed];
    state.checks = { ...checks };
    state.lastError = null;
    state.updatedAt = new Date().toISOString();
    await persist();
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
    restore,
    store: setupStore,
  };
}

module.exports = {
  HUB_ENV,
  HOOK_SECRET_ENV,
  DEFAULT_HUB,
  hubFromEnv,
  defaultGenerateSecret,
  defaultCreateManager,
  createMemorySetupStore,
  createMysqlSetupStore,
  createSetup,
};
