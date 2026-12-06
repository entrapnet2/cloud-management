"use strict";

// Task 3: HTTP wiring for invite + email-code auth.
// Task 4: HTTP wiring for the server inventory (logic in servers.js).
// Ruling (foundation plan): /admin/invites lives here in auth.js/app.js.
// Plain node:http — no framework dependency. Later tasks consume
// requireAuth from api/src/auth.js.

const http = require("node:http");
const { createAuth, createMemoryStore, HttpError, TRUSTED_COOKIE_NAME, TRUSTED_TTL_SEC } = require("./auth");
const { createServers, createMemoryServerStore, createMysqlServerStore } = require("./servers");
const { createPower, createMemoryJobStore, createMysqlJobStore } = require("./power");
const { createProvision } = require("./provision");
const { createConnect, createMysqlTokenStore } = require("./connect");
const {
  createWebhook,
  createWebPubSubTransport,
  createServiceSendClient,
  hasWebPubSubConfig,
  hookSecretFromEnv,
  HOOK_SECRET_HEADER,
} = require("./webpubsub");
const { createMemoryTransport, createNatsTransport } = require("./transport");
const { createNegotiator, hostsFromEnv } = require("./negotiate");
const { createSetup, createMemorySetupStore, createMysqlSetupStore } = require("./setup");

function defaultAuth() {
  // Production (Docker compose) sets MYSQL_HOST: use the DB-backed store so
  // all auth state lives in MySQL. Without it (bare dev/test), fall back to
  // the in-memory store. Tests always inject an explicit auth instance.
  if (process.env.MYSQL_HOST) {
    const { createPool, createMysqlStore } = require("./db/mysql-store");
    const pool = createPool();
    return createAuth({ store: createMysqlStore(pool) });
  }
  return createAuth({ store: createMemoryStore() });
}

const BODY_LIMIT_BYTES = 1024 * 1024;

// Task 5 (WebPubSub migration): Free-tier usage reporting for
// GET /admin/health. Counters come from the Task 2 transport's usage()
// ({ groupSends, apiFanout }); transports without counters (NATS fallback,
// memory) report 0 messages. `connections` is a best-effort capacity
// proxy — hosts connect to Azure directly, so the API never sees the live
// sockets; each configured host holds ~1 WebSocket when online.
// Task 5 fix round 1: `transport` reports the effective transport kind and
// is "unknown" when no transport is in play (never "nats" unless the NATS
// adapter is actually selected); `tier`/`sku` come from WEBPUBSUB_SKU
// (default Free). Caps stay the Free-tier reference (20 / 20k per day).
const WEBPUBSUB_FREE_CONNECTIONS_CAP = 20;
const WEBPUBSUB_FREE_MESSAGES_CAP_PER_DAY = 20000;
const WEBPUBSUB_SKU_ENV = "WEBPUBSUB_SKU";

function skuFromEnv(env = process.env) {
  const raw = env && typeof env[WEBPUBSUB_SKU_ENV] === "string" ? env[WEBPUBSUB_SKU_ENV].trim() : "";
  return raw !== "" ? raw : "Free";
}

function tierFromSku(sku) {
  return String(sku).toLowerCase().startsWith("free") ? "Free" : "Standard";
}

function upgradeNoteFor(tier) {
  if (tier !== "Free") {
    return (
      "Standard tier: monitor connection and message counts in the Azure " +
      "portal; if usage keeps growing, raise the unit count for the Web " +
      "PubSub service (WEBPUBSUB_SKU stays a Standard SKU)."
    );
  }
  return (
    "Free tier caps: 20 concurrent connections, 20,000 messages/day. " +
    "If connections approach 20 or daily messages approach 20,000, upgrade " +
    "the Web PubSub service to the Standard tier (WEBPUBSUB_SKU=Standard_S1) " +
    "and re-run POST /admin/setup to verify."
  );
}

function buildUsage(transport, env = process.env) {
  const kind =
    transport && typeof transport.kind === "string" ? transport.kind : "unknown";
  let messagesSent = 0;
  if (transport && typeof transport.usage === "function") {
    try {
      const u = transport.usage() || {};
      messagesSent = (Number(u.groupSends) || 0) + (Number(u.apiFanout) || 0);
    } catch {
      messagesSent = 0;
    }
  }
  let connections = 0;
  try {
    connections = Object.keys(hostsFromEnv(env)).length;
  } catch {
    connections = 0;
  }
  const sku = skuFromEnv(env);
  const tier = tierFromSku(sku);
  return {
    tier,
    sku,
    transport: kind,
    connections,
    connectionsCap: WEBPUBSUB_FREE_CONNECTIONS_CAP,
    messagesSent,
    messagesCapPerDay: WEBPUBSUB_FREE_MESSAGES_CAP_PER_DAY,
    upgradeNote: upgradeNoteFor(tier),
  };
}

// Task 5 fix round 1: production transport selection (fail-closed boot).
// An explicitly injected `transport` (tests, embeds) always wins.
// Otherwise TRANSPORT selects: "webpubsub" -> the real data-plane client;
// "nats" -> the legacy adapter (fallback during the per-host soak only);
// unset -> "webpubsub" when WEBPUBSUB_CONNECTION_STRING is present,
// otherwise the hermetic memory transport (tests/dev without Azure).
// Anything else throws so boot fails fast instead of dispatching nowhere.
const TRANSPORT_ENV = "TRANSPORT";

function defaultTransport({ nats } = {}, env = process.env) {
  const raw =
    env && typeof env[TRANSPORT_ENV] === "string" ? env[TRANSPORT_ENV].trim() : "";
  if (raw === "nats") return createNatsTransport(nats);
  if (raw === "webpubsub" || (raw === "" && hasWebPubSubConfig(env))) {
    return createWebPubSubTransport(createServiceSendClient(env));
  }
  if (raw === "") return createMemoryTransport();
  throw new Error(`unknown TRANSPORT=${JSON.stringify(raw)}: expected "webpubsub" or "nats"`);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        reject(new HttpError(413, "body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(body);
}

function trustedCookieHeader(token) {
  const parts = [
    `${TRUSTED_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${TRUSTED_TTL_SEC}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (process.env.COOKIE_SECURE === "true") parts.push("Secure");
  return parts.join("; ");
}

function createApp({ auth, serverStore, jobStore, nats, azure, power, hyperv, provision, connect, transport, negotiate, setup } = {}) {
  const bound = auth || defaultAuth();
  // Pool ownership: only the pool defaultAuth() created (no injected auth)
  // is closed by close(). An injected auth owns its pool (tests share it
  // across apps), so close() must leave it alone.
  // Task 4: server inventory store. Tests inject one explicitly; production
  // reuses the auth MySQL pool when available (same DB), otherwise a
  // hermetic in-memory table. Wiring only — all logic lives in servers.js.
  let serversTable = serverStore;
  if (!serversTable) {
    if (bound.store && bound.store.kind === "mysql" && bound.store.pool) {
      serversTable = createMysqlServerStore(bound.store.pool);
    } else {
      serversTable = createMemoryServerStore();
    }
  }
  const servers = createServers({ auth: bound, serverStore: serversTable });
  // Task 5 fix round 1: resolve the effective transport once and share it.
  // Injected `transport` wins (tests); otherwise TRANSPORT/env selects
  // (webpubsub default with connection config, memory hermetic fallback,
  // fail-fast on unknown values). power/provision keep their own NATS
  // default only when used standalone outside this factory.
  const effectiveTransport = transport || defaultTransport({ nats });  // Task 1 (control-plane): idempotent power jobs. Same store pattern as
  // servers: tests inject jobStore/nats/azure fakes; production reuses the
  // auth MySQL pool's jobs/job_steps tables. Wiring only — logic in power.js.
  let jobsTable = jobStore;
  if (!jobsTable) {
    if (bound.store && bound.store.kind === "mysql" && bound.store.pool) {
      jobsTable = createMysqlJobStore(bound.store.pool);
    } else {
      jobsTable = createMemoryJobStore();
    }
  }
  const powerSvc =
    power || createPower({ auth: bound, serverStore: serversTable, jobStore: jobsTable, nats, azure, transport: effectiveTransport });
  // Task 3 (control-plane): resumable provisioning jobs. Same jobs table as
  // power; `hyperv` is the step executor (tests inject a fake, production
  // wires the Hyper-V executor). Wiring only — all logic in provision.js.
  const provisionSvc =
    provision ||
    createProvision({ auth: bound, serverStore: serversTable, jobStore: jobsTable, nats, hyperv, transport: effectiveTransport });

  // Task 3 (portal-ui): single-use Guacamole connect tokens. Wiring only —
  // all logic in connect.js. `connect` is the injectable service (tests use
  // the default); `getCredentials` may be passed through for vault wiring.
  // Production reuses the auth MySQL pool's connect_tokens table; without
  // it the memory fallback applies (single-process only). The pool is only
  // closed by close() when this app created it (see ownsPool below).
  const pool = bound.store && bound.store.pool ? bound.store.pool : null;
  const ownsPool = !auth && !!pool;
  const connectSvc =
    connect ||
    createConnect({
      auth: bound,
      serverStore: serversTable,
      tokenStore: pool ? createMysqlTokenStore(pool) : undefined,
    });

  // Task 4 (WebPubSub migration): first-setup state. Wiring only — all
  // logic lives in setup.js. Tests inject an instance (pre-seeded healthy
  // for legacy suites, or driven via POST /admin/setup with a fake
  // manager). Otherwise the MySQL store is the default whenever the auth
  // pool is present (memory fallback is single-process only); the last
  // snapshot (state AND hookSecret) is restored at construction —
  // index.js awaits `setup.restored` before listening so boot never serves
  // requests as unconfigured when a healthy snapshot exists.
  let setupSvc = setup || null;
  if (!setupSvc) {
    const setupStore =
      pool
        ? createMysqlSetupStore(pool)
        : createMemorySetupStore();
    setupSvc = createSetup({ audit: (...args) => bound.audit(...args), store: setupStore });
    setupSvc.restored = setupSvc.restore().catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`setup restore failed: ${err && err.message}`);
      return false;
    });
  }

  // Task 2 (WebPubSub migration): Event Handler webhook receiver. Wiring
  // only — verification + idempotent apply live in webpubsub.js. No JWT:
  // the shared hook secret (env WEBPUBSUB_HOOK_SECRET, mirrored there by a
  // successful POST /admin/setup) is the credential, accepted via the
  // x-webpubsub-secret header or ?secret= (the Event Handler URL configured
  // in Task 4 carries it as a query param). A setup-generated secret takes
  // precedence over the env value once setup has run.
  const webhook = createWebhook({
    jobStore: jobsTable,
    audit: (...args) => bound.audit(...args),
    getSecret: () => setupSvc.getHookSecret() || hookSecretFromEnv(),
  });

  // Task 3 (WebPubSub migration): host token negotiate. Wiring only — all
  // logic in negotiate.js. No user JWT: the per-host hostSecret IS the
  // credential (timing-safe compare, fail-closed when HOST_SECRETS is
  // unconfigured; unknown and wrong secrets share one 403 shape so hosts
  // are not enumerable). Tests inject `negotiate`; production defaults to
  // the env-backed table + Azure SDK minter, audited to the auth store.
  const negotiateSvc =
    negotiate || createNegotiator({ hosts: hostsFromEnv(), audit: (...args) => bound.audit(...args) });

  // Task 4 degraded mode: while setup is not ready (unconfigured or
  // unhealthy) mutating dispatch paths answer 503 — viewing stays
  // available. One shape everywhere: 503 { error, message, degraded: true }
  // plus a `<scope>.degraded` audit row.
  async function requireReady(caller, target, scope) {
    if (setupSvc.isReady()) return;
    await bound.audit(`${scope}.degraded`, {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target,
    });
    const err = new HttpError(503, "service unavailable: setup incomplete or unhealthy", "degraded");
    err.detail = { degraded: true };
    throw err;
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url || "/", "http://localhost");
      const { pathname } = url;
      const method = (req.method || "GET").toUpperCase();

      if (method === "POST" && pathname === "/auth/request-code") {
        const body = await readJsonBody(req);
        if (!body.email) throw new HttpError(400, "email is required");
        await bound.requestCode(body.email);
        return sendJson(res, 200, { ok: true });
      }

      if (method === "POST" && pathname === "/auth/verify-code") {
        const body = await readJsonBody(req);
        if (!body.email || body.code === undefined) {
          throw new HttpError(400, "email and code are required");
        }
        const result = await bound.verifyCode(body.email, body.code, {
          trustDevice: body.trustDevice === true,
        });
        const headers = {};
        if (result.trustedToken) {
          headers["set-cookie"] = trustedCookieHeader(result.trustedToken);
        }
        return sendJson(
          res,
          200,
          { accessToken: result.accessToken, refreshToken: result.refreshToken },
          headers,
        );
      }

      if (method === "POST" && pathname === "/auth/refresh") {
        const body = await readJsonBody(req);
        const cookies = parseCookies(req.headers.cookie);
        const presented = body.refreshToken || cookies.refresh_token;
        if (!presented) throw new HttpError(400, "refreshToken is required");
        const result = await bound.refreshTokens(presented);
        return sendJson(res, 200, {
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
        });
      }

      if (method === "POST" && pathname === "/auth/trusted-login") {
        const body = await readJsonBody(req);
        if (!body.email) throw new HttpError(400, "email is required");
        const cookies = parseCookies(req.headers.cookie);
        const result = await bound.trustedLogin(body.email, cookies[TRUSTED_COOKIE_NAME]);
        return sendJson(res, 200, {
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
        });
      }

      if (method === "POST" && pathname === "/admin/invites") {
        const caller = bound.requireAuth(req);
        if (!caller.isAdmin) throw new HttpError(403, "admin only");
        const body = await readJsonBody(req);
        if (!body.email) throw new HttpError(400, "email is required");
        // v1: admins invite within their own tenant only. body.tenantId is
        // ignored so an admin can never create users in another tenant.
        const user = await bound.invite(
          {
            email: body.email,
            isAdmin: body.isAdmin === true,
            tenantId: caller.tenantId,
          },
          { userId: caller.userId },
        );
        return sendJson(res, 201, { user });
      }

      // Task 4: first setup (admin only). Validates the Azure-side
      // credentials, auto-fixes what is fixable (missing hub, event handler
      // URL, hook secret), and flips the instance to healthy. Failures are
      // 400 with plain-language messages; the instance stays degraded.
      if (method === "POST" && pathname === "/admin/setup") {
        const caller = bound.requireAuth(req);
        if (!caller.isAdmin) {
          await bound.audit("setup.denied", {
            tenantId: caller.tenantId,
            actorId: caller.userId,
            target: "setup",
          });
          throw new HttpError(403, "admin only");
        }
        const body = await readJsonBody(req);
        const result = await setupSvc.setupCredentials(body || {}, caller);
        return sendJson(res, 200, result);
      }

      // Task 4: health. Any authenticated caller (the web power components
      // need the degraded flag; admins additionally route to /setup while
      // unconfigured). Shape-consistent: always the same keys. No success
      // audit — health is polled, like job/log reads.
      // Task 5: usage reports Web PubSub messages/connections against the
      // Free-tier caps (see buildUsage).
      if (method === "GET" && pathname === "/admin/health") {
        const caller = bound.requireAuth(req);
        const health = setupSvc.getHealth(caller.isAdmin === true);
        return sendJson(res, 200, { ...health, usage: buildUsage(effectiveTransport) });
      }

      // Task 4: tenant-isolated server inventory (logic in servers.js).
      if (method === "GET" && pathname === "/servers") {
        const caller = bound.requireAuth(req);
        const list = await servers.listServers(caller);
        return sendJson(res, 200, { servers: list });
      }

      // Task 1 (control-plane): idempotent power jobs (logic in power.js).
      // Destructive actions (turnoff) need a fresh step-up second factor:
      // body.secondFactor is a recent OTP for the caller (10-min window,
      // single-use, via auth.verifySecondFactor). The legacy
      // x-second-verification header is ignored — header-only requests 403.
      // Task 4 degraded mode: while setup is not ready (unconfigured or
      // unhealthy) power is blocked with 503 — viewing stays available.
      if (method === "POST" && /^\/servers\/[^/]+\/power$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/servers/".length).split("/")[0];
        await requireReady(caller, `server:${id}`, "power");
        const body = await readJsonBody(req);
        const { job } = await powerSvc.requestPower(
          caller,
          id,
          {
            action: body.action,
            idempotencyKey: body.idempotencyKey,
            secondFactor: body.secondFactor,
          },
        );
        return sendJson(res, 200, { jobId: job.id });
      }

      if (method === "GET" && /^\/jobs\/[^/]+\/logs$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/jobs/".length).split("/")[0];
        const logs = await powerSvc.getJobLogs(caller, id);
        return sendJson(res, 200, { logs });
      }

      // Task 4 (carried ruling 1): Azure Event Handler validation
      // handshake. Azure sends OPTIONS with a WebHook-Request-Origin header
      // when the handler URL is registered and requires a 200 echoing it
      // back via WebHook-Allowed-Origin. No secret: validation happens
      // before any secret exists. Missing origin is 400, plain language.
      if (method === "OPTIONS" && pathname === "/hooks/webpubsub") {
        const origin = req.headers["webhook-request-origin"];
        const value = Array.isArray(origin) ? origin[0] : origin;
        if (!value || String(value).trim() === "") {
          throw new HttpError(400, "webhook-request-origin is required");
        }
        res.writeHead(200, {
          "webhook-allowed-origin": String(value),
          "webhook-allowed-rate": "*",
        });
        return res.end();
      }

      if (method === "POST" && pathname === "/hooks/webpubsub") {
        const body = await readJsonBody(req);
        const fromHeader = req.headers[HOOK_SECRET_HEADER];
        const provided = Array.isArray(fromHeader)
          ? fromHeader[0]
          : fromHeader !== undefined
            ? fromHeader
            : url.searchParams.get("secret");
        const outcome = await webhook.handle(provided, body);
        return sendJson(res, outcome.status, outcome.body);
      }

      // Task 3 (WebPubSub migration): mint a short-lived group-scoped
      // client URL for a known host. Host-authenticated (hostSecret), NOT
      // user-JWT-authenticated: the agent calls this on its own with no
      // operator present (initial connect + renew before expiry). Rejections
      // share one 403 shape (unknown host == wrong secret: no oracle);
      // repeated failures 429. Mint failures (Azure down/unconfigured) are
      // 503 so agents retry.
      if (method === "POST" && pathname === "/negotiate") {
        const body = await readJsonBody(req);
        try {
          const result = await negotiateSvc.negotiate(body.hostId, body.hostSecret);
          return sendJson(res, 200, result);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          // eslint-disable-next-line no-console
          console.error(`negotiate mint failed: ${err && err.message}`);
          throw new HttpError(503, "negotiate unavailable");
        }
      }
      // Task 3 (control-plane): resumable provisioning jobs. Task 4
      // degraded mode: blocked while setup is not ready, same 503 shape as
      // power (provisioning dispatches into the same broken transport).
      if (method === "POST" && pathname === "/admin/provision") {
        const caller = bound.requireAuth(req);
        await requireReady(caller, "provision", "provision");
        const body = await readJsonBody(req);
        const result = await provisionSvc.provisionJob(caller, body);
        // 201 only for a freshly created job; replays and inline resumes
        // of a failed duplicate are 200.
        const fresh = !result.replayed && result.resumedFromStep == null;
        return sendJson(res, fresh ? 201 : 200, {
          jobId: result.job.id,
          job: result.job,
          resumedFromStep: result.resumedFromStep,
        });
      }

      if (method === "POST" && /^\/jobs\/[^/]+\/retry$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/jobs/".length).split("/")[0];
        await requireReady(caller, `job:${id}`, "provision");
        const result = await provisionSvc.retryJob(caller, id);
        return sendJson(res, 200, {
          jobId: result.job.id,
          job: result.job,
          resumedFromStep: result.resumedFromStep,
        });
      }

      if (method === "GET" && /^\/jobs\/[^/]+$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/jobs/".length);
        const job = await powerSvc.getJob(caller, id);
        return sendJson(res, 200, { job });
      }

      // Task 3 (portal-ui): redeem a single-use connect token for the
      // Guacamole tunnel handshake. The token travels in the POST body (or
      // the x-connect-token header) — never in a query string (GET on this
      // path is 404). Returns only { protocol }; VM credentials stay
      // server-side for the tunnel layer.
      if (method === "POST" && pathname === "/guacamole/tunnel") {
        const caller = bound.requireAuth(req);
        const body = await readJsonBody(req);
        const raw =
          (body && typeof body.token === "string" && body.token) ||
          req.headers["x-connect-token"];
        if (!raw || typeof raw !== "string" || raw.length === 0) {
          throw new HttpError(400, "token is required");
        }
        const result = await connectSvc.redeemByToken(caller, raw);
        return sendJson(res, 200, result);
      }

      // Task 3 (portal-ui): single-use connect tokens (logic in connect.js).
      if (method === "POST" && /^\/servers\/[^/]+\/connect$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/servers/".length).split("/")[0];
        const body = await readJsonBody(req);
        const result = await connectSvc.requestConnect(caller, id, body);
        return sendJson(res, 200, result);
      }

      // Strict single-server path: exactly /servers/:id (one segment).
      // Anything deeper (e.g. /servers/x/extra) is 404, never a lookup.
      if (method === "GET" && /^\/servers\/[^/]+$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/servers/".length);
        const server = await servers.getServer(caller, id);
        return sendJson(res, 200, { server });
      }

      if (method === "GET" && pathname === "/admin/servers") {
        const caller = bound.requireAuth(req);
        const list = await servers.listAllServers(caller);
        return sendJson(res, 200, { servers: list });
      }

      return sendJson(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof HttpError) {
        // `message` mirrors `error` for brief-style clients; `detail`
        // carries endpoint extras (e.g. 503 queued-retry jobId/jobState).
        return sendJson(res, err.status, {
          error: err.message,
          message: err.message,
          ...(err.detail || {}),
        });
      }
      // eslint-disable-next-line no-console
      console.error(`request failed: ${err && err.message}`);
      return sendJson(res, 500, { error: "internal error" });
    }
  }

  const server = http.createServer(handler);

  return {
    auth: bound,
    serverStore: serversTable,
    jobStore: jobsTable,
    servers,
    power: powerSvc,
    provision: provisionSvc,
    transport: effectiveTransport,
    negotiate: negotiateSvc,
    setup: setupSvc,
    handler,
    listen(port = 0) {
      return new Promise((resolve) => {
        // Bind all interfaces: inside the api container 127.0.0.1 would
        // refuse connections forwarded by compose port publishing, while
        // 0.0.0.0 stays reachable via 127.0.0.1 for hermetic tests too.
        server.listen(port, "0.0.0.0", () => {
          resolve(`http://127.0.0.1:${server.address().port}`);
        });
      });
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
      // defaultAuth may own a MySQL pool (MYSQL_HOST set): drain it so the
      // process exits instead of hanging on idle connections. Never close
      // an injected auth's pool — the owner manages its lifetime.
      if (ownsPool && pool && typeof pool.end === "function") {
        try {
          await pool.end();
        } catch {
          // shutdown best-effort; the http server is already closed
        }
      }
    },
  };
}

module.exports = { createApp, parseCookies, buildUsage, defaultTransport };
