"use strict";

// Loopback provisioning UI: page renders the three modes, invalid input is
// rejected with 400 before any PowerShell runs, valid runs execute async
// with live logs, and a parked run resumes from saved state.
// Secrets must never land in saved state or logs.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const { createProvisionApi } = require("../src/provision-ui");
const { buildProvisionPlan } = require("../src/provision");
const { loadState, saveState, appendAudit } = require("../src/local-state");
const { defaultHostId } = require("../src/setup-ui");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-"));
}

function fakeRunPs(calls, { failOn = null, calls: shared } = {}) {
  const seen = shared || calls;
  return async (script, extra) => {
    seen.push({ script, hasSecret: String(script).includes("S3cret!") || (extra && JSON.stringify(extra).includes("S3cret!")) });
    if (failOn && String(script).includes(failOn)) return { code: 1, stdout: "", stderr: "boom" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

function postForm(port, pathname, fields) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(fields).toString();
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => resolve({ status: res.statusCode, body: raw }));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: pathname }, (res) => {
      let raw = "";
      res.on("data", (c) => { raw += c; });
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(raw) }));
    }).on("error", reject);
  });
}

function withApi(overrides = {}) {
  const dir = tmpDir();
  const calls = [];
  const runPs = overrides.runPs || fakeRunPs(calls, overrides.fakeOpts);
  const api = createProvisionApi({
    buildPlan: buildProvisionPlan,
    runProvision: require("../src/provision").runProvision,
    saveState,
    loadState,
    appendAudit,
    stateDir: dir,
    runPs,
    log: () => {},
    ...(overrides.api || {}),
  });
  return { api, dir, calls };
}

async function withServer(api, t, fn) {
  const server = http.createServer((req, res) => {
    Promise.resolve(api.handle(req, res)).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
      }
    }).catch((err) => {
      if (!res.headersSent) { res.writeHead(500, { "Content-Type": "text/plain" }); }
      try { res.end("internal error"); } catch {}
      void err;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { try { if (server.closeAllConnections) server.closeAllConnections(); server.close(() => resolve()); } catch { resolve(); } }));
  return fn(`http://127.0.0.1:${server.address().port}`);
}

test("provisioning page lists all three modes with forms", async (t) => {
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("switch"));
    assert.ok(res.body.includes("new-vm") || res.body.includes("empty"));
    assert.ok(res.body.includes("ad-rds"));
  });
});

test("invalid provisioning input is rejected before any PowerShell runs", async (t) => {
  const { api, calls } = withApi();
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", { mode: "empty", vmName: 'x"; Remove-VM *', memory: "4GB", switchName: "s", vhdPath: "e:\\b.vhdx" });
    assert.equal(res.status, 400);
    assert.equal(calls.filter((c) => /New-VM|New-VMSwitch/.test(c.script)).length, 0);
  });
});

test("valid run executes async with live log lines in order", async (t) => {
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw", vhdPath: "e:\\b.vhdx",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    assert.ok(id);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done) break;
    }
    assert.equal(state.done, true);
    assert.ok(state.log.length >= 3);
    assert.ok(state.log[0].includes("switch"));
  });
});

test("saved state and logs never contain secrets", async (t) => {
  const { api, dir } = withApi({});
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "ad-rds",
      domain: "client.local",
      switchName: "sw",
      adVm: "ad",
      rdsVm: "rds",
      adIp: "10.0.0.2",
      rdsIp: "10.0.0.3",
      gateway: "10.0.0.1",
      adminPassword: "S3cret!",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.done, true);
    const fs = require("node:fs");
    const path = require("node:path");
    const rawFiles = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
    assert.equal(rawFiles.includes("S3cret!"), false);
    assert.equal(JSON.stringify(state.log).includes("S3cret!"), false);
  });
});

test("parked run resumes from saved state without redoing done steps", async (t) => {
  const calls = [];
  let failOnce = true;
  const runPs = async (script, extra) => {
    calls.push(script);
    if (failOnce && /New-VMSwitch/.test(script)) { failOnce = false; return { code: 1, stdout: "", stderr: "boom" }; }
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api, dir } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "switch", switchName: "sw",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.failed, true);
    const createdBefore = calls.filter((s) => /New-VMSwitch/.test(s)).length;
    const resumed = await postForm(port, `/provision/resume?id=${id}`, {});
    assert.equal(resumed.status, 202);
    let done;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      done = s.json;
      if (done.done) break;
    }
    assert.equal(done.done, true);
    // The failed step ran exactly once more on resume — done steps were skipped.
    assert.equal(calls.filter((s) => /New-VMSwitch/.test(s)).length, createdBefore + 1);
  });
});

test("provision server serves the page on loopback and records its URL", async (t) => {
  const { api, dir } = withApi({});
  const { startProvisionServer } = require("../src/provision-ui");
  const notePath = path.join(dir, "provision.url");
  const { url, close } = await startProvisionServer({ api, port: 0, notePath, log: () => {} });
  t.after(() => close());
  const res = await new Promise((resolve, reject) => {
    http.get(url, (r) => {
      let raw = "";
      r.on("data", (c) => { raw += c; });
      r.on("end", () => resolve({ status: r.statusCode, body: raw }));
    }).on("error", reject);
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("Offline provisioning"));
  assert.equal(fs.readFileSync(notePath, "utf8").trim(), url);
});

test("provision start and resume refuse with 409 while an update is in progress", async (t) => {
  const { api, dir } = withApi({ api: { isBlocked: () => true } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", { mode: "switch", switchName: "sw" });
    assert.equal(started.status, 409);
    assert.equal(started.body, "update in progress");
    const resumed = await postForm(port, "/provision/resume?id=run-missing", {});
    assert.equal(resumed.status, 409);
    assert.equal(fs.readdirSync(dir).filter((f) => f === "provision-state.json").length, 0, "blocked start persists nothing");
  });
});

test("provision start and resume work normally when no update is running", async (t) => {
  const { api } = withApi({ api: { isBlocked: () => false } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", { mode: "switch", switchName: "sw" });
    assert.equal(started.status, 202);
    const resumed = await postForm(port, `/provision/resume?id=${JSON.parse(started.body).id}`, {});
    assert.equal(resumed.status, 202);
  });
});

test("stale switch submits 400 with no PowerShell", async (t) => {
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }];
  const calls = [];
  const runPs = async (script) => {
    calls.push({ script });
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/Get-VMSwitch/.test(script)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", { mode: "empty", client: "C", server: "S", ip: "172.31.9.9", switchName: "gone-switch" });
    assert.equal(res.status, 400);
    assert.equal(calls.filter((c) => /New-VM/.test(c.script)).length, 0);
  });
});

test("inventory outage fails a client create with 503, not 400", async (t) => {
  const calls = [];
  const runPs = async (script) => {
    calls.push({ script });
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 1, stdout: "", stderr: "boom" };
    if (/Get-VMSwitch/.test(script)) return { code: 1, stdout: "", stderr: "boom" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api, dir } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", { mode: "empty", client: "C", server: "S", ip: "172.31.9.9", switchName: "vSwitch-EVCO" });
    assert.equal(res.status, 503);
    assert.match(res.body, /inventory unavailable/);
    assert.equal(calls.filter((c) => /New-VM/.test(c.script)).length, 0);
    assert.deepEqual(fs.readdirSync(dir), [], "outage writes no state and no audit");
  });
});

test("legacy post still provisions when inventory queries would fail", async (t) => {
  const runPs = async (script) => {
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 1, stdout: "", stderr: "boom" };
    if (/Get-VMSwitch/.test(script)) return { code: 1, stdout: "", stderr: "boom" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw", vhdPath: "e:\\b.vhdx",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done) break;
    }
    assert.equal(state.done, true);
  });
});

test("existing switch with isNewSwitch flag still enforces group-match (400, no provisioning)", async (t) => {
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }];
  const calls = [];
  const runPs = async (script) => {
    calls.push({ script });
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/Get-VMSwitch/.test(script)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", { mode: "empty", client: "C", server: "S", ip: "172.31.9.9", switchName: "vSwitch-EVCO", isNewSwitch: "on" });
    assert.equal(res.status, 400);
    assert.match(res.body, /172\.31\.4/);
    assert.equal(calls.filter((c) => /New-VM|New-VMSwitch/.test(c.script)).length, 0);
  });
});

test("new switch name with a space is rejected early with a clear error", async (t) => {
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [];
  const calls = [];
  const runPs = async (script) => {
    calls.push({ script });
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/Get-VMSwitch/.test(script)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", { mode: "empty", client: "C", server: "S", ip: "172.31.20.2", switchName: "__new__", newSwitchName: "my switch" });
    assert.equal(res.status, 400);
    assert.match(res.body, /space/i);
    assert.equal(calls.filter((c) => /New-VM|New-VMSwitch/.test(c.script)).length, 0);
  });
});

test("suggest hint follows its own form's dropdown (per-form scoping)", () => {
  const { renderProvisionPage } = require("../src/provision-ui");
  const html = renderProvisionPage([], { switches: ["vSwitch-EVCO"] });
  assert.ok(html.includes("closest(") || /form\.querySelector/.test(html), "generated script should scope per-form");
  assert.ok(
    !html.includes("document.querySelector('select") && !html.includes('document.querySelector("select'),
    "generated script must not read the value from a document-wide first-match select"
  );
});

test("empty form lists customers with a new-customer option", async (t) => {
  const { renderProvisionPage } = require("../src/provision-ui");
  const html = renderProvisionPage([], { switches: ["evco-switch"], customers: [{ name: "EVCO 2", switches: ["evco-switch"], vmCount: 1 }] });
  assert.ok(html.includes('name="customer"'), "customer select rendered");
  assert.ok(html.includes("EVCO 2"), "existing customer listed");
  assert.ok(html.includes("__new__"), "new-customer option present");
});

test("provision page falls back to free-text Client when inventory is down", async (t) => {
  const runPs = async (script) => {
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 1, stdout: "", stderr: "boom" };
    if (/Get-VMSwitch/.test(script)) return { code: 1, stdout: "", stderr: "boom" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200, "page itself never 503s");
    assert.ok(res.body.includes('name="client"'), "free-text Client input rendered");
    assert.ok(!res.body.includes('<select name="customer"'), "no customer dropdown without inventory");
  });
});

test("empty form offers preset images when the catalog loads", () => {
  const { renderProvisionPage } = require("../src/provision-ui");
  const html = renderProvisionPage([], {
    switches: ["sw"],
    customers: [{ name: "EVCO 2", switches: ["sw"], vmCount: 1 }],
    images: [{ name: "Ubuntu 24.04", url: "https://example.com/img/ubuntu.vhdx", sha256: "ab".repeat(32) }],
  });
  assert.ok(html.includes('name="osSource"'), "source radio rendered");
  assert.ok(html.includes("Ubuntu 24.04"), "preset entry listed");
  assert.ok(html.includes('name="imagePreset"'), "preset select rendered");
  assert.ok(html.includes('name="vhdUrl"'), "custom URL input rendered");
  assert.ok(html.includes('name="vhdSha256"'), "checksum input rendered");
});

test("empty form degrades to local-path-only when the catalog is unavailable", async (t) => {
  // Break caught: a corrupt or missing catalog breaking the page instead
  // of degrading to local-path-only.
  const { api } = withApi({ api: { loadCatalogFn: () => { throw new Error("disk gone"); } } });
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200, "page itself never errors on catalog failure");
    assert.ok(res.body.includes('name="vhdPath"'), "local path input still rendered");
    assert.ok(!res.body.includes('name="imagePreset"'), "no preset select without a catalog");
  });
});

test("preset image post resolves the catalog entry and fetches before attach", async (t) => {
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-img-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return { ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") };
  };
  const images = [{ name: "Base", url: "https://example.com/img/base.vhdx" }];
  const { api } = withApi({ api: { loadCatalogFn: () => images, fetchImpl, imageDir } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw",
      osSource: "preset", imagePreset: "Base",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(fetched, 1, "preset URL was fetched exactly once");
    assert.equal(state.done, true);
    assert.ok(state.log.some((l) => /fetch-image/.test(l)), "fetch step logged");
  });
});

test("unknown preset is rejected with 400 and fetches nothing", async (t) => {
  let fetched = 0;
  const fetchImpl = async () => {
    fetched += 1;
    return { ok: true, arrayBuffer: async () => Buffer.from("x") };
  };
  const { api } = withApi({ api: { loadCatalogFn: () => [{ name: "Base", url: "https://example.com/img/base.vhdx" }], fetchImpl } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw",
      osSource: "preset", imagePreset: "Nope",
    });
    assert.equal(res.status, 400);
    assert.equal(fetched, 0);
  });
});

test("custom URL post without a checksum still plans, with a warning in the log", async (t) => {
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-url-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const { api } = withApi({ api: { loadCatalogFn: () => [], fetchImpl, imageDir } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw",
      osSource: "custom", vhdUrl: "https://example.com/img/custom.vhdx",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.done, true);
    assert.ok(state.log.some((l) => /no sha256|unverified/i.test(l)), `expected a checksum warning:\n${state.log.join("\n")}`);
  });
});

test("scoped customer run attaches a cached image and finishes done", async (t) => {
  const bytes = Buffer.from("scoped-customer-image-bytes");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  let hits = 0;
  const imageServer = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length });
    res.end(bytes);
  });
  await new Promise((resolve) => imageServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => imageServer.close(() => resolve())));

  // Seeded inventory: EVCO 2 owns evco-switch (pool 172.31.4.x).
  const switches = [{ Name: "evco-switch", SwitchType: "Internal" }];
  const adapters = [{ VMName: "EVCO 2 - RDP - 172.31.4.2", SwitchName: "evco-switch", IPAddresses: ["172.31.4.2"] }];
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/Get-VMSwitch \| Select-Object/.test(script)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-scoped-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  const { api } = withApi({ runPs, api: { imageDir } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const page = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(page.status, 200);
    assert.ok(page.body.includes('<select name="customer"'), "customer dropdown rendered from seeded inventory");
    assert.ok(page.body.includes("EVCO 2"), "seeded customer listed on the page");
    assert.ok(page.body.includes("evco-switch"), "seeded switch listed on the page");

    // The form's custom-URL radio posts osSource=custom; the handler
    // translates it to the plan shape osSource=url (vhdUrl/vhdSha256).
    const fields = {
      mode: "empty",
      customer: "EVCO 2",
      customerMode: "existing",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "custom",
      vhdUrl: `http://127.0.0.1:${imageServer.address().port}/img/base.vhdx`,
      vhdSha256: sha256,
    };
    async function startAndPoll() {
      const started = await postForm(port, "/provision/start", fields);
      assert.equal(started.status, 202, started.body);
      const { id } = JSON.parse(started.body);
      let state;
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 20));
        const s = await getJson(port, `/provision/status?id=${id}`);
        state = s.json;
        if (state.done || state.failed) break;
      }
      return state;
    }
    const expectedSteps = [
      "[run] switch", "[ok] switch",
      "[run] new-vm", "[ok] new-vm",
      "[run] memory", "[ok] memory",
      "[run] fetch-image", "[ok] fetch-image",
      "[run] attach-vhd", "[ok] attach-vhd",
    ];

    const first = await startAndPoll();
    assert.equal(first.done, true, JSON.stringify(first.log));
    assert.deepEqual(first.log.filter((l) => /^\[(run|ok|skip)\] /.test(l)), expectedSteps, "fetch sits after switch+new-vm, immediately before attach");
    assert.ok(calls.some((s) => s.includes("New-VM -Name 'EVCO 2 - RDP - 172.31.4.9'")), "scoped customer composes the three-part VM name");
    const attachScripts = () => calls.filter((s) => /Add-VMHardDiskDrive/.test(s));
    assert.equal(attachScripts().length, 1);
    const attached = attachScripts()[0].match(/-Path '([^']+)'/);
    assert.ok(attached, "attach script carries a disk path");
    const attachedPath = attached[1];
    assert.equal(path.dirname(attachedPath), imageDir, "attached disk is in the image cache dir");
    assert.equal(fs.readFileSync(attachedPath, "utf8"), bytes.toString(), "attached file holds the downloaded bytes");
    assert.equal(hits, 1, "image downloaded exactly once");

    const second = await startAndPoll();
    assert.equal(second.done, true, JSON.stringify(second.log));
    assert.deepEqual(second.log.filter((l) => /^\[(run|ok|skip)\] /.test(l)), expectedSteps);
    assert.ok(second.log.some((l) => /cache hit/i.test(l) && l.includes(attachedPath)), `second run reports the fetch cached:\n${second.log.join("\n")}`);
    assert.equal(hits, 1, "second run reuses the cache instead of re-downloading");
    assert.equal(attachScripts().length, 2);
    assert.ok(attachScripts()[1].includes(`'${attachedPath}'`), "second run attaches the same cached file");
    assert.equal(fs.readFileSync(attachedPath, "utf8"), bytes.toString(), "cached bytes are unchanged on reuse");
  });
});

test("client-posted imageDir is stripped before the server cache dir is pinned", async (t) => {
  // Break caught: a crafted POST controlling the cache-dir string in
  // persisted answers. Runtime ctx already wins; this closes the input.
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-evildir-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const { api, dir } = withApi({ api: { loadCatalogFn: () => [], fetchImpl, imageDir } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw",
      osSource: "custom", vhdUrl: "https://example.com/img/custom.vhdx",
      imageDir: "/tmp/evil-probe-dir",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.done, true, JSON.stringify(state.log));
    const saved = loadState(dir, id);
    assert.ok(saved && saved.answers, "run persisted answers");
    assert.notEqual(saved.answers.imageDir, "/tmp/evil-probe-dir", "crafted imageDir is not persisted");
    assert.equal(saved.answers.imageDir, imageDir, "server cache dir is pinned instead");
  });
});

test("provision API passes a download timeout into the fetch (hang parks loudly)", async (t) => {
  // Break caught: a stalled image download hanging the run forever with no
  // timeout flowing from the API through runProvision into fetchImage.
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-timeout-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  const hanging = (url, init = {}) =>
    new Promise((resolve, reject) => {
      if (init.signal) {
        if (init.signal.aborted) return reject(new Error("aborted"));
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }
    });
  const { api } = withApi({ api: { loadCatalogFn: () => [], fetchImpl: hanging, imageDir, fetchTimeoutMs: 60 } });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw",
      osSource: "custom", vhdUrl: "https://example.com/img/slow.vhdx",
    });
    assert.equal(started.status, 202);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.failed, true, `stalled download parks instead of hanging:\n${state.log.join("\n")}`);
    assert.ok(state.log.some((l) => /fetch-image/.test(l)), "fetch step appears in the log");
  });
});

test("resumed unattended run rebuilds the private-disk plan with re-supplied password", async (t) => {
  // Break caught: persisted answers drop the admin password (sanitized),
  // so a naive resume rebuilds a *different* plan that attaches the
  // shared cache file instead of the private copy.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-resume-"));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  let failMountOnce = true;
  const fakeRunPs = async (script) => {
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (failMountOnce && /Mount-VHD/.test(String(script))) {
      failMountOnce = false;
      return { code: 1, stdout: "", stderr: "boom" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const makeApi = () =>
    createProvisionApi({
      buildPlan: buildProvisionPlan,
      runProvision: require("../src/provision").runProvision,
      saveState,
      loadState,
      appendAudit,
      stateDir: dir,
      runPs: fakeRunPs,
      log: () => {},
      fetchImpl,
    });
  async function pollDone(port, id) {
    let state;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    return state;
  }
  const fields = {
    mode: "empty",
    vmName: "web-02",
    memory: "4GB",
    switchName: "sw2",
    osSource: "custom",
    vhdUrl: "https://example.com/img/custom.vhdx",
    adminPassword: "S3cret!",
  };
  const api1 = makeApi();
  let id;
  await withServer(api1, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", fields);
    assert.equal(started.status, 202, started.body);
    id = JSON.parse(started.body).id;
    const first = await pollDone(port, id);
    assert.equal(first.failed, true, `run parks at the failed mount:\n${JSON.stringify(first.log)}`);
    assert.ok(first.log.some((l) => /unattend/.test(l)), "failure happened at the unattend step");
  });
  const saved = loadState(dir, id);
  assert.ok(saved && saved.answers, "run persisted answers");
  assert.ok(!("adminPassword" in saved.answers), "persisted answers never carry the password");
  // Fresh process, same state dir: resume must rebuild the identical
  // unattend plan once the password is re-supplied with the request.
  const api2 = makeApi();
  await withServer(api2, t, async (base) => {
    const port = new URL(base).port;
    const resumed = await postForm(port, `/provision/resume?id=${id}`, { adminPassword: "S3cret!" });
    assert.equal(resumed.status, 202, resumed.body);
    const second = await pollDone(port, id);
    assert.equal(second.done, true, JSON.stringify(second.log));
    assert.ok(second.log.some((l) => /unattend: answer injected/.test(l)), "resumed run kept the unattend step");
  });
  // And without the password the rebuild silently drops unattend —
  // proving the re-supplied password is what restores it.
  const api3 = makeApi();
  await withServer(api3, t, async (base) => {
    const port = new URL(base).port;
    const resumed = await postForm(port, `/provision/resume?id=${id}`, {});
    assert.equal(resumed.status, 202, resumed.body);
    const third = await pollDone(port, id);
    assert.equal(third.done, true, JSON.stringify(third.log));
    assert.ok(!third.log.some((l) => /unattend: answer injected/.test(l)), "no password means no unattend step");
  });
});

test("empty form offers dynamic memory and a prefilled product key", () => {
  const { renderProvisionPage } = require("../src/provision-ui");
  const html = renderProvisionPage([], { switches: ["sw"] });
  assert.ok(html.includes('name="dynamicMemory"'), "dynamicMemory checkbox rendered");
  assert.ok(
    /name="dynamicMemory"[^>]*checked/.test(html) || /checked[^>]*name="dynamicMemory"/.test(html),
    "dynamicMemory checked by default"
  );
  assert.ok(html.includes('name="productKey"'), "productKey input rendered");
  assert.ok(html.includes("YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67"), "Datacenter GVLK prefilled");
  assert.ok(html.includes('name="adminUser"'), "adminUser input rendered on the empty form");
  assert.ok(html.includes('name="adminPassword"'), "adminPassword input rendered on the empty form");
  assert.ok(html.includes('name="guestUsers"'), "guestUsers input rendered");
  assert.ok(html.includes("gcr_support") && html.includes("mon_support"), "default support logins prefilled");
  assert.ok(html.includes(":user"), "role suffix documented on the form");
  assert.ok(html.includes('name="diskSizeGB"'), "disk size input rendered");
  assert.ok(html.includes('name="diskSizeGB"'), "disk size input rendered");
  assert.ok(html.includes("memory-presets"), "memory datalist rendered");
  for (const p of ["4GB", "8GB", "16GB", "32GB", "64GB", "128GB"]) {
    assert.ok(html.includes(p), `default preset ${p} listed`);
  }
});

test("memory datalist reflects custom presets via api options", async (t) => {
  const { api } = withApi({ api: { memoryPresets: [4, 8] } });
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("4GB"), "custom preset listed");
    assert.ok(res.body.includes("8GB"), "custom preset listed");
    assert.ok(!res.body.includes("128GB"), "non-custom preset absent");
  });
});

test("saved state and logs never contain productKey", async (t) => {
  const key = "YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67";
  const { api, dir } = withApi({});
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw", vhdPath: "e:\\b.vhdx",
      productKey: key,
    });
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.done, true, JSON.stringify(state));
    const rawFiles = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
    assert.equal(rawFiles.includes(key), false, "persisted files never carry the key");
    assert.equal(JSON.stringify(state.log).includes(key), false, "logs never carry the key");
  });
});

test("invalid productKey is rejected 400 before any PowerShell", async (t) => {
  const { api, calls } = withApi();
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw", vhdPath: "e:\\b.vhdx",
      productKey: "bad-key'; drop",
    });
    assert.equal(res.status, 400);
    assert.match(res.body, /productKey/);
    assert.equal(calls.filter((c) => /New-VM|New-VMSwitch/.test(c.script)).length, 0);
  });
});

test("start and resume carry productKey in secrets like adminPassword", async (t) => {
  const key = "YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67";
  const { api } = withApi({});
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "switch", switchName: "sw", productKey: key,
    });
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    const run = api.runs.get(id);
    assert.ok(run, "run tracked");
    assert.equal(run.secrets.productKey, key, "start stores productKey in secrets");
    const resumed = await postForm(port, `/provision/resume?id=${id}`, { productKey: key });
    assert.equal(resumed.status, 202, resumed.body);
    assert.equal(api.runs.get(id).secrets.productKey, key, "resume keeps productKey in secrets");
  });
});

test("start injects the configured library drive and ignores a posted one", async (t) => {
  // Task 5 fix: the drive is server config (default F), never client
  // input — UI runs must not 400 on a missing drive, and a crafted POST
  // must not choose the move target.
  const inventoryRunPs = async (script) => {
    if (/Get-VMSwitch \|/.test(String(script))) return { code: 0, stdout: JSON.stringify([{ Name: "evco-switch", SwitchType: "Internal" }]), stderr: "" };
    if (/Get-VMNetworkAdapter -All/.test(String(script))) return { code: 0, stdout: "[]", stderr: "" };
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fields = {
    mode: "empty", client: "EVCO 2", server: "RDP", ip: "172.31.4.9",
    switchName: "evco-switch", memory: "4GB", vhdPath: "e:\\b.vhdx",
    adminPassword: "S3cret!", libraryDrive: "Z",
  };
  const { api } = withApi({ api: { libraryDrive: "G" }, runPs: inventoryRunPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", fields);
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    const run = api.runs.get(id);
    assert.ok(run, "run registered");
    const move = run.plan.steps.find((s) => s.name === "move-storage");
    assert.ok(move, "UI answers wire move-storage without a client-posted drive");
    const at = (drive) => async () => ({ code: 0, stdout: `${drive}:\\EVCO 2\\RDP`, stderr: "" });
    assert.equal(await move.check({ runPs: at("G") }), true, "move targets the configured drive");
    assert.equal(await move.check({ runPs: at("Z") }), false, "posted drive ignored");
    assert.equal(await move.check({ runPs: at("F") }), false, "default not used when G configured");
  });
  const plain = withApi({ runPs: inventoryRunPs });
  await withServer(plain.api, t, async (base) => {
    const port = new URL(base).port;
    const { libraryDrive, ...noDrive } = fields;
    void libraryDrive;
    const started = await postForm(port, "/provision/start", noDrive);
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    const move = plain.api.runs.get(id).plan.steps.find((s) => s.name === "move-storage");
    assert.ok(move, "unconfigured options still wire move-storage");
    assert.equal(await move.check({ runPs: async () => ({ code: 0, stdout: "F:\\EVCO 2\\RDP", stderr: "" }) }), true, "drive defaults to F");
  });
});

test("resume re-injects the library drive when saved answers predate it", async (t) => {
  // Pre-fix saved files carry no drive: a fresh process must still
  // rebuild the move-storage step from server config (else 400).
  const inventoryRunPs = async (script) => {
    if (/Get-VMSwitch \|/.test(String(script))) return { code: 0, stdout: JSON.stringify([{ Name: "evco-switch", SwitchType: "Internal" }]), stderr: "" };
    if (/Get-VMNetworkAdapter -All/.test(String(script))) return { code: 0, stdout: "[]", stderr: "" };
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fields = {
    mode: "empty", client: "EVCO 2", server: "RDP", ip: "172.31.4.9",
    switchName: "evco-switch", memory: "4GB", vhdPath: "e:\\b.vhdx",
    adminPassword: "S3cret!",
  };
  const { api, dir } = withApi({ api: { libraryDrive: "G" }, runPs: inventoryRunPs });
  let id;
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", fields);
    assert.equal(started.status, 202, started.body);
    id = JSON.parse(started.body).id;
  });
  const saved = loadState(dir, id);
  assert.ok(saved && saved.answers, "run persisted answers");
  delete saved.answers.libraryDrive;
  saveState(dir, id, saved);
  const api2 = createProvisionApi({
    buildPlan: buildProvisionPlan,
    runProvision: require("../src/provision").runProvision,
    saveState,
    loadState,
    appendAudit,
    stateDir: dir,
    runPs: inventoryRunPs,
    log: () => {},
    libraryDrive: "G",
  });
  await withServer(api2, t, async (base) => {
    const port = new URL(base).port;
    const resumed = await postForm(port, `/provision/resume?id=${id}`, { adminPassword: "S3cret!" });
    assert.equal(resumed.status, 202, resumed.body);
    const run = api2.runs.get(id);
    const move = run.plan.steps.find((s) => s.name === "move-storage");
    assert.ok(move, "resumed plan rewires move-storage");
    assert.equal(await move.check({ runPs: async () => ({ code: 0, stdout: "G:\\EVCO 2\\RDP", stderr: "" }) }), true, "resumed move targets the configured drive");
  });
});

test("empty start accepts password, bare memory, and disk size together", async (t) => {
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }];
  const runPs = async (script) => {
    if (/Get-VMNetworkAdapter/.test(script)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/Get-VMSwitch/.test(script)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const res = await postForm(port, "/provision/start", {
      mode: "empty",
      client: "C",
      server: "S",
      ip: "172.31.4.9",
      switchName: "vSwitch-EVCO",
      memory: "16",
      adminPassword: "S3cret!",
      diskSizeGB: "512",
    });
    assert.equal(res.status, 202, `full empty form validates end to end: ${res.body}`);
    const bad = await postForm(port, "/provision/start", {
      mode: "empty",
      client: "C",
      server: "S",
      ip: "172.31.4.10",
      switchName: "vSwitch-EVCO",
      memory: "lots",
      adminPassword: "S3cret!",
      diskSizeGB: "512",
    });
    assert.equal(bad.status, 400, "bad memory still rejected");
  });
});

test("empty client run with password completes every step through the web form", async (t) => {
  // End-to-end through POST /provision/start: the form as the operator
  // fills it, every step executing in plan order, secrets never in scripts.
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }];
  const calls = [];
  let stateChecks = 0;
  let hostAddrChecks = 0;
  const runPs = async (script) => {
    const s = String(script);
    calls.push(s);
    if (/Get-VMSwitch \|/.test(s)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/Get-VMNetworkAdapter -All/.test(s)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/\$osDrive = /.test(s)) return { code: 0, stdout: "", stderr: "" };
    if (/\.State -eq/.test(s)) {
      stateChecks += 1;
      return stateChecks === 1 ? { code: 1, stdout: "", stderr: "stopped" } : { code: 0, stdout: "True\r\n", stderr: "" };
    }
    if (/Get-VM -Name/.test(s)) return { code: 1, stdout: "", stderr: "not found" };
    if (/Get-VMHardDiskDrive/.test(s)) return { code: 1, stdout: "", stderr: "not found" };
    if (/Get-NetIPAddress -InterfaceAlias/.test(s)) {
      hostAddrChecks += 1;
      return hostAddrChecks === 1
        ? { code: 1, stdout: "", stderr: "not found" }
        : { code: 0, stdout: "172.31.4.9", stderr: "" };
    }
    if (/Get-CurrentEdition/.test(s)) return { code: 0, stdout: "Microsoft Windows Server Standard\r\n", stderr: "" };
    if (/LicenseStatus/.test(s)) return { code: 0, stdout: "1\r\n", stderr: "" };
    if (/\(Get-TimeZone\)/.test(s)) return { code: 0, stdout: "UTC\r\n", stderr: "" };
    if (/Test-Connection/.test(s)) return { code: 0, stdout: "True\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-e2e-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const { api, dir } = withApi({ runPs, api: { fetchImpl, imageDir } });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", customer: "EVCO 2", server: "RDP", ip: "172.31.4.9",
      switchName: "vSwitch-EVCO", memory: "32", adminUser: "administrator",
      adminPassword: "S3cret!", productKey: "", guestUsers: "gcr_support, auditor:user",
      dynamicMemory: "on", diskSizeGB: "512", osSource: "custom",
      vhdUrl: "https://example.com/img/base.vhdx",
    });
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.done, true, `run completes end to end: ${JSON.stringify(state.log.slice(-5))}`);
    const at = (re) => calls.findIndex((s) => re.test(s));
    const order = [
      /New-VM -Name/, /Set-VMProcessor/, /Set-VMMemory/, /Mount-VHD/, /Add-VMHardDiskDrive/,
      /Start-VM/, /New-NetIPAddress -InterfaceAlias/, /Set-DnsClientServerAddress/,
      /New-LocalUser/, /\/ipk/, /Set-Edition/, /Restart-Computer/, /\/ato/, /Move-VMStorage/, /Test-Connection/,
    ].map(at);
    assert.ok(order.every((i) => i >= 0), "every step ran its PowerShell");
    assert.deepEqual([...order].sort((a, b) => a - b), order, "steps ran in plan order");
    assert.ok(calls.some((s) => /-Count 4/.test(s)), "E-series vCPU applied for 32GB");
    assert.ok(calls.some((s) => /Resize-VHD/.test(s)), "private VHD grown");
    assert.ok(calls.some((s) => /New-VHD/.test(s)), "data disk created as its own file");
    assert.ok(calls.some((s) => /-data\.vhdx/.test(s)), "data disk path distinct from the OS copy");
    assert.ok(!calls.some((s) => s.includes(String(512 * 1024 ** 3))), "OS copy never grown to the total");
    assert.ok(calls.some((s) => /New-Partition/.test(s)), "data volume partitioned in its own file");
    assert.ok(!calls.some((s) => s.includes("S3cret!")), "admin password never in a spawned script");
    assert.ok(!calls.some((s) => s.includes("YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67")), "product key never in a spawned script");
    const logins = state.log.filter((l) => /^guest login:/.test(l));
    assert.ok(logins.some((l) => /gcr_support.*admin/.test(l)), "admin login line logged");
    assert.ok(logins.some((l) => /auditor.*user/.test(l)), "non-admin login line logged");
    for (const l of logins) {
      const pw = l.split("/")[1];
      assert.ok(pw && !calls.some((s) => s.includes(pw.trim())), "generated passwords never in spawned scripts");
    }
    assert.ok(state.log.some((l) => /guest disk: E: ready/.test(l)), "E: assignment logged");
    assert.ok(calls.some((s) => /fDenyTSConnections/.test(s)), "RDP switched on in the guest");
    assert.ok(calls.some((s) => /Enable-NetFirewallRule/.test(s) && /Remote Desktop/.test(s)), "RDP firewall group opened");
    assert.ok(state.log.some((l) => /rdp: enabled/.test(l)), "RDP enablement logged");
    assert.ok(state.log.some((l) => /activation: Licensed/.test(l)), "activation logged");
  });
});

test("client run resumes with the same full plan after a park", async (t) => {
  // The web form path rebuilds the identical step list from persisted
  // answers + re-supplied secrets — including guest names, disk size,
  // memory choice and product key.
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }];
  let failMount = true;
  let hostNetChecks = 0;
  let stateChecks = 0;
  const calls = [];
  const runPs = async (script, extra) => {
    const s = String(script);
    calls.push({ script: s, extra });
    if (/Get-VMSwitch \|/.test(s)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/Get-VMNetworkAdapter -All/.test(s)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/\.State -eq/.test(s)) {
      stateChecks += 1;
      return stateChecks === 1 ? { code: 1, stdout: "", stderr: "stopped" } : { code: 0, stdout: "True\r\n", stderr: "" };
    }
    if (/Get-VM -Name/.test(s)) return { code: 1, stdout: "", stderr: "not found" };
    if (/Get-VMHardDiskDrive/.test(s)) return { code: 1, stdout: "", stderr: "not found" };
    if (/Get-NetIPAddress -InterfaceAlias/.test(s)) {
      hostNetChecks += 1;
      return hostNetChecks === 1
        ? { code: 1, stdout: "", stderr: "not found" }
        : { code: 0, stdout: "172.31.4.11", stderr: "" };
    }
    if (/Mount-VHD/.test(s) && failMount) {
      failMount = false;
      return { code: 1, stdout: "", stderr: "boom" };
    }
    if (/Get-CurrentEdition/.test(s)) return { code: 0, stdout: "Microsoft Windows Server Standard\r\n", stderr: "" };
    if (/LicenseStatus/.test(s)) return { code: 0, stdout: "1\r\n", stderr: "" };
    if (/\(Get-TimeZone\)/.test(s)) return { code: 0, stdout: "UTC\r\n", stderr: "" };
    if (/Test-Connection/.test(s)) return { code: 0, stdout: "True\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-ui-resume-"));
  t.after(() => { try { fs.rmSync(imageDir, { recursive: true, force: true }); } catch {} });
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const fields = {
    mode: "empty", customer: "EVCO 2", server: "RDP", ip: "172.31.4.11",
    switchName: "vSwitch-EVCO", memory: "16", adminUser: "administrator",
    adminPassword: "S3cret!", productKey: "", guestUsers: "gcr_support",
    dynamicMemory: "on", diskSizeGB: "256", osSource: "custom",
    vhdUrl: "https://example.com/img/base.vhdx",
  };
  const { api, dir } = withApi({ runPs, api: { fetchImpl, imageDir } });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const poll = async (port, id) => {
    let state;
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    return state;
  };
  let id;
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", fields);
    assert.equal(started.status, 202, started.body);
    id = JSON.parse(started.body).id;
    const first = await poll(port, id);
    assert.equal(first.failed, true, "run parks at the failed mount");
  });
  const saved = loadState(dir, id);
  assert.ok(saved && saved.answers, "run persisted answers");
  assert.ok(!("adminPassword" in saved.answers), "persisted answers never carry the password");
  assert.equal(saved.answers.diskSizeGB, "256", "disk size persisted for the rebuild");
  const api2 = createProvisionApi({
    buildPlan: buildProvisionPlan,
    runProvision: require("../src/provision").runProvision,
    saveState,
    loadState,
    appendAudit,
    stateDir: dir,
    runPs,
    log: () => {},
    fetchImpl,
    imageDir,
  });
  await withServer(api2, t, async (base) => {
    const port = new URL(base).port;
    const resumed = await postForm(port, `/provision/resume?id=${id}`, { adminPassword: "S3cret!" });
    assert.equal(resumed.status, 202, resumed.body);
    const second = await poll(port, id);
    assert.equal(second.done, true, `resumed run completes: ${JSON.stringify(second.log.slice(-3))}`);
    assert.ok(second.log.some((l) => /guest login: gcr_support/.test(l)), "guest user step re-ran after resume");
    assert.ok(second.log.some((l) => /activation: Licensed/.test(l)), "activation re-ran after resume");
  });
});

test("web form rejects hostile or malformed guest fields with 400 and no spawn", async (t) => {
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVO", IPAddresses: ["172.31.4.2"] }];
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Get-VMSwitch \|/.test(String(script))) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/Get-VMNetworkAdapter -All/.test(String(script))) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const { api } = withApi({ runPs });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const good = {
      mode: "empty", customer: "EVCO 2", server: "RDP", ip: "172.31.4.9",
      switchName: "vSwitch-EVCO", memory: "4GB", adminPassword: "S3cret!",
      diskSizeGB: "128",
    };
    // NOTE: a real form omits unchecked fields; URLSearchParams would turn
    // an explicit undefined into the string "undefined", so drop the key.
    const noPassword = { ...good };
    delete noPassword.adminPassword;
    noPassword.diskSizeGB = "512";
    const bad = [
      [{ ...good, diskSizeGB: "64" }, /disk/i],
      [{ ...good, diskSizeGB: "abc" }, /disk/i],
      [{ ...good, guestUsers: "ok'; Remove-VM x" }, /guest/i],
      [{ ...good, productKey: "bogus" }, /productKey/i],
      [{ ...good, adminUser: "x'; Remove-VM y" }, /adminUser/i],
      [{ ...good, memory: "lots" }, /memory/i],
      [noPassword, /adminPassword/i],
    ];
    for (const [form, re] of bad) {
      const before = calls.filter((s) => /New-VM/.test(s)).length;
      const res = await postForm(port, "/provision/start", form);
      assert.equal(res.status, 400, `rejected: ${JSON.stringify(form.diskSizeGB ?? form.guestUsers ?? form.productKey ?? form.adminUser ?? form.memory)}`);
      assert.match(res.body, re, "names the offending field");
      assert.equal(calls.filter((s) => /New-VM/.test(s)).length, before, "nothing spawned for rejected input");
    }
    const ok = await postForm(port, "/provision/start", good);
    assert.equal(ok.status, 202, `valid form accepted: ${ok.body}`);
  });
});

test("run page shows live progress and a resume form when parked", async (t) => {
  // The JSON {"id":...} dead-end: after starting, the operator needs a
  // page that shows what is happening and what to do next.
  const switches = [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const adapters = [{ VMName: "x", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }];
  const runPs = async (script) => {
    const s = String(script);
    if (/Get-VMSwitch \|/.test(s)) return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    if (/Get-VMNetworkAdapter -All/.test(s)) return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    if (/^\s*Get-/.test(s)) return { code: 1, stdout: "", stderr: "not found" };
    if (/Mount-VHD/.test(s)) return { code: 1, stdout: "", stderr: "boom" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const { api, dir } = withApi({ runPs, api: { fetchImpl } });
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const fields = {
      mode: "empty", client: "EVCO 2", server: "RDP", ip: "172.31.4.9",
      switchName: "vSwitch-EVCO", memory: "4GB", adminUser: "administrator",
      adminPassword: "S3cret!", guestUsers: "gcr_support", dynamicMemory: "on", diskSizeGB: "128",
      osSource: "custom", vhdUrl: "https://example.com/img/base.vhdx",
    };
    const started = await postForm(port, "/provision/start", fields);
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    let state;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getJson(port, `/provision/status?id=${id}`);
      state = s.json;
      if (state.done || state.failed) break;
    }
    assert.equal(state.failed, true, "run parks at the failed mount");
    const page = await new Promise((resolve, reject) => {
      http.get(base + `/provision/run?id=${encodeURIComponent(id)}`, (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(page.status, 200, "run page exists");
    assert.ok(page.body.includes(id), "run page names the run");
    assert.ok(page.body.includes("/provision/status"), "run page polls the live status");
    assert.ok(page.body.includes("parked") || page.body.includes("failed"), "run page states the outcome");
    assert.ok(/\/provision\/resume/.test(page.body), "parked run offers resume");
    assert.ok(page.body.includes('name="adminPassword"'), "resume form re-supplies the password");
    assert.ok(page.body.includes("/provision"), "run page links back");
    const unknown = await new Promise((resolve, reject) => {
      http.get(base + "/provision/run?id=nope", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(unknown.status, 404, "unknown run id 404s");
  });
});

test("provision forms submit via fetch and land on the run page", async (t) => {
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("/provision/run?id="), "successful submit navigates to the run page");
    assert.ok(res.body.includes("fetch("), "forms submit without a full page of JSON");
  });
});

test("runs list links each run to its run page", async (t) => {
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", { mode: "switch", switchName: "sw" });
    assert.equal(started.status, 202, started.body);
    const { id } = JSON.parse(started.body);
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.ok(res.body.includes(`/provision/run?id=${id}`), "runs link to their run page");
  });
});

test("local VHD path offers the images folder as a dropdown", async (t) => {
  // The operator keeps .vhdx files in the agent images folder; the form
  // lists them to pick from while still accepting a typed path elsewhere.
  const { renderProvisionPage } = require("../src/provision-ui");
  const html = renderProvisionPage([], {
    switches: ["sw"],
    localVhdx: ["C:\\agent\\images\\base.vhdx", "C:\\agent\\images\\evil\"><script>.vhdx"],
  });
  assert.ok(html.includes('list="local-vhd-paths"'), "path input linked to the datalist");
  assert.ok(html.includes("C:\\agent\\images\\base.vhdx"), "folder contents offered");
  assert.ok(!html.includes('evil"><script>'), "file names escaped, never raw HTML");
  const bare = renderProvisionPage([], { switches: ["sw"] });
  assert.ok(bare.includes('name="vhdPath"'), "typed path still available with no folder scan");
});

test("switch change fills the IP with a guarded overwrite", async (t) => {
  // kemikon case: picking a switch overwrites the IP with the suggestion,
  // silently when the field is empty or still the default, and only after
  // a warning confirm when the operator typed a custom value.
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("suggested"), "hint tracks the last suggestion for the default check");
    assert.ok(res.body.includes("confirm("), "custom values get a warning before replace");
    assert.ok(res.body.includes("In use on"), "hint names the taken addresses per switch");
    assert.ok(res.body.includes("/ops/suggest-range"), "suggestion still comes from the endpoint");
  });
});

test("localVhdx lists only image files from the images folder", async (t) => {
  const { listLocalVhdx } = require("../src/provision-ui");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-img-"));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  fs.writeFileSync(path.join(dir, "base.vhdx"), "x");
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  fs.writeFileSync(path.join(dir, "old.vhd"), "x");
  const found = listLocalVhdx(dir);
  assert.deepEqual(found, [path.join(dir, "base.vhdx"), path.join(dir, "old.vhd")]);
  assert.deepEqual(listLocalVhdx(path.join(dir, "missing")), [], "missing folder degrades to []");
  assert.deepEqual(listLocalVhdx(null), [], "null folder degrades to []");
});

test("full group hint names the rollover instead of listing hundreds", async (t) => {
  // At .254 the form offers the next group, not silence: the hint says the
  // group is full and the confirm warning counts addresses instead of
  // pasting hundreds of IPs into a dialog.
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("is full"), "full-group hint rendered");
    assert.ok(res.body.includes("new group"), "rollover named as a new group");
  });
});

test("empty switch hint offers its first address, and stale replies lose", async (t) => {
  // kemikon case: first VM on the switch takes groupBase.2; and a slow
  // fetch for a previously selected switch must never overwrite the hint
  // or field after the operator moved on (per-form sequence + recheck).
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("First address on"), "host-inferred first address rendered");
    assert.ok(res.body.includes("_suggestSeq"), "stale-fetch guard present");
  });
});

test("new switch name hides unless the switch dropdown asks for one", async (t) => {
  // The typed name only matters for __new__ (resolveClientSwitch ignores
  // it otherwise), so an existing pick must not show the field. The
  // toggle runs on load and on every switch change; forcing __new__ via
  // the customer flow re-fires it through a change event.
  const { api } = withApi();
  await withServer(api, t, async (base) => {
    const res = await new Promise((resolve, reject) => {
      http.get(base + "/provision", (r) => {
        let raw = "";
        r.on("data", (c) => { raw += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: raw }));
      }).on("error", reject);
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes("toggleNewSwitch"), "switch-driven toggle present");
    assert.ok(res.body.includes("dispatchEvent"), "customer-forced __new__ re-fires the toggle");
  });
});

test("local start drops a stale custom URL before persisting", async (t) => {
  // Same trap through the web form: the posted vhdUrl must neither 400
  // the submit nor land in saved answers or shared URL history.
  const { api, dir } = withApi();
  await withServer(api, t, async (base) => {
    const port = new URL(base).port;
    const started = await postForm(port, "/provision/start", {
      mode: "empty", vmName: "web-01", memory: "4GB", switchName: "sw",
      osSource: "local", vhdPath: "e:\\base.vhdx",
      vhdUrl: "https://example.com/img/other.vhdx", vhdSha256: "0".repeat(64),
    });
    assert.equal(started.status, 202, `stale vhdUrl ignored for local: ${started.body}`);
    const { id } = JSON.parse(started.body);
    const saved = loadState(dir, id);
    assert.ok(saved && saved.answers, "run persisted");
    assert.ok(!("vhdUrl" in saved.answers) && !("vhdSha256" in saved.answers), "stale URL fields stripped");
    const { loadCustomUrls } = require("../src/provision-ui");
    const history = loadCustomUrls(path.join(dir, "custom-image-urls.json"));
    assert.ok(!history.includes("https://example.com/img/other.vhdx"), "no history pollution from a local submit");
  });
});

test("run page stops polling and shows the issue on status errors", async (t) => {
  // A 404/500 (or a dropped connection) must end the 2s poll with a
  // visible message, not spin forever in silence.
  const { renderRunPage } = require("../src/provision-ui");
  const html = renderRunPage({ id: "run-x-1", mode: "empty", status: "running", log: [] });
  assert.ok(html.includes('id="run-error"'), "error box rendered");
  assert.ok(html.includes('role="alert"'), "error announced to assistive tech");
  assert.ok(html.includes("Polling stopped"), "message states polling stopped");
  const idx = html.indexOf("!r.ok");
  assert.ok(idx >= 0, "non-ok branch handled");
  assert.ok(html.slice(idx, idx + 400).includes("clearInterval"), "non-ok stops the timer");
});

test("live inventory carries host octets, degrading to [] on query failure", async (t) => {
  const { buildLiveInventory } = require("../src/provision-ui");
  const okRunPs = async (s) => {
    if (/Get-VMNetworkAdapter/.test(s)) {
      return { code: 0, stdout: JSON.stringify([{ VMName: "a", SwitchName: "s", IPAddresses: ["172.31.9.2"] }]), stderr: "" };
    }
    if (/Get-VMSwitch/.test(s)) return { code: 0, stdout: JSON.stringify([{ Name: "s", SwitchType: "Internal" }]), stderr: "" };
    if (/Get-NetIPAddress/.test(s) && !/-InterfaceAlias/.test(s)) {
      return { code: 0, stdout: JSON.stringify([{ IPAddress: "172.31.16.1" }]), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "no" };
  };
  const inv = await buildLiveInventory(okRunPs);
  assert.deepEqual(inv.hostOctets, [16]);
  assert.deepEqual(inv.vms, [{ name: "a", switchName: "s", ips: ["172.31.9.2"] }]);
  const failing = await buildLiveInventory(async (s) => {
    if (/Get-NetIPAddress/.test(s)) return { code: 1, stdout: "", stderr: "boom" };
    return okRunPs(s);
  });
  assert.deepEqual(failing.hostOctets, [], "host scan failure degrades, never breaks inventory");
  assert.deepEqual(failing.switches, ["s"]);
});

test("rendered pages contain only parseable scripts", async (t) => {
  // Regression: a "\n" inside generated JS became a literal line break in
  // a quoted string, breaking the whole run page with a SyntaxError.
  const vm = require("node:vm");
  const { renderProvisionPage, renderRunPage } = require("../src/provision-ui");
  const pages = [
    renderProvisionPage([], { switches: ["sw"] }),
    renderRunPage({ id: "run-x-1", mode: "empty", status: "running", log: ["a", "b"] }),
    renderRunPage({ id: "run-x-2", mode: "empty", status: "parked", failedStep: 1, log: [] }),
  ];
  for (const html of pages) {
    const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(blocks.length > 0, "page has inline scripts to check");
    for (const b of blocks) {
      assert.doesNotThrow(() => new vm.Script(b), "inline script must parse");
    }
  }
});
