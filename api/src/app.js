"use strict";

// Task 3: HTTP wiring for invite + email-code auth.
// Ruling (foundation plan): /admin/invites lives here in auth.js/app.js.
// Plain node:http — no framework dependency. Later tasks consume
// requireAuth from api/src/auth.js; Task 4 owns the real /servers
// implementation (the minimal stub below exists only so auth can be
// tested end-to-end: valid token -> 200, expired token -> 401 with no
// audit write).

const http = require("node:http");
const { createAuth, createMemoryStore, HttpError, TRUSTED_COOKIE_NAME, TRUSTED_TTL_SEC } = require("./auth");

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

function createApp({ auth } = {}) {
  const bound = auth || defaultAuth();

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

      // Minimal stub owned by Task 4 later: auth-gated so the expired-JWT
      // test (401 + no audit write) is meaningful end-to-end.
      if (method === "GET" && pathname === "/servers") {
        const caller = bound.requireAuth(req);
        await bound.audit("server.list", { tenantId: caller.tenantId, actorId: caller.userId });
        return sendJson(res, 200, { servers: [] });
      }

      return sendJson(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      // eslint-disable-next-line no-console
      console.error(`request failed: ${err && err.message}`);
      return sendJson(res, 500, { error: "internal error" });
    }
  }

  const server = http.createServer(handler);

  return {
    auth: bound,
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
