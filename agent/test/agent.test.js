"use strict";

// Envelope + subscriber hardening tests: defense in depth around the
// allowlist (direct buildPowerScript/spawnPower calls re-validate),
// envelope gating (no publish/no spawn without hostId+jobId), and the
// subscriber's drop+log behavior on undecodable input.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { buildPowerScript, spawnPower, handlePowerMessage, createAgent } = require("../src/agent");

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
