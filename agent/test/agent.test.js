"use strict";

// Envelope + subscriber hardening tests: defense in depth around the
// allowlist (direct buildPowerScript/spawnPower calls re-validate),
// envelope gating (no publish/no spawn without hostId+jobId), and the
// subscriber's drop+log behavior on undecodable input.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { buildPowerScript, spawnPower, handlePowerMessage, createAgent } = require("../src/agent");
const {
  createWebPubSubAgent,
  agentGroupFor,
  transportName,
  TOKEN_TTL_SEC,
  RENEW_AFTER_SEC,
} = require("../src/agent");

const BASE = {
  jobId: "job-1",
  tenantId: 7,
  serverId: 9,
  hostId: "hv-01",
  vmName: "web-01",
  action: "restart",
  idempotencyKey: "k1",
};

function fakeNats() {
  const published = [];
  const handlers = {};
  return {
    published,
    handlers,
    publish: async (subject, bytes) => {
      published.push([subject, JSON.parse(bytes.toString("utf8"))]);
    },
    subscribe: (subject, cb) => {
      handlers[subject] = cb;
      return { subject };
    },
  };
}

function successSpawn(calls) {
  return (bin, args) => {
    calls.push([bin, args]);
    const child = new EventEmitter();
    child.stderr = { on: () => {} };
    setImmediate(() => child.emit("close", 0));
    return child;
  };
}

test("buildPowerScript re-validates: rejects injection on direct call", () => {
  assert.throws(() => buildPowerScript("a; Remove-VM x", "restart"), /invalid vm/);
  assert.throws(() => buildPowerScript("web-01", "delete"), /invalid action/);
  assert.equal(buildPowerScript("web-01", "restart"), "Restart-VM -Name 'web-01' -Force");
});

test("spawnPower re-validates without spawning", async () => {
  let called = 0;
  const never = () => {
    called += 1;
    throw new Error("must not spawn");
  };
  await assert.rejects(
    (async () => spawnPower({ vmName: "a; Remove-VM x", action: "restart" }, never))(),
    /invalid vm/,
  );
  assert.equal(called, 0);
});

test("handlePowerMessage drops envelope without hostId/jobId: no publish, no spawn", async () => {
  for (const msg of [
    null,
    "string",
    { ...BASE, hostId: "" },
    { ...BASE, hostId: undefined },
    { ...BASE, jobId: "" },
    { ...BASE, jobId: undefined },
    { ...BASE, jobId: null },
  ]) {
    const nats = fakeNats();
    let spawned = 0;
    const res = await handlePowerMessage(msg, {
      nats,
      spawnFn: () => {
        spawned += 1;
        throw new Error("must not spawn");
      },
    });
    assert.deepStrictEqual(res.ok, false, JSON.stringify(msg));
    assert.equal(nats.published.length, 0, JSON.stringify(msg));
    assert.equal(spawned, 0, JSON.stringify(msg));
  }
});

test("handlePowerMessage accepts numeric jobId (Task 1 store uses numbers)", async () => {
  const nats = fakeNats();
  const calls = [];
  const res = await handlePowerMessage({ ...BASE, jobId: 42 }, { nats, spawnFn: successSpawn(calls) });
  assert.deepStrictEqual(res, { ok: true });
  assert.ok(nats.published.some(([s]) => s === "jobs.42.steps"));
});

test("progress event carries no embedded script detail", async () => {
  const nats = fakeNats();
  const calls = [];
  await handlePowerMessage(BASE, { nats, spawnFn: successSpawn(calls) });
  const progress = nats.published.filter(([, p]) => p.phase === "progress");
  assert.equal(progress.length, 2);
  for (const [, p] of progress) assert.ok(!("detail" in p));
});

test("subscriber drops undecodable Buffer: no throw, no publish", async () => {
  const nats = fakeNats();
  const { subject } = createAgent({ hostId: "hv-01", nats, spawnFn: successSpawn([]) });
  await nats.handlers[subject](Buffer.from("{not json"));
  assert.equal(nats.published.length, 0);
});

test("subscriber handles Buffer-encoded envelope end to end", async () => {
  const nats = fakeNats();
  const calls = [];
  const { subject } = createAgent({ hostId: "hv-01", nats, spawnFn: successSpawn(calls) });
  assert.equal(subject, "hyperv.hv-01.power");
  await nats.handlers[subject](Buffer.from(JSON.stringify(BASE)));
  assert.equal(calls.length, 1);
  assert.deepStrictEqual(
    nats.published.map(([, p]) => p.phase),
    ["started", "started", "progress", "progress", "done", "done"],
  );
});

// Task 3 (TDD RED): WebSocket agent behind TRANSPORT=webpubsub. Hermetic:
// fake negotiate endpoint (fetch stub) + fake WebSocket server (connect
// stub). No network, no Azure, PowerShell execution untouched (same
// validatePower/spawnPower path via handlePowerMessage).

function makeNegotiateServer({ secret = "s1" } = {}) {
  const calls = [];
  let expired = false;
  let group = "hyperv.host-1";
  return {
    calls,
    expireToken() {
      expired = true;
    },
    setGroup(g) {
      group = g;
    },
    async fetch(url, { body } = {}) {
      const parsed = JSON.parse(String(body));
      calls.push({ url, ...parsed });
      if (parsed.hostId !== "host-1" || parsed.hostSecret !== secret) {
        return { ok: false, status: 403, json: async () => ({ error: "invalid hostSecret" }) };
      }
      const n = calls.length;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          // A fresh URL per call; pre-expiry URLs are dead server-side once
          // expired (the harness simulates that by closing the socket below).
          url: `wss://wps.fake/c-${n}`,
          group,
          expiresInSec: TOKEN_TTL_SEC,
        }),
      };
    },
  };
}

function makeWsServer() {
  const connectCalls = [];
  const sockets = [];
  function connect(url, handlers) {
    const socket = {
      url,
      sent: [],
      closed: false,
      readyState: 1,
      async send(frame) {
        this.sent.push(JSON.parse(String(frame)));
      },
      close() {
        this.closed = true;
        this.readyState = 3;
      },
      serverPush(obj) {
        handlers.onMessage(typeof obj === "string" ? obj : JSON.stringify(obj));
      },
      serverClose(code = 4401) {
        this.readyState = 3;
        this.closed = true;
        handlers.onClose(code);
      },
    };
    connectCalls.push({ url });
    sockets.push(socket);
    handlers.onOpen();
    return socket;
  }
  return { connectCalls, sockets, connect };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("webpubsub agent negotiates group token and handles a power message", async () => {
  const negotiate = makeNegotiateServer();
  const ws = makeWsServer();
  let nowMs = 1_000_000;
  const spawnCalls = [];
  const agent = createWebPubSubAgent({
    hostId: "host-1",
    hostSecret: "s1",
    negotiateUrl: "http://api.local/negotiate",
    fetchImpl: (...args) => negotiate.fetch(...args),
    connectImpl: (...args) => ws.connect(...args),
    spawnFn: successSpawn(spawnCalls),
    clock: () => nowMs,
  });
  const first = await agent.pollOnce();
  assert.equal(first.ok, true);
  assert.equal(agent.negotiateCalls, 1);
  assert.equal(agent.group, "hyperv.host-1");
  assert.equal(ws.connectCalls.length, 1);

  ws.sockets[0].serverPush({
    jobId: "job-1",
    tenantId: 7,
    serverId: 9,
    hostId: "host-1",
    vmName: "web-01",
    action: "restart",
    idempotencyKey: "k1",
  });
  for (let i = 0; i < 50 && !agent.sent.some((f) => f.payload && f.payload.phase === "done"); i++) {
    await flush();
  }
  assert.equal(spawnCalls.length, 1);
  const phases = agent.sent.map((f) => f.payload.phase);
  assert.ok(phases.includes("done"), `expected a done step upstream, got ${JSON.stringify(phases)}`);
});

test("agent refetches token on unauthorized and resumes group", async () => {
  const negotiate = makeNegotiateServer();
  const ws = makeWsServer();
  let nowMs = 2_000_000;
  const agent = createWebPubSubAgent({
    hostId: "host-1",
    hostSecret: "s1",
    negotiateUrl: "http://api.local/negotiate",
    fetchImpl: (...args) => negotiate.fetch(...args),
    connectImpl: (...args) => ws.connect(...args),
    clock: () => nowMs,
  });
  await agent.pollOnce();
  assert.equal(agent.negotiateCalls, 1);
  // The issued token dies mid-session: the server kills the socket as
  // unauthorized.
  negotiate.expireToken();
  ws.sockets[0].serverClose(4401);
  await agent.pollOnce();
  assert.equal(agent.negotiateCalls, 2);
  assert.equal(agent.group, "hyperv.host-1");
  assert.equal(ws.connectCalls.length, 2);
});

test("agent renews proactively at 5h while the socket is still healthy", async () => {
  const negotiate = makeNegotiateServer();
  const ws = makeWsServer();
  let nowMs = 3_000_000;
  const agent = createWebPubSubAgent({
    hostId: "host-1",
    hostSecret: "s1",
    negotiateUrl: "http://api.local/negotiate",
    fetchImpl: (...args) => negotiate.fetch(...args),
    connectImpl: (...args) => ws.connect(...args),
    clock: () => nowMs,
  });
  await agent.pollOnce();
  assert.equal(agent.negotiateCalls, 1);
  // 4h in: inside the 6h TTL, before the 5h renew line — no refetch.
  nowMs += 4 * 60 * 60 * 1000;
  await agent.pollOnce();
  assert.equal(agent.negotiateCalls, 1);
  assert.equal(ws.connectCalls.length, 1);
  // Past the 5h renew line but before expiry: proactive refetch + resume.
  nowMs += 61 * 60 * 1000;
  assert.ok(nowMs - 3_000_000 > RENEW_AFTER_SEC * 1000, "test must cross the renew line");
  await agent.pollOnce();
  assert.equal(agent.negotiateCalls, 2);
  assert.equal(agent.group, "hyperv.host-1");
  assert.equal(ws.connectCalls.length, 2);
  assert.ok(Math.abs(agent.expiresAtMs - (nowMs + TOKEN_TTL_SEC * 1000)) < 1000);
});

test("agent surfaces a bad host secret instead of connecting", async () => {
  const negotiate = makeNegotiateServer();
  const ws = makeWsServer();
  const agent = createWebPubSubAgent({
    hostId: "host-1",
    hostSecret: "wrong",
    negotiateUrl: "http://api.local/negotiate",
    fetchImpl: (...args) => negotiate.fetch(...args),
    connectImpl: (...args) => ws.connect(...args),
  });
  await assert.rejects(() => agent.pollOnce(), /negotiate rejected: 403/);
  assert.equal(agent.negotiateCalls, 0);
  assert.equal(ws.connectCalls.length, 0);
});

test("agent drops a token whose group does not match its host", async () => {
  // Fix round 1: the agent validates the server-returned group against its
  // own hyperv.{hostId} — a token scoped to another group is dropped (no
  // connect, no call counted) and the next poll renegotiates.
  const negotiate = makeNegotiateServer();
  const ws = makeWsServer();
  const agent = createWebPubSubAgent({
    hostId: "host-1",
    hostSecret: "s1",
    negotiateUrl: "http://api.local/negotiate",
    fetchImpl: (...args) => negotiate.fetch(...args),
    connectImpl: (...args) => ws.connect(...args),
    clock: () => 9_000_000,
  });
  negotiate.setGroup("hyperv.other");
  await assert.rejects(() => agent.pollOnce(), /group mismatch/);
  assert.equal(agent.negotiateCalls, 0);
  assert.equal(ws.connectCalls.length, 0);
  assert.equal(agent.group, "hyperv.host-1");
  negotiate.setGroup("hyperv.host-1");
  const ok = await agent.pollOnce();
  assert.equal(ok.reused, false);
  assert.equal(agent.negotiateCalls, 1);
  assert.equal(ws.connectCalls.length, 1);
});

test("unknown TRANSPORT fails fast instead of a silent NATS fallback", () => {
  assert.equal(transportName({}), "nats");
  assert.equal(transportName({ TRANSPORT: "nats" }), "nats");
  assert.equal(transportName({ TRANSPORT: "webpubsub" }), "webpubsub");
  assert.throws(() => transportName({ TRANSPORT: "bogus" }), /unknown TRANSPORT/);
  assert.throws(() => transportName({ TRANSPORT: "NATS" }), /unknown TRANSPORT/);
  assert.equal(agentGroupFor("host-1"), "hyperv.host-1");
});
