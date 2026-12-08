"use strict";

// Loopback provisioning UI: HTML forms for the three provisioning modes,
// async run management with live logs, and resume from persisted state.
// Runs on the loopback setup page so offline operators can provision
// without the portal. Secrets travel only in the triggering request —
// never into saved state, logs, or audit entries.

const fs = require("node:fs");
const http = require("node:http");
const querystring = require("node:querystring");

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const MODES = [
  { id: "switch", title: "New virtual switch", fields: [{ name: "switchName", label: "Switch name", placeholder: "ntpm-switch" }] },
  {
    id: "empty",
    title: "Empty VM (new-vm + attach-vhd)",
    fields: [
      { name: "vmName", label: "VM name", placeholder: "web-01" },
      { name: "memory", label: "Memory (e.g. 4GB)", placeholder: "4GB" },
      { name: "switchName", label: "Switch name" },
      { name: "vhdPath", label: "OS VHD path", placeholder: "e:\\base.vhdx" },
    ],
  },
  {
    id: "ad-rds",
    title: "Full AD + RDS pair",
    fields: [
      { name: "domain", label: "Domain", placeholder: "client.local" },
      { name: "adVm", label: "AD VM name", placeholder: "ad" },
      { name: "rdsVm", label: "RDS VM name", placeholder: "rds" },
      { name: "adIp", label: "AD IP" },
      { name: "rdsIp", label: "RDS IP" },
      { name: "gateway", label: "Gateway" },
      { name: "adminUser", label: "Admin user", placeholder: "administrator" },
      { name: "adminPassword", label: "Admin password (never stored)", secret: true },
    ],
  },
];

function renderProvisionPage(runs) {
  const sections = MODES.map((m) => {
    const fields = m.fields
      .map((f) => `<label>${escapeHtml(f.label)}<input name="${f.name}"${f.placeholder ? ` placeholder="${escapeHtml(f.placeholder)}"` : ""}${f.secret ? ' type="password" autocomplete="new-password"' : ""}></label>`)
      .join("");
    return `<section><h2>${escapeHtml(m.title)}</h2><form method="post" action="/provision/start"><input type="hidden" name="mode" value="${m.id}">${fields}<button type="submit">Start</button></form></section>`;
  }).join("");
  const rows = runs
    .map((r) => `<li>${escapeHtml(r.id)} — ${escapeHtml(r.mode)} — ${escapeHtml(String(r.status))}</li>`)
    .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Offline provisioning</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:3em auto;padding:0 1em;color:#222}
label{display:block;margin:.6em 0 .3em;font-weight:600}input{width:100%;padding:.5em;font-size:1em}
button{margin:1em 0 2em;padding:.6em 1.4em;font-size:1em}.hint{color:#666;font-size:.85em}</style>
</head><body>
<h1>Offline provisioning</h1>
<p>PowerShell runs here on this host. No portal connection needed. Secrets are never stored.</p>
${sections}
<h2>Runs</h2><ul>${rows || "<li>none yet</li>"}</ul>
</body></html>`;
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > limit) {
        req.destroy();
        reject(new Error("body too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(querystring.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

// Secrets live in memory only: the persisted record keeps the sanitized
// (secret-free) answers so a fresh process can rebuild the plan.
function sanitizeAnswers(answers) {
  const { adminPassword, ...rest } = answers || {};
  void adminPassword;
  return rest;
}

function createProvisionApi({ buildPlan, runProvision, saveState, loadState, appendAudit, runPs, stateDir, log = () => {}, isBlocked } = {}) {
  const runs = new Map();
  let counter = 0;

  function publicRun(r) {
    return { id: r.id, mode: r.mode, status: r.status, done: r.done, failed: r.status === "parked" || r.status === "failed", failedStep: r.failedStep ?? null, log: [...r.log] };
  }

  function persist(id) {
    const run = runs.get(id);
    if (!run) return;
    saveState(stateDir, id, { mode: run.plan.mode, answers: run.sanitizedAnswers, state: run.state });
  }

  async function execute(id) {
    const run = runs.get(id);
    if (!run || run.running) return;
    run.running = true;
    run.status = "running";
    try {
      const result = await runProvision(
        run.plan,
        {
          runPs,
          onLog: (line) => {
            run.log.push(String(line));
          },
          secrets: run.secrets,
        },
        run.state
      );
      run.done = result.done;
      run.failedStep = result.failedStep == null || result.failedStep < 0 ? null : result.failedStep;
      run.state = result.state;
      run.status = result.done ? "done" : "parked";
      persist(id);
      appendAudit(stateDir, {
        idempotencyKey: `${id}:${run.status}`,
        action: `provision.${run.status}`,
        target: run.plan.mode,
      });
    } catch (err) {
      run.status = "failed";
      run.log.push(`error: ${err && err.message}`);
      appendAudit(stateDir, { idempotencyKey: `${id}:failed`, action: "provision.failed", target: run.plan.mode });
    } finally {
      run.running = false;
    }
  }

  function startRun(mode, answers, secrets) {
    let plan;
    try {
      plan = buildPlan(mode, answers);
    } catch (err) {
      return { error: err };
    }
    counter += 1;
    const id = `run-${Date.now().toString(36)}-${counter}`;
    const record = {
      id,
      mode: plan.mode,
      plan,
      secrets,
      state: {},
      log: [],
      status: "running",
      done: false,
      failedStep: null,
      running: false,
    };
    runs.set(id, record);
    appendAudit(stateDir, { idempotencyKey: `${id}:start`, action: "provision.start", target: plan.mode });
    persist(id);
    void execute(id);
    return { id };
  }

  function resumeRun(id, secrets) {
    let run = runs.get(id);
    if (!run) {
      const saved = id ? loadState(stateDir, id) : null;
      if (!saved || !saved.mode) return null;
      const plan = buildPlan(saved.mode, saved.answers || {});
      run = {
        id,
        mode: plan.mode,
        plan,
        secrets,
        state: saved.state || {},
        log: [],
        status: "parked",
        done: false,
        failedStep: null,
        running: false,
      };
      runs.set(id, run);
    }
    if (secrets && secrets.adminPassword) run.secrets = { ...run.secrets, ...secrets };
    run.status = "running";
    void execute(id);
    return run;
  }

  const api = {
    runs,
    async handle(req, res) {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/provision") {
        const body = renderProvisionPage([...runs.values()].map(publicRun));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(body);
        return true;
      }
      if (req.method === "POST" && url.pathname === "/provision/start") {
        if (typeof isBlocked === "function") {
          let blocked = false;
          try {
            blocked = Boolean(await isBlocked());
          } catch {
            blocked = false;
          }
          if (blocked) {
            res.writeHead(409, { "Content-Type": "text/plain" });
            res.end("update in progress");
            return true;
          }
        }
        let form;
        try {
          form = await readBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        let plan;
        let answers;
        let mode;
        try {
          const parsed = form;
          mode = parsed.mode;
          answers = { ...parsed };
          delete answers.mode;
          plan = buildPlan(mode, answers);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: ${err && err.message}`);
          return true;
        }
        counter += 1;
        const id = `run-${Date.now().toString(36)}-${counter}`;
        const run = {
          id,
          mode: plan.mode,
          plan,
          secrets: form.adminPassword ? { adminPassword: String(form.adminPassword) } : {},
          sanitizedAnswers: sanitizeAnswers(answers),
          state: {},
          log: [],
          status: "running",
          done: false,
          failedStep: null,
          running: false,
        };
        runs.set(id, run);
        persist(id);
        appendAudit(stateDir, { idempotencyKey: `${id}:start`, action: "provision.start", target: plan.mode });
        void execute(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/provision/resume") {
        if (typeof isBlocked === "function") {
          let blocked = false;
          try {
            blocked = Boolean(await isBlocked());
          } catch {
            blocked = false;
          }
          if (blocked) {
            res.writeHead(409, { "Content-Type": "text/plain" });
            res.end("update in progress");
            return true;
          }
        }
        let form;
        try {
          form = await readBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const id = String(form.id || url.searchParams.get("id") || "");
        const existing = id ? runs.get(id) : null;
        const saved = !existing && id ? loadState(stateDir, id) : null;
        if (!existing && !saved) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("unknown run");
          return true;
        }
        let run = existing;
        if (!run) {
          let plan;
          try {
            plan = buildPlan(saved.mode, saved.answers || {});
          } catch (err) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end(`cannot resume: ${err && err.message}`);
            return true;
          }
          run = {
            id,
            mode: plan.mode,
            plan,
            secrets: {},
            state: saved.state || {},
            log: [],
            status: "parked",
            done: false,
            failedStep: null,
            running: false,
          };
          runs.set(id, run);
        }
        if (form.adminPassword) run.secrets = { ...run.secrets, adminPassword: String(form.adminPassword) };
        run.status = "running";
        void execute(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/provision/status") {
        const id = url.searchParams.get("id") || "";
        const run = runs.get(id);
        if (!run) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown run" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(publicRun(run)));
        return true;
      }
      return false;
    },
  };
  return api;
}

// Persistent loopback server for the provisioning UI: the setup page may
// close once config is complete, but offline provisioning stays available
// for the life of the process. Binds 127.0.0.1 only, records its URL in
// notePath (alongside setup.url) so the operator can find it.
function startProvisionServer({ api, port = 0, notePath, extraNotes = [], log = () => {} } = {}) {
  const server = http.createServer((req, res) => {
    Promise.resolve(api.handle(req, res))
      .then((handled) => {
        if (!handled) {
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
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${server.address().port}/provision`;
      if (notePath) {
        try {
          const lines = [url];
          for (const extra of extraNotes || []) {
            if (typeof extra !== "string" || extra === "") continue;
            lines.push(extra.startsWith("/") ? new URL(extra, url).toString() : extra);
          }
          fs.writeFileSync(notePath, lines.join("\n") + "\n", "utf8");
        } catch {}
      }
      log(`offline provisioning: open ${url} (loopback only)`);
      resolve({ server, url, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

module.exports = { createProvisionApi, renderProvisionPage, startProvisionServer, MODES };
