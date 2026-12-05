"use strict";

// Task 4 (TDD RED): tenant-isolated server inventory with audit.
// Hermetic: exercises api/src/app.js + api/src/servers.js over HTTP on an
// ephemeral port. No MySQL — node:test + global fetch only. Seeds an
// in-memory server store with fixtures in two tenants.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");

let app;
let base;
let auth;
let serverStore;

async function call(method, path, { token } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data };
}

const api = {
  get: (path, token) => call("GET", path, { token }),
};

function auditCount(action) {
  return auth.auditCount(action);
}

let tokenUserA; // tenant 1, non-admin
let tokenAdminA; // tenant 1, admin (company domain)
let tokenUserB; // tenant 2, non-admin
let serverOfTenantA;
let serverOfTenantB;

before(async () => {
  const store = createMemoryStore();
  auth = createAuth({ store, jwtSecret: "test-secret" });
  serverStore = createMemoryServerStore();
  app = createApp({ auth, serverStore });
  base = await app.listen(0);

  const adminA = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  const userA = await auth.invite(
    { email: "a@client.com", isAdmin: false, tenantId: 1 },
    { userId: adminA.id },
  );
  // Tenant 2 user: invite under tenant 1 then re-scope is impossible via
  // HTTP (tenant-scoped invites), so create directly in the target tenant
  // via the server-side invite entrypoint.
  const userB = await auth.invite(
    { email: "b@client.com", isAdmin: false, tenantId: 2 },
    { userId: adminA.id },
  );

  tokenUserA = (await auth.issueTokens(userA)).accessToken;
  tokenAdminA = (await auth.issueTokens(adminA)).accessToken;
  tokenUserB = (await auth.issueTokens(userB)).accessToken;

  const s1 = await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-a1",
    plan: "m",
    status: "active",
  });
  await serverStore.create({
    tenantId: 1,
    provider: "hyperv",
    hostId: "host-1",
    vmName: "vm-a2",
    plan: "s",
    status: "pending",
  });
  const s3 = await serverStore.create({
    tenantId: 2,
    provider: "hyperv",
    hostId: "host-9",
    vmName: "vm-b1",
    plan: "m",
    status: "active",
  });
  serverOfTenantA = s1.id;
  serverOfTenantB = s3.id;
});

after(async () => {
  await app.close();
});

test("tenant B cannot see tenant A server", async () => {
  const res = await api.get(`/servers/${serverOfTenantA}`, tokenUserB);
  assert.equal(res.status, 404);
  assert.ok((await auditCount("server.access-denied")) > 0);
});

test("GET /servers returns own tenant only", async () => {
  const a = await api.get("/servers", tokenUserA);
  assert.equal(a.status, 200);
  assert.equal(a.body.servers.length, 2);
  assert.ok(a.body.servers.every((s) => s.tenantId === 1));

  const b = await api.get("/servers", tokenUserB);
  assert.equal(b.status, 200);
  assert.equal(b.body.servers.length, 1);
  assert.equal(b.body.servers[0].tenantId, 2);
});

test("non-admin responses hide provider/host_id; admin sees them", async () => {
  const a = await api.get("/servers", tokenUserA);
  assert.equal(a.status, 200);
  for (const s of a.body.servers) {
    assert.ok(!("provider" in s), "provider must be hidden from non-admin");
    assert.ok(!("hostId" in s), "hostId must be hidden from non-admin");
    assert.ok(!("host_id" in s), "host_id must be hidden from non-admin");
  }
  const one = await api.get(`/servers/${serverOfTenantA}`, tokenUserA);
  assert.equal(one.status, 200);
  assert.ok(!("provider" in one.body.server));

  const admin = await api.get("/servers", tokenAdminA);
  assert.equal(admin.status, 200);
  assert.ok(admin.body.servers.length > 0);
  assert.ok("provider" in admin.body.servers[0], "admin must see provider");
});

test("GET /servers/:id own server returns it with no read audit", async () => {
  const beforeCount = await auditCount("server.get");
  const res = await api.get(`/servers/${serverOfTenantB}`, tokenUserB);
  assert.equal(res.status, 200);
  assert.equal(res.body.server.id, serverOfTenantB);
  assert.equal(res.body.server.vmName, "vm-b1");
  assert.equal(await auditCount("server.get"), beforeCount);
});

test("missing server returns 404 and audits access-denied", async () => {
  const beforeCount = await auditCount("server.access-denied");
  const res = await api.get("/servers/999999", tokenUserA);
  assert.equal(res.status, 404);
  assert.equal(await auditCount("server.access-denied"), beforeCount + 1);
});

test("GET /admin/servers lists all tenants for admin, 403 for non-admin", async () => {
  const admin = await api.get("/admin/servers", tokenAdminA);
  assert.equal(admin.status, 200);
  assert.equal(admin.body.servers.length, 3);

  const denied = await api.get("/admin/servers", tokenUserA);
  assert.equal(denied.status, 403);
});

test("list reads write no audit rows; expired token writes nothing", async () => {
  const beforeCount = await auditCount("server.list");
  const res = await api.get("/servers", tokenUserA);
  assert.equal(res.status, 200);
  assert.equal(await auditCount("server.list"), beforeCount);

  const expired = auth.signAccess({ userId: 1, tenantId: 1, isAdmin: false }, -60);
  const beforeDenied = await auditCount("server.access-denied");
  const unauth = await api.get(`/servers/${serverOfTenantA}`, expired);
  assert.equal(unauth.status, 401);
  assert.equal(await auditCount("server.access-denied"), beforeDenied);
});

test("deep server path is 404 without a lookup", async () => {
  const beforeDenied = await auditCount("server.access-denied");
  const res = await api.get(`/servers/${serverOfTenantA}/extra`, tokenUserA);
  assert.equal(res.status, 404);
  // Strict route: no service call, so no denial row either.
  assert.equal(await auditCount("server.access-denied"), beforeDenied);
});

test("unauthenticated requests are rejected without audit writes", async () => {
  const beforeCount = await auditCount("server.list");
  const res = await api.get("/servers");
  assert.equal(res.status, 401);
  assert.equal(await auditCount("server.list"), beforeCount);
});
