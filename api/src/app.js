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
const { createConnect } = require("./connect");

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

function createApp({ auth, serverStore, jobStore, nats, azure, power, hyperv, provision, connect } = {}) {
  const bound = auth || defaultAuth();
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
  // Task 1 (control-plane): idempotent power jobs. Same store pattern as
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
    power || createPower({ auth: bound, serverStore: serversTable, jobStore: jobsTable, nats, azure });
  // Task 3 (control-plane): resumable provisioning jobs. Same jobs table as
  // power; `hyperv` is the step executor (tests inject a fake, production
  // wires the Hyper-V executor). Wiring only — all logic in provision.js.
  const provisionSvc =
    provision ||
    createProvision({ auth: bound, serverStore: serversTable, jobStore: jobsTable, nats, hyperv });

  // Task 3 (portal-ui): single-use Guacamole connect tokens. Wiring only —
  // all logic in connect.js. `connect` is the injectable service (tests use
  // the default); `getCredentials` may be passed through for vault wiring.
  const connectSvc =
    connect || createConnect({ auth: bound, serverStore: serversTable });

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

      // Task 4: tenant-isolated server inventory (logic in servers.js).
      if (method === "GET" && pathname === "/servers") {
        const caller = bound.requireAuth(req);
        const list = await servers.listServers(caller);
        return sendJson(res, 200, { servers: list });
      }

      // Task 1 (control-plane): idempotent power jobs (logic in power.js).
      if (method === "POST" && /^\/servers\/[^/]+\/power$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/servers/".length).split("/")[0];
        const body = await readJsonBody(req);
        const secondVerification =
          String(req.headers["x-second-verification"] || "").trim().toLowerCase() ===
          "verified";
        const { job } = await powerSvc.requestPower(
          caller,
          id,
          { action: body.action, idempotencyKey: body.idempotencyKey },
          { secondVerification },
        );
        return sendJson(res, 200, { jobId: job.id });
      }

      if (method === "GET" && /^\/jobs\/[^/]+\/logs$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/jobs/".length).split("/")[0];
        const logs = await powerSvc.getJobLogs(caller, id);
        return sendJson(res, 200, { logs });
      }

      // Task 3 (control-plane): resumable provisioning jobs.
      if (method === "POST" && pathname === "/admin/provision") {
        const caller = bound.requireAuth(req);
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
        const result = await provisionSvc.retryJob(caller, id);
        return sendJson(res, 200, {
          jobId: result.job.id,
          job: result.job,
          resumedFromStep: result.resumedFromStep,
        });
      }

      if (method === "GET" && pathname.startsWith("/jobs/")) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/jobs/".length).split("/")[0];
        const job = await powerSvc.getJob(caller, id);
        return sendJson(res, 200, { job });
      }

      // Task 3 (portal-ui): single-use connect tokens (logic in connect.js).
      if (method === "POST" && /^\/servers\/[^/]+\/connect$/.test(pathname)) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/servers/".length).split("/")[0];
        const body = await readJsonBody(req);
        const result = await connectSvc.requestConnect(caller, id, body);
        return sendJson(res, 200, result);
      }

      if (method === "GET" && pathname.startsWith("/servers/")) {
        const caller = bound.requireAuth(req);
        const id = pathname.slice("/servers/".length).split("/")[0];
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
    handler,
    listen(port = 0) {
      return new Promise((resolve) => {
        server.listen(port, "127.0.0.1", () => {
          resolve(`http://127.0.0.1:${server.address().port}`);
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createApp, parseCookies };
