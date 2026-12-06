"use strict";

// Task 3 (TDD RED): POST /negotiate mints group-scoped short-lived Web PubSub
// client URLs for known hosts. Hermetic: fake client-token minter (no Azure),
// in-memory stores, HTTP on an ephemeral port. No MySQL, no network.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createMemoryServerStore } = require("../src/servers");
const { createMemoryJobStore } = require("../src/power");
const { createNegotiator, TOKEN_TTL_SEC } = require("../src/negotiate");

function makeMinter() {
  return {
    calls: [],
    async getClientToken({ userId, groups, minutesToExpire }) {
      this.calls.push({ userId, groups, minutesToExpire });
      const group = groups[0];
      return {
        url: `wss://wps.fake/client/hubs/hub?group=${group}&user=${userId}`,
      };
    },
  };
}

let app;
let base;
let minter;
let adminToken;

async function call(method, path, { token, body, headers } = {}) {
  const reqHeaders = { "content-type": "application/json", ...(headers || {}) };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, body: data };
}

const api = {
  post: (path, body, token, headers) => call("POST", path, { token, body, headers }),
};

before(async () => {
  const store = createMemoryStore();
  const auth = createAuth({ store, jwtSecret: "test-secret" });
  const serverStore = createMemoryServerStore();
  const jobStore = createMemoryJobStore();
  minter = makeMinter();
  const negotiate = createNegotiator({
    hosts: { "host-1": "s1" },
    getClientToken: (...args) => minter.getClientToken(...args),
  });
  app = createApp({ auth, serverStore, jobStore, negotiate });
  base = await app.listen(0);

  const admin = await auth.invite(
    { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
    { userId: null },
  );
  adminToken = (await auth.issueTokens(admin)).accessToken;
});

after(async () => {
  await app.close();
});

test("negotiate mints group-scoped short-lived url for known host", async () => {
  const r = await api.post("/negotiate", { hostId: "host-1", hostSecret: "s1" }, adminToken);
  assert.equal(r.status, 200);
  assert.match(r.body.url, /hyperv\.host-1/);
});

test("negotiate rejects unknown host", async () => {
  const r = await api.post("/negotiate", { hostId: "nope", hostSecret: "x" }, adminToken);
  assert.equal(r.status, 404);
});

test("negotiate rejects wrong secret without minting", async () => {
  const before = minter.calls.length;
  const r = await api.post("/negotiate", { hostId: "host-1", hostSecret: "wrong" }, adminToken);
  assert.equal(r.status, 403);
  assert.equal(minter.calls.length, before);
});

test("negotiate requires hostId and hostSecret", async () => {
  for (const body of [{}, { hostId: "host-1" }, { hostSecret: "s1" }, { hostId: "", hostSecret: "" }]) {
    const r = await api.post("/negotiate", body, adminToken);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test("mint requests the host group with the 6h TTL", async () => {
  const r = await api.post("/negotiate", { hostId: "host-1", hostSecret: "s1" }, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.group, "hyperv.host-1");
  assert.equal(r.body.expiresInSec, TOKEN_TTL_SEC);
  const last = minter.calls[minter.calls.length - 1];
  assert.deepStrictEqual(last.groups, ["hyperv.host-1"]);
  assert.equal(last.userId, "host-1");
  assert.equal(last.minutesToExpire, TOKEN_TTL_SEC / 60);
});
