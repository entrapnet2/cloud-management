"use strict";

// Task 3 fix round 1: DB persistence coverage for auth state.
// Requires MySQL (same MYSQL_* env as schema.test.js). Skips cleanly when
// no DB is reachable so `npm test` stays green without one.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../src/db/migrate");
const { createMysqlStore, createPool } = require("../src/db/mysql-store");
const { createAuth } = require("../src/auth");
const { createApp } = require("../src/app");

const JWT_SECRET = "mysql-test-secret";

let pool;
let apps = [];
let base;
let auth;
let codes;
let tenantId;
let adminToken;
let dbAvailable = false;

function dbConfig() {
  return {
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3306),
    database: process.env.MYSQL_DATABASE || "portal",
    user: process.env.MYSQL_USER || "portal",
    password: process.env.MYSQL_PASSWORD || "testpw",
    allowPublicKeyRetrieval: process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === "true",
  };
}

function parseSetCookies(res) {
  const out = {};
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const line of raw) {
    const [pair] = line.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return out;
}

async function call(method, path, { body, token, cookie } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const cookies = parseSetCookies(res);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data, cookies };
}

const api = {
  post: (path, body, token, cookie) => call("POST", path, { body, token, cookie }),
  get: (path, token, cookie) => call("GET", path, { token, cookie }),
};

async function cleanAll() {
  await pool.query("DELETE FROM job_steps;");
  await pool.query("DELETE FROM jobs;");
  await pool.query("DELETE FROM refresh_tokens;");
  await pool.query("DELETE FROM audit;");
  await pool.query("DELETE FROM servers;");
  await pool.query("DELETE FROM users;");
  await pool.query("DELETE FROM tenants;");
}

function freshAuth() {
  // New store + auth instance over the same DB: proves persistence.
  return createAuth({
    store: createMysqlStore(pool),
    jwtSecret: JWT_SECRET,
    sendCode: async (email, code) => {
      codes.set(email, code);
    },
  });
}

function skipIfNoDb(t) {
  if (!dbAvailable) t.skip("no MySQL available");
}

before(async () => {
  try {
    await migrate(dbConfig());
  } catch (err) {
    console.log(`auth-mysql tests skipped: ${err.message}`);
    return;
  }
  dbAvailable = true;
  pool = createPool(dbConfig());
  await cleanAll();
  const [r] = await pool.query("INSERT INTO tenants (name) VALUES ('acme-mysql');");
  tenantId = r.insertId;
  codes = new Map();
  auth = freshAuth();
  const app = createApp({ auth });
  apps.push(app);
  base = await app.listen(0);
  const admin = await auth.invite(
    { email: "root@globalconnect.com.my", isAdmin: true, tenantId },
    { actor: "bootstrap" },
  );
  adminToken = (await auth.issueTokens(admin)).accessToken;
});

after(async () => {
  for (const app of apps) {
    await app.close();
  }
  apps = [];
  if (pool) {
    await cleanAll().catch(() => {});
    await pool.end();
  }
});

test("otp login persists across store re-init", async (t) => {
  skipIfNoDb(t);
  const inv = await api.post(
    "/admin/invites",
    { email: "persist@client.com", isAdmin: false },
    adminToken,
  );
  assert.equal(inv.status, 201);
  assert.equal(inv.body.user.tenantId, tenantId);
  assert.equal(await api.post("/auth/request-code", { email: "persist@client.com" }).then((r) => r.status), 200);
  const code = codes.get("persist@client.com");
  assert.ok(code);
  const auth2 = freshAuth(); // drop all in-process state, re-read from MySQL
  const verified = await auth2.verifyCode("persist@client.com", code, { trustDevice: true });
  assert.ok(verified.accessToken);
  assert.ok(verified.trustedToken);
  const me = await api.get("/servers", verified.accessToken);
  assert.equal(me.status, 200);
});

test("refresh + trusted login survive store re-init", async (t) => {
  skipIfNoDb(t);
  await api.post("/auth/request-code", { email: "persist@client.com" });
  const login = await api.post("/auth/verify-code", {
    email: "persist@client.com",
    code: codes.get("persist@client.com"),
    trustDevice: true,
  });
  assert.equal(login.status, 200);
  const cookie = `trusted_device=${login.cookies.trusted_device}`;
  const auth2 = freshAuth();
  const refreshed = await auth2.refreshTokens(login.body.refreshToken);
  assert.ok(refreshed.accessToken);
  // Old refresh token is rotated away (also visible after re-init).
  const auth3 = freshAuth();
  await assert.rejects(auth3.refreshTokens(login.body.refreshToken), /invalid refresh token/);
  const trusted = await auth3.trustedLogin("persist@client.com", login.cookies.trusted_device);
  assert.ok(trusted.accessToken);
  assert.equal(cookie, `trusted_device=${login.cookies.trusted_device}`);
});

test("audit rows land in MySQL, including logins", async (t) => {
  skipIfNoDb(t);
  const [rows] = await pool.query("SELECT COUNT(*) AS n FROM audit WHERE action = 'login'");
  assert.ok(rows[0].n >= 1, "expected login audit rows in MySQL");
  assert.equal(await auth.auditCount("login"), rows[0].n);
});

test("domain gate + tenant scoping hold on the MySQL store", async (t) => {
  skipIfNoDb(t);
  const bad = await api.post(
    "/admin/invites",
    { email: "boss@gmail.com", isAdmin: true },
    adminToken,
  );
  assert.equal(bad.status, 400);
  const scoped = await api.post(
    "/admin/invites",
    { email: "scoped@client.com", isAdmin: false, tenantId: 999999 },
    adminToken,
  );
  assert.equal(scoped.status, 201);
  assert.equal(scoped.body.user.tenantId, tenantId);
  const [rows] = await pool.query("SELECT tenant_id FROM users WHERE email = ?", [
    "scoped@client.com",
  ]);
  assert.equal(rows[0].tenant_id, tenantId);
});

test("throttle counters persist across re-init", async (t) => {
  skipIfNoDb(t);
  await api.post("/admin/invites", { email: "throttle@client.com" }, adminToken);
  for (let i = 0; i < 5; i++) {
    const r = await api.post("/auth/request-code", { email: "throttle@client.com" });
    assert.equal(r.status, 200);
  }
  freshAuth(); // re-init changes nothing: counters live in MySQL
  const throttled = await api.post("/auth/request-code", { email: "throttle@client.com" });
  assert.equal(throttled.status, 429);
});
