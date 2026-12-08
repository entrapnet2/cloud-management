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

const { createOpsApi, chainHandles } = require("../src/ops");
const { loadAudit, appendAudit } = require("../src/local-state");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hv-ops-ui-"));
}

function fakeRunPs(calls, { hangPower = false } = {}) {
  return async (script) => {
    calls.push({ script });
    if (/Get-VM/.test(script)) {
      return {
        code: 0,
        stdout: `[{"Name":"EVCO 2","State":"Running"},{"Name":"web-01","State":"Running","Uptime":"1.02:00:00"},{"Name":"x\\"; evil","State":"Off"}]`,
        stderr: "",
      };
    }
    if (hangPower) return new Promise(() => {});
    return { code: 0, stdout: "ok", stderr: "" };
  };
}

async function withOpsServer(t, opts = {}) {
  const dir = tmpDir();
  const calls = [];
  const api = createOpsApi({
    runPs: fakeRunPs(calls, opts),
    stateDir: dir,
    log: () => {},
  });
  const server = http.createServer((req, res) => {
    Promise.resolve(api.handle(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      try {
        res.end("internal error");
      } catch {}
      void err;
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return { calls, port: server.address().port, dir };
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

test("double power click while busy spawns once", async (t) => {
  const { calls, port } = await withOpsServer(t, { hangPower: true });
  await postForm(port, "/ops/power", { vmName: "web-01", action: "restart" });
  await postForm(port, "/ops/power", { vmName: "web-01", action: "restart" });
  assert.equal(
    calls.filter((c) => /Restart-VM/.test(c.script)).length,
    1
  );
});

test("activity caps at 50 newest entries", async (t) => {
  const { port, dir } = await withOpsServer(t, {});
  for (let i = 0; i < 60; i++) {
    appendAudit(dir, {
      idempotencyKey: `seed-${i}`,
      action: i % 2 ? "power.done" : "provision.done",
      target: `seed-${String(i).padStart(2, "0")}`,
    });
  }
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  const items = res.body.match(/<li class="activity-item">/g) || [];
  assert.equal(items.length, 50);
  assert.ok(res.body.includes("seed-59"), "newest entry is shown");
  assert.ok(!res.body.includes("seed-00"), "oldest entry is capped out");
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
  const res = { writeHead() {}, end() {} };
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
