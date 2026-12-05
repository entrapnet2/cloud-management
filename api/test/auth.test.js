"use strict";

// Task 3 (TDD RED): invite + email-code auth with trusted device.
// Hermetic: exercises api/src/app.js + api/src/auth.js over HTTP on an
// ephemeral port. No MySQL, no framework — node:test + global fetch only.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");

let app;
let base;
let auth;

function parseSetCookies(res) {
  const out = {};
  // undici fetch: getSetCookie() returns array of Set-Cookie strings.
  const raw =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const line of raw) {
    const [pair] = line.split(";");
    const idx = pair.indexOf("=");
    if (idx > 0) out[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
  }
  return { out, raw };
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
  const { out: cookies, raw: setCookieHeaders } = parseSetCookies(res);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data, cookies, setCookieHeaders };
}

const api = {
  post: (path, body, token, cookie) => call("POST", path, { body, token, cookie }),
  get: (path, token, cookie) => call("GET", path, { token, cookie }),
};

function lastCode(email) {
  return auth.lastCode(email);
}

function auditCount(action) {
  return auth.auditCount(action);
}

let adminToken;
let adminCookie = "";

before(async () => {
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  app = createApp({ auth });
  base = await app.listen(0);
  // Bootstrap: invite one company-domain admin, then mint a token for it.
  const admin = await auth.invite(
    { email: "root@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { actor: "bootstrap" },
  );
  adminToken = (await auth.issueTokens(admin)).accessToken;
});

after(async () => {
  await app.close();
});

test("cannot invite admin outside company domain", async () => {
  const res = await api.post(
    "/admin/invites",
    { email: "boss@gmail.com", isAdmin: true },
    adminToken,
  );
  assert.equal(res.status, 400);
});

test("email code login sets trusted cookie when requested", async () => {
  await api.post(
    "/admin/invites",
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    adminToken,
  );
  await api.post("/auth/request-code", { email: "a@client.com" });
  const res = await api.post("/auth/verify-code", {
    email: "a@client.com",
    code: lastCode("a@client.com"),
    trustDevice: true,
  });
  assert.equal(res.status, 200);
  assert.ok(res.cookies.trusted_device, "expected trusted_device cookie");
  const flaggedHttpOnly = res.setCookieHeaders.some((h) => /httponly/i.test(h));
  assert.ok(flaggedHttpOnly, "trusted_device cookie must be HttpOnly");
  adminCookie = `trusted_device=${res.cookies.trusted_device}`;
});

test("expired JWT writes nothing", async () => {
  const expired = auth.signAccess({ userId: 1, tenantId: 1, isAdmin: true }, -60);
  const beforeCount = await auditCount("server.list");
  const res = await api.get("/servers", expired);
  assert.equal(res.status, 401);
  assert.equal(await auditCount("server.list"), beforeCount);
});

test("OTP brute force locks code", async () => {
  await api.post(
    "/admin/invites",
    { email: "b@client.com", isAdmin: false, tenantId: 1 },
    adminToken,
  );
  await api.post("/auth/request-code", { email: "b@client.com" });
  for (let i = 0; i < 5; i++) {
    const r = await api.post("/auth/verify-code", {
      email: "b@client.com",
      code: "000000",
    });
    assert.ok([400, 429].includes(r.status), `attempt ${i} -> ${r.status}`);
  }
  const res = await api.post("/auth/verify-code", {
    email: "b@client.com",
    code: lastCode("b@client.com"),
  });
  assert.equal(res.status, 429);
});

test("request-code for unknown email returns generic success", async () => {
  const res = await api.post("/auth/request-code", { email: "ghost@nowhere.test" });
  assert.equal(res.status, 200);
  assert.deepStrictEqual(res.body, { ok: true });
  const v = await api.post("/auth/verify-code", {
    email: "ghost@nowhere.test",
    code: "123456",
  });
  assert.equal(v.status, 400);
  for (let i = 0; i < 6; i++) {
    await api.post("/auth/verify-code", { email: "ghost@nowhere.test", code: "000000" });
  }
  const again = await api.post("/auth/verify-code", {
    email: "ghost@nowhere.test",
    code: "123456",
  });
  assert.equal(again.status, 400); // unknown emails never 429: no enumeration
});

test("invites are scoped to the caller tenant", async () => {
  const res = await api.post(
    "/admin/invites",
    { email: "h@client.com", isAdmin: false, tenantId: 999 },
    adminToken,
  );
  assert.equal(res.status, 201);
  assert.equal(res.body.user.tenantId, 1); // body.tenantId ignored
});

test("locked code cannot be reset by re-requesting", async () => {
  await api.post(
    "/admin/invites",
    { email: "f@client.com", isAdmin: false, tenantId: 1 },
    adminToken,
  );
  await api.post("/auth/request-code", { email: "f@client.com" });
  for (let i = 0; i < 5; i++) {
    await api.post("/auth/verify-code", { email: "f@client.com", code: "000000" });
  }
  const reReq = await api.post("/auth/request-code", { email: "f@client.com" });
  assert.equal(reReq.status, 429);
  const res = await api.post("/auth/verify-code", {
    email: "f@client.com",
    code: lastCode("f@client.com"),
  });
  assert.equal(res.status, 429);
});

test("request-code is throttled per email", async () => {
  await api.post(
    "/admin/invites",
    { email: "g@client.com", isAdmin: false, tenantId: 1 },
    adminToken,
  );
  for (let i = 0; i < 5; i++) {
    const r = await api.post("/auth/request-code", { email: "g@client.com" });
    assert.equal(r.status, 200);
  }
  const throttled = await api.post("/auth/request-code", { email: "g@client.com" });
  assert.equal(throttled.status, 429);
});

test("non-admin cannot invite users", async () => {
  await api.post(
    "/admin/invites",
    { email: "c@client.com", isAdmin: false, tenantId: 1 },
    adminToken,
  );
  await api.post("/auth/request-code", { email: "c@client.com" });
  const login = await api.post("/auth/verify-code", {
    email: "c@client.com",
    code: lastCode("c@client.com"),
  });
  assert.equal(login.status, 200);
  const res = await api.post(
    "/admin/invites",
    { email: "d@client.com", isAdmin: false, tenantId: 1 },
    login.body.accessToken,
  );
  assert.equal(res.status, 403);
});

test("refresh token issues a new access token", async () => {
  await api.post(
    "/admin/invites",
    { email: "e@client.com", isAdmin: false, tenantId: 1 },
    adminToken,
  );
  await api.post("/auth/request-code", { email: "e@client.com" });
  const login = await api.post("/auth/verify-code", {
    email: "e@client.com",
    code: lastCode("e@client.com"),
  });
  assert.equal(login.status, 200);
  const res = await api.post("/auth/refresh", {
    refreshToken: login.body.refreshToken,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.accessToken);
  const me = await api.get("/servers", res.body.accessToken);
  assert.equal(me.status, 200);
});

test("trusted device cookie allows login without a fresh code", async () => {
  const res = await api.post(
    "/auth/trusted-login",
    { email: "a@client.com" },
    undefined,
    adminCookie,
  );
  assert.equal(res.status, 200);
  assert.ok(res.body.accessToken);
});
