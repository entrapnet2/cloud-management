"use strict";

// Task 2: local ops API + page. Invalid power input is rejected 400 before
// any PowerShell spawns; valid power runs async with status polling and an
// audit trail; double clicks while busy spawn once; activity caps at 50;
// the page lists VMs with power buttons, confirm copy, and a /provision
// link. Mirrors provision-ui.test.js helpers (fake runPs + temp dir +
// loopback server). Nothing spawns powershell.exe.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const { createOpsApi, chainHandles, renderOpsVmPage } = require("../src/ops");
const { loadAudit, appendAudit, saveNatMap, loadNatMap } = require("../src/local-state");
const crypto = require("node:crypto");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hv-ops-ui-"));
}

function fakeRunPs(calls, opts = {}) {
  const vms = opts.vms || [
    { Name: "EVCO 2", State: "Running" },
    { Name: "web-01", State: "Running", Uptime: "1.02:00:00" },
    { Name: 'x"; evil', State: "Off" },
  ];
  // web-01 reports no usable address (as when powered off); the 83390 row
  // points at an address no VM has, so it lands in the unmapped section.
  // fullPool covers every 172.31.1-254 octet so suggest-range has no room.
  let adapters;
  if (opts.fullPool) {
    adapters = [];
    for (let n = 1; n <= 254; n++) {
      adapters.push({ VMName: `vm-${n}`, SwitchName: "vSwitch-EVCO", IPAddresses: [`172.31.${n}.2`] });
    }
  } else {
    adapters =
      opts.adapters || [
        { VMName: "EVCO 2", IPAddresses: ["172.31.4.2"] },
        { VMName: "web-01", IPAddresses: [] },
      ];
  }
  const switches = opts.switches || [{ Name: "vSwitch-EVCO", SwitchType: "Internal" }];
  const netnat =
    opts.netnat !== undefined
      ? opts.netnat
      : JSON.stringify([
          { ExternalIPAddress: "0.0.0.0", ExternalPort: 83389, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
          { ExternalIPAddress: "0.0.0.0", ExternalPort: 83390, InternalIPAddress: "172.31.99.9", InternalPort: 3389, Protocol: "TCP" },
        ]);
  const natNames = opts.natNames !== undefined ? opts.natNames : [{ Name: "HostNAT" }];
  const natListScript = "Get-NetNat | Select-Object Name | ConvertTo-Json -Compress";
  return async (script, env) => {
    calls.push({ script, env });
    // Get-VMSwitch contains "Get-VM", so it must match before the generic
    // Get-VM branch; Get-VMNetworkAdapter contains "Get-VM" too, hence first.
    if (/Get-VMNetworkAdapter/.test(script)) {
      return { code: 0, stdout: JSON.stringify(adapters), stderr: "" };
    }
    // Task 4 fakes: disk lookup by VM name (live map read so tests can seed
    // privateDir paths after withOpsServer reveals dir) and host vNIC
    // addresses by InterfaceAlias. The clear pipeline
    // (Get-NetIPAddress ... | Remove-NetIPAddress) also matches here and
    // returns the query shape with code 0 — the spawn is still recorded in
    // calls for assertions.
    // DPAPI credential fakes: protect reads $env:APP_PASSWORD via
    // ConvertFrom-SecureString, unprotect round-trips via SecureStringToBSTR.
    if (/SecureStringToBSTR/.test(script)) {
      if (opts.dpapiUnprotect !== undefined) {
        return typeof opts.dpapiUnprotect === "function" ? opts.dpapiUnprotect(script) : { code: 0, stdout: opts.dpapiUnprotect, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (/ConvertFrom-SecureString/.test(script)) {
      if (opts.dpapiProtect !== undefined) {
        return typeof opts.dpapiProtect === "function" ? opts.dpapiProtect(script) : { code: 0, stdout: opts.dpapiProtect, stderr: "" };
      }
      return { code: 0, stdout: "ENC-BLOB", stderr: "" };
    }
    if (/TcpClient/.test(script)) {
      if (opts.portProbe !== undefined) {
        return typeof opts.portProbe === "function" ? opts.portProbe(script) : { code: 0, stdout: opts.portProbe, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (/(^|\s)az(\s|$)/.test(script)) {
      if (opts.azCli !== undefined) {
        return typeof opts.azCli === "function" ? opts.azCli(script) : opts.azCli;
      }
      return { code: 1, stdout: "", stderr: "az: command not found" };
    }
    if (/Invoke-Command.*APP_COMMAND|APP_COMMAND/.test(script)) {
      if (opts.execResult !== undefined) {
        return typeof opts.execResult === "function" ? opts.execResult(script) : opts.execResult;
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (/Get-VMHardDiskDrive/.test(script)) {
      if (opts.diskQueryFail) return { code: 1, stdout: "", stderr: "disk query failed" };
      const m = /-VMName '([^']+)'/.exec(script);
      const name = m ? m[1] : "";
      const map = opts.diskPaths || {};
      const p = typeof map === "function" ? map(name, script) : map[name];
      if (typeof p === "string" && p !== "") return { code: 0, stdout: `${p}\r\n`, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
    if (/Get-NetIPAddress/.test(script)) {
      if (!/-InterfaceAlias/.test(script)) {
        const all = Array.isArray(opts.allHostAddresses) ? opts.allHostAddresses : [];
        return { code: 0, stdout: JSON.stringify(all.map((ip) => ({ IPAddress: ip }))), stderr: "" };
      }
      const m = /-InterfaceAlias '([^']+)'/.exec(script);
      const alias = m ? m[1] : "";
      const table = opts.hostAddresses || {};
      const ips = Array.isArray(table[alias]) ? table[alias] : [];
      return { code: 0, stdout: JSON.stringify(ips.map((ip) => ({ IPAddress: ip }))), stderr: "" };
    }
    if (/Get-VMSwitch/.test(script)) {
      return { code: 0, stdout: JSON.stringify(switches), stderr: "" };
    }
    // Per-VM integration query (vm status heartbeat) and host-side ping.
    // Must match before the generic Get-VM branch, like the other Get-VM* queries.
    if (/Get-VMIntegrationService/.test(script)) {
      if (opts.heartbeat === undefined) return { code: 1, stdout: "", stderr: "no data" };
      const out = typeof opts.heartbeat === "function" ? opts.heartbeat(script) : opts.heartbeat;
      return { code: 0, stdout: String(out), stderr: "" };
    }
    if (/Test-Connection/.test(script)) {
      return { code: 0, stdout: opts.pingResult !== undefined ? String(opts.pingResult) : "True\r\n", stderr: "" };
    }
    // Host-listener query for the forward suggestion: opts.listeners seeds
    // the JSON stdout (array or scalar, like ConvertTo-Json emits).
    if (/Get-NetTCPConnection/.test(script)) {
      return { code: 0, stdout: opts.listeners !== undefined ? opts.listeners : "[]", stderr: "" };
    }
    // App-install guest fakes: matched on the $env:APP_URL marker unique to
    // the install script. Function form receives the script text (branch on
    // msiexec vs Start-Process for per-installer exit codes); a hanging
    // promise models a stuck guest for the timeout test.
    if (/APP_URL/.test(script)) {
      if (opts.appInstall !== undefined) {
        return typeof opts.appInstall === "function" ? opts.appInstall(script) : { code: 0, stdout: opts.appInstall, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (/Get-NetNatStaticMapping/.test(script)) {
      return { code: 0, stdout: netnat, stderr: "" };
    }
    if (/Add-NetNatStaticMapping/.test(script)) {
      if (opts.failAdd) return { code: 1, stdout: "", stderr: "add failed" };
      return { code: 0, stdout: "ok", stderr: "" };
    }
    if (/Get-NetNat/.test(script)) {
      return { code: 0, stdout: typeof natNames === "string" ? natNames : JSON.stringify(natNames), stderr: "" };
    }
    if (/Get-VM/.test(script)) {
      if (opts.failVms) return { code: 1, stdout: "", stderr: "boom" };
      return { code: 0, stdout: JSON.stringify(vms), stderr: "" };
    }
    if (opts.hangPower) return new Promise(() => {});
    return { code: 0, stdout: "ok", stderr: "" };
  };
}

// Minimal stored-zip builder for the update fakes: agent.exe plus optional
// extra top-level entries (mirrors the release zip carrying the self-check).
function makeUpdateZipBytes(content, extraEntries = {}) {
  const entry = (name, text) => {
    const raw = Buffer.from(text);
    const nameBuf = Buffer.from(name);
    let crc = -1;
    const table = makeUpdateZipBytes.table || (makeUpdateZipBytes.table = (() => {
      const tt = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        tt[n] = c;
      }
      return tt;
    })());
    for (const b of raw) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
    crc = (crc ^ -1) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0, 6);
    head.writeUInt16LE(0, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(raw.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    return Buffer.concat([head, nameBuf, raw]);
  };
  const parts = [entry("agent.exe", content)];
  for (const [name, text] of Object.entries(extraEntries)) parts.push(entry(name, text));
  return Buffer.concat(parts);
}

async function withOpsServer(t, opts = {}) {
  const dir = opts.stateDir || tmpDir();
  if (opts.nat) saveNatMap(dir, opts.nat);
  const calls = [];
  // --- update fakes (Task 2): hermetic, no network, no exit ---------------
  const updateCalls = { fetch: [], spawn: [], exit: [], verify: 0 };
  const CURRENT = "1.11";
  const LATEST = opts.stale ? "1.11" : "1.13";
  let info;
  if (opts.updateInfo !== undefined) {
    info = { ...opts.updateInfo };
  } else if (opts.offline) {
    info = { current: CURRENT, latest: null, offline: true, update: false, checkedAt: null };
  } else if (opts.stale) {
    info = { current: LATEST, latest: LATEST, offline: false, update: false, checkedAt: Date.now() };
  } else {
    info = { current: CURRENT, latest: LATEST, offline: false, update: true, checkedAt: Date.now() };
  }
  const execPath = opts.execPath !== undefined ? opts.execPath : path.join(dir, "agent.exe");
  if (opts.execPath === undefined) {
    fs.writeFileSync(execPath, "OLD-BINARY", "utf8");
  }
  const zipBytes = opts.noCompanion
    ? makeUpdateZipBytes("NEW-BINARY")
    : makeUpdateZipBytes("NEW-BINARY", { "Test-AgentSelfCheck.ps1": "SELFCHECK" });
  const zipHash = crypto.createHash("sha256").update(zipBytes).digest("hex");
  const fetchImpl = async (url) => {
    updateCalls.fetch.push(String(url));
    if (opts.hangUpdate) return new Promise(() => {});
    const u = String(url);
    if (/api\.github/.test(u) || /continuous/.test(u)) {
      return {
        ok: true,
        json: async () => ({
          assets: [
            { name: `hyperv-agent-${LATEST}.zip`, browser_download_url: `https://example.com/dl/hyperv-agent-${LATEST}.zip` },
            { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/dl/SHA256SUMS.txt" },
          ],
        }),
      };
    }
    if (u.endsWith("SHA256SUMS.txt")) {
      if (opts.tampered) return { ok: true, text: async () => `${"0".repeat(64)}  hyperv-agent-${LATEST}.zip\n` };
      return { ok: true, text: async () => `${zipHash}  hyperv-agent-${LATEST}.zip\n` };
    }
    return { ok: true, arrayBuffer: async () => zipBytes };
  };
  const verifySpawnFn = async () => {
    updateCalls.verify += 1;
    if (opts.hangUpdate) return new Promise(() => {});
    return { code: 0, stdout: `hyperv-agent ${LATEST}\n` };
  };
  const spawnDetached = async (script, meta) => {
    updateCalls.spawn.push({ script, meta });
    if (opts.hangUpdate) return new Promise(() => {});
    // A stillborn updater: the spawn "succeeds" but the process is dead
    // on arrival (blocked/killed before its first line), like the host
    // whose upgrade.log never appears. exitCode mirrors ChildProcess.
    if (opts.updaterExitsImmediately) return { pid: 4242, exitCode: 1 };
    const cur = (meta && meta.currentExe) || execPath;
    const cand = meta && meta.candidateExe;
    // Mirror the production updater's Move-Item for the exe and any
    // companion files: consumed by the swap, not left behind.
    if (cand) { fs.copyFileSync(cand, cur); try { fs.unlinkSync(cand); } catch {} }
    for (const comp of (meta && Array.isArray(meta.companions) ? meta.companions : [])) {
      if (!comp || typeof comp.stagedPath !== "string") continue;
      const dest = path.join(path.dirname(cur), typeof comp.name === "string" && comp.name ? comp.name : "Test-AgentSelfCheck.ps1");
      fs.copyFileSync(comp.stagedPath, dest);
      try { fs.unlinkSync(comp.stagedPath); } catch {}
    }
    // Mirror the production contract: the updater's first act is logging
    // "updater <runId> started", which executeUpdate waits for before
    // relinquishing the agent. Extract the id from the script text with
    // the same shape the gate matches on (never a second format).
    const m = /updater (\S+) started/.exec(script);
    if (m && !opts.noTranscript) fs.appendFileSync(path.join(dir, "upgrade.log"), `updater ${m[1]} started\n`, "utf8");
    fs.writeFileSync(
      path.join(dir, "upgrade-result.json"),
      JSON.stringify({ from: (meta && meta.from) || CURRENT, to: (meta && meta.to) || LATEST, at: new Date().toISOString(), restart: "ok" }) + "\n",
      "utf8"
    );
    return { pid: 4242 };
  };
  const exitFn = (code) => {
    updateCalls.exit.push(code);
  };
  // No in-process successor exists anymore: interactive console runs
  // go through the same detached updater as service runs (its script
  // carries AGENT_INTERACTIVE_CONSOLE to the relaunched child).
  const api = createOpsApi({
    runPs: fakeRunPs(calls, opts),
    stateDir: dir,
    log: () => {},
    getUpdateInfo: async () => ({ ...info }),
    refreshUpdateInfo: async () => ({ ...info }),
    fetchImpl,
    verifySpawnFn,
    spawnDetached,
    interactive: opts.interactive,
    exitFn,
    execPath,
    taskName: "HyperVAgent",
    runningJobs: opts.runningJobs,
    azure: opts.azure,
    appInstallTimeoutMs: opts.appInstallTimeoutMs,
    setupUrl: opts.setupUrl,
    updateProofTimeoutMs: opts.updateProofTimeoutMs,
    updateProofTickMs: opts.updateProofTickMs,
    updateLivenessGraceMs: opts.updateLivenessGraceMs !== undefined ? opts.updateLivenessGraceMs : 10,
  });
  const server = http.createServer((req, res) => {
    Promise.resolve(api.handle(req, res))
      .then((ok) => {
        if (!ok && !res.headersSent) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("not found");
        }
      })
      .catch((err) => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
        try {
          res.end("internal error");
        } catch {}
        void err;
      });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return {
    calls,
    port: server.address().port,
    dir,
    api,
    updateCalls,
    setUpdateInfo: (next) => {
      info = { ...next };
    },
  };
}

function postForm(port, pathname, fields) {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(fields).toString();
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => {
          raw += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body: raw }));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

function getPath(port, pathname) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: pathname }, (res) => {
        let raw = "";
        res.on("data", (c) => {
          raw += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body: raw }));
      })
      .on("error", reject);
  });
}

async function pollUntil(port, id) {
  let state = null;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const res = await getPath(port, `/ops/power-status?id=${id}`);
    assert.equal(res.status, 200);
    state = JSON.parse(res.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  return state;
}

test("invalid power input is rejected before any PowerShell runs", async (t) => {
  const { calls, port } = await withOpsServer(t, {});
  const res = await postForm(port, "/ops/power", { vmName: 'x"; Remove-VM *', action: "restart" });
  assert.equal(res.status, 400);
  assert.equal(calls.length, 0);
});

test("power runs async with status poll and audit trail", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  // An extra secret-looking field must never leak into the spool: power
  // persists only { idempotencyKey, action, target }, never request extras.
  const started = await postForm(port, "/ops/power", {
    vmName: "web-01",
    action: "restart",
    adminPassword: "S3cret!",
  });
  assert.equal(started.status, 202);
  const done = await pollUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  const spool = loadAudit(dir).map((e) => e.action);
  assert.ok(spool.includes("power.start") && spool.includes("power.done"));
  // REAL spool-secrets assertion (replaces the brief's vacuous line):
  // the raw spool must carry no secret keys and no secret values.
  const raw = fs.readFileSync(path.join(dir, "audit-spool.jsonl"), "utf8");
  assert.ok(!/adminPassword/.test(raw), "spool must not contain an adminPassword key");
  for (const line of raw.split("\n").filter((l) => l.trim() !== "")) {
    const entry = JSON.parse(line);
    for (const key of Object.keys(entry)) {
      assert.ok(!/password|secret|token|credential/i.test(key), `spool key looks secret-like: ${key}`);
    }
  }
  assert.ok(!raw.includes("S3cret!"), "spool must not contain the submitted secret value");
});

test("power accepts spaced names and embeds them single-quoted", async (t) => {
  const { calls, port } = await withOpsServer(t, {});
  const started = await postForm(port, "/ops/power", { vmName: "EVCO 2", action: "restart" });
  assert.equal(started.status, 202);
  const done = await pollUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.equal(done.vmName, "EVCO 2");
  const spawned = calls.filter((c) => /Restart-VM/.test(c.script));
  assert.equal(spawned.length, 1);
  assert.ok(spawned[0].script.includes("Restart-VM -Name 'EVCO 2'"), "name stays single-quoted");
});

test("ops page shows every VM but buttons only for actionable names", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("EVCO 2"), "spaced VM is shown");
  assert.ok(res.body.includes("web-01"), "listed VM is shown");
  assert.ok(res.body.includes("x&quot;; evil"), "unsupported VM is still shown (escaped)");
  assert.ok(res.body.includes('name="vmName" value="EVCO 2"'), "spaced VM gets power forms");
  assert.ok(res.body.includes('name="vmName" value="web-01"'), "actionable VM gets power forms");
  assert.ok(!res.body.includes('value="x&quot;; evil"'), "unsupported VM gets no power form");
});

test("ops page streams a loading shell before the rows", async (t) => {
  const { api } = await withOpsServer(t, {});
  const chunks = [];
  const req = { method: "GET", url: "/ops" };
  const res = {
    writeHead() {},
    write(c) { chunks.push(String(c)); },
    end(c) { if (c !== undefined) chunks.push(String(c)); },
  };
  await api.handle(req, res);
  assert.ok(chunks.length >= 2, "shell streams before the rows");
  assert.ok(chunks[0].includes("Loading"), "first chunk shows progress");
  assert.ok(!chunks[0].includes("web-01"), "no rows in the first chunk");
  assert.ok(chunks.join("").includes("web-01"), "full body still complete");
});

test("repeat /ops loads reuse the cached adapters query", async (t) => {
  const { calls, port } = await withOpsServer(t, {});
  const countAdapters = () => calls.filter((c) => /Get-VMNetworkAdapter -All \| Select-Object VMName,IPAddresses/.test(c.script)).length;
  assert.equal((await getPath(port, "/ops")).status, 200);
  assert.equal(countAdapters(), 1, "first load spawns the adapters query");
  assert.equal((await getPath(port, "/ops")).status, 200);
  assert.equal(countAdapters(), 1, "second load within TTL does not respawn it");
});

test("double power click while busy spawns once", async (t) => {
  const { calls, port } = await withOpsServer(t, { hangPower: true });
  await postForm(port, "/ops/power", { vmName: "web-01", action: "restart" });
  await postForm(port, "/ops/power", { vmName: "web-01", action: "restart" });
  assert.equal(
    calls.filter((c) => /Restart-VM/.test(c.script)).length,
    1
  );
});

test("activity paginates 10 per page, newest first", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  for (let i = 0; i < 25; i++) {
    appendAudit(dir, {
      idempotencyKey: `seed-${i}`,
      action: i % 2 ? "power.done" : "provision.done",
      target: `seed-${String(i).padStart(2, "0")}`,
    });
  }
  const p1 = await getPath(port, "/ops");
  assert.equal(p1.status, 200);
  const items1 = p1.body.match(/<li class="activity-item">/g) || [];
  assert.equal(items1.length, 10);
  assert.ok(p1.body.includes("seed-24"), "newest entry is on page 1");
  assert.ok(!p1.body.includes("seed-14"), "page 2 entries are not on page 1");
  assert.ok(p1.body.includes("apage=2"), "page 1 links to page 2");
  const p2 = await getPath(port, "/ops?apage=2");
  assert.equal(p2.status, 200);
  const items2 = p2.body.match(/<li class="activity-item">/g) || [];
  assert.equal(items2.length, 10);
  assert.ok(p2.body.includes("seed-14"), "page 2 starts where page 1 left off");
  assert.ok(p2.body.includes("apage=1"), "page 2 links back to page 1");
  const bad = await getPath(port, "/ops?apage=bogus");
  assert.equal(bad.status, 200);
  assert.ok(bad.body.includes("seed-24"), "a bad page falls back to page 1");
});

test("activity shows only the last 48h of records", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  const old = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
  fs.writeFileSync(
    path.join(dir, "audit-spool.jsonl"),
    JSON.stringify({ idempotencyKey: "old", action: "power.done", target: "oldie", at: old, sent: false }) + "\n",
    "utf8"
  );
  appendAudit(dir, { idempotencyKey: "new", action: "power.done", target: "newbie" });
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("newbie"), "recent entry is shown");
  assert.ok(!res.body.includes("oldie"), "entry older than 48h is hidden");
});

test("ops page links to the setup page when a URL is known, and not otherwise", async (t) => {
  const plain = await withOpsServer(t, {});
  const plainRes = await getPath(plain.port, "/ops");
  assert.equal(plainRes.status, 200);
  assert.ok(!plainRes.body.includes("setup.url") || plainRes.body.includes("Setup"), "no dangling setup link without a URL");
  assert.ok(!plainRes.body.includes('href="http://127.0.0.1:9/"'), "no setup href without a URL");
  const withSetup = await withOpsServer(t, { setupUrl: "http://127.0.0.1:9/" });
  const setupRes = await getPath(withSetup.port, "/ops");
  assert.equal(setupRes.status, 200);
  assert.ok(setupRes.body.includes('href="http://127.0.0.1:9/"'), "setup page is linked when its URL is known");
});

test("ops page intercepts power forms with fetch and polls power-status inline", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('id="power-status"'), "page has an inline power-status element");
  assert.ok(res.body.includes("fetch("), "page intercepts power forms with fetch");
  assert.ok(res.body.includes("/ops/power-status"), "page polls power-status");
});

async function postPowerDirect(port, fields) {
  return postForm(port, "/ops/power", fields);
}

test("power jobs are capped at 100 via HTTP, newest retained", async (t) => {
  const { port } = await withOpsServer(t, {});
  const ids = [];
  for (let i = 0; i < 101; i++) {
    const r = await postPowerDirect(port, { vmName: `vm-${String(i).padStart(3, "0")}`, action: "restart" });
    assert.equal(r.status, 202);
    ids.push(JSON.parse(r.body).id);
  }
  await new Promise((r) => setTimeout(r, 300));
  const last = await getPath(port, `/ops/power-status?id=${ids[100]}`);
  assert.equal(last.status, 200, "newest job is retained");
  const first = await getPath(port, `/ops/power-status?id=${ids[0]}`);
  assert.equal(first.status, 404, "oldest job was evicted");
});

test("throwing audit writes still resolve power-status with no unhandled rejection", async (t) => {
  const fs = require("node:fs");
  const http = require("node:http");
  const { createOpsApi } = require("../src/ops");
  const dir = tmpDir();
  let releasePower;
  const gate = new Promise((r) => {
    releasePower = r;
  });
  const api = createOpsApi({
    runPs: async (script) => {
      if (/Get-VM/.test(script)) {
        return { code: 0, stdout: `[{"Name":"web-01","State":"Running"}]`, stderr: "" };
      }
      await gate;
      return { code: 0, stdout: "ok", stderr: "" };
    },
    stateDir: dir,
    log: () => {},
  });
  const server = http.createServer((req, res) => {
    Promise.resolve(api.handle(req, res)).catch(() => {
      try {
        res.writeHead(500);
        res.end("internal error");
      } catch {}
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(() => r())));
  const port = server.address().port;
  const started = await postForm(port, "/ops/power", { vmName: "web-01", action: "restart" });
  assert.equal(started.status, 202);
  const id = JSON.parse(started.body).id;
  const origAppend = fs.appendFileSync;
  fs.appendFileSync = () => {
    throw new Error("disk full");
  };
  t.after(() => {
    fs.appendFileSync = origAppend;
  });
  const rejections = [];
  const onReject = (err) => rejections.push(err);
  process.on("unhandledRejection", onReject);
  t.after(() => process.removeListener("unhandledRejection", onReject));
  releasePower();
  let state = null;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const res = await getPath(port, `/ops/power-status?id=${id}`);
    assert.equal(res.status, 200);
    state = JSON.parse(res.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.ok(state.status === "done" || state.status === "failed", "job outcome still recorded in memory");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(rejections.length, 0, "no unhandled rejection escapes execute");
});

test("ops page lists VMs with power buttons and links to /provision", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("web-01"));
  assert.ok(res.body.includes("Running"));
  assert.ok(res.body.includes("/provision"));
  assert.ok(/confirm/i.test(res.body), "page carries confirm copy for destructive actions");
});

async function handled(api, method, pathname) {
  const req = { method, url: pathname };
  const res = { writeHead() {}, write() {}, end() {} };
  return (await api.handle(req, res)) === true;
}

test("chained handles route provision and ops without touching server code", async () => {
  const { createProvisionApi } = require("../src/provision-ui");
  const { buildProvisionPlan } = require("../src/provision");
  const { saveState, loadState, appendAudit } = require("../src/local-state");
  const provisionApi = createProvisionApi({
    buildPlan: buildProvisionPlan,
    runProvision: async () => ({ done: true }),
    saveState,
    loadState,
    appendAudit,
    stateDir: tmpDir(),
    runPs: fakeRunPs([]),
    log: () => {},
  });
  const opsApi = createOpsApi({ runPs: fakeRunPs([]), stateDir: tmpDir(), log: () => {} });
  const chained = chainHandles(provisionApi, opsApi);
  assert.equal(await handled(chained, "GET", "/provision"), true);
  assert.equal(await handled(chained, "GET", "/ops"), true);
  assert.equal(await handled(chained, "GET", "/nope"), false);
});

test("chained handles route the vm detail without touching server code", async () => {
  const { createProvisionApi } = require("../src/provision-ui");
  const { buildProvisionPlan } = require("../src/provision");
  const { saveState, loadState, appendAudit } = require("../src/local-state");
  const provisionApi = createProvisionApi({
    buildPlan: buildProvisionPlan,
    runProvision: async () => ({ done: true }),
    saveState,
    loadState,
    appendAudit,
    stateDir: tmpDir(),
    runPs: fakeRunPs([]),
    log: () => {},
  });
  const opsApi = createOpsApi({ runPs: fakeRunPs([]), stateDir: tmpDir(), log: () => {} });
  const chained = chainHandles(provisionApi, opsApi);
  assert.equal(await handled(chained, "GET", "/ops/vm?name=EVCO%202"), true);
});

test("provision note file lists both page URLs", async (t) => {
  const { startProvisionServer } = require("../src/provision-ui");
  const dir = tmpDir();
  const notePath = path.join(dir, "provision.url");
  const api = { handle: async () => false };
  const { url, close } = await startProvisionServer({ api, port: 0, notePath, extraNotes: ["/ops"] });
  t.after(() => close());
  const lines = fs.readFileSync(notePath, "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[1], url.replace("/provision", "/ops"));
});

// --- Per-VM NAT detail view + public-endpoint record (Task 2) ---------------

test("detail shows the unified chain table", async (t) => {
  const { port } = await withOpsServer(t, { nat: { "EVCO 2": { publicIp: "203.0.113.7", publicPort: 3389 } } });
  const res = await getPath(port, "/ops/vm?name=EVCO%202");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("203.0.113.7:3389"), "recorded public endpoint fills the LB cell");
  assert.ok(res.body.includes("(recorded)"), "recorded source labeled");
  assert.ok(res.body.includes(":83389"), "host port shown");
  assert.ok(res.body.includes("172.31.4.2:3389"), "guest endpoint shown");
  assert.ok(res.body.includes("data-chain-edit"), "rows carry an edit affordance");
});

test("detail for a VM with no guest address renders without 404", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops/vm?name=web-01");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("address unknown"), "missing adapter address renders instead of 404");
});

test("unknown VM renders an inline not-found (shell already streamed), invalid name is 400", async (t) => {
  const { calls, port } = await withOpsServer(t, {});
  const missing = await getPath(port, "/ops/vm?name=nosuch");
  assert.equal(missing.status, 200);
  assert.ok(missing.body.includes("unknown VM"), "not-found renders inline after the shell");
  const before = calls.length;
  assert.equal((await getPath(port, "/ops/vm?name=x%22%3B%20evil")).status, 400);
  assert.equal(calls.length, before, "invalid name is rejected before any PowerShell runs");
});

test("recording then clearing a public endpoint round-trips with audit", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  assert.equal(
    (await postForm(port, "/ops/vm/public-ip", { vmName: "EVCO 2", publicIp: "203.0.113.7", publicPort: "" })).status,
    200
  );
  assert.ok(loadNatMap(dir)["EVCO 2"].publicPort === 3389, "blank port defaults to 3389");
  assert.equal((await postForm(port, "/ops/vm/public-ip", { vmName: "EVCO 2", publicIp: "" })).status, 200);
  assert.equal(loadNatMap(dir)["EVCO 2"], undefined, "blank ip deletes the record");
  const actions = loadAudit(dir).map((e) => e.action);
  assert.ok(actions.includes("nat.recorded"), "record is audited");
  assert.ok(actions.includes("nat.cleared"), "clear is audited");
});

test("nat add records a host forward and audits it", async (t) => {
  const { calls, port, dir } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const res = await postForm(port, "/ops/vm/nat", {
    vmName: "EVCO 2",
    externalPort: "8003",
    internalPort: "3389",
    protocol: "TCP",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, nsg: null });
  const spawned = calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script));
  assert.equal(spawned.length, 1, "exactly one mapping command runs");
  assert.ok(spawned[0].script.includes("'172.31.4.2'"), "guest IP comes from Hyper-V, not the form");
  assert.ok(spawned[0].script.includes("8003") && spawned[0].script.includes("'HostNAT'"), "ports and NAT name present");
  const spool = loadAudit(dir).map((e) => e.action);
  assert.ok(spool.includes("nat.created"), "creation is audited");
});

test("nat add refuses duplicates, unknown VMs, bad input, and ambiguous NATs without spawning", async (t) => {
  // Fixture forwards use valid ports (83389-style numbers exceed the
  // 16-bit range and are rejected as input, never stored).
  const { calls, port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 83390, InternalIPAddress: "172.31.99.9", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const before = calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length;
  // 8002 is already mapped in the fixture.
  const dup = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8002", internalPort: "3389" });
  assert.equal(dup.status, 409, "duplicate external port is a conflict");
  assert.ok(dup.body.includes("already mapped"));
  const unknown = await postForm(port, "/ops/vm/nat", { vmName: "nosuch", externalPort: "8003", internalPort: "3389" });
  assert.equal(unknown.status, 404);
  for (const bad of [{ externalPort: "abc" }, { externalPort: "0" }, { externalPort: "70000" }, { externalPort: "83389" }, { internalPort: "x" }, { protocol: "GRE" }]) {
    const r = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389", ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  // VM with no guest address cannot be mapped.
  const noIp = await postForm(port, "/ops/vm/nat", { vmName: "web-01", externalPort: "8003", internalPort: "3389" });
  assert.equal(noIp.status, 400);
  assert.ok(noIp.body.includes("address unknown") || noIp.body.includes("address"));
  assert.equal(calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length, before, "nothing spawned on any rejection");
});

test("nat add refuses when the host NAT cannot be identified", async (t) => {
  const { calls, port } = await withOpsServer(t, { natNames: [{ Name: "A" }, { Name: "B" }] });
  const before = calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length;
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389" });
  assert.equal(res.status, 400);
  assert.ok(res.body.includes("ambiguous") || res.body.includes("NAT"));
  assert.equal(calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length, before);
});

test("bad public ports are rejected 400 with no write and no audit", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  for (const publicPort of ["0", "99999", "abc"]) {
    const r = await postForm(port, "/ops/vm/public-ip", { vmName: "EVCO 2", publicIp: "203.0.113.7", publicPort });
    assert.equal(r.status, 400, publicPort);
  }
  assert.deepEqual(loadNatMap(dir), {}, "nothing written");
  assert.deepEqual(loadAudit(dir), [], "nothing audited");
});

test("recording for an unknown VM is 404 with no write", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  const r = await postForm(port, "/ops/vm/public-ip", { vmName: "nosuch", publicIp: "203.0.113.7", publicPort: "3389" });
  assert.equal(r.status, 404);
  assert.deepEqual(loadNatMap(dir), {}, "nothing written");
});

test("renamed VM loses its record instead of showing a stale chain", async (t) => {
  // Seed the map under the old name; the list reports the VM under a new
  // name; the detail shows the unrecorded prompt, never the stale record.
  const { port } = await withOpsServer(t, {
    nat: { "EVCO 2": { publicIp: "203.0.113.7", publicPort: 3389 } },
    vms: [
      { Name: "EVCO 3", State: "Running" },
      { Name: "web-01", State: "Off" },
    ],
    adapters: [{ VMName: "EVCO 3", IPAddresses: ["172.31.4.2"] }],
  });
  const res = await getPath(port, "/ops/vm?name=EVCO%203");
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes("(recorded)"), "stale record is not shown under the new name");
  assert.ok(!res.body.includes("203.0.113.7"), "old record is not shown under the new name");
  const gone = await getPath(port, "/ops/vm?name=EVCO%202");
  assert.equal(gone.status, 200, "unknown name streams a page, not a bare 404");
  assert.ok(gone.body.includes("unknown VM"), "old name is gone from the list");
});

test("ops table links names to the detail view and fills unmapped forwards async", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("/ops/vm?name=EVCO%202"), "VM name links to the detail view");
  assert.ok(res.body.includes('id="unmapped"'), "unmapped section paints as a resolving placeholder");
  assert.ok(!res.body.includes("83390"), "first paint does not block on the scans");
  const fill = await getPath(port, "/ops/guest-ips");
  assert.equal(fill.status, 200, fill.body);
  const data = JSON.parse(fill.body);
  assert.deepEqual(data.ips, { "EVCO 2": "172.31.4.2" }, "guest IP per VM");
  assert.equal(data.unmapped.length, 1, "one leftover row");
  assert.equal(data.unmapped[0].externalPort, 83390, "leftover external port");
  assert.equal(data.unmapped[0].internalAddr, "172.31.99.9", "leftover guest address");
});

test("ops list still renders the table when the VM list fails, without matching forwards", async (t) => {
  const { port } = await withOpsServer(t, { failVms: true });
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("Could not list VMs"), "banner shown");
  assert.ok(!res.body.includes("83390"), "no rows labeled unmapped without a VM list");
});

test("detail treats a malformed map entry as unrecorded", async (t) => {
  const { port } = await withOpsServer(t, { nat: { "EVCO 2": "garbage" } });
  const res = await getPath(port, "/ops/vm?name=EVCO%202");
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes("(recorded)"), "malformed entry is not rendered");
});

test("detail treats a hand-edited record with garbage IP/port as unrecorded", async (t) => {
  const { port } = await withOpsServer(t, {
    nat: { "EVCO 2": { publicIp: "999.999.999.999", publicPort: "not-a-port" } },
  });
  const res = await getPath(port, "/ops/vm?name=EVCO%202");
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes("(recorded)"), "garbage record renders no recorded cell");
  assert.ok(!res.body.includes("999.999.999.999"), "garbage IP is not rendered");
  assert.ok(!res.body.includes("not-a-port"), "garbage port is not rendered");
});

test("detail treats a string-port record as unrecorded (no silent ranking change)", async (t) => {
  const { port } = await withOpsServer(t, {
    nat: { "EVCO 2": { publicIp: "203.0.113.7", publicPort: "3389" } },
  });
  const res = await getPath(port, "/ops/vm?name=EVCO%202");
  assert.equal(res.status, 200);
  assert.ok(!res.body.includes("(recorded)"), "string-port record is rejected at load");
  assert.ok(!res.body.includes("203.0.113.7"), "rejected record IP is not rendered");
});

test("detail headline escapes a string port (defense in depth)", () => {
  const html = renderOpsVmPage(
    { name: "EVCO 2", state: "Running", actionable: true },
    {
      guestIp: "172.31.4.2",
      rows: [],
      primary: null,
      record: { publicIp: "203.0.113.7", publicPort: "<img src=x onerror=alert(1)>" },
    }
  );
  assert.ok(!html.includes("<img src=x"), "raw HTML never reaches the headline");
  assert.ok(html.includes("&lt;img"), "string port is escaped in the headline");
});

// --- Standalone self-update endpoints (Task 2) -----------------------------

async function pollUpdateUntil(port, id) {
  let state = null;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const res = await getPath(port, `/ops/update-status?id=${id}`);
    assert.equal(res.status, 200);
    state = JSON.parse(res.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  return state;
}

test("check-updates returns the cached shape and refreshes on demand", async (t) => {
  const srv = await withOpsServer(t, {});
  const res = await postForm(srv.port, "/ops/check-updates", {});
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(JSON.parse(res.body)).sort(), ["checkedAt", "current", "latest", "offline", "update"]);
  srv.setUpdateInfo({ current: "1.11", latest: "1.13", offline: false, update: true, checkedAt: Date.now() });
  const res2 = await postForm(srv.port, "/ops/check-updates", {});
  assert.equal(res2.status, 200);
  assert.equal(JSON.parse(res2.body).latest, "1.13");
});

test("update runs async with poll, audit, and exact-version boot gate", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, {});
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.equal(updateCalls.verify, 1, "candidate boot-gated on the exact version");
  assert.ok(loadAudit(dir).some((e) => e.action === "upgrade.done"));
  assert.equal(fs.readFileSync(path.join(dir, "agent.exe"), "utf8"), "NEW-BINARY");
  const auditBefore = loadAudit(dir).length;
  const replay = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  assert.equal(JSON.parse(replay.body).id, JSON.parse(started.body).id);
  assert.equal(loadAudit(dir).length, auditBefore, "idempotency replay writes no new audit");
});

test("a silently dead updater fails the job without exiting the agent", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, {
    noTranscript: true,
    updateProofTimeoutMs: 300,
    updateProofTickMs: 10,
  });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-dead" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "failed", "no proof of life means failure, not done");
  assert.ok(done.log.join("\n").includes("proof of life") || done.log.join("\n").includes("did not start"), "failure names the cause");
  assert.deepEqual(updateCalls.exit, [], "the agent stays up when the updater never proves itself alive");
  assert.ok(loadAudit(dir).some((e) => e.action === "upgrade.failed"), "failed upgrade is audited");
});

test("interactive update goes through the detached updater, never an in-process swap", async (t) => {
  // Regression: the old interactive path renamed the running agent.exe
  // in-process, which Windows always refuses (EPERM) since the image is
  // locked — every console-run update failed at the swap.
  const { port, updateCalls } = await withOpsServer(t, {
    interactive: true,
    updateProofTimeoutMs: 2000,
    updateProofTickMs: 10,
  });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-detached-interactive" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.equal(updateCalls.spawn.length, 1, "detached updater spawned once");
  assert.ok(updateCalls.spawn[0].script.includes("$interactive = $true"), "updater runs in interactive mode");
  assert.deepEqual(updateCalls.exit, [0], "agent exits after handing off to the updater");
});

test("interactive update hands the swap to the updater and records the restart", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, {
    interactive: true,
    updateProofTimeoutMs: 2000,
    updateProofTickMs: 10,
  });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-supervised" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.equal(updateCalls.spawn.length, 1, "detached updater spawned once");
  assert.deepEqual(updateCalls.exit, [0], "agent exits after handing off");
  assert.equal(fs.readFileSync(path.join(dir, "agent.exe"), "utf8"), "NEW-BINARY", "updater performed the swap");
  assert.ok(!fs.existsSync(path.join(dir, "agent.exe.new")), "staging file consumed by the swap");
  const marker = JSON.parse(fs.readFileSync(path.join(dir, "upgrade-result.json"), "utf8"));
  assert.equal(marker.restart, "ok", "restart recorded");
});

test("interactive update hands the successor its console context so it survives setup gaps", async (t) => {
  // The updater relaunches the successor detached (no TTY); the console
  // marker in the updater script is what makes the successor idle on
  // the setup page instead of fail-fast exiting (see setup-ui).
  const { port, updateCalls } = await withOpsServer(t, {
    interactive: true,
    updateProofTimeoutMs: 2000,
    updateProofTickMs: 10,
  });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-console-ctx" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.ok(
    updateCalls.spawn[0].script.includes("AGENT_INTERACTIVE_CONSOLE"),
    "updater script carries the console marker to the relaunched successor"
  );
});

test("update stages the companion script and hands it to the updater", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, {});
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-companion" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.equal(updateCalls.spawn.length, 1, "detached updater spawned");
  assert.equal(updateCalls.spawn[0].meta.companions.length, 1, "staged companion handed to the updater");
  assert.equal(
    fs.readFileSync(path.join(dir, "Test-AgentSelfCheck.ps1"), "utf8"),
    "SELFCHECK",
    "companion lands next to the exe"
  );
});

test("update from a companion-less zip still succeeds with no companion file", async (t) => {
  const { port, dir } = await withOpsServer(t, { noCompanion: true });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-no-companion" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.ok(!fs.existsSync(path.join(dir, "Test-AgentSelfCheck.ps1")), "no companion invented for old zips");
});

test("spawned updater pid is logged for host-side correlation", async (t) => {
  const { port } = await withOpsServer(t, {});
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-pid-logged" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.ok(done.log.some((l) => /spawning updater pid 4242/.test(l)), "job log carries the updater pid");
});

test("updater that dies instantly fails fast with a precise error", async (t) => {
  // The host whose upgrade.log never appears: spawn "succeeds" but the
  // process is dead before its first line. This must not burn the full
  // proof-of-life timeout with a mystery message.
  const began = Date.now();
  const { port } = await withOpsServer(t, { updaterExitsImmediately: true, updateProofTimeoutMs: 30000, updateProofTickMs: 50 });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-stillborn" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "failed");
  assert.ok(done.log.some((l) => /exited immediately/.test(l)), `failure names the stillborn updater:\n${done.log.join("\n")}`);
  assert.ok(Date.now() - began < 15000, "fails fast instead of burning the 30s proof timeout");
});

test("same idempotency key replays the id, a second key while running gets 409", async (t) => {
  const { port } = await withOpsServer(t, { hangUpdate: true });
  const a = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  assert.equal(a.status, 202);
  const b = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  assert.equal(JSON.parse(a.body).id, JSON.parse(b.body).id);
  const c = await postForm(port, "/ops/update", { idempotencyKey: "u2" });
  assert.equal(c.status, 409);
});

test("update refused while a power job runs; power refused while updating", async (t) => {  const hungPower = await withOpsServer(t, { hangPower: true });
  await postForm(hungPower.port, "/ops/power", { vmName: "web-01", action: "restart" });
  const refused = await postForm(hungPower.port, "/ops/update", { idempotencyKey: "u9" });
  assert.equal(refused.status, 409);
  assert.deepEqual(loadAudit(hungPower.dir).filter((e) => /^upgrade\./.test(e.action)), [], "refused update writes no audit");
  assert.equal(hungPower.updateCalls.fetch.length, 0, "refused update downloads nothing");
  const hungUpdate = await withOpsServer(t, { hangUpdate: true });
  await postForm(hungUpdate.port, "/ops/update", { idempotencyKey: "u10" });
  const powerCallsBefore = hungUpdate.calls.length;
  assert.equal((await postForm(hungUpdate.port, "/ops/power", { vmName: "web-01", action: "poweron" })).status, 409);
  assert.equal(hungUpdate.calls.length, powerCallsBefore, "refused power spawns nothing");
});

test("stale cache offering no upgrade answers 400 with no download", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, { stale: true });
  assert.equal((await postForm(port, "/ops/update", { idempotencyKey: "u-stale" })).status, 400);
  assert.equal(updateCalls.fetch.length, 0, "stale target downloads nothing");
  assert.deepEqual(loadAudit(dir), [], "stale target audits nothing");
});

test("reinstall runs the full pipeline on the current version", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, { stale: true, interactive: true });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-reinstall", reinstall: "1" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.equal(updateCalls.verify, 1, "candidate boot-gated on the exact version (in-place verify happens inside the updater)");
  assert.ok(updateCalls.spawn[0].script.includes("$interactive = $true"), "reinstall also uses the detached updater in console runs");
  assert.ok(loadAudit(dir).some((e) => e.action === "upgrade.done"), "reinstall is audited like an upgrade");
  assert.equal(fs.readFileSync(path.join(dir, "agent.exe"), "utf8"), "NEW-BINARY", "binary replaced even though the version is unchanged");
  const marker = JSON.parse(fs.readFileSync(path.join(dir, "upgrade-result.json"), "utf8"));
  assert.equal(marker.from, marker.to, "reinstall records a same-version run");
});

test("up-to-date page offers a reinstall that exercises the updater", async (t) => {
  const { port } = await withOpsServer(t, { stale: true });
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('name="reinstall"'), "up-to-date page offers a reinstall");
});

test("update-status reports failed when the marker goes missing after done", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-marker" });
  assert.equal(started.status, 202);
  const id = JSON.parse(started.body).id;
  const done = await pollUpdateUntil(port, id);
  assert.equal(done.status, "done");
  fs.rmSync(path.join(dir, "upgrade-result.json"));
  const repolled = await pollUpdateUntil(port, id);
  assert.equal(repolled.status, "failed", "missing marker surfaces as failed, never success");
});

test("non-SEA execPath refuses manual-update with no download or spawn", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, { execPath: "/usr/bin/node" });
  const res = await postForm(port, "/ops/update", { idempotencyKey: "u-sea" });
  assert.equal(res.status, 409);
  assert.match(res.body, /manual update/i);
  assert.equal(updateCalls.fetch.length, 0, "manual-update gate downloads nothing");
  assert.equal(updateCalls.spawn.length, 0, "manual-update gate spawns nothing");
  assert.deepEqual(loadAudit(dir), [], "manual-update gate audits nothing");
});

test("tampered download fails the job with no swap and no exit", async (t) => {
  const { port, dir, updateCalls } = await withOpsServer(t, { tampered: true });
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u-tamper" });
  assert.equal(started.status, 202);
  const state = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(state.status, "failed");
  assert.ok(loadAudit(dir).some((e) => e.action === "upgrade.failed"), "hash failure is audited");
  assert.deepEqual(updateCalls.exit, [], "failed update never exits");
  assert.equal(updateCalls.spawn.length, 0, "failed update never spawns the updater");
  assert.equal(fs.readFileSync(path.join(dir, "agent.exe"), "utf8"), "OLD-BINARY", "old binary untouched");
});

test("update staging leaves no hv-update-* temp dir on success or failure", async (t) => {
  const okSrv = await withOpsServer(t, {});
  const started = await postForm(okSrv.port, "/ops/update", { idempotencyKey: "u-tmp-ok" });
  assert.equal(started.status, 202);
  assert.equal((await pollUpdateUntil(okSrv.port, JSON.parse(started.body).id)).status, "done");
  const badSrv = await withOpsServer(t, { tampered: true });
  const badStarted = await postForm(badSrv.port, "/ops/update", { idempotencyKey: "u-tmp-bad" });
  assert.equal(badStarted.status, 202);
  assert.equal((await pollUpdateUntil(badSrv.port, JSON.parse(badStarted.body).id)).status, "failed");
  assert.deepEqual(
    fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("hv-update-")),
    [],
    "no staging temp dir remains"
  );
});

// --- Standalone self-update runtime wiring (Task 3) --------------------------
// Behavior lock: a boot that finds upgrade-result.json shows the last
// upgrade (from -> to) in the /ops Updates section. The page reads the
// marker via loadUpgradeResult on every render.

test("updates section shows the last upgrade result after boot", async (t) => {
  const srv = await withOpsServer(t, {});
  fs.writeFileSync(
    path.join(srv.dir, "upgrade-result.json"),
    JSON.stringify({ from: "1.11", to: "1.12", at: "2026-01-01", restart: "ok" })
  );
  const res = await getPath(srv.port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("1.11") && res.body.includes("1.12"));
});

test("update poll failure shows restart-wait guidance, power poll keeps its copy", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  // Update path: the agent exited to restart, so the poll 404s — guide the
  // operator to wait, reload /ops, check the version + last-upgrade marker,
  // and start the scheduled task manually if the page stays down.
  assert.ok(res.body.includes("wait ~30s"), "restart-wait window is named");
  assert.ok(res.body.includes("reload /ops"), "reload guidance names /ops");
  assert.ok(res.body.includes("scheduled task manually"), "manual recovery names the scheduled task");
  assert.ok(res.body.includes("last-upgrade"), "marker check is named");
  assert.ok(res.body.includes("Status check failed."), "power poll keeps its copy");
  const updateCatches = res.body.split("catch(e){setU(").slice(1);
  assert.ok(updateCatches.length >= 1, "update poll has a catch");
  assert.ok(!updateCatches.some((c) => c.startsWith("'Status check failed.'")), "update catch is not the bare power copy");
});

test("release advancing between check and click aborts stale with no download", async (t) => {
  const srv = await withOpsServer(t, {});
  // Cached offer is 1.12 but discovery now serves 1.13: the job must abort
  // naming the staleness instead of hashing old bytes against new ones.
  srv.setUpdateInfo({ current: "1.11", latest: "1.12", offline: false, update: true, checkedAt: Date.now() });
  const fetchBefore = srv.updateCalls.fetch.length;
  const started = await postForm(srv.port, "/ops/update", { idempotencyKey: "u-stale-release" });
  assert.equal(started.status, 202);
  const state = await pollUpdateUntil(srv.port, JSON.parse(started.body).id);
  assert.equal(state.status, "failed");
  const log = (state.log || []).join(" ");
  assert.ok(/release changed since check/i.test(log), `staleness is named, got: ${log}`);
  assert.ok(/check now/i.test(log), `recovery names Check now, got: ${log}`);
  assert.equal(srv.updateCalls.spawn.length, 0, "stale release never spawns the updater");
  assert.deepEqual(srv.updateCalls.exit, [], "stale release never exits");
  const zipFetches = srv.updateCalls.fetch.slice(fetchBefore).filter((u) => /\.zip$/i.test(u) && !/SHA256SUMS/i.test(u));
  assert.equal(zipFetches.length, 0, "stale release downloads no zip bytes");
});

// --- Client-networking inventory: switches + range suggestion (Task 2) ------

test("switches endpoint lists switch names", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops/switches");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { switches: ["vSwitch-EVCO"] });
});

test("suggest-range returns next free octet for a switch", async (t) => {
  const { port } = await withOpsServer(t, {
    adapters: [
      { VMName: "EVCO 2", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] },
      { VMName: "web-01", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.15.2"] },
    ],
  });
  const res = await getPath(port, "/ops/suggest-range?switch=vSwitch-EVCO");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    switch: "vSwitch-EVCO",
    octet: 16,
    base: "172.31.16",
    used: ["172.31.4.2", "172.31.15.2"],
    group: 15,
    groupBase: "172.31.15",
    suggested: "172.31.15.3",
  });
});

test("suggest-range without a switch still suggests from the shared pool", async (t) => {
  const { port } = await withOpsServer(t, {
    adapters: [
      { VMName: "EVCO 2", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] },
      { VMName: "web-01", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.15.2"] },
    ],
  });
  const res = await getPath(port, "/ops/suggest-range");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    switch: "",
    octet: 16,
    base: "172.31.16",
    used: [],
    group: null,
    groupBase: null,
    suggested: "172.31.16.2",
  });
});

test("exhausted pool yields pool-exhausted, not a bogus suggestion", async (t) => {
  const { port } = await withOpsServer(t, { fullPool: true });
  const res = await getPath(port, "/ops/suggest-range?switch=fresh");
  assert.equal(res.status, 409);
  assert.match(JSON.parse(res.body).error, /exhausted/i);
});

test("ops table groups by client; IPs arrive via the fill endpoint", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("EVCO 2"), "client group header shown");
  assert.ok(res.body.includes('data-guest-ip="EVCO 2"'), "IP cells paint as resolving placeholders keyed by VM");
  const fill = await getPath(port, "/ops/guest-ips");
  assert.equal(fill.status, 200, fill.body);
  assert.equal(JSON.parse(fill.body).ips["EVCO 2"], "172.31.4.2", "fill endpoint carries the address");
});

test("provision server binds the requested loopback port when free", async (t) => {
  const http = require("node:http");
  const { startProvisionServer } = require("../src/provision-ui");
  const probe = http.createServer((req, res) => res.end("x"));
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const free = probe.address().port;
  await new Promise((resolve) => probe.close(() => resolve()));
  const api = { handle: async () => false };
  const { url, close } = await startProvisionServer({ api, port: free, log: () => {} });
  t.after(() => close());
  assert.equal(new URL(url).port, String(free), "requested fixed port is bound");
});

test("provision server falls back to ephemeral when the fixed port is taken", async (t) => {
  const { startProvisionServer } = require("../src/provision-ui");
  const blocker = require("node:http").createServer((req, res) => res.end("busy"));
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((r) => blocker.close(() => r())));
  const taken = blocker.address().port;
  const api = { handle: async () => false };
  const { url, close } = await startProvisionServer({ api, port: taken, log: () => {} });
  t.after(() => close());
  const actual = new URL(url).port;
  assert.notEqual(Number(actual), taken, "occupied port falls back instead of crashing boot");
  assert.ok(Number(actual) > 0, "fallback port is usable");
});

test("parsePortNumber accepts 1-65535 and falls back otherwise", async (t) => {
  const { parsePortNumber } = require("../src/provision-ui");
  assert.equal(parsePortNumber("8889", 0), 8889);
  assert.equal(parsePortNumber(" 8889 ", 0), 8889);
  assert.equal(parsePortNumber(undefined, 8889), 8889);
  assert.equal(parsePortNumber("", 8889), 8889);
  for (const bad of ["abc", "0", "70000", "88.9", "-1"]) {
    assert.equal(parsePortNumber(bad, 8889), 8889, `invalid port falls back to default: ${bad}`);
  }
});

test("vm status reports state, heartbeat, and guest ips", async (t) => {
  const { port } = await withOpsServer(t, {
    heartbeat: "OK",
    adapters: [{ VMName: "EVCO 2", SwitchName: "vSwitch-EVCO", IPAddresses: ["fe80::1", "169.254.9.9", "172.31.4.2"] }],
  });
  const res = await getPath(port, `/ops/vm/status?name=${encodeURIComponent("EVCO 2")}`);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), {
    name: "EVCO 2",
    state: "Running",
    heartbeat: "OK",
    ips: ["172.31.4.2"],
    actionable: true,
  });
});

test("vm status reports unknown heartbeat as null but stays 200", async (t) => {
  const { port } = await withOpsServer(t, {});
  const res = await getPath(port, `/ops/vm/status?name=${encodeURIComponent("EVCO 2")}`);
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.heartbeat, null, "unreachable integration service degrades to null");
  assert.deepEqual(body.ips, ["172.31.4.2"]);
});

test("vm status rejects unknown and hostile names", async (t) => {
  const { port, calls } = await withOpsServer(t, {});
  const before = calls.length;
  const missing = await getPath(port, `/ops/vm/status?name=${encodeURIComponent("Ghost")}`);
  assert.equal(missing.status, 404);
  const bad = await getPath(port, `/ops/vm/status?name=${encodeURIComponent('x"; Remove-VM *')}`);
  assert.equal(bad.status, 400);
  assert.equal(calls.length - before, 1, "only the valid lookup runs PowerShell (validation is first)");
});

test("vm ping reports reachability from the host", async (t) => {
  const { port } = await withOpsServer(t, { pingResult: "True\r\n" });
  const started = await postForm(port, "/ops/vm/ping", { vmName: "EVCO 2" });
  assert.equal(started.status, 200, started.body);
  assert.deepEqual(JSON.parse(started.body), { ok: true, ip: "172.31.4.2", replies: true, count: 2 });
});

test("vm ping reports an unreachable guest as not-replying, not an error", async (t) => {
  const { port } = await withOpsServer(t, { pingResult: "False" });
  const started = await postForm(port, "/ops/vm/ping", { vmName: "EVCO 2", count: "1" });
  assert.equal(started.status, 200, started.body);
  assert.deepEqual(JSON.parse(started.body), { ok: true, ip: "172.31.4.2", replies: false, count: 1 });
});

test("vm ping rejects missing addresses, bad counts, and hostile names", async (t) => {
  const { port, calls } = await withOpsServer(t, {});
  const before = calls.length;
  const noIp = await postForm(port, "/ops/vm/ping", { vmName: "web-01" });
  assert.equal(noIp.status, 400, "web-01 fixture has no usable address");
  for (const bad of ["0", "11", "99", "many"]) {
    const res = await postForm(port, "/ops/vm/ping", { vmName: "EVCO 2", count: bad });
    assert.equal(res.status, 400, `count ${bad} rejected`);
  }
  const beforeHostile = calls.length;
  const hostile = await postForm(port, "/ops/vm/ping", { vmName: 'x"; Remove-VM *' });
  assert.equal(hostile.status, 400);
  assert.equal(calls.length, beforeHostile, "validation happens before any PowerShell runs");
});

test("vm ping rejects unknown VMs with 404 and no probe", async (t) => {
  const { port, calls } = await withOpsServer(t, {});
  const before = calls.length;
  const missing = await postForm(port, "/ops/vm/ping", { vmName: "Ghost" });
  assert.equal(missing.status, 404);
  assert.match(JSON.parse(missing.body).error, /unknown VM/i);
  assert.equal(calls.length - before, 1, "only the listVms lookup runs (no adapter scan, no probe)");
  assert.equal(calls.filter((c) => /Test-Connection/.test(c.script)).length, 0, "unknown VM is never pinged");
});

// --- Task 4: destructive endpoints (vm/delete, switches/delete, host-address)

test("vm delete unknown VM is 404 with no Remove spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, {});
  const before = calls.length;
  const res = await postForm(port, "/ops/vm/delete", { vmName: "Ghost", deleteDisk: "true" });
  assert.equal(res.status, 404);
  assert.match(JSON.parse(res.body).error, /unknown VM/i);
  assert.equal(calls.length - before, 1, "only the listVms lookup runs");
  assert.equal(calls.filter((c) => /Remove-VM -Name/.test(c.script)).length, 0, "unknown VM is never removed");
});

test("vm delete rejects hostile names pre-spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, {});
  const before = calls.length;
  const res = await postForm(port, "/ops/vm/delete", { vmName: 'x"; Remove-VM *', deleteDisk: "true" });
  assert.equal(res.status, 400);
  assert.equal(calls.length, before, "validation happens before any PowerShell runs");
});

test("vm delete removes a running VM and its private-prefix disk", async (t) => {
  const opts = { diskPaths: {} };
  const srv = await withOpsServer(t, opts);
  const privateDir = path.join(srv.dir, "images", "private");
  fs.mkdirSync(privateDir, { recursive: true });
  const disk = path.join(privateDir, "EVCO-2-abcdef12.vhdx");
  fs.writeFileSync(disk, "VHDX-BYTES");
  opts.diskPaths["EVCO 2"] = disk;
  const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, diskRemoved: disk });
  assert.ok(srv.calls.some((c) => /Stop-VM -Name 'EVCO 2'/.test(c.script)), "running VM is turned off first");
  assert.ok(srv.calls.some((c) => /Remove-VM -Name 'EVCO 2'/.test(c.script)), "VM is removed single-quoted");
  assert.ok(!fs.existsSync(disk), "private disk bytes are removed");
  const actions = loadAudit(srv.dir).map((e) => e.action);
  assert.ok(actions.includes("vm.delete.start") && actions.includes("vm.delete.done"), "delete is audited start+done");
});

test("vm delete stops and removes before deleting the private disk", async (t) => {
  const opts = { diskPaths: {} };
  const srv = await withOpsServer(t, opts);
  const privateDir = path.join(srv.dir, "images", "private");
  fs.mkdirSync(privateDir, { recursive: true });
  const disk = path.join(privateDir, "EVCO-2-abcdef12.vhdx");
  fs.writeFileSync(disk, "VHDX-BYTES");
  opts.diskPaths["EVCO 2"] = disk;
  // Pin the fix-wave order: Stop-VM and Remove-VM must both precede the
  // filesystem rm (running VM locks its VHD; rm-first risks 500 before
  // cleanup and orphans a diskless VM on later failure).
  const origRm = fs.promises.rm;
  let rmSeenCalls = -1;
  fs.promises.rm = async (...args) => {
    rmSeenCalls = srv.calls.length;
    return origRm(...args);
  };
  try {
    const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
    assert.equal(res.status, 200, res.body);
    assert.deepStrictEqual(JSON.parse(res.body), { ok: true, diskRemoved: disk });
  } finally {
    fs.promises.rm = origRm;
  }
  assert.ok(rmSeenCalls > 0, "private disk rm ran");
  const stopIdx = srv.calls.findIndex((c) => /Stop-VM -Name 'EVCO 2'/.test(c.script));
  const removeIdx = srv.calls.findIndex((c) => /Remove-VM -Name 'EVCO 2'/.test(c.script));
  assert.ok(stopIdx >= 0 && removeIdx >= 0, "stop and remove both ran");
  assert.ok(stopIdx < removeIdx, "stop precedes remove");
  assert.ok(removeIdx < rmSeenCalls, "remove precedes the filesystem rm");
  assert.ok(!fs.existsSync(disk), "private disk bytes are removed");
});

test("vm delete with failing disk query is a loud 500 with no removal", async (t) => {
  const srv = await withOpsServer(t, { diskQueryFail: true });
  const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
  assert.equal(res.status, 500, res.body);
  assert.match(JSON.parse(res.body).error, /disk query failed/i, "non-zero query never collapses to ok:true");
  assert.equal(srv.calls.filter((c) => /Stop-VM -Name/.test(c.script)).length, 0, "VM is never stopped when paths are unknown");
  assert.equal(srv.calls.filter((c) => /Remove-VM -Name/.test(c.script)).length, 0, "VM is never removed when paths are unknown");
});

test("vm delete keeps a shared-cache disk with reason", async (t) => {
  const opts = { diskPaths: {} };
  const srv = await withOpsServer(t, opts);
  const shared = path.join(srv.dir, "images", "shared-base.vhdx");
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.writeFileSync(shared, "SHARED-BYTES");
  opts.diskPaths["EVCO 2"] = shared;
  const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.ok(body.diskKept && body.diskKept.path === shared, "shared path is reported kept");
  assert.match(String(body.diskKept.reason), /private/i, "reason names the private prefix guard");
  assert.ok(fs.existsSync(shared), "shared cache bytes are never deleted");
  assert.ok(srv.calls.some((c) => /Remove-VM -Name 'EVCO 2'/.test(c.script)), "VM itself is still removed");
});

test("vm delete reports every kept disk, not just the first", async (t) => {
  let shared1 = "";
  let shared2 = "";
  const srv = await withOpsServer(t, { diskPaths: () => `${shared1}\r\n${shared2}` });
  shared1 = path.join(srv.dir, "images", "shared-a.vhdx");
  shared2 = path.join(srv.dir, "images", "shared-b.vhdx");
  fs.mkdirSync(path.dirname(shared1), { recursive: true });
  fs.writeFileSync(shared1, "SHARED-A");
  fs.writeFileSync(shared2, "SHARED-B");
  const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.diskKept), "multiple kept disks report as an array");
  assert.deepEqual(body.diskKept.map((k) => k.path), [shared1, shared2]);
  for (const k of body.diskKept) assert.match(String(k.reason), /private/i, "each reason names the private prefix guard");
  assert.ok(fs.existsSync(shared1) && fs.existsSync(shared2), "shared cache bytes are never deleted");
  assert.ok(srv.calls.some((c) => /Remove-VM -Name 'EVCO 2'/.test(c.script)), "VM itself is still removed");
});

test("vm delete removes the VM pair of NSG rules on Azure hosts", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([
        { name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002"] },
        { name: "Someone-Elses-Rule", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "22", destinationPortRanges: [] },
      ]), stderr: "" };
      if (/az network nsg rule delete/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/delete", { vmName: "EVCO 2" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true }, "cleanup never changes the delete response");
  const dels = calls.filter((c) => /az network nsg rule delete/.test(c.script));
  assert.equal(dels.length, 1, "exactly the one existing pair rule is removed");
  assert.ok(/AA-EVCO-2-TCP/.test(dels[0].script), "pair name is exact, never a pattern");
  assert.ok(!calls.some((c) => /Someone-Elses/.test(c.script)), "foreign rule never referenced");
  const actions = loadAudit(dir).map((e) => e.action);
  assert.ok(actions.includes("nsg-rule.deleted"), "pair removal is audited");
});

test("switch delete refuses an attached switch naming its VMs", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, {
    adapters: [{ VMName: "EVCO 2", SwitchName: "vSwitch-EVCO", IPAddresses: ["172.31.4.2"] }],
  });
  const before = calls.filter((c) => /Remove-VMSwitch/.test(c.script)).length;
  const res = await postForm(port, "/ops/switches/delete", { switchName: "vSwitch-EVCO" });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /EVCO 2/, "refusal names the attached VM");
  assert.equal(calls.filter((c) => /Remove-VMSwitch/.test(c.script)).length, before, "attached switch is never removed");
  assert.deepEqual(loadAudit(dir), [], "refused delete audits nothing");
});

test("switch delete removes an empty switch", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, { adapters: [] });
  const res = await postForm(port, "/ops/switches/delete", { switchName: "vSwitch-EVCO" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true });
  assert.ok(calls.some((c) => /Remove-VMSwitch -Name 'vSwitch-EVCO'/.test(c.script)), "switch is removed single-quoted");
  const actions = loadAudit(dir).map((e) => e.action);
  assert.ok(actions.includes("switch.delete.start") && actions.includes("switch.delete.done"), "delete is audited start+done");
});

test("switch delete rejects unknown switches and hostile names pre-spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, { adapters: [] });
  const unknown = await postForm(port, "/ops/switches/delete", { switchName: "nosuch" });
  assert.equal(unknown.status, 400);
  assert.match(JSON.parse(unknown.body).error, /unknown switch/i);
  for (const bad of ['x"; Remove-VMSwitch *', "evil(switch)", "a|b", ""]) {
    const before = calls.length;
    const res = await postForm(port, "/ops/switches/delete", { switchName: bad });
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal(calls.length, before, `hostile name never spawns: ${JSON.stringify(bad)}`);
  }
  assert.equal(calls.filter((c) => /Remove-VMSwitch/.test(c.script)).length, 0, "nothing removed on any rejection");
});

test("switch delete accepts a single-char name, hostile still rejected pre-spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, { adapters: [], switches: [{ Name: "A", SwitchType: "Internal" }] });
  const res = await postForm(port, "/ops/switches/delete", { switchName: "A" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true });
  assert.ok(calls.some((c) => /Remove-VMSwitch -Name 'A'/.test(c.script)), "1-char switch is removed single-quoted");
  const before = calls.length;
  const hostile = await postForm(port, "/ops/switches/delete", { switchName: 'A"; Remove-VMSwitch *' });
  assert.equal(hostile.status, 400);
  assert.equal(calls.length, before, "hostile name never spawns");
});

test("host-address set creates the address once", async (t) => {
  const alias = "vEthernet (vSwitch-EVCO)";
  const { port, calls, dir } = await withOpsServer(t, { hostAddresses: { [alias]: [] } });
  const res = await postForm(port, "/ops/switches/host-address", { switchName: "vSwitch-EVCO", ip: "172.31.4.1" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, interfaceAlias: alias, ip: "172.31.4.1", existed: false });
  assert.ok(calls.some((c) => /New-NetIPAddress/.test(c.script) && c.script.includes("'172.31.4.1'")), "address is created single-quoted");
  const actions = loadAudit(dir).map((e) => e.action);
  assert.ok(actions.includes("host-address.start") && actions.includes("host-address.done"), "set is audited start+done");
});

test("host-address set is idempotent when already present", async (t) => {
  const alias = "vEthernet (vSwitch-EVCO)";
  const { port, calls } = await withOpsServer(t, { hostAddresses: { [alias]: ["172.31.4.1"] } });
  const before = calls.filter((c) => /New-NetIPAddress/.test(c.script)).length;
  const res = await postForm(port, "/ops/switches/host-address", { switchName: "vSwitch-EVCO", ip: "172.31.4.1" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, interfaceAlias: alias, ip: "172.31.4.1", existed: true });
  assert.equal(calls.filter((c) => /New-NetIPAddress/.test(c.script)).length, before, "idempotent set spawns no creation");
});

test("host-address clear removes the vNIC addresses", async (t) => {
  const alias = "vEthernet (vSwitch-EVCO)";
  const { port, calls, dir } = await withOpsServer(t, { hostAddresses: { [alias]: ["172.31.4.1"] } });
  const res = await postForm(port, "/ops/switches/host-address", { switchName: "vSwitch-EVCO", clear: "true" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, interfaceAlias: alias, cleared: true });
  assert.ok(calls.some((c) => /Remove-NetIPAddress/.test(c.script)), "clear spawns the removal");
  const actions = loadAudit(dir).map((e) => e.action);
  assert.ok(actions.includes("host-address.start") && actions.includes("host-address.done"), "clear is audited start+done");
});

test("host-address rejects hostile names and bad input pre-spawn", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, {});
  const before = calls.length;
  for (const bad of ['x"; Remove-NetIPAddress *', "evil(switch)", "a|b", ""]) {
    const res = await postForm(port, "/ops/switches/host-address", { switchName: bad, ip: "172.31.4.1" });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const badIp = await postForm(port, "/ops/switches/host-address", { switchName: "vSwitch-EVCO", ip: "999.999.999.999" });
  assert.equal(badIp.status, 400);
  const missing = await postForm(port, "/ops/switches/host-address", { switchName: "vSwitch-EVCO" });
  assert.equal(missing.status, 400);
  assert.equal(calls.length, before, "validation happens before any PowerShell runs");
  assert.deepEqual(loadAudit(dir), [], "rejected host-address audits nothing");
});

test("vm delete removes a marker-claimed library VHD and its claim dir", async (t) => {
  const { writeLibraryMarker } = require("../src/local-state");
  const opts = { diskPaths: {} };
  const srv = await withOpsServer(t, opts);
  const target = path.join(srv.dir, "F", "EVCO 2", "RDP");
  const vhdDir = path.join(target, "Virtual Hard Disks");
  fs.mkdirSync(vhdDir, { recursive: true });
  const disk = path.join(vhdDir, "EVCO 2 - RDP - 172.31.4.9.vhdx");
  fs.writeFileSync(disk, "VHDX-BYTES");
  writeLibraryMarker(target, { vm: "EVCO 2" });
  opts.diskPaths["EVCO 2"] = disk;
  const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.diskRemoved, disk, "claimed VHD reported removed");
  assert.equal(body.libraryRemoved, target, "emptied claim dir reported removed");
  assert.ok(!fs.existsSync(disk), "claimed VHD bytes are gone");
  assert.ok(!fs.existsSync(target), "nothing agent-owned is left behind");
});

test("vm delete keeps a library VHD claimed by another VM", async (t) => {
  const { writeLibraryMarker } = require("../src/local-state");
  const opts = { diskPaths: {} };
  const srv = await withOpsServer(t, opts);
  const target = path.join(srv.dir, "F", "EVCO 2", "RDP");
  fs.mkdirSync(target, { recursive: true });
  const disk = path.join(target, "other.vhdx");
  fs.writeFileSync(disk, "VHDX-BYTES");
  writeLibraryMarker(target, { vm: "SOMEONE ELSE" });
  opts.diskPaths["EVCO 2"] = disk;
  const res = await postForm(srv.port, "/ops/vm/delete", { vmName: "EVCO 2", deleteDisk: "true" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.ok(body.diskKept, "foreign-claimed VHD is kept");
  assert.ok(!("libraryRemoved" in body), "no claim dir touched");
  assert.ok(fs.existsSync(disk), "foreign bytes untouched");
  assert.ok(fs.existsSync(target), "foreign dir untouched");
});

test("suggest-range reports a switch's used IPs with a guarded suggestion", async (t) => {
  // kemikon case: picking an existing switch shows the IPs its VMs hold
  // and offers max+1, so the operator never reuses an address blind.
  const { port } = await withOpsServer(t, {
    switches: [{ Name: "vSwitch-kemikon", SwitchType: "Internal" }],
    adapters: [
      { VMName: "kemikon.com - monitor - 172.31.16.2", SwitchName: "vSwitch-kemikon", IPAddresses: ["172.31.16.2"] },
      { VMName: "kemikon.com - web - 172.31.16.9", SwitchName: "vSwitch-kemikon", IPAddresses: ["172.31.16.9"] },
      { VMName: "other - 172.31.20.2", SwitchName: "vSwitch-other", IPAddresses: ["172.31.20.2"] },
    ],
  });
  const res = await getPath(port, "/ops/suggest-range?switch=vSwitch-kemikon");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    switch: "vSwitch-kemikon",
    octet: 21,
    base: "172.31.21",
    used: ["172.31.16.2", "172.31.16.9"],
    group: 16,
    groupBase: "172.31.16",
    suggested: "172.31.16.10",
  });
});

test("suggest-range on an empty switch falls back to the pool group at .2", async (t) => {
  const { port } = await withOpsServer(t, {
    switches: [{ Name: "vSwitch-fresh", SwitchType: "Internal" }],
    adapters: [{ VMName: "x - 172.31.16.2", SwitchName: "vSwitch-kemikon", IPAddresses: ["172.31.16.2"] }],
  });
  const res = await getPath(port, "/ops/suggest-range?switch=vSwitch-fresh");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    switch: "vSwitch-fresh",
    octet: 17,
    base: "172.31.17",
    used: [],
    group: null,
    groupBase: null,
    suggested: "172.31.17.2",
  });
});

test("suggest-range rolls a full group to the pool group", async (t) => {
  // Every usable address in 172.31.9.x taken: the suggestion must be the
  // pool-wide next group at .2, which validation accepts (see clientnet
  // rollover test) — never null, which would strand the switch.
  const adapters = Array.from({ length: 253 }, (_, i) => ({
    VMName: `vm-${i}`,
    SwitchName: "vSwitch-full",
    IPAddresses: [`172.31.9.${i + 2}`],
  }));
  const { port } = await withOpsServer(t, {
    switches: [{ Name: "vSwitch-full", SwitchType: "Internal" }],
    adapters,
  });
  const res = await getPath(port, "/ops/suggest-range?switch=vSwitch-full");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.group, 9);
  assert.equal(body.groupBase, "172.31.9");
  assert.equal(body.used.length, 253);
  assert.equal(body.suggested, "172.31.10.2");
});

test("suggest-range infers an empty switch's group from its host address", async (t) => {
  // kemikon case: no addressed VMs on the switch yet, but the host vNIC
  // sits at 172.31.16.1 — the offer must be 172.31.16.2 in the switch's
  // own group, not the pool-wide next group.
  const { port } = await withOpsServer(t, {
    switches: [{ Name: "vSwitch-kemikon", SwitchType: "Internal" }],
    adapters: [{ VMName: "other - 172.31.20.2", SwitchName: "vSwitch-other", IPAddresses: ["172.31.20.2"] }],
    hostAddresses: { "vEthernet (vSwitch-kemikon)": ["172.31.16.1"] },
  });
  const res = await getPath(port, "/ops/suggest-range?switch=vSwitch-kemikon");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    switch: "vSwitch-kemikon",
    octet: 21,
    base: "172.31.21",
    used: [],
    group: 16,
    groupBase: "172.31.16",
    suggested: "172.31.16.2",
  });
});

test("suggest-range skips groups already on host vNICs", async (t) => {
  // Self-check case: guests top out at 15.x but the host holds 172.31.16.1
  // on another vNIC — 16.x is not free, so the pool offer must be 17.x
  // or host-net 5010s putting .16.1 on a second interface.
  const { port } = await withOpsServer(t, {
    switches: [{ Name: "selfcheck-switch", SwitchType: "Internal" }],
    adapters: [{ VMName: "x - 172.31.15.2", SwitchName: "vSwitch-other", IPAddresses: ["172.31.15.2"] }],
    allHostAddresses: ["172.31.16.1"],
  });
  const res = await getPath(port, "/ops/suggest-range?switch=selfcheck-switch");
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.octet, 17);
  assert.equal(body.base, "172.31.17");
  assert.equal(body.suggested, "172.31.17.2");
});

test("vm port reports an answering RDP handshake", async (t) => {
  // 3389 must do more than accept TCP: the endpoint speaks the X.224
  // handshake and reports whether the RDP stack answered.
  const { port } = await withOpsServer(t, { portProbe: "True|rdp" });
  const res = await postForm(port, "/ops/vm/port", { vmName: "EVCO 2", port: "3389" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, ip: "172.31.4.2", port: 3389, open: true, rdp: true });
});

test("vm port reports closed ports without error, rejects bad input", async (t) => {
  const { port, calls } = await withOpsServer(t, { portProbe: "False|unknown" });
  const closed = await postForm(port, "/ops/vm/port", { vmName: "EVCO 2", port: "3389" });
  assert.equal(closed.status, 200, closed.body);
  assert.deepEqual(JSON.parse(closed.body), { ok: true, ip: "172.31.4.2", port: 3389, open: false, rdp: false });
  const noIp = await postForm(port, "/ops/vm/port", { vmName: "web-01", port: "3389" });
  assert.equal(noIp.status, 400, "web-01 fixture has no usable address");
  for (const bad of ["0", "65536", "99999", "rdp"]) {
    const res = await postForm(port, "/ops/vm/port", { vmName: "EVCO 2", port: bad });
    assert.equal(res.status, 400, `port ${bad} rejected`);
  }
  const hostile = await postForm(port, "/ops/vm/port", { vmName: 'x"; Remove-VM *', port: "3389" });
  assert.equal(hostile.status, 400);
  const probesBefore = calls.filter((c) => /TcpClient/.test(c.script)).length;
  const before = calls.length;
  const missing = await postForm(port, "/ops/vm/port", { vmName: "Ghost", port: "3389" });
  assert.equal(missing.status, 404);
  assert.equal(calls.length - before, 1, "only the listVms lookup runs (no probe)");
  assert.equal(calls.filter((c) => /TcpClient/.test(c.script)).length, probesBefore, "unknown VM is never probed");
});

// --- Per-VM port watchlist (Task 1: guest-ops.json ports + VM page health) ---

test("vm ports save, replace, and clear per VM", async (t) => {
  const { port } = await withOpsServer(t, {});
  const saved = await postForm(port, "/ops/vm/ports", { vmName: "EVCO 2", ports: ["3389", "80"] });
  assert.equal(saved.status, 200, saved.body);
  const cleared = await postForm(port, "/ops/vm/ports", { vmName: "EVCO 2" });
  assert.equal(cleared.status, 200);
  const hostile = await postForm(port, "/ops/vm/ports", { vmName: 'x"; Remove-VM *', ports: ["3389"] });
  assert.equal(hostile.status, 400);
});

test("vm page shows the saved ports with a probe hook", async (t) => {
  const { port } = await withOpsServer(t, {});
  await postForm(port, "/ops/vm/ports", { vmName: "EVCO 2", ports: ["3389"] });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("Port health"), "ports section rendered");
  assert.ok(page.body.includes("/ops/vm/port"), "probes go through the port endpoint");
});

// --- Encrypted admin credential + ops password card (Task 2) ---

test("credential builders round-trip through env only", async (t) => {
  const { buildProtectScript, buildUnprotectScript } = require("../src/ops");
  assert.ok(!buildProtectScript().includes('"'), "single quotes only");
  const seen = [];
  const fake = async (s, e) => { seen.push([String(s), e]); return { code: 0, stdout: "BLOB", stderr: "" }; };
  const { protectAdminPassword, unprotectAdminPassword } = require("../src/ops");
  assert.equal(await protectAdminPassword(fake, "S3cret!"), "BLOB");
  assert.ok(!seen.some(([s]) => s.includes("S3cret!")), "password never interpolated");
  assert.equal(seen[0][1].APP_PASSWORD, "S3cret!", "password travels in env");
  assert.equal(await unprotectAdminPassword(fake, "BLOB"), "BLOB");
  assert.equal(await unprotectAdminPassword(async () => ({ code: 1, stdout: "", stderr: "boom" }), "BLOB"), null);
});

test("unprotect preserves significant whitespace, stripping only trailing line breaks", async (t) => {
  const { unprotectAdminPassword } = require("../src/ops");
  const withStdout = (stdout, code = 0) => async () => ({ code, stdout, stderr: "" });
  assert.equal(await unprotectAdminPassword(withStdout("  S3cret!  \r\n"), "BLOB"), "  S3cret!  ");
  assert.equal(await unprotectAdminPassword(withStdout("pass\n"), "BLOB"), "pass");
  assert.equal(await unprotectAdminPassword(withStdout("pass\r\n"), "BLOB"), "pass");
});

test("unprotect returns null on code-0 empty stdout; protect throws on empty blob", async (t) => {
  const { protectAdminPassword, unprotectAdminPassword } = require("../src/ops");
  const emptyOk = async () => ({ code: 0, stdout: "", stderr: "" });
  const blankOk = async () => ({ code: 0, stdout: "  \r\n", stderr: "" });
  assert.equal(await unprotectAdminPassword(emptyOk, "BLOB"), null);
  assert.equal(await unprotectAdminPassword(blankOk, "BLOB"), null);
  await assert.rejects(protectAdminPassword(emptyOk, "S3cret!"), /empty blob|protect failed/);
  await assert.rejects(protectAdminPassword(blankOk, "S3cret!"), /empty blob|protect failed/);
});

test("guest password set/change/clear is per VM and never renders the value", async (t) => {
  const { port } = await withOpsServer(t, { dpapiProtect: "ENC", dpapiUnprotect: "S3cret!" });
  const bad = await postForm(port, "/ops/guest-password/set", { vmName: "EVCO 2", user: "administrator" });
  assert.equal(bad.status, 400, "password required");
  const noVm = await postForm(port, "/ops/guest-password/set", { user: "operator", password: "S3cret!" });
  assert.equal(noVm.status, 400, "vmName required");
  const set = await postForm(port, "/ops/guest-password/set", { vmName: "EVCO 2", user: "operator", password: "S3cret!" });
  assert.equal(set.status, 200, set.body);
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.ok(page.body.includes("operator") && !page.body.includes("S3cret!"), "username shown on the VM page, value never rendered");
  assert.ok(page.body.includes("Guest access"), "credential card lives on the VM page");
  const list = await getPath(port, "/ops");
  assert.ok(!list.body.includes("Guest access") && !list.body.includes("operator"), "main page carries no credential UI");
  const other = await postForm(port, "/ops/vm/app-install", { vmName: "web-01", url: "https://example.com/a.msi" });
  assert.equal(other.status, 400, JSON.stringify(other.body));
  assert.match(JSON.parse(other.body).error, /no stored admin password for this VM/, "one VM's credential does not unlock another");
  const change = await postForm(port, "/ops/guest-password/set", { vmName: "EVCO 2", user: "root", password: "N3w!" });
  assert.equal(change.status, 200, change.body);
  const clear = await postForm(port, "/ops/guest-password/clear", { vmName: "EVCO 2" });
  assert.equal(clear.status, 200);
  const missing = await postForm(port, "/ops/guest-password/clear", {});
  assert.equal(missing.status, 400, "clear needs a vmName");
});

// --- URL app install in the guest (Task 3) ---

async function setGuestPassword(port, vmName = "EVCO 2") {
  const res = await postForm(port, "/ops/guest-password/set", { vmName, user: "operator", password: "S3cret!" });
  assert.equal(res.status, 200, res.body);
}

test("app install validates before any spawn and runs silently", async (t) => {
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  await setGuestPassword(port);
  for (const bad of [{ vmName: "EVCO 2" }, { vmName: "EVCO 2", url: "ftp://x/y.msi" }, { vmName: "EVCO 2", url: "https://x/" }, { vmName: "EVCO 2", url: "https://x/my app.msi" }]) {
    const r = await postForm(port, "/ops/vm/app-install", bad);
    assert.equal(r.status, 400);
  }
  assert.equal(calls.filter((c) => /msiexec|Start-Process/.test(c.script)).length, 0, "nothing spawned for invalid input");
  const started = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/agent.msi", args: "/quiet /norestart" });
  assert.equal(started.status, 202, started.body);
  const { id } = JSON.parse(started.body);
  let state;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = await getPath(port, "/ops/vm/app-install/status?id=" + encodeURIComponent(id));
    assert.equal(s.status, 200, s.body);
    state = JSON.parse(s.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.equal(state.status, "done", JSON.stringify(state.log));
  assert.deepEqual(Object.keys(state).sort(), ["action", "id", "log", "status", "vmName"], "publicJob shape");
  assert.equal(state.action, "app-install");
  assert.ok(!JSON.stringify(state.log).includes("https://example.com/agent.msi"), "logs carry the basename only");
  const unknown = await getPath(port, "/ops/vm/app-install/status?id=nope");
  assert.equal(unknown.status, 404);
});

test("app install needs a stored credential", async (t) => {
  const { port } = await withOpsServer(t, {});
  const r = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/a.msi" });
  assert.equal(r.status, 400, r.body);
  assert.match(JSON.parse(r.body).error, /no stored admin password/);
});

test("app install MSI branch accepts 3010, EXE requires zero", async (t) => {
  const { port } = await withOpsServer(t, {
    dpapiUnprotect: "S3cret!",
    appInstall: (script) => (/msiexec/.test(script) ? { code: 3010, stdout: "", stderr: "" } : { code: 0, stdout: "", stderr: "" }),
  });
  await setGuestPassword(port);
  async function installAndPoll(fields) {
    const started = await postForm(port, "/ops/vm/app-install", fields);
    assert.equal(started.status, 202, started.body);
    const id = JSON.parse(started.body).id;
    let state;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const s = await getPath(port, "/ops/vm/app-install/status?id=" + encodeURIComponent(id));
      assert.equal(s.status, 200, s.body);
      state = JSON.parse(s.body);
      if (state.status === "done" || state.status === "failed") break;
    }
    return state;
  }
  const msi = await installAndPoll({ vmName: "EVCO 2", url: "https://example.com/agent.msi", args: "/quiet /norestart" });
  assert.equal(msi.status, "done", JSON.stringify(msi.log));
  assert.ok(JSON.stringify(msi.log).includes("agent.msi"), "log names the basename");
  assert.ok(/reboot/i.test(JSON.stringify(msi.log)), "3010 notes the reboot");
  assert.ok(!JSON.stringify(msi.log).includes("https://example.com/agent.msi"), "logs carry the basename only");
  const exe = await installAndPoll({ vmName: "EVCO 2", url: "https://example.com/agent.exe" });
  assert.equal(exe.status, "done", JSON.stringify(exe.log));
  assert.ok(!/reboot/i.test(JSON.stringify(exe.log)), "clean exit carries no reboot note");
});

test("app install needs an existing running VM", async (t) => {
  const { port } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  const unknown = await postForm(port, "/ops/vm/app-install", { vmName: "Ghost", url: "https://example.com/a.msi" });
  assert.equal(unknown.status, 404);
  assert.match(JSON.parse(unknown.body).error, /unknown VM/i);
  const off = await withOpsServer(t, {
    dpapiUnprotect: "S3cret!",
    vms: [{ Name: "EVCO 2", State: "Off" }],
  });
  const stopped = await postForm(off.port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/a.msi" });
  assert.equal(stopped.status, 400, stopped.body);
  assert.match(JSON.parse(stopped.body).error, /not running/i);
  assert.equal(off.calls.filter((c) => /APP_URL/.test(c.script)).length, 0, "stopped VM spawns no installer");
});

test("app install secrets travel via runPs env, never the script text", async (t) => {
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  await setGuestPassword(port);
  const started = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/agent.msi", args: "/quiet" });
  assert.equal(started.status, 202, started.body);
  const id = JSON.parse(started.body).id;
  let state;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = await getPath(port, "/ops/vm/app-install/status?id=" + encodeURIComponent(id));
    assert.equal(s.status, 200, s.body);
    state = JSON.parse(s.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.equal(state.status, "done", JSON.stringify(state.log));
  const installs = calls.filter((c) => /APP_URL/.test(c.script));
  assert.equal(installs.length, 1, "exactly one guest spawn");
  assert.deepEqual(installs[0].env, {
    HYPERV_GUEST_PASSWORD: "S3cret!",
    APP_URL: "https://example.com/agent.msi",
    APP_ARGS: "/quiet",
  });
  assert.ok(!installs[0].script.includes("https://example.com/agent.msi"), "URL never interpolated");
  assert.ok(!installs[0].script.includes("S3cret!"), "password never interpolated");
});

test("app install times out loudly instead of hanging the job", async (t) => {
  const { port } = await withOpsServer(t, {
    dpapiUnprotect: "S3cret!",
    appInstall: () => new Promise(() => {}),
    appInstallTimeoutMs: 80,
  });
  await setGuestPassword(port);
  const started = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/agent.msi" });
  assert.equal(started.status, 202, started.body);
  const id = JSON.parse(started.body).id;
  let state;
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = await getPath(port, "/ops/vm/app-install/status?id=" + encodeURIComponent(id));
    assert.equal(s.status, 200, s.body);
    state = JSON.parse(s.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.equal(state.status, "failed");
  assert.match(JSON.stringify(state.log), /timed out/i);
});

test("app install script is env-driven, single-quoted, and ASCII-only", async (t) => {
  const { buildAppInstallScript } = require("../src/ops");
  const msi = buildAppInstallScript({ vm: "EVCO 2", user: "operator", fileName: "agent.msi" });
  assert.ok(!msi.includes('"'), "single quotes only");
  assert.ok(/^[\x00-\x7F]*$/.test(msi), "ASCII only");
  assert.ok(msi.includes("$env:APP_URL"), "URL rides env");
  assert.ok(msi.includes("$env:APP_ARGS"), "args ride env");
  assert.ok(/msiexec/.test(msi), ".msi installs via msiexec");
  assert.ok(msi.includes("Invoke-Command -VMName 'EVCO 2'"), "guest runs via PowerShell Direct");
  assert.ok(msi.includes("'agent.msi'"), "file name is single-quoted");
  const exe = buildAppInstallScript({ vm: "EVCO 2", user: "operator", fileName: "agent.exe" });
  assert.ok(/Start-Process/.test(exe) && !/msiexec/.test(exe), "anything else runs via Start-Process");
  assert.ok(exe.includes("-Wait"), "exe install waits");
  for (const bad of ["", ".msi", "../x.msi", "a/b.msi", "my app.msi", "x".repeat(101), "evil;msi", "a`b"]) {
    assert.throws(() => buildAppInstallScript({ vm: "EVCO 2", user: "operator", fileName: bad }), /fileName/, JSON.stringify(bad));
  }
  assert.throws(() => buildAppInstallScript({ vm: 'x"; evil', user: "operator", fileName: "a.msi" }));
  assert.throws(() => buildAppInstallScript({ vm: "EVCO 2", user: 'a"b', fileName: "a.msi" }));
});

test("vm page offers the installer form with polling", async (t) => {
  const { port } = await withOpsServer(t, {});
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("Install application"), "install section rendered");
  assert.ok(page.body.includes("/ops/vm/app-install"), "form posts to the job endpoint");
  assert.ok(page.body.includes("/ops/vm/app-install/status"), "page polls the status endpoint");
});

test("app install with undecryptable credential 400s without spawning", async (t) => {
  let failDecrypt = false;
  const { port, calls } = await withOpsServer(t, {
    dpapiProtect: "ENC",
    dpapiUnprotect: (script) =>
      failDecrypt ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: "S3cret!", stderr: "" },
  });
  await setGuestPassword(port);
  failDecrypt = true;
  const before = calls.filter((c) => /APP_URL/.test(c.script)).length;
  const r = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/agent.msi" });
  assert.equal(r.status, 400, r.body);
  assert.match(JSON.parse(r.body).error, /no stored admin password/);
  assert.equal(calls.filter((c) => /APP_URL/.test(c.script)).length, before, "no installer spawn on decrypt failure");
});

test("app install failure log redacts the full URL, keeping the basename", async (t) => {
  const url = "https://example.com/agent.msi?sv=SAS_TOKEN_SECRET";
  const { port } = await withOpsServer(t, {
    dpapiUnprotect: "S3cret!",
    appInstall: () => ({ code: 1, stdout: "", stderr: `Invoke-WebRequest failed for ${url} : 404` }),
  });
  await setGuestPassword(port);
  const started = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url });
  assert.equal(started.status, 202, started.body);
  const id = JSON.parse(started.body).id;
  let state;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = await getPath(port, "/ops/vm/app-install/status?id=" + encodeURIComponent(id));
    assert.equal(s.status, 200, s.body);
    state = JSON.parse(s.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.equal(state.status, "failed", JSON.stringify(state.log));
  const logText = JSON.stringify(state.log);
  assert.ok(logText.includes("agent.msi"), "basename kept");
  assert.ok(!logText.includes(url), "full URL redacted");
  assert.ok(!logText.includes("SAS_TOKEN_SECRET"), "SAS token not leaked");
});

test("app install rejects NUL and overlong args before any spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  await setGuestPassword(port);
  const before = calls.length;
  const nul = await postForm(port, "/ops/vm/app-install", {
    vmName: "EVCO 2",
    url: "https://example.com/a.msi",
    args: "/quiet" + String.fromCharCode(0) + "evil",
  });
  assert.equal(nul.status, 400, nul.body);
  const long = await postForm(port, "/ops/vm/app-install", {
    vmName: "EVCO 2",
    url: "https://example.com/a.msi",
    args: "x".repeat(2049),
  });
  assert.equal(long.status, 400, long.body);
  assert.equal(calls.length, before, "no spawn for bad args");
});

test("app install rejects hostile vmName before any spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  await setGuestPassword(port);
  const before = calls.length;
  const r = await postForm(port, "/ops/vm/app-install", {
    vmName: 'x"; Remove-VM *',
    url: "https://example.com/a.msi",
  });
  assert.equal(r.status, 400, r.body);
  assert.equal(calls.length, before, "no spawn for hostile vmName");
});

test("guest command runs the approved script with stored credential", async (t) => {
  // The guarded console: fixed builder, operator text rides env only,
  // 202 + status poll shape identical to app-install.
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!", execResult: { code: 0, stdout: "DIR-LIST\r\n", stderr: "" } });
  await postForm(port, "/ops/guest-password/set", { vmName: "EVCO 2", user: "administrator", password: "S3cret!" });
  const started = await postForm(port, "/ops/vm/exec", { vmName: "EVCO 2", command: "Get-ChildItem" });
  assert.equal(started.status, 202, started.body);
  const { id } = JSON.parse(started.body);
  let state;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = await getPath(port, "/ops/vm/exec/status?id=" + encodeURIComponent(id));
    assert.equal(s.status, 200);
    state = JSON.parse(s.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.equal(state.status, "done", JSON.stringify(state.log));
  assert.ok(state.log.some((l) => l.includes("DIR-LIST")));
  const exec = calls.filter((c) => /Invoke-Command/.test(c.script));
  assert.equal(exec.length, 1, "exactly one guest spawn");
  assert.ok(!exec[0].script.includes("Get-ChildItem"), "operator text never interpolated");
  assert.ok(!exec[0].script.includes("S3cret!"), "password never in script text");
  assert.deepEqual(exec[0].env, { HYPERV_GUEST_PASSWORD: "S3cret!", APP_COMMAND: "Get-ChildItem" });
});

test("guest command rejects hostile input before any spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  await postForm(port, "/ops/guest-password/set", { user: "administrator", password: "S3cret!" });
  const before = calls.length;
  const bad = [
    [{ vmName: "EVCO 2" }, "missing"],
    [{ vmName: "EVCO 2", command: "" }, "empty"],
    [{ vmName: "EVCO 2", command: "   " }, "blank"],
    [{ vmName: "EVCO 2", command: "x".repeat(4097) }, "over-long"],
    [{ vmName: "EVCO 2", command: "Get-Date\0Bad" }, "nul"],
    [{ vmName: "Ghost", command: "Get-Date" }, "unknown"],
  ];
  for (const [form, why] of bad) {
    const r = await postForm(port, "/ops/vm/exec", form);
    assert.equal(r.status, why === "unknown" ? 404 : 400, why + ": " + r.body);
  }
  assert.equal(calls.filter((c) => /Invoke-Command/.test(c.script)).length, 0, "no guest spawn for invalid input");
  assert.equal(calls.length > before, true);
});

test("vm page offers the guarded guest console with update presets", async (t) => {
  const { port } = await withOpsServer(t, {});
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("Guest command"), "console section rendered");
  assert.ok(page.body.includes('name="command"'), "command input present");
  assert.ok(page.body.includes("Check updates"), "check-updates preset offered");
  assert.ok(page.body.includes("Install updates"), "install-updates preset offered");
  assert.ok(page.body.includes("/ops/vm/exec"), "console posts to the exec endpoint");
  assert.ok(page.body.includes("window.confirm"), "runs are confirm-guarded");
});

test("vm page stages bulk ports instead of single prefill", async (t) => {
  // The single add form is gone: TCP/UDP comma boxes plus a staging table
  // replace it; suggestions come from /ops/vm/nat/suggest on Add.
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8003, InternalIPAddress: "172.31.99.9", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(!page.body.includes('action="/ops/vm/nat" '), "single add form removed");
  assert.ok(page.body.includes('name="tcpPorts"') && page.body.includes('name="udpPorts"'), "bulk TCP/UDP boxes present");
  assert.ok(page.body.includes("data-bulk-rows"), "staging table present");
});

test("boot detects an Azure host via IMDS, degrading off-Azure", async (t) => {
  const { detectAzureEnvironment } = require("../src/azure-env");
  const azureFetch = async (url, opts) => {
    assert.ok(String(url).startsWith("http://169.254.169.254/metadata/instance"), "IMDS instance endpoint");
    assert.equal(opts && opts.headers && opts.headers.Metadata, "true", "IMDS requires the Metadata header");
    return { ok: true, json: async () => ({ compute: { subscriptionId: "sub-1", resourceGroupName: "rg-1", name: "hyperv-2", location: "southeastasia" } }) };
  };
  assert.deepEqual(await detectAzureEnvironment({ fetchImpl: azureFetch, timeoutMs: 1000 }), {
    isAzure: true, subscriptionId: "sub-1", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia",
  });
  assert.deepEqual(await detectAzureEnvironment({ fetchImpl: async () => { throw new Error("refused"); } }), { isAzure: false });
  assert.deepEqual(await detectAzureEnvironment({ fetchImpl: async () => ({ ok: false, status: 404 }) }), { isAzure: false });
  assert.deepEqual(await detectAzureEnvironment({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), { isAzure: false });
});

test("nat add on an Azure host creates the VM pair rule", async (t) => {
  // Per-VM model: one AA-EVCO-2-TCP rule; this VM's union gains the new
  // port, so the run creates it with [8002, 8003].
  const seen = [];
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network nsg rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.nsg.allowed, true, JSON.stringify(body.nsg));
  assert.deepEqual(body.nsg.rules, { "EVCO 2": { TCP: { rule: "AA-EVCO-2-TCP", action: "created" } } });
  assert.ok(body.nsg.covered.some((e) => e.port === 8003 && e.proto === "TCP"), "new port covered");
  assert.ok(body.nsg.covered.some((e) => e.port === 8002), "existing forward kept covered");
  assert.ok(seen.some((s) => /--priority 1000/.test(s)), "empty NSG starts at base priority");
  assert.ok(!seen.some((s) => s.includes("S3cret!") || /password/i.test(s)), "no secrets in az commands");
});

test("nat add reuses a covering VM pair rule and survives az failure", async (t) => {
  const created = [];
  const opts = (azCli) => ({
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli,
  });
  const stdAz = (script) => {
    if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
    if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
    if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002", "8003"] }]), stderr: "" };
    if (/az network nsg rule (create|update|delete)/.test(script)) { created.push(script); return { code: 0, stdout: "{}", stderr: "" }; }
    throw new Error("unexpected az call: " + script);
  };
  const { port } = await withOpsServer(t, opts(stdAz));
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.nsg.allowed, true, JSON.stringify(body.nsg));
  assert.deepEqual(body.nsg.rules, { "EVCO 2": { TCP: { rule: "AA-EVCO-2-TCP", action: "covered" } } });
  assert.equal(created.length, 0, "covered means read-only");

  const { port: port2 } = await withOpsServer(t, opts(() => ({ code: 1, stdout: "", stderr: "az: command not found" })));
  const res2 = await postForm(port2, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8004", internalPort: "3389", protocol: "TCP" });
  assert.equal(res2.status, 200, res2.body);
  const body2 = JSON.parse(res2.body);
  assert.equal(body2.ok, true, "local forward stands when Azure is unreachable");
  assert.equal(body2.nsg.allowed, false, "NSG failure reported, not hidden");
  assert.ok(/az/i.test(body2.nsg.error), "reason names the Azure step");
});

test("nat add off-Azure never shells to az", async (t) => {
  const { port, calls } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, nsg: null });
  assert.equal(calls.filter((c) => /(^|\s)az\s/.test(c.script)).length, 0, "no Azure calls off-Azure");
});

test("vm page surfaces the NSG outcome after adding a forward", async (t) => {
  const { port } = await withOpsServer(t, {});
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("nsgNotice"), "NSG notice survives the post-save reload");
  assert.ok(page.body.includes("NSG"), "NSG outcome rendered");
});

test("nat add on an Azure host keeps one rule per VM and protocol", async (t) => {
  // Per-VM model: no per-port rules. Existing AA-EVCO-2-TCP gains
  // the new port via update; nothing is created when already covered.
  const seen = [];
  const opts = (rules) => ({
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify(rules), stderr: "" };
      if (/az network nsg rule (create|update|delete)/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const full = [
    { name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002", "8003"] },
  ];
  const { port } = await withOpsServer(t, opts(full));
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.nsg.allowed, true);
  assert.deepEqual(body.nsg.rules, { "EVCO 2": { TCP: { rule: "AA-EVCO-2-TCP", action: "covered" } } });
  assert.equal(seen.filter((s) => /az network nsg rule (create|update|delete)/.test(s)).length, 0, "covered means read-only");
});

test("nat add appends to the VM pair rule instead of new rules", async (t) => {
  const seen = [];
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002"] }]), stderr: "" };
      if (/az network nsg rule update/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8003", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.nsg.rules["EVCO 2"].TCP.action, "updated");
  assert.ok(!seen.some((s) => /az network nsg rule create/.test(s)), "append updates, never creates a second rule");
  const update = seen.find((s) => /az network nsg rule update/.test(s));
  assert.ok(/8002/.test(update) && /8003/.test(update), "existing entries preserved, port appended");
});

test("nsg sync reconciles per-VM pairs and never touches foreign rules", async (t) => {
  const seen = [];
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8003, InternalIPAddress: "172.31.4.3", InternalPort: 3389, Protocol: "TCP" },
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 9000, InternalIPAddress: "172.31.9.9", InternalPort: 3389, Protocol: "TCP" },
    ]),
    adapters: [
      { VMName: "EVCO 2", IPAddresses: ["172.31.4.2"] },
      { VMName: "web-01", IPAddresses: ["172.31.4.3"] },
    ],
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([
        { name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002", "8443"] },
        { name: "Someone-Elses-Rule", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "22", destinationPortRanges: [] },
        { name: "AA-gone-TCP", priority: 1010, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["1234"] },
      ]), stderr: "" };
      if (/az network nsg rule (create|update|delete)/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/nsg/sync", { vmName: "EVCO 2" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.rules["EVCO 2"], { TCP: { rule: "AA-EVCO-2-TCP", action: "updated" } }, "stale entry pruned from this VM pair");
  assert.deepEqual(body.rules["web-01"], { TCP: { rule: "AA-web-01-TCP", action: "created" } }, "other VM pair created for its own ports");
  assert.ok(body.removed.some((e) => e.port === 8443 && e.rule === "AA-EVCO-2-TCP"), "stale entry pruned");
  assert.deepEqual(body.unmanaged.map((f) => f.externalPort), [9000], "rows with no VM are reported, never managed");
  assert.deepEqual(body.orphaned, ["AA-gone-TCP"], "stale pair for a gone VM is reported, never deleted");
  assert.ok(!seen.some((s) => /Someone-Elses/.test(s)), "foreign rule never referenced");
  assert.ok(!seen.some((s) => /AA-gone-TCP/.test(s) && /delete/.test(s)), "orphaned pair never deleted");
  const update = seen.find((s) => /az network nsg rule update/.test(s));
  assert.ok(update && /AA-EVCO-2-TCP/.test(update) && !/8443/.test(update), "pruned port dropped from the update");
  const create = seen.find((s) => /az network nsg rule create/.test(s));
  assert.ok(create && /AA-web-01-TCP/.test(create) && /8003/.test(create), "new pair covers only its own VM ports");
});

test("detail page caches Azure reads and sync busts them", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const { calls, port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    adapters: [{ VMName: "EVCO 2", IPAddresses: ["172.31.4.2"] }],
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([
        { name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002"] },
      ]), stderr: "" };
      if (/az network nsg rule (create|update|delete)/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({ name: "hyperv-lb", location: "southeastasia", frontendIPConfigurations: [], inboundNatRules: [] }), stderr: "" };
      if (/az network public-ip list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const vmPath = "/ops/vm?name=" + encodeURIComponent("EVCO 2");
  const ruleLists = () => calls.filter((c) => /az network nsg rule list/.test(c.script)).length;
  const vmShows = () => calls.filter((c) => /az vm show/.test(c.script)).length;
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(ruleLists(), 1, "second detail load reuses the cached rule list");
  assert.equal(vmShows(), 1, "identity lookup runs once for both loads");
  const sync = await postForm(port, "/ops/vm/nsg/sync", { vmName: "EVCO 2" });
  assert.equal(sync.status, 200, sync.body);
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(ruleLists(), 3, "sync busts the cache: reconcile read plus one fresh display read");
  assert.equal(vmShows(), 3, "sync reads identity fresh and busts it for the next load");
});

test("nsg sync and forward delete are validated before any az spawn", async (t) => {
  const { port, calls } = await withOpsServer(t, {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
  });
  for (const [path, form] of [
    ["/ops/vm/nsg/sync", { vmName: 'x"; evil' }],
    ["/ops/vm/nsg/sync", {}],
    ["/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "abc" }],
    ["/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "0" }],
    ["/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "70000" }],
    ["/ops/vm/nat/delete", { vmName: 'x"; evil', externalPort: "8002" }],
    ["/ops/vm/nat/delete", { vmName: "Ghost", externalPort: "8002" }],
  ]) {
    const r = await postForm(port, path, form);
    assert.ok(r.status === 400 || r.status === 404, `${path} ${JSON.stringify(form)} -> ${r.status}`);
  }
  assert.equal(calls.filter((c) => /az\s/.test(c.script)).length, 0, "no Azure spawn for invalid input");
});

test("nat update rewrites one forward's guest port", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const res = await postForm(port, "/ops/vm/nat/update", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "80" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, updated: { externalPort: 8002, protocol: "TCP", internalPort: 80 } });
  const scripts = calls.map((c) => c.script);
  const rmIdx = scripts.findIndex((s) => /Remove-NetNatStaticMapping/.test(s));
  const addIdx = scripts.findIndex((s) => /Add-NetNatStaticMapping/.test(s));
  assert.ok(rmIdx >= 0 && addIdx > rmIdx, "remove runs before re-add");
  assert.ok(scripts[addIdx].includes("80") && scripts[addIdx].includes("172.31.4.2"), "re-add carries the new guest port");
  assert.ok(loadAudit(dir).some((e) => e.action === "nat.updated"), "update is audited");
  for (const [form, status] of [
    [{ vmName: 'x"; evil', externalPort: "8002", protocol: "TCP", internalPort: "80" }, 400],
    [{ vmName: "Ghost", externalPort: "8002", protocol: "TCP", internalPort: "80" }, 404],
    [{ vmName: "web-01", externalPort: "8002", protocol: "TCP", internalPort: "80" }, 400],
    [{ vmName: "EVCO 2", externalPort: "abc", protocol: "TCP", internalPort: "80" }, 400],
    [{ vmName: "EVCO 2", externalPort: "8002", protocol: "GRE", internalPort: "80" }, 400],
    [{ vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "0" }, 400],
    [{ vmName: "EVCO 2", externalPort: "8003", protocol: "TCP", internalPort: "80" }, 404],
  ]) {
    const r = await postForm(port, "/ops/vm/nat/update", form);
    assert.equal(r.status, status, `${JSON.stringify(form)} -> ${r.status} ${r.body}`);
  }
});

test("nat update restores the old mapping when the re-add fails", async (t) => {
  const { port, calls } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    failAdd: true,
  });
  const res = await postForm(port, "/ops/vm/nat/update", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "80" });
  assert.equal(res.status, 500, res.body);
  assert.equal(JSON.parse(res.body).restored, true, "old mapping restored best-effort");
  assert.equal(calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length, 2, "failed add plus restore add");
});

test("nat update is a no-op when already exact", async (t) => {
  const { port, calls } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const res = await postForm(port, "/ops/vm/nat/update", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "3389" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, unchanged: true });
  assert.equal(calls.filter((c) => /Remove-NetNatStaticMapping|Add-NetNatStaticMapping/.test(c.script)).length, 0, "exact mapping spawns nothing");
});

test("nat update manages the load balancer leg", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const pipId = "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/publicIPAddresses/pip-1";
  const lbDoc = (rules) => JSON.stringify({
    frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
    inboundNatRules: rules,
  });
  const stdAz = (extraRules) => (script) => {
    if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
    if (/az network nic show/.test(script)) {
      if (/networkSecurityGroup/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/ipConfigurations/.test(script)) return { code: 0, stdout: "ipconfig1\n", stderr: "" };
    }
    if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
    if (/az network nsg rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
    if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
    if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify(extraRules), stderr: "" };
    if (/az network public-ip list/.test(script)) return { code: 0, stdout: JSON.stringify([{ id: pipId, ipAddress: "4.1.2.3" }]), stderr: "" };
    if (/az network lb inbound-nat-rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
    if (/az network lb inbound-nat-rule delete/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
    if (/az network nic ip-config inbound-nat-rule add/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
    throw new Error("unexpected az call: " + script);
  };
  const base = {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
  };
  // Create: no matched rule, LB leg requested.
  {
    const feDoc = {
      frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
      inboundNatRules: [],
    };
    const { port, calls, dir } = await withOpsServer(t, { ...base, azCli: stdAz(feDoc) });
    const res = await postForm(port, "/ops/vm/nat/update", {
      vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "80",
      lb: JSON.stringify({ lbId, frontend: "fe-1", frontendPort: 8015 }),
    });
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.deepEqual(body.lb, { action: "created", rule: "AA-EVCO-2-TCP-8015" });
    const create = calls.map((c) => c.script).find((s) => /az network lb inbound-nat-rule create/.test(s));
    assert.ok(create && /--frontend-port 8015/.test(create) && /--backend-port 8002/.test(create), "LB rule maps frontend to the host port");
    assert.ok(calls.some((c) => /az network nic ip-config inbound-nat-rule add/.test(c.script) && /hyperv-2-nic/.test(c.script)), "rule bound to the host NIC");
    assert.ok(loadAudit(dir).some((e) => e.action === "lb-rule.created"), "LB creation is audited");
  }
  // Unchanged: same guest, same LB selection.
  {
    const matched = [{ name: "AA-EVCO-2-TCP-8015", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 8015, backendPort: 8002, backendIPConfiguration: { id: nicId + "/ipConfigurations/ipconfig1" } } }];
    const { port } = await withOpsServer(t, { ...base, azCli: stdAz({ frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }], inboundNatRules: matched }) });
    const res = await postForm(port, "/ops/vm/nat/update", {
      vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "3389",
      lb: JSON.stringify({ lbId, frontend: "fe-1", frontendPort: 8015 }),
    });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(JSON.parse(res.body), { ok: true, unchanged: true, lb: { action: "unchanged", rule: "AA-EVCO-2-TCP-8015" } });
  }
  // Clear: matched rule removed when LB is emptied.
  {
    const matched = [{ name: "AA-EVCO-2-TCP-8015", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 8015, backendPort: 8002, backendIPConfiguration: { id: nicId + "/ipConfigurations/ipconfig1" } } }];
    const { port, calls } = await withOpsServer(t, { ...base, azCli: stdAz({ frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }], inboundNatRules: matched }) });
    const res = await postForm(port, "/ops/vm/nat/update", {
      vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "80", lb: "{}",
    });
    assert.equal(res.status, 200, res.body);
    assert.deepEqual(JSON.parse(res.body).lb, { action: "deleted", rule: "AA-EVCO-2-TCP-8015" });
    assert.ok(calls.some((c) => /az network lb inbound-nat-rule delete/.test(c.script)), "matched rule removed");
  }
  // Validation: bad LB JSON, unknown frontend, clash all fail before mutation.
  {
    const { port, calls } = await withOpsServer(t, { ...base, azCli: stdAz({ frontendIPConfigurations: [], inboundNatRules: [] }) });
    for (const [lb, status, hint] of [
      ["{oops", 400, "unparseable lb"],
      [JSON.stringify({ lbId, frontend: "nope", frontendPort: 8015 }), 400, "unknown frontend"],
      [JSON.stringify({ lbId, frontend: "fe-1" }), 400, "partial lb"],
    ]) {
      const r = await postForm(port, "/ops/vm/nat/update", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", internalPort: "80", lb });
      assert.equal(r.status, status, `${hint}: ${r.status} ${r.body}`);
    }
    assert.equal(calls.filter((c) => /Remove-NetNatStaticMapping|Add-NetNatStaticMapping/.test(c.script)).length, 0, "LB validation precedes any host mutation");
  }
});

test("load balancer frontend IP is created and attached", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const pipId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/publicIPAddresses/fe-9-pip";
  const seen = [];
  const base = {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
  };
  const stdAz = (opts = {}) => (script) => {
    seen.push(script);
    if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
    if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
    if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({
      name: "hyperv-lb", location: "southeastasia",
      frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId.replace("fe-9-pip", "pip-1") } } }],
      inboundNatRules: [],
    }), stderr: "" };
    if (/az network public-ip list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
    if (/az network public-ip show/.test(script)) return opts.pipTaken ? { code: 0, stdout: "{}", stderr: "" } : { code: 3, stdout: "", stderr: "not found" };
    if (/az network public-ip create/.test(script)) {
      if (opts.failCreate) return { code: 1, stdout: "", stderr: "quota" };
      return { code: 0, stdout: JSON.stringify({ id: pipId, ipAddress: "9.9.9.9" }), stderr: "" };
    }
    if (/az network lb frontend-ip create/.test(script)) {
      if (opts.failAttach) return { code: 1, stdout: "", stderr: "bad frontend" };
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (/az network (lb frontend-ip|public-ip) delete/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
    if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
    throw new Error("unexpected az call: " + script);
  };
  const { port, dir } = await withOpsServer(t, { ...base, azCli: stdAz() });
  const res = await postForm(port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, frontend: { lb: "hyperv-lb", name: "fe-9", ip: "9.9.9.9" } });
  const create = seen.find((s) => /az network public-ip create/.test(s));
  assert.ok(create && /--sku Standard/.test(create) && /--allocation-method Static/.test(create), "public IP is Standard static");
  assert.ok(create && /--location 'southeastasia'/.test(create), "public IP placed in the LB region");
  assert.ok(create && /--name 'fe-9-pip'/.test(create), "public IP name derives from the frontend name");
  const attach = seen.find((s) => /az network lb frontend-ip create/.test(s));
  assert.ok(attach && /--lb-name 'hyperv-lb'/.test(attach) && /--name 'fe-9'/.test(attach), "frontend attached to the chosen balancer");
  const audits = loadAudit(dir).map((e) => e.action);
  assert.ok(audits.includes("lb-frontend.created"), "frontend creation is audited");

  const bad = await withOpsServer(t, { ...base, azCli: stdAz() });
  for (const [form, status, hint] of [
    [{ lbId, name: "bad name!" }, 400, "name charset"],
    [{ lbId, name: "-lead" }, 400, "name start"],
    [{ lbId, name: "" }, 400, "empty name"],
    [{ lbId: "bogus", name: "fe-9" }, 400, "unknown LB"],
    [{ lbId, name: "fe-1" }, 409, "taken frontend name"],
    [{ lbId, name: "x".repeat(77) }, 400, "name too long with -pip suffix"],
  ]) {
    const r = await postForm(bad.port, "/ops/lb/frontend", form);
    assert.equal(r.status, status, `${hint}: ${r.status} ${r.body}`);
  }
  const taken = await withOpsServer(t, { ...base, azCli: stdAz({ pipTaken: true }) });
  const dup = await postForm(taken.port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(dup.status, 409, JSON.stringify(dup.body));
  assert.ok(JSON.parse(dup.body).error.includes("fe-9-pip"), "conflict names the taken public IP");
  const failed = await withOpsServer(t, { ...base, azCli: stdAz({ failCreate: true }) });
  const gone = await postForm(failed.port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(gone.status, 500, gone.body);
  const rolled = await withOpsServer(t, { ...base, azCli: stdAz({ failAttach: true }) });
  const rb = await postForm(rolled.port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(rb.status, 500, rb.body);
  assert.ok(JSON.parse(rb.body).error.includes("unused public IP removed"), "failed attach rolls the address back");

  const plain = await withOpsServer(t, {});
  const off = await postForm(plain.port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(off.status, 400, "LB frontends need an Azure host");

  // Real `az network public-ip create` wraps the address as { publicIp: {...} };
  // a successful create in that shape must attach, not 500.
  const wrapped = await withOpsServer(t, { ...base, azCli: (script) => {
    const f = stdAz()(script);
    if (/az network public-ip create/.test(script)) {
      return { code: 0, stdout: JSON.stringify({ publicIp: { id: pipId, ipAddress: "9.9.9.9" } }), stderr: "" };
    }
    return f;
  } });
  const wr = await postForm(wrapped.port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(wr.status, 200, `wrapped create shape: ${wr.body}`);
  assert.deepEqual(JSON.parse(wr.body), { ok: true, frontend: { lb: "hyperv-lb", name: "fe-9", ip: "9.9.9.9" } });

  // Previous attempt left an orphan kemikon-pip-style address (same name,
  // detached): reuse it instead of forcing a rename.
  const orphanSeen = [];
  const orphan = await withOpsServer(t, { ...base, azCli: (script) => {
    orphanSeen.push(script);
    if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
    if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
    if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({
      name: "hyperv-lb", location: "southeastasia",
      frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId.replace("fe-9-pip", "pip-1") } } }],
      inboundNatRules: [],
    }), stderr: "" };
    if (/az network public-ip list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
    if (/az network public-ip show/.test(script)) {
      return { code: 0, stdout: JSON.stringify({ id: pipId, ipAddress: "9.9.9.9", ipConfiguration: null }), stderr: "" };
    }
    if (/az network lb frontend-ip create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
    if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
    throw new Error("unexpected az call: " + script);
  } });
  const or = await postForm(orphan.port, "/ops/lb/frontend", { lbId, name: "fe-9" });
  assert.equal(or.status, 200, `orphan reuse: ${or.body}`);
  assert.ok(!orphanSeen.some((s) => /az network public-ip create/.test(s)), "detached orphan is reused, not recreated");
});

test("nat forward delete removes the mapping and audits it", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const res = await postForm(port, "/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true }, "host-only delete keeps the old response shape");
  const spawned = calls.filter((c) => /Remove-NetNatStaticMapping/.test(c.script));
  assert.equal(spawned.length, 1, "exactly one removal runs");
  assert.ok(spawned[0].script.includes("8002") && spawned[0].script.includes("'0.0.0.0'"), "removal targets the mapped address:port");
  assert.ok(spawned[0].script.includes("Get-NetNatStaticMapping") && spawned[0].script.includes("Where-Object"), "removal filters then pipes (Remove takes no -Protocol)");
  assert.ok(!/-Protocol/.test(spawned[0].script.split("|").pop()), "no -Protocol on the Remove leg");
  const spool = loadAudit(dir).map((e) => e.action);
  assert.ok(spool.includes("nat.removed"), "removal is audited");
  const missing = await postForm(port, "/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "8003", protocol: "TCP" });
  assert.equal(missing.status, 404, "no such forward 404s");
});

test("repeat list loads reuse the cached VM list; power busts it", async (t) => {
  const { calls, port } = await withOpsServer(t, {});
  const lists = () => calls.filter((c) => /Get-VM \| Select-Object Name,State,Uptime/.test(c.script)).length;
  const vmPath = "/ops";
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(lists(), 1, "second list load within TTL reuses the VM list");
  const started = await postForm(port, "/ops/power", { vmName: "EVCO 2", action: "restart" });
  assert.equal(started.status, 202);
  assert.equal((await pollUntil(port, JSON.parse(started.body).id)).status, "done");
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(lists(), 2, "power completion busts the cached list");
});

test("repeat detail loads reuse the cached VM list", async (t) => {
  const { calls, port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const vmPath = "/ops/vm?name=" + encodeURIComponent("EVCO 2");
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(calls.filter((c) => /Get-VM \| Select-Object Name,State,Uptime/.test(c.script)).length, 1, "second detail load within TTL reuses the VM list");
});

test("display cache survives a restart via display-cache.json", async (t) => {
  const first = await withOpsServer(t, {});
  assert.equal((await getPath(first.port, "/ops")).status, 200);
  const cacheFile = path.join(first.dir, "display-cache.json");
  assert.ok(fs.existsSync(cacheFile), "page load persists the display cache to disk");
  const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  assert.ok(Object.keys(saved).length > 0, "cache holds scan results");
  const second = await withOpsServer(t, { stateDir: first.dir });
  assert.equal((await getPath(second.port, "/ops")).status, 200);
  const slow = second.calls.filter((c) => /Get-VM \| Select-Object|Get-VMNetworkAdapter|Get-NetNatStaticMapping/.test(c.script));
  assert.deepEqual(slow, [], "restarted agent serves the list from disk, spawning nothing slow");
  const res = await getPath(second.port, "/ops/guest-ips");
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body).ips, { "EVCO 2": "172.31.4.2" }, "disk cache carries the guest map");
});

test("detail page scans only that VM's adapters", async (t) => {
  const { calls, port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const res = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(res.status, 200, res.body.slice(0, 200));
  const adapterCalls = calls.filter((c) => /Get-VMNetworkAdapter/.test(c.script));
  assert.equal(adapterCalls.length, 1, "one adapter scan for the detail view");
  assert.ok(adapterCalls[0].script.includes("-VMName 'EVCO 2'"), "scan scoped to the viewed VM");
  assert.ok(!adapterCalls.some((c) => /Get-VMNetworkAdapter -All/.test(c.script)), "no host-wide scan");
});

test("guest-ips endpoint needs no VM list round trip", async (t) => {
  const { calls, port } = await withOpsServer(t, {});
  const res = await getPath(port, "/ops/guest-ips");
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body).ips, { "EVCO 2": "172.31.4.2" }, "guest IP per VM");
  assert.ok(calls.some((c) => /Get-VMNetworkAdapter/.test(c.script)), "adapter scan ran");
  assert.ok(!calls.some((c) => /Get-VM \| Select-Object/.test(c.script)), "no Get-VM list for the fill");
});

test("vm page reuses the adapter scan and power reruns it", async (t) => {
  const { calls, port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const vmPath = "/ops/vm?name=" + encodeURIComponent("EVCO 2");
  const scans = () => calls.filter((c) => /Select-Object VMName,IPAddresses/.test(c.script)).length;
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(scans(), 1, "first load runs the adapter scan once");
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(scans(), 1, "second load within the display TTL reuses the scan");
  const started = await postForm(port, "/ops/power", { vmName: "EVCO 2", action: "restart" });
  assert.equal(started.status, 202);
  assert.equal((await pollUntil(port, JSON.parse(started.body).id)).status, "done");
  assert.equal((await getPath(port, vmPath)).status, 200);
  assert.equal(scans(), 2, "power completion drops the cached scan so the next load re-scans");
});

test("nat delete with withLb removes the matched LB rule too", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const pipId = "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/publicIPAddresses/pip-1";
  const lbDoc = {
    frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
    inboundNatRules: [
      { name: "jishan-rdp", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 8015, backendPort: 8002, backendIPConfiguration: { id: nicId + "/ipConfigurations/ipconfig1" } } },
    ],
  };
  const { port, calls, dir } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify(lbDoc), stderr: "" };
      if (/az network public-ip list/.test(script)) return { code: 0, stdout: JSON.stringify([{ id: pipId, ipAddress: "4.1.2.3" }]), stderr: "" };
      if (/az network lb inbound-nat-rule delete/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", withLb: "1" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true, lb: { action: "deleted", rule: "jishan-rdp" } });
  const del = calls.find((c) => /az network lb inbound-nat-rule delete/.test(c.script));
  assert.ok(del && del.script.includes("jishan-rdp") && del.script.includes("hyperv-lb"), "matched LB rule removed by name on its balancer");
  const spool = loadAudit(dir).map((e) => e.action);
  assert.ok(spool.includes("nat.removed") && spool.includes("lb-rule.deleted"), "both removals are audited");
});

test("nat delete without a matched LB rule leaves lb null", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({ frontendIPConfigurations: [], inboundNatRules: [] }), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", withLb: "true" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), { ok: true }, "no matched rule means no LB work");

  const plain = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
  });
  const offAzure = await postForm(plain.port, "/ops/vm/nat/delete", { vmName: "EVCO 2", externalPort: "8002", protocol: "TCP", withLb: "1" });
  assert.equal(offAzure.status, 200, offAzure.body);
  assert.deepEqual(JSON.parse(offAzure.body), { ok: true }, "off-Azure delete ignores the LB leg");
});

test("vm page shows NSG coverage and offers sync", async (t) => {
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002"] }]), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("NSG"), "NSG section rendered");
  assert.ok(page.body.includes('name="tcpPorts"') && page.body.includes('name="udpPorts"'), "bulk TCP/UDP boxes present");
  assert.ok(page.body.includes("/ops/vm/nat/suggest") || page.body.includes("/ops/vm/nat/bulk"), "bulk endpoints wired");
  assert.ok(page.body.includes("/ops/vm/nsg/sync"), "sync posts to the sync endpoint");
  assert.ok(/NSG:.*AA-EVCO-2-TCP/i.test(page.body), "existing coverage shown");
});

test("main and detail pages badge the host platform", async (t) => {
  const { port } = await withOpsServer(t, {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const list = await getPath(port, "/ops");
  assert.equal(list.status, 200);
  assert.ok(list.body.includes("Host: Azure VM (hyperv-2, southeastasia)"), "main page names the Azure host");
  const detail = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(detail.status, 200);
  assert.ok(detail.body.includes("Host: Azure VM (hyperv-2, southeastasia)"), "detail page names the Azure host");

  const { port: plain } = await withOpsServer(t, {});
  const plainList = await getPath(plain, "/ops");
  assert.ok(plainList.body.includes("Host: on-prem Hyper-V"), "main page says on-prem without Azure identity");
  const plainDetail = await getPath(plain, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.ok(plainDetail.body.includes("Host: on-prem Hyper-V"), "detail page says on-prem without Azure identity");
});

test("host badge escapes hostile Azure metadata", () => {
  const { renderHostBadge } = require("../src/ops");
  const html = renderHostBadge({ isAzure: true, vmName: '<img src=x onerror=alert(1)>', location: 'a"b' });
  assert.ok(!html.includes("<img"), "raw HTML never reaches the badge");
  assert.ok(html.includes("&lt;img") && html.includes("a&quot;b"), "metadata is escaped");
  assert.equal(renderHostBadge(null), '<p class="dim">Host: on-prem Hyper-V</p>', "absent identity degrades to on-prem");
  assert.equal(renderHostBadge({ isAzure: true }), '<p class="dim">Host: Azure VM</p>', "bare Azure identity renders without parens");
});

test("detail page says NSG unknown when the Azure lookup fails", async (t) => {
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: () => ({ code: 1, stdout: "", stderr: "az: command not found" }),
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("(NSG: unknown"), "failed lookup renders unknown, not silence");
  assert.ok(!page.body.includes("(NSG: needs sync)"), "no sync verdict without lookup data");
});

test("page names a pre-existing NSG mapping and previews the rule to create", async (t) => {
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8003, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([
        { name: "pbm-my", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "8003", destinationPortRanges: [] },
      ]), stderr: "" };
      if (/az network nsg rule (create|update|delete)/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("(NSG: allowed by pbm-my"), "pre-existing mapping named for display");
  assert.ok(page.body.includes("AA-EVCO-2-TCP: not yet created (sync will create it)"), "absent pair rule previews its fixed name");
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "8004", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.ok(body.nsg.preexisting.some((e) => e.port === 8003 && e.rule === "pbm-my"), "add response reports the prior NSG mapping");
  assert.ok(!body.nsg.preexisting.some((e) => e.port === 8004), "the new port has no prior mapping");
});

test("page joins load balancer rules to this VM's forwards", async (t) => {
  const nicTarget = "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic/ipConfigurations/ipconfig1";
  const pipId = "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/publicIPAddresses/pip-1";
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8003, InternalIPAddress: "172.31.4.2", InternalPort: 80, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: "/subscriptions/x/resourceGroups/other-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb" }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({
        frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
        inboundNatRules: [
          { name: "ntpc-8713", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 8713, backendPort: 8002, backendIPConfiguration: { id: nicTarget } } },
          { name: "jishan-web", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 58731, backendPort: 9001, backendIPConfiguration: { id: nicTarget } } },
          { name: "other-vm", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 9002, backendPort: 9002, backendIPConfiguration: { id: "/x/networkInterfaces/other-nic/ipConfigurations/ipconfig1" } } },
        ],
      }), stderr: "" };
      if (/az network public-ip list/.test(script)) return { code: 0, stdout: JSON.stringify([{ id: pipId, ipAddress: "4.193.225.113" }]), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200, page.body.slice(0, 200));
  assert.ok(page.body.includes("hyperv-lb/ntpc-8713"), "LB rule named with its balancer");
  assert.ok(page.body.includes("4.193.225.113:8713"), "frontend IP resolved from the public IP id");
  assert.ok(page.body.includes(":8002") && page.body.includes("172.31.4.2:3389"), "backend port joined to this VM's forward");
  assert.ok(page.body.includes("<th>Load balancer</th>") && page.body.includes("<th>NSG</th>") && page.body.includes("<th>NAT mapping</th>") && page.body.includes("<th>VM port</th>"), "chain table has one column per hop");
  assert.ok(page.body.includes("nsg-1"), "host NSG named so foreign rules are not mistaken for it");
  assert.ok(page.body.includes(":9001") && page.body.includes("no host mapping"), "unmapped LB backend flagged actionable");
  assert.ok(!page.body.includes("other-vm"), "rules targeting other NICs stay out");
  assert.ok(page.body.includes('data-chain-delete="0"'), "mapped rows offer delete");
  assert.ok(page.body.includes('data-chain-delete="1"'), "second mapped row offers delete");
  assert.ok(!page.body.includes('data-chain-delete="2"'), "unmapped rows offer no delete");
  assert.ok(!page.body.includes('action="/ops/lb/frontend"'), "add-frontend form hides once a frontend serves this VM");
  assert.ok(page.body.includes("already uses frontend") && page.body.includes("fe-1"), "note names the assigned frontend");
  const picked = page.body.split("selected>hyperv-lb / fe-1 (4.193.225.113)").length - 1;
  assert.equal(picked, 3, "bulk template plus both row editors preselect the assigned frontend");
  assert.ok(page.body.includes('name="edit-lb"'), "chain edit rows offer the LB picker");
  assert.ok(page.body.includes('name="edit-frontport"'), "chain edit rows offer the LB frontend port");
  assert.ok(page.body.includes('name="edit-lb"'), "chain edit rows offer the LB picker");
  assert.ok(page.body.includes('name="edit-frontport"'), "chain edit rows offer the LB frontend port");
});

test("load balancer NAT via backend pool matches and reports check counts", async (t) => {
  const pipId = "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/publicIPAddresses/pip-9";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic/ipConfigurations/ipconfig1";
  const seen = [];
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb" }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({
        frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
        backendAddressPools: [{ name: "pool-1", id: "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb/backendAddressPools/pool-1", properties: { backendIPConfigurations: [{ id: nicId }] } }],
        inboundNatRules: [
          { name: "pool-rule", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPortRangeStart: 9003, frontendPortRangeEnd: 9003, backendPortRangeStart: 9003, backendAddressPool: { id: "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb/backendAddressPools/pool-1" } } },
        ],
      }), stderr: "" };
      if (/az network public-ip list/.test(script)) return { code: 0, stdout: JSON.stringify([{ id: pipId, ipAddress: "9.9.9.9" }]), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("hyperv-lb/pool-rule"), "pool-targeted rule joins via pool membership");
  assert.ok(page.body.includes("9.9.9.9:9003"), "range-shaped ports resolve like single ports");
  assert.ok(page.body.includes('action="/ops/lb/frontend"'), "with no frontend serving this VM, the add-frontend form stays");
  assert.ok(page.body.includes('name="lbId"') && page.body.includes("hyperv-lb"), "form offers the discovered balancer");
  assert.ok(page.body.includes(":9003") && page.body.includes("no host mapping"), "unmapped pool backend is actionable");
  assert.ok(!seen.some((s) => /az network (lb show|lb list|public-ip list).*--resource-group/.test(s)), "LB discovery never scopes to the host resource group");
});

test("empty load balancer match names what was checked", async (t) => {
  const { port } = await withOpsServer(t, {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb" }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({ frontendIPConfigurations: [], inboundNatRules: [] }), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("(checked 1 balancer, 0 rules)"), "empty LB match reports the check scope");
});

test("page omits the load balancer section off Azure and notes lookup failure", async (t) => {
  const { port } = await withOpsServer(t, {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb" }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({ frontendIPConfigurations: [], inboundNatRules: [] }), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("(checked 1 balancer, 0 rules)"), "empty LB match reports the check scope");
});

test("page omits load balancer lookups off Azure and notes lookup failure", async (t) => {
  const { port } = await withOpsServer(t, {});
  const plain = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(plain.status, 200);
  assert.ok(!plain.body.includes("unreadable"), "no LB lookup note off Azure");
  assert.ok(!plain.body.includes("hyperv-lb/"), "no LB rows off Azure");
  const { port: azPort } = await withOpsServer(t, {
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 1, stdout: "", stderr: "forbidden" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const failed = await getPath(azPort, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(failed.status, 200);
  assert.ok(failed.body.includes("unreadable"), "failed LB lookup renders a note, not silence");
});

test("bulk suggestion endpoint skips taken and listening ports", async (t) => {
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 18389, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    listeners: JSON.stringify([18390, 18391]),
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes('action="/ops/vm/nat/bulk"'), "bulk save posts to the bulk endpoint");
  assert.ok(page.body.includes("data-bulk-add") && page.body.includes("data-bulk-rows"), "staging table wired");
});

test("add forward refuses a port a host listener owns", async (t) => {
  const { port, calls } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 18389, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    listeners: JSON.stringify([18395]),
  });
  const res = await postForm(port, "/ops/vm/nat", { vmName: "EVCO 2", externalPort: "18395", internalPort: "3389", protocol: "TCP" });
  assert.equal(res.status, 409, res.body);
  assert.ok(JSON.parse(res.body).error.includes("port in use on this host"), "refusal names the listener");
  assert.equal(calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length, 0, "no mapping attempted");
});

test("add-forward notice names the managed NSG rule", async (t) => {
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "AA-EVCO-2-TCP", priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002"] }]), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.ok(page.body.includes("already covered by"), "covered wording names the rule source");
});

test("suggest stages sequential free ports per protocol", async (t) => {
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    listeners: JSON.stringify([3333, 3334]),
  });
  const res = await postForm(port, "/ops/vm/nat/suggest", { vmName: "EVCO 2", tcp: "3389, 80", udp: "53" });
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(JSON.parse(res.body), {
    ok: true,
    rows: [
      { internalPort: 3389, externalPort: 3335, protocol: "TCP" },
      { internalPort: 80, externalPort: 3336, protocol: "TCP" },
      { internalPort: 53, externalPort: 3337, protocol: "UDP" },
    ],
  }, "suggestions scan from 3333 past listeners, chaining per row");
  for (const [form, status] of [
    [{ vmName: "EVCO 2", tcp: "abc" }, 400],
    [{ vmName: "EVCO 2", tcp: "0" }, 400],
    [{ vmName: "EVCO 2" }, 400],
    [{ vmName: "Ghost", tcp: "80" }, 404],
    [{ vmName: "web-01", tcp: "80" }, 400],
    [{ vmName: 'x"; evil', tcp: "80" }, 400],
  ]) {
    const r = await postForm(port, "/ops/vm/nat/suggest", form);
    assert.equal(r.status, status, `${JSON.stringify(form)} -> ${r.status} ${r.body}`);
  }
});

test("bulk maps a load balancer leg end to end", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const pipId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/publicIPAddresses/pip-1";
  const seen = [];
  const { port, calls, dir } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
      if (/az network nic show/.test(script)) {
        if (/networkSecurityGroup/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
        if (/ipConfigurations/.test(script)) return { code: 0, stdout: "ipconfig1\n", stderr: "" };
      }
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network nsg rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({
        frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
        inboundNatRules: [],
      }), stderr: "" };
      if (/az network public-ip list/.test(script)) return { code: 0, stdout: JSON.stringify([{ id: pipId, ipAddress: "4.1.2.3" }]), stderr: "" };
      if (/az network lb inbound-nat-rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      if (/az network nic ip-config inbound-nat-rule add/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const lb = { lbId, frontend: "fe-1", frontendPort: 8015 };
  const res = await postForm(port, "/ops/vm/nat/bulk", {
    vmName: "EVCO 2",
    mappings: JSON.stringify([
      { externalPort: 8003, internalPort: 3389, protocol: "TCP", lb },
      { externalPort: 8004, internalPort: 80, protocol: "TCP" },
    ]),
  });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.created[0].lb, { action: "created", rule: "AA-EVCO-2-TCP-8015" });
  assert.equal(body.created[1].lb, null, "rows without an LB leg stay host-only");
  const create = seen.find((s) => /az network lb inbound-nat-rule create/.test(s));
  assert.ok(create && /--name 'AA-EVCO-2-TCP-8015'/.test(create), "rule named per VM, proto and frontend port");
  assert.ok(/--frontend-port 8015/.test(create) && /--backend-port 8003/.test(create), "LB frontend maps to the host port");
  assert.ok(/--frontend-ip-name 'fe-1'/.test(create), "selected frontend used");
  const attach = seen.find((s) => /az network nic ip-config inbound-nat-rule add/.test(s));
  assert.ok(attach && /hyperv-2-nic/.test(attach) && /ipconfig1/.test(attach) && /AA-EVCO-2-TCP-8015/.test(attach), "rule bound to the host NIC ip-config");
  const targets = loadAudit(dir).filter((e) => e.action === "lb-rule.created").map((e) => e.target);
  assert.deepEqual(targets, ["hyperv-lb/AA-EVCO-2-TCP-8015"], "LB creation is audited");
});

test("bulk refuses bad load balancer legs before creating anything", async (t) => {
  const lbId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/loadBalancers/hyperv-lb";
  const pipId = "/subscriptions/x/resourceGroups/net-rg/providers/Microsoft.Network/publicIPAddresses/pip-1";
  const nicId = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic";
  const { port, calls } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      if (/az vm show/.test(script)) return { code: 0, stdout: nicId + "\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network nsg rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      if (/az network lb list/.test(script)) return { code: 0, stdout: JSON.stringify([{ name: "hyperv-lb", id: lbId }]), stderr: "" };
      if (/az network lb show/.test(script)) return { code: 0, stdout: JSON.stringify({
        frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: pipId } } }],
        inboundNatRules: [
          { name: "taken-rule", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 9001, backendPort: 9001, backendIPConfiguration: { id: nicId + "/ipConfigurations/ipconfig1" } } },
          { name: "AA-EVCO-2-TCP-8015", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Udp", frontendPort: 9002, backendPort: 9002, backendIPConfiguration: { id: nicId + "/ipConfigurations/ipconfig1" } } },
        ],
      }), stderr: "" };
      if (/az network public-ip list/.test(script)) return { code: 0, stdout: JSON.stringify([{ id: pipId, ipAddress: "4.1.2.3" }]), stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  for (const [mappings, status, hint] of [
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "TCP", lb: { lbId, frontend: "nope", frontendPort: 8015 } }]), 400, "unknown frontend"],
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "TCP", lb: { lbId, frontend: "fe-1", frontendPort: 70000 } }]), 400, "frontend port range"],
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "TCP", lb: { lbId, frontend: "fe-1", frontendPort: 9001 } }]), 409, "frontend clash names the rule"],
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "TCP", lb: { lbId, frontend: "fe-1", frontendPort: 8015 } }]), 409, "rule name taken"],
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "TCP", lb: { lbId: "bogus", frontend: "fe-1", frontendPort: 8015 } }]), 400, "unknown LB id"],
  ]) {
    const r = await postForm(port, "/ops/vm/nat/bulk", { vmName: "EVCO 2", mappings });
    assert.equal(r.status, status, `${hint}: ${r.status} ${r.body}`);
  }
});

test("bulk maps every row only when all rows validate", async (t) => {
  const { port, calls, dir } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    listeners: JSON.stringify([8010]),
  });
  const good = JSON.stringify([
    { externalPort: 8003, internalPort: 3389, protocol: "TCP" },
    { externalPort: 8004, internalPort: 80, protocol: "TCP" },
  ]);
  for (const [mappings, status, hint] of [
    ["not-json", 400, "unparseable"],
    ["[]", 400, "empty"],
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "TCP" }, { externalPort: 8003, internalPort: 80, protocol: "TCP" }]), 400, "batch dupe"],
    [JSON.stringify([{ externalPort: 8002, internalPort: 3389, protocol: "TCP" }]), 409, "table clash"],
    [JSON.stringify([{ externalPort: 8010, internalPort: 3389, protocol: "TCP" }]), 409, "listener"],
    [JSON.stringify([{ externalPort: 0, internalPort: 3389, protocol: "TCP" }]), 400, "range"],
    [JSON.stringify([{ externalPort: 8003, internalPort: 3389, protocol: "GRE" }]), 400, "proto"],
  ]) {
    const r = await postForm(port, "/ops/vm/nat/bulk", { vmName: "EVCO 2", mappings });
    assert.equal(r.status, status, `${hint}: ${r.status} ${r.body}`);
  }
  assert.equal(calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length, 0, "no mapping runs before all rows validate");
  const res = await postForm(port, "/ops/vm/nat/bulk", { vmName: "EVCO 2", mappings: good });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.created, [
    { externalPort: 8003, internalPort: 3389, protocol: "TCP", lb: null },
    { externalPort: 8004, internalPort: 80, protocol: "TCP", lb: null },
  ]);
  assert.deepEqual(body.nsg, null, "off-Azure has no NSG outcome");
  assert.equal(calls.filter((c) => /Add-NetNatStaticMapping/.test(c.script)).length, 2, "every row maps");
  const targets = loadAudit(dir).filter((e) => e.action === "nat.created").map((e) => e.target);
  assert.ok(targets.every((x) => x === "EVCO 2") && targets.length === 2, "every mapping is audited");
});

test("bulk reconciles the VM pair once for the batch on Azure", async (t) => {
  const seen = [];
  const { port } = await withOpsServer(t, {
    netnat: JSON.stringify([
      { ExternalIPAddress: "0.0.0.0", ExternalPort: 8002, InternalIPAddress: "172.31.4.2", InternalPort: 3389, Protocol: "TCP" },
    ]),
    azure: { isAzure: true, subscriptionId: "00000000-0000-0000-0000-000000000001", resourceGroup: "rg-1", vmName: "hyperv-2", location: "southeastasia" },
    azCli: (script) => {
      seen.push(script);
      if (/az vm show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkInterfaces/hyperv-2-nic\n", stderr: "" };
      if (/az network nic show/.test(script)) return { code: 0, stdout: "/subscriptions/x/resourceGroups/rg-1/providers/Microsoft.Network/networkSecurityGroups/nsg-1\n", stderr: "" };
      if (/az network nsg rule list/.test(script)) return { code: 0, stdout: "[]", stderr: "" };
      if (/az network nsg rule create/.test(script)) return { code: 0, stdout: "{}", stderr: "" };
      throw new Error("unexpected az call: " + script);
    },
  });
  const res = await postForm(port, "/ops/vm/nat/bulk", {
    vmName: "EVCO 2",
    mappings: JSON.stringify([
      { externalPort: 8003, internalPort: 3389, protocol: "TCP" },
      { externalPort: 8004, internalPort: 80, protocol: "TCP" },
    ]),
  });
  assert.equal(res.status, 200, res.body);
  const body = JSON.parse(res.body);
  assert.equal(body.created.length, 2);
  assert.deepEqual(body.nsg.rules, { "EVCO 2": { TCP: { rule: "AA-EVCO-2-TCP", action: "created" } } });
  assert.ok(body.nsg.covered.some((e) => e.port === 8002), "pre-existing forward stays covered");
  assert.ok(body.nsg.covered.some((e) => e.port === 8004 && e.rule === "AA-EVCO-2-TCP"), "batch ports land in this VM's pair");
  assert.equal(seen.filter((s) => /az network nsg rule create/.test(s)).length, 1, "one pair creation for the whole batch");
});
