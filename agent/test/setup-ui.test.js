"use strict";

// First-run setup UI tests: .env round-trip, config gating, and a real
// loopback HTTP round trip (form render, valid save, invalid save).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  loadEnvFile,
  saveEnvFile,
  applyEnvFile,
  missingKeys,
  renderSetupPage,
  startSetupServer,
  ensureConfig,
} = require("../src/setup-ui");

function tmpFile(name) {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hv-setup-")), name);
  return p;
}

test("env round trip preserves values, quoting, and order", () => {
  const p = tmpFile(".env");
  fs.writeFileSync(p, '# comment\nA=1\nB=x y\nC="q \\"qq\\" q"\nEMPTY=\n');
  const { values, order } = loadEnvFile(p);
  assert.deepEqual(values, { A: "1", B: "x y", C: 'q "qq" q', EMPTY: "" });
  assert.deepEqual(order, ["A", "B", "C", "EMPTY"]);
  const out = tmpFile("out.env");
  saveEnvFile(out, values, order);
  const back = loadEnvFile(out);
  assert.deepEqual(back.values, values);
});

test("applyEnvFile fills gaps but never overrides real env", () => {
  const env = { A: "real", HOST_SECRET: "" };
  applyEnvFile(env, "/nonexistent-hv-test.env");
  assert.equal(env.A, "real");
  const p = tmpFile(".env");
  fs.writeFileSync(p, "A=from-file\nHOST_SECRET=s3\nNEW_K=v\n");
  applyEnvFile(env, p);
  assert.equal(env.A, "real");
  assert.equal(env.HOST_SECRET, "s3");
  assert.equal(env.NEW_K, "v");
});

test("missingKeys names exactly the absent required keys", () => {
  assert.deepEqual(missingKeys({}), ["HOST_SECRET", "NEGOTIATE_URL"]);
  assert.deepEqual(missingKeys({ HOST_SECRET: "x" }), ["NEGOTIATE_URL"]);
  assert.deepEqual(missingKeys({ HOST_SECRET: "x", NEGOTIATE_URL: "https://h/n" }), []);
});

test("renderSetupPage escapes injected values", () => {
  const html = renderSetupPage({ hostId: '"><script>', negotiateUrl: "x", error: "<b>no</b>" });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
  assert.ok(html.includes("&lt;b&gt;no&lt;/b&gt;"));
});

test("ensureConfig passes through complete config without UI", async () => {
  let called = 0;
  const env = { HOST_SECRET: "s", NEGOTIATE_URL: "https://h/n", HYPERV_HOST_ID: "h1" };
  const r = await ensureConfig({
    env,
    envPath: tmpFile(".env"),
    isTTY: true,
    runSetup: async () => { called++; throw new Error("must not run"); },
  });
  assert.equal(r.configured, true);
  assert.equal(called, 0);
});

test("ensureConfig throws naming missing keys when non-interactive", async () => {
  await assert.rejects(
    ensureConfig({ env: {}, envPath: tmpFile(".env"), isTTY: false, runSetup: async () => { throw new Error("must not run"); } }),
    /HOST_SECRET.*NEGOTIATE_URL/
  );
});

test("ensureConfig merges stubbed setup values and persists them", async () => {
  const p = tmpFile(".env");
  fs.writeFileSync(p, "HOST_SECRET=old\n");
  const env = {};
  const r = await ensureConfig({
    env,
    envPath: p,
    isTTY: true,
    openUi: () => {},
    runSetup: async ({ onSave }) => {
      await onSave({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "https://h/n", HOST_SECRET: "new" });
      return { done: Promise.resolve({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "https://h/n", HOST_SECRET: "new" }) };
    },
  });
  assert.equal(r.configured, true);
  assert.equal(env.HOST_SECRET, "new");
  assert.equal(env.HYPERV_HOST_ID, "h9");
  const back = loadEnvFile(p);
  assert.equal(back.values.HOST_SECRET, "new");
});

test("setup server: form renders, valid save persists, invalid rejected", async (t) => {
  const p = tmpFile(".env");
  let saved = null;
  const { server, url, done } = await startSetupServer({
    defaults: { hostId: "h1", negotiateUrl: "" },
    async onSave(values) {
      saved = values;
      const { values: existing, order } = loadEnvFile(p);
      saveEnvFile(p, { ...existing, ...values }, order);
    },
  });
  t.after(
    () =>
      new Promise((resolve) => {
        const done2 = () => resolve();
        try {
          server.close(done2);
        } catch {
          resolve();
        }
        setTimeout(resolve, 500).unref();
      })
  );
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const get = await fetch(url);
  const html = await get.text();
  assert.equal(get.status, 200);
  assert.ok(html.includes('name="HOST_SECRET"'));
  assert.ok(html.includes('name="NEGOTIATE_URL"'));
  assert.ok(html.includes('name="HYPERV_HOST_ID"'));

  const missing = await fetch(url + "nope");
  assert.equal(missing.status, 404);

  const bad = await fetch(url + "save", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "HYPERV_HOST_ID=&NEGOTIATE_URL=https%3A%2F%2Fh%2Fn&HOST_SECRET=",
  });
  assert.equal(bad.status, 400);

  const good = await fetch(url + "save", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "HYPERV_HOST_ID=h7&NEGOTIATE_URL=https%3A%2F%2Fh%2Fn&HOST_SECRET=topsecret",
  });
  assert.equal(good.status, 200);
  const values = await done;
  assert.deepEqual(values, { HYPERV_HOST_ID: "h7", NEGOTIATE_URL: "https://h/n", HOST_SECRET: "topsecret" });
  assert.deepEqual(saved, values);
  assert.equal(loadEnvFile(p).values.HOST_SECRET, "topsecret");
});
