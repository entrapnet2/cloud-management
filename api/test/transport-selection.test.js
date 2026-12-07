"use strict";

// Production transport selection is fail-closed.
// Hermetic: no MySQL, no Azure I/O (the real SDK client is constructed but
// never sends). node:test only.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { createApp, buildUsage } = require("../src/app");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createServiceSendClient } = require("../src/webpubsub");

const FAKE_CONN = "Endpoint=https://fake.webpubsub.azure.com;AccessKey=ZmFrZT0=;Version=1.0;";
const FAKE_HUB = "hyperv-hub";

let saved;

before(() => {
  saved = {
    WEBPUBSUB_CONNECTION_STRING: process.env.WEBPUBSUB_CONNECTION_STRING,
    WEBPUBSUB_HUB: process.env.WEBPUBSUB_HUB,
    WEBPUBSUB_SKU: process.env.WEBPUBSUB_SKU,
  };
  delete process.env.WEBPUBSUB_CONNECTION_STRING;
  delete process.env.WEBPUBSUB_HUB;
  delete process.env.WEBPUBSUB_SKU;
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function clearWebPubSubEnv() {
  delete process.env.WEBPUBSUB_CONNECTION_STRING;
  delete process.env.WEBPUBSUB_HUB;
}

test("no connection config falls back to memory", async () => {
  clearWebPubSubEnv();
  const app = createApp();
  try {
    assert.equal(app.transport.kind, "memory");
  } finally {
    await app.close();
  }
});

test("connection config selects webpubsub", async () => {
  clearWebPubSubEnv();
  process.env.WEBPUBSUB_CONNECTION_STRING = FAKE_CONN;
  process.env.WEBPUBSUB_HUB = FAKE_HUB;
  const app = createApp();
  try {
    assert.equal(app.transport.kind, "webpubsub");
  } finally {
    await app.close();
    clearWebPubSubEnv();
  }
});

test("connection string without hub fails fast, not silent", () => {
  clearWebPubSubEnv();
  process.env.WEBPUBSUB_CONNECTION_STRING = FAKE_CONN;
  assert.throws(() => createApp(), /WEBPUBSUB_HUB/);
  clearWebPubSubEnv();
});

test("service send client requires connection config", () => {  clearWebPubSubEnv();
  assert.throws(() => createServiceSendClient(), /not configured/);
  process.env.WEBPUBSUB_CONNECTION_STRING = FAKE_CONN;
  process.env.WEBPUBSUB_HUB = FAKE_HUB;
  const client = createServiceSendClient();
  assert.equal(typeof client.sendToGroup, "function");
  clearWebPubSubEnv();
});

test("usage kind is unknown when no transport is in play", () => {
  clearWebPubSubEnv();
  assert.equal(buildUsage(undefined).transport, "unknown");
  assert.equal(buildUsage(undefined).messagesSent, 0);
});

test("health reports memory kind and Free tier by default", async () => {
  clearWebPubSubEnv();
  delete process.env.WEBPUBSUB_SKU;
  const auth = createAuth({ store: createMemoryStore(), jwtSecret: "test-secret" });
  const app = createApp({ auth });
  const base = await app.listen(0);
  try {
    const admin = await auth.invite(
      { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
      { userId: null },
    );
    const tok = (await auth.issueTokens(admin)).accessToken;
    const res = await fetch(`${base}/admin/health`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.usage.transport, "memory");
    assert.equal(body.usage.tier, "Free");
    assert.equal(body.usage.sku, "Free");
    assert.equal(body.usage.connectionsCap, 20);
    assert.equal(body.usage.messagesCapPerDay, 20000);
  } finally {
    await app.close();
  }
});

test("health reflects WEBPUBSUB_SKU Standard tier", async () => {
  clearWebPubSubEnv();
  process.env.WEBPUBSUB_SKU = "Standard_S1";
  const auth = createAuth({ store: createMemoryStore(), jwtSecret: "test-secret" });
  const app = createApp({ auth });
  const base = await app.listen(0);
  try {
    const admin = await auth.invite(
      { email: "admin@globalconnect.com.my", isAdmin: true, tenantId: 1 },
      { userId: null },
    );
    const tok = (await auth.issueTokens(admin)).accessToken;
    const res = await fetch(`${base}/admin/health`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.usage.tier, "Standard");
    assert.equal(body.usage.sku, "Standard_S1");
    assert.match(String(body.usage.upgradeNote), /Standard/);
  } finally {
    await app.close();
    delete process.env.WEBPUBSUB_SKU;
  }
});
