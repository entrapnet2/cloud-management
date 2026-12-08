"use strict";

// Local ops VM list core: fixed Get-VM query plus a parser that turns its
// JSON output into plain [{ name, state, uptime? }] rows. The script is fixed
// text with no interpolation, so untrusted input can never reach
// powershell.exe through it; rows whose names fail VM_NAME_RE are dropped.

const { VM_NAME_RE, validatePower } = require("./allowlist");
const { buildPowerScript } = require("./agent");
const { appendAudit, loadAudit } = require("./local-state");

const querystring = require("node:querystring");

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildVmListScript() {
  return "Get-VM | Select-Object Name,State,Uptime | ConvertTo-Json -Compress";
}

async function listVms(runPs) {
  const r = await runPs(buildVmListScript());
  if (r.code !== 0) {
    throw new Error(r.stderr || `Get-VM failed with exit code ${r.code}`);
  }
  const raw = String(r.stdout || "").trim();
  if (raw === "") {
    return [];
  }
  const parsed = JSON.parse(raw);
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const vms = [];
  for (const row of rows) {
    if (!row || typeof row.Name !== "string" || !VM_NAME_RE.test(row.Name)) {
      continue;
    }
    const vm = { name: row.Name, state: row.State };
    if (row.Uptime !== undefined && row.Uptime !== null && row.Uptime !== "") {
      vm.uptime = row.Uptime;
    }
    vms.push(vm);
  }
  return vms;
}

// ---------------------------------------------------------------------------
// Local ops page: VM status table, per-VM power buttons, recent activity.
// Same inline-style pattern as the setup and provisioning pages. Restart,
// shutdown and turnoff post through a modal confirm; poweron posts directly.
// The confirm is client-side only — the server re-validates name + action
// on every POST, never a confirm token.

const POWER_BUTTONS = [
  { action: "poweron", label: "Power on", confirm: false },
  { action: "restart", label: "Restart", confirm: true },
  { action: "shutdown", label: "Shut down", confirm: true },
  { action: "turnoff", label: "Turn off", confirm: true },
];

function renderOpsPage(vms, { error = null, activity = [] } = {}) {
  const banner = error
    ? `<p class="error">Could not list VMs: ${escapeHtml(error)}</p>`
    : "";
  const rows =
    vms.length === 0
      ? `<tr><td colspan="3" class="empty">No VMs on this host.</td></tr>`
      : vms
          .map((vm) => {
            const forms = POWER_BUTTONS.map((b) =>
              `<form method="post" action="/ops/power" class="power-form"${b.confirm ? ` data-confirm="Are you sure you want to ${b.label.toLowerCase()} ${escapeHtml(vm.name)}?"` : ""}>` +
              `<input type="hidden" name="vmName" value="${escapeHtml(vm.name)}">` +
              `<input type="hidden" name="action" value="${b.action}">` +
              `<button type="submit">${escapeHtml(b.label)}</button></form>`
            ).join("");
            return `<tr><td>${escapeHtml(vm.name)}</td><td>${escapeHtml(vm.state)}${vm.uptime ? ` <span class="dim">(${escapeHtml(String(vm.uptime))})</span>` : ""}</td><td class="actions">${forms}</td></tr>`;
          })
          .join("");
  const feed =
    activity.length === 0
      ? "<li>no recent activity</li>"
      : activity
          .map(
            (e) =>
              `<li class="activity-item">${escapeHtml(e.action)} — ${escapeHtml(e.target == null ? "" : String(e.target))} <span class="dim">${escapeHtml(e.at == null ? "" : String(e.at))}</span></li>`
          )
          .join("");
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Local ops</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3em auto;padding:0 1em;color:#222}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:.5em;text-align:left}
.actions{display:flex;gap:.4em;flex-wrap:wrap}.power-form{margin:0}.power-form button{padding:.4em .8em;font-size:.9em}
.error{background:#fde8e8;border:1px solid #d66;padding:.6em 1em}.empty{color:#666;font-style:italic}
.dim{color:#666;font-size:.85em}.hint{color:#666;font-size:.85em}
#modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.4)}
#modal>div{background:#fff;max-width:24em;margin:20vh auto;padding:1.5em;border-radius:.5em}
#modal button{margin:.5em .5em 0 0;padding:.5em 1.2em}</style>
</head><body>
<h1>Local ops</h1>
<p>PowerShell runs here on this host. No portal connection needed.</p>
<p><a href="/provision">Offline provisioning</a></p>
${banner}
<h2>Virtual machines</h2>
<table><tr><th>Name</th><th>State</th><th>Power</th></tr>${rows}</table>
<h2>Recent activity</h2><ul id="activity">${feed}</ul>
<div id="modal"><div><p id="modal-text"></p><button id="modal-confirm">Confirm</button><button id="modal-cancel">Cancel</button></div></div>
<script>
(function(){
var modal=document.getElementById('modal'),text=document.getElementById('modal-text'),pending=null;
document.getElementById('modal-cancel').onclick=function(){modal.style.display='none';pending=null;};
document.getElementById('modal-confirm').onclick=function(){modal.style.display='none';if(pending)pending.submit();pending=null;};
Array.prototype.forEach.call(document.querySelectorAll('.power-form[data-confirm]'),function(f){
f.addEventListener('submit',function(ev){ev.preventDefault();pending=f;text.textContent=f.getAttribute('data-confirm');modal.style.display='block';});
});
})();
</script>
</body></html>`;
}

function readOpsBody(req, limit = 64 * 1024) {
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

// Loopback ops API: same handle(req, res) -> bool shape as the provision
// API so agent.js can compose both behind one server. Power jobs live in
// memory only ({ id, vmName, action, status, log }); statuses are
// running/done/failed. Only { idempotencyKey, action, target } ever reach
// the audit spool — request extras (including any secret-looking fields)
// are never persisted.
function createOpsApi({ runPs, stateDir, log = () => {} } = {}) {
  const jobs = new Map();
  let counter = 0;

  function publicJob(j) {
    return { id: j.id, vmName: j.vmName, action: j.action, status: j.status, log: [...j.log] };
  }

  async function execute(id) {
    const job = jobs.get(id);
    if (!job || job.running) return;
    job.running = true;
    try {
      const script = buildPowerScript(job.vmName, job.action);
      const r = await runPs(script);
      job.log.push(String(r.stdout || ""));
      if (r.code !== 0) {
        job.status = "failed";
        job.log.push(`failed: ${r.stderr || `exit code ${r.code}`}`);
        appendAudit(stateDir, { idempotencyKey: `${id}:failed`, action: "power.failed", target: job.vmName });
      } else {
        job.status = "done";
        job.log.push("done");
        appendAudit(stateDir, { idempotencyKey: `${id}:done`, action: "power.done", target: job.vmName });
      }
    } catch (err) {
      job.status = "failed";
      job.log.push(`failed: ${err && err.message}`);
      appendAudit(stateDir, { idempotencyKey: `${id}:failed`, action: "power.failed", target: job.vmName });
    } finally {
      job.running = false;
    }
    log(`power ${job.action} ${job.vmName}: ${job.status}`);
  }

  const api = {
    jobs,
    async handle(req, res) {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/ops") {
        let vms = [];
        let error = null;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          error = err && err.message ? err.message : String(err);
        }
        const activity = loadAudit(stateDir).slice(-50).reverse();
        const body = renderOpsPage(vms, { error, activity });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(body);
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/vms") {
        try {
          const vms = await listVms(runPs);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ vms }));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
        }
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/power") {
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        let valid;
        try {
          valid = validatePower({ vmName: form.vmName, action: form.action });
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: ${err && err.message}`);
          return true;
        }
        for (const job of jobs.values()) {
          if (job.vmName === valid.vmName && job.status === "running") {
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: job.id }));
            return true;
          }
        }
        counter += 1;
        const id = `power-${Date.now().toString(36)}-${counter}`;
        jobs.set(id, { id, vmName: valid.vmName, action: valid.action, status: "running", log: [], running: false });
        appendAudit(stateDir, { idempotencyKey: `${id}:start`, action: "power.start", target: valid.vmName });
        void execute(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/power-status") {
        const id = url.searchParams.get("id") || "";
        const job = jobs.get(id);
        if (!job) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown job" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(publicJob(job)));
        return true;
      }
      return false;
    },
  };
  return api;
}

// Loopback composition: try each api's handle in order, first true wins.
// agent.js chains provision then ops behind one server so the running
// agent serves /provision beside /ops with no server-code changes.
function chainHandles(...apis) {
  const list = apis.flat();
  return {
    async handle(req, res) {
      for (const api of list) {
        if (api && typeof api.handle === "function" && (await api.handle(req, res))) {
          return true;
        }
      }
      return false;
    },
  };
}

module.exports = { buildVmListScript, listVms, createOpsApi, renderOpsPage, chainHandles };

