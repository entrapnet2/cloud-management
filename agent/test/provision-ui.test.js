"use strict";

// Loopback provisioning UI: page renders the three modes, invalid input is
// rejected with 400 before any PowerShell runs, valid runs execute async
// with live logs, and a parked run resumes from saved state.
// Secrets must never land in saved state or logs.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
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
    Promise.resolve(api.handle(req, res)).catch((err) => {
      if (!res.headersSent) { res.writeHead(500, { "Content-Type": "text/plain" }); }
      try { res.end("internal error"); } catch {}
      void err;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } }));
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
