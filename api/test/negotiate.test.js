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
let auth;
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
  auth = createAuth({ store, jwtSecret: "test-secret" });
  const serverStore = createMemoryServerStore();
  const jobStore = createMemoryJobStore();
  minter = makeMinter();
  const negotiate = createNegotiator({
    hosts: { "host-1": "s1" },
    getClientToken: (...args) => minter.getClientToken(...args),
    audit: (...args) => auth.audit(...args),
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

test("negotiate rejects unknown host with the same shape as a wrong secret", async () => {
  // Fix round 1: no host-enumeration oracle — unknown host and wrong secret
  // are indistinguishable (both 403, identical body).
  const unknown = await api.post("/negotiate", { hostId: "nope", hostSecret: "x" }, adminToken);
  const wrong = await api.post("/negotiate", { hostId: "host-1", hostSecret: "wrong" }, adminToken);
  assert.equal(unknown.status, 403);
  assert.deepStrictEqual(unknown.body, wrong.body);
});

test("negotiate needs no Authorization header; a bogus one is ignored (hostSecret-only)", async () => {
  // Fix round 1: documents the hostSecret-only design — the agent calls
  // unattended, so user JWTs are neither required nor consulted. A stale or
  // forged bearer token must not help, and must not hurt, a correct secret.
  const bare = await api.post("/negotiate", { hostId: "host-1", hostSecret: "s1" });
  assert.equal(bare.status, 200);
  assert.match(bare.body.url, /hyperv\.host-1/);
  const bogus = await call(
    "POST",
    "/negotiate",
    { body: { hostId: "host-1", hostSecret: "s1" }, headers: { authorization: "Bearer bogus" } },
  );
  assert.equal(bogus.status, 200);
});

test("negotiator table is immune to prototype-key hosts", async () => {
  // Fix round 1: "__proto__"/"constructor"/... must never match — the table
  // has a null prototype and lookups are hasOwn-guarded.
  const n = createNegotiator({
    hosts: { "host-1": "s1" },
    getClientToken: (...args) => minter.getClientToken(...args),
  });
  for (const id of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
    await assert.rejects(() => n.negotiate(id, "whatever"), (err) => err.status === 403);
  }
  // A hostile JSON table cannot pollute the lookup either.
  const evil = JSON.parse('{"__proto__":{"polluted":true},"host-1":"s1"}');
  const n2 = createNegotiator({
    hosts: evil,
    getClientToken: (...args) => minter.getClientToken(...args),
  });
  await assert.rejects(() => n2.negotiate("__proto__", "x"), (err) => err.status === 403);
  assert.equal({}.polluted, undefined);
  const ok = await n2.negotiate("host-1", "s1");
  assert.match(ok.url, /hyperv\.host-1/);
});

test("negotiator never mints for the timing-parity dummy secret", async () => {
  // Fix round 2 (auth bypass): the dummy expected value used to equalize
  // compare timing must not itself authenticate an unknown host.
  const n = createNegotiator({
    hosts: { "host-1": "s1" },
    getClientToken: (...args) => minter.getClientToken(...args),
  });
  const before = minter.calls.length;
  await assert.rejects(
    () => n.negotiate("nope", "\x00no-such-host\x00"), // mirrors the impl dummy sentinel
    (err) => err.status === 403,
  );
  assert.equal(minter.calls.length, before);
});

test("negotiate throttles repeated failures per host without revealing existence", async () => {
  // Fix round 1: per-host failure budget (auth.js OTP throttle pattern);
  // successes never consume budget, so healthy agents can't lock out.
  // Throttle state exists for every presented id, so 429 reveals nothing.
  const tAuth = createAuth({ store: createMemoryStore(), jwtSecret: "test-secret" });
  const tApp = createApp({
    auth: tAuth,
    serverStore: createMemoryServerStore(),
    jobStore: createMemoryJobStore(),
    negotiate: createNegotiator({
      hosts: { "host-1": "s1" },
      getClientToken: (...args) => minter.getClientToken(...args),
      attemptMax: 2,
      attemptWindowMs: 60 * 1000,
    }),
  });
  const tBase = await tApp.listen(0);
  try {
    const post = async (body) => {
      const res = await fetch(`${tBase}/negotiate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };
    assert.equal((await post({ hostId: "host-1", hostSecret: "bad" })).status, 403);
    assert.equal((await post({ hostId: "host-1", hostSecret: "bad" })).status, 403);
    const throttled = await post({ hostId: "host-1", hostSecret: "bad" });
    assert.equal(throttled.status, 429);
    assert.equal((await post({ hostId: "nope", hostSecret: "x" })).status, 403);
    assert.equal((await post({ hostId: "nope", hostSecret: "x" })).status, 403);
    assert.equal((await post({ hostId: "nope", hostSecret: "x" })).status, 429);
    // A correct secret still succeeds on an unthrottled id.
    assert.equal((await post({ hostId: "host-1", hostSecret: "s1" })).status, 200);
  } finally {
    await tApp.close();
  }
});

test("negotiate audits success and denial", async () => {
  const okBefore = await auth.auditCount("negotiate.ok");
  const deniedBefore = await auth.auditCount("negotiate.denied");
  assert.equal((await api.post("/negotiate", { hostId: "host-1", hostSecret: "s1" })).status, 200);
  assert.equal((await api.post("/negotiate", { hostId: "host-1", hostSecret: "bad" })).status, 403);
  assert.equal((await api.post("/negotiate", { hostId: "nope", hostSecret: "x" })).status, 403);
  assert.equal(await auth.auditCount("negotiate.ok"), okBefore + 1);
  assert.equal(await auth.auditCount("negotiate.denied"), deniedBefore + 2);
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
