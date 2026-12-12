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
  tickOnce,
  defaultHostId,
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

test("ensureConfig with a relaunch marker serves background setup instead of throwing", async () => {
  // Post-update successor: spawned detached (no TTY) from an interactive
  // parent on an unprovisioned host. It must idle like the parent instead
  // of fail-fast exiting and stranding the host with no agent.
  const p = tmpFile(".env");
  fs.writeFileSync(p, "HOST_SECRET=old\n");
  const r = await ensureConfig({
    env: { AGENT_INTERACTIVE_CONSOLE: "1" },
    envPath: p,
    isTTY: false,
    openUi: () => { throw new Error("browser must stay shut without a console"); },
    runSetup: async (opts) => {
      assert.equal(opts.keepOpen, true, "background setup page stays up");
      return { url: "http://127.0.0.1:9/", server: { close() {} }, done: new Promise(() => {}) };
    },
    log: () => {},
  });
  assert.equal(r.configured, false);
  assert.match(String(r.setupUrl), /^http:\/\/127\.0\.0\.1/, "returns the page URL for the ops link");
});

test("ensureConfig with a partial .env serves setup in the background without blocking boot", async (t) => {
  const p = tmpFile(".env");
  fs.writeFileSync(p, "HOST_SECRET=old\n");
  let opened = 0;
  let keepOpen = null;
  let savedOnSave = null;
  const timeout = new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error("blocked on setup page")), 2000);
    if (timer.unref) timer.unref();
  });
  const r = await Promise.race([
    ensureConfig({
      env: {},
      envPath: p,
      isTTY: true,
      openUi: () => { opened++; },
      runSetup: async (opts) => {
        keepOpen = opts.keepOpen;
        savedOnSave = opts.onSave;
        return { url: "http://127.0.0.1:9/", server: { close() {} }, done: new Promise(() => {}) };
      },
      log: () => {},
    }),
    timeout,
  ]);
  assert.equal(r.configured, false);
  assert.equal(opened, 0, "browser stays shut on later boots");
  assert.equal(keepOpen, true, "background setup page stays up");
  assert.match(String(r.setupUrl), /^http:\/\/127\.0\.0\.1/, "returns the page URL for the ops link");
  // The background page still saves: simulate a later form post.
  await savedOnSave({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "https://h/n", HOST_SECRET: "new" });
  assert.equal(loadEnvFile(p).values.HOST_SECRET, "new");
});

test("first run with no .env file still opens the browser and waits", async () => {
  const p = tmpFile(".env");
  let opened = 0;
  const r = await ensureConfig({
    env: {},
    envPath: p,
    isTTY: true,
    openUi: () => { opened++; },
    log: () => {},
    runSetup: async ({ onSave }) => {
      await onSave({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "", HOST_SECRET: "" });
      return { url: "http://127.0.0.1:9/", server: { close() {} }, done: Promise.resolve({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "", HOST_SECRET: "" }) };
    },
  });
  assert.equal(opened, 1, "first run still opens the browser");
  assert.equal(r.configured, false);
});

test("keepOpen setup server stays up after a complete save", async (t) => {
  const dir = path.dirname(tmpFile(".env"));
  const note = path.join(dir, "setup.url");
  const shut = [];
  t.after(() => {
    for (const s of shut) { try { s.close(); } catch {} }
  });
  const saved = {};
  const started = await startSetupServer({
    defaults: { hostId: "h1", negotiateUrl: "" },
    async onSave(values) { Object.assign(saved, values); },
    notePath: note,
    keepOpen: true,
  });
  shut.push(started.server);
  const good = await fetch(started.url + "save", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "HYPERV_HOST_ID=h&NEGOTIATE_URL=https%3A%2F%2Fh&HOST_SECRET=s",
  });
  assert.equal(good.status, 200);
  await started.done;
  assert.equal(saved.HOST_SECRET, "s");
  assert.equal(fs.existsSync(note), true, "note stays while the page stays up");
  const still = await fetch(started.url);
  assert.equal(still.status, 200, "page still serves after a complete save");
});

test("setup server: form renders, empty submit accepted, bad URL rejected", async (t) => {
  async function withServer(fn) {
    const saved = {};
    const started = await startSetupServer({
      defaults: { hostId: "h1", negotiateUrl: "" },
      async onSave(values) {
        Object.assign(saved, values);
      },
    });
    t.after(
      () =>
        new Promise((resolve) => {
          try {
            started.server.close(() => resolve());
          } catch {
            resolve();
          }
          setTimeout(resolve, 500).unref();
        })
    );
    return fn(started, saved);
  }

  await withServer(async ({ url }) => {
    const get = await fetch(url);
    const html = await get.text();
    assert.equal(get.status, 200);
    assert.ok(html.includes('name="HOST_SECRET"'));
    assert.ok(html.includes('name="NEGOTIATE_URL"'));
    assert.ok(html.includes('name="HYPERV_HOST_ID"'));
    const missing = await fetch(url + "nope");
    assert.equal(missing.status, 404);
  });

  await withServer(async ({ url, done, server }, saved) => {
    const empty = await fetch(url + "save", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "HYPERV_HOST_ID=&NEGOTIATE_URL=&HOST_SECRET=",
    });
    assert.equal(empty.status, 200);
    assert.deepEqual(await done, { HYPERV_HOST_ID: require("node:os").hostname() || "localhost", NEGOTIATE_URL: "", HOST_SECRET: "" });
    assert.equal(saved.HOST_SECRET, "");
    // Partial save keeps the page alive for later completion.
    const still = await fetch(url);
    assert.equal(still.status, 200);
    server.close();
  });

  await withServer(async ({ url }) => {
    const bad = await fetch(url + "save", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "HYPERV_HOST_ID=h&NEGOTIATE_URL=not-a-url&HOST_SECRET=",
    });
    assert.equal(bad.status, 400);
  });

  await withServer(async ({ url, done }, saved) => {
    const good = await fetch(url + "save", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "HYPERV_HOST_ID=h7&NEGOTIATE_URL=https%3A%2F%2Fh%2Fn&HOST_SECRET=topsecret",
    });
    assert.equal(good.status, 200);
    assert.deepEqual(await done, { HYPERV_HOST_ID: "h7", NEGOTIATE_URL: "https://h/n", HOST_SECRET: "topsecret" });
    assert.equal(saved.HOST_SECRET, "topsecret");
  });
});

test("defaultHostId prefers explicit config, then computer name", () => {
  assert.equal(defaultHostId({ HYPERV_HOST_ID: "custom" }), "custom");
  const fallback = defaultHostId({});
  assert.ok(fallback && fallback !== "");
  if (!process.env.COMPUTERNAME) {
    assert.equal(fallback, require("node:os").hostname() || "localhost");
  }
});

test("setup page writes and removes the setup.url note", async (t) => {
  const dir = path.dirname(tmpFile(".env"));
  const note = path.join(dir, "setup.url");
  const shut = [];
  t.after(() => {
    for (const s of shut) { try { s.close(); } catch {} }
  });
  const one = await startSetupServer({ defaults: {}, async onSave() {}, notePath: note });
  shut.push(one.server);
  assert.equal(fs.readFileSync(note, "utf8").trim(), one.url);
  const good = await fetch(one.url + "save", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "HYPERV_HOST_ID=h&NEGOTIATE_URL=https%3A%2F%2Fh&HOST_SECRET=s",
  });
  assert.equal(good.status, 200);
  await one.done;
  assert.equal(fs.existsSync(note), false);

  const two = await startSetupServer({ defaults: {}, async onSave() {}, notePath: note });
  shut.push(two.server);
  await fetch(two.url + "save", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "HYPERV_HOST_ID=&NEGOTIATE_URL=&HOST_SECRET=",
  });
  await two.done;
  assert.equal(fs.existsSync(note), true);
  assert.equal(fs.readFileSync(note, "utf8").trim(), two.url);
});

test("--setup opens the page even when fully configured", async () => {
  let opened = 0;
  const env = { HOST_SECRET: "s", NEGOTIATE_URL: "https://h/n", HYPERV_HOST_ID: "h" };
  const r = await ensureConfig({
    env,
    envPath: tmpFile(".env"),
    isTTY: true,
    forceSetup: true,
    openUi: () => { opened++; },
    runSetup: async () => ({ done: Promise.resolve({ HYPERV_HOST_ID: "h", NEGOTIATE_URL: "https://h/n", HOST_SECRET: "s" }) }),
  });
  assert.equal(opened, 1);
  assert.equal(r.configured, true);
});

test("ensureConfig reports incomplete when setup leaves values empty", async () => {
  const p = tmpFile(".env");
  const env = {};
  const r = await ensureConfig({
    env,
    envPath: p,
    isTTY: true,
    openUi: () => {},
    runSetup: async ({ onSave }) => {
      await onSave({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "", HOST_SECRET: "" });
      return { done: Promise.resolve({ HYPERV_HOST_ID: "h9", NEGOTIATE_URL: "", HOST_SECRET: "" }) };
    },
  });
  assert.equal(r.configured, false);
});

test("tickOnce waits offline, connects once configured, then polls", async () => {
  const logs = [];
  const log = (m) => logs.push(m);
  const polls = [];
  const holder = {};
  let agents = 0;
  const createAgent = () => {
    agents++;
    return { pollOnce: async () => { polls.push(1); } };
  };
  const env = {};
  let r = await tickOnce({ env, envPath: tmpFile(".env"), holder, createAgent, log });
  assert.equal(r.waiting, true);
  assert.equal(agents, 0);
  assert.ok(logs.some((m) => m.includes("waiting for configuration")));
  env.HOST_SECRET = "s";
  env.NEGOTIATE_URL = "https://h/n";
  r = await tickOnce({ env, envPath: tmpFile(".env"), holder, createAgent, log });
  assert.equal(r.connected, true);
  assert.equal(agents, 1);
  await tickOnce({ env, envPath: tmpFile(".env"), holder, createAgent, log });
  assert.equal(agents, 1);
  assert.equal(polls.length, 2);
});

test("tickOnce logs the waiting reminder only once until configured", async () => {
  const logs = [];
  const log = (m) => logs.push(m);
  const holder = {};
  const noopAgent = () => ({ pollOnce: async () => {} });
  const env = {};
  await tickOnce({ env, envPath: tmpFile(".env"), holder, createAgent: noopAgent, log });
  await tickOnce({ env, envPath: tmpFile(".env"), holder, createAgent: noopAgent, log });
  await tickOnce({ env, envPath: tmpFile(".env"), holder, createAgent: noopAgent, log });
  assert.equal(logs.filter((m) => m.includes("waiting for configuration")).length, 1);
});

test("setup page renders a disk drive input and saves it", async (t) => {
  const html = renderSetupPage({ hostId: "h1", negotiateUrl: "", diskDrive: "F" });
  assert.ok(html.includes("VM_DISK_DRIVE"), "drive input rendered");
  const saved = {};
  const started = await startSetupServer({
    defaults: { hostId: "h1", negotiateUrl: "", diskDrive: "F" },
    async onSave(values) {
      Object.assign(saved, values);
    },
    keepOpen: true,
  });
  t.after(() => {
    try {
      started.server.close();
    } catch {}
  });
  const res = await fetch(started.url + "save", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "HYPERV_HOST_ID=h&NEGOTIATE_URL=https%3A%2F%2Fh&HOST_SECRET=s&VM_DISK_DRIVE=G",
  });
  assert.equal(res.status, 200);
  assert.equal(saved.VM_DISK_DRIVE, "G");
});
