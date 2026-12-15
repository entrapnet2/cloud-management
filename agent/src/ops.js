"use strict";

// Local ops VM list core: fixed Get-VM query plus a parser that turns its
// JSON output into plain [{ name, state, uptime?, actionable }] rows. The
// script is fixed text with no interpolation, so untrusted input can never
// reach powershell.exe through it. Every VM is listed — rows whose names
// fail even the spaced allowlist are flagged actionable:false (shown
// without power buttons) instead of hidden.

const { VM_NAME_RE_SPACED, validatePower } = require("./allowlist");
const { buildPowerScript } = require("./agent");
const { validateIpv4, validateImageUrl, credBlock } = require("./provision");
const { urlBasename } = require("./os-images");
const { groupVms, suggestNextOctet, usedOctets } = require("./clientnet");
const { appendAudit, loadRecentAudit, loadNatMap, saveNatMap, findClaimedDir, loadGuestOps, saveGuestOps, loadDisplayCache, saveDisplayCache } = require("./local-state");
const { isNewer, RELEASE_PAGE } = require("./update-check");
const {
  getLatestContinuous,
  getReleaseAsset,
  downloadAndVerify,
  isInteractiveConsole,
  waitForUpdaterStart,
  verifyBoot,
  buildUpdaterScript,
  saveUpgradeResult,
  loadUpgradeResult,
} = require("./update");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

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

// PowerShell 5.1 ConvertTo-Json serializes enums as numbers, so State may
// arrive as an int instead of "Running". Map the known VMState ints to
// names (small-int enum order: Running=2, Off=3, ...; plus the WMI/cluster
// EnabledState extensions 32768+); unknown ints pass through as State(<n>).
const VM_STATE_INT_NAMES = {
  1: "Other",
  2: "Running",
  3: "Off",
  4: "Stopping",
  5: "Saved",
  6: "Paused",
  7: "Starting",
  8: "Reset",
  9: "Saving",
  10: "Pausing",
  11: "Resuming",
  12: "FastSaved",
  13: "FastSaving",
  14: "ForceShutdown",
  15: "ForceReboot",
  16: "Hibernated",
  32768: "Paused",
  32769: "Saved",
  32770: "Starting",
  32773: "Saving",
  32774: "Stopping",
  32776: "Pausing",
  32777: "Resuming",
};

function normalizeState(s) {
  if (typeof s === "number" && Number.isInteger(s)) {
    return VM_STATE_INT_NAMES[s] || `State(${s})`;
  }
  return s;
}

// A TimeSpan may serialize as an object; string coercion would render
// "[object Object]". Accept strings and finite numbers as-is (numbers
// stringified), prefer an object's .Value when readable, omit otherwise.
function normalizeUptime(u) {
  if (u === undefined || u === null || u === "") return undefined;
  if (typeof u === "string") return u;
  if (typeof u === "number" && Number.isFinite(u)) return String(u);
  if (typeof u === "object") {
    const v = u.Value;
    if (typeof v === "string" && v !== "") return v;
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    return undefined;
  }
  return undefined;
}

async function listVms(runPs) {
  const r = await runPs(buildVmListScript());
  if (r.code !== 0) {
    throw new Error(r.stderr || `Get-VM failed with exit code ${r.code}`);
  }
  return parseVmList(String(r.stdout || ""));
}

// Pure parse half of listVms, so display pages can serve the fixed
// Get-VM script through cachedRun (shared key, in-flight dedup) while
// validation and mutation paths keep calling listVms for fresh reads.
function parseVmList(stdout) {
  const raw = String(stdout || "").trim();
  if (raw === "") {
    return [];
  }
  const parsed = JSON.parse(raw);
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const vms = [];
  for (const row of rows) {
    if (!row || typeof row.Name !== "string" || row.Name === "") {
      continue;
    }
    const vm = { name: row.Name, state: normalizeState(row.State), actionable: VM_NAME_RE_SPACED.test(row.Name) };
    const uptime = normalizeUptime(row.Uptime);
    if (uptime !== undefined) {
      vm.uptime = uptime;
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

function powerFormsHtml(vm) {
  if (!vm.actionable) {
    return `<span class="hint">power unavailable: unsupported name</span>`;
  }
  return POWER_BUTTONS.map((b) =>
    `<form method="post" action="/ops/power" class="power-form"${b.confirm ? ` data-confirm="Are you sure you want to ${b.label.toLowerCase()} ${escapeHtml(vm.name)}?"` : ""}>` +
    `<input type="hidden" name="vmName" value="${escapeHtml(vm.name)}">` +
    `<input type="hidden" name="action" value="${b.action}">` +
    `<button type="submit">${escapeHtml(b.label)}</button></form>`
  ).join("");
}

// Shared client pattern: power forms post via fetch, destructive actions go
// through the confirm modal, and power-status is polled inline. The detail
// view reuses this block unchanged. Update + check-now forms share the same
// modal; updates poll /ops/update-status on a slower cadence (2s).
function powerPageScriptHtml() {
  return `<script>
(function(){
var modal=document.getElementById('modal'),text=document.getElementById('modal-text'),pending=null;
var status=document.getElementById('power-status');
var ustatus=document.getElementById('update-status');
function setStatus(s){if(status)status.textContent=s;}
function setU(s){if(ustatus)ustatus.textContent=s;}
async function pollPower(id){
for(var i=0;i<120;i++){
await new Promise(function(r){setTimeout(r,500);});
var res=await fetch('/ops/power-status?id='+encodeURIComponent(id));
if(!res.ok)throw new Error('status '+res.status);
var job=await res.json();
if(job.status==='done'||job.status==='failed')return job;
setStatus('Power '+job.action+' '+job.vmName+': '+job.status+'…');
}
return null;
}
async function pollUpdate(id){
for(var i=0;i<150;i++){
await new Promise(function(r){setTimeout(r,2000);});
var res=await fetch('/ops/update-status?id='+encodeURIComponent(id));
if(!res.ok)throw new Error('status '+res.status);
var job=await res.json();
if(job.status==='done'||job.status==='failed')return job;
setU('Update '+job.from+' to '+job.to+': '+job.status+'…');
}
return null;
}
async function submitPower(f){
var data=new URLSearchParams(new FormData(f)).toString();
setStatus('Starting…');
var res=await fetch('/ops/power',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data});
if(!res.ok){setStatus('Power request failed: '+res.status);return;}
var payload=await res.json();
setStatus('Running…');
try{
var job=await pollPower(payload.id);
if(!job){setStatus('Still running — reloading…');}
else if(job.status==='done'){setStatus('Done. Refreshing…');}
else{setStatus('Failed: '+(job.log||[]).join(' '));return;}
}catch(e){setStatus('Status check failed.');return;}
window.location.reload();
}
async function submitUpdate(f){
var key=f.querySelector('input[name="idempotencyKey"]');
if(key&&!key.value)key.value='u-'+Date.now().toString(36)+'-'+Math.floor(Math.random()*1e6).toString(36);
var data=new URLSearchParams(new FormData(f)).toString();
setU('Starting…');
var res=await fetch('/ops/update',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data});
if(res.status===409){setU('Another job is running.');return;}
if(res.status===400){setU('No update available.');return;}
if(res.status===503){setU('Update status unknown (offline?).');return;}
if(!res.ok){setU('Update request failed: '+res.status);return;}
var payload=await res.json();
setU('Running…');
try{
var job=await pollUpdate(payload.id);
if(!job){setU('Still running — reloading…');}
else if(job.status==='done'){setU('Done. Refreshing…');}
else{setU('Failed: '+(job.log||[]).join(' '));return;}
}catch(e){setU('Agent is restarting — wait ~30s, then reload /ops and confirm the version and last-upgrade marker; if the page stays down, start the scheduled task manually.');return;}
window.location.reload();
}
async function submitCheck(f){
setU('Checking…');
var res=await fetch('/ops/check-updates',{method:'POST'});
if(!res.ok){setU('Check failed: '+res.status);return;}
setU('Checked. Refreshing…');
window.location.reload();
}
document.getElementById('modal-cancel').onclick=function(){modal.style.display='none';pending=null;};
document.getElementById('modal-confirm').onclick=function(){modal.style.display='none';var p=pending;pending=null;if(p)p.fn(p.form);};
document.addEventListener('keydown',function(ev){if(ev.key==='Escape'&&modal.style.display==='block'){modal.style.display='none';pending=null;}});
function openModal(t){text.textContent=t;modal.style.display='block';var c=document.getElementById('modal-confirm');if(c)c.focus();}
Array.prototype.forEach.call(document.querySelectorAll('.power-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
if(f.hasAttribute('data-confirm')){pending={form:f,fn:submitPower};openModal(f.getAttribute('data-confirm'));}
else{submitPower(f);}
});
});
Array.prototype.forEach.call(document.querySelectorAll('.update-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
pending={form:f,fn:submitUpdate};openModal(f.getAttribute('data-confirm')||'Update now?');
});
});
Array.prototype.forEach.call(document.querySelectorAll('.check-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();submitCheck(f);
});
});
})();
</script>`;
}

function modalHtml() {
  return `<div id="modal" role="dialog" aria-modal="true" aria-labelledby="modal-text"><div><p id="modal-text"></p><button id="modal-confirm">Confirm</button><button id="modal-cancel">Cancel</button></div></div>`;
}

function renderUpdatesSection(update, upgradeResult) {
  const last =
    upgradeResult && typeof upgradeResult === "object"
      ? `<p class="dim">Last upgrade: ${escapeHtml(upgradeResult.from)} → ${escapeHtml(upgradeResult.to)} — ${escapeHtml(upgradeResult.restart)}${upgradeResult.restart === "restartFailed" ? " (restart the scheduled task manually)" : ""}</p>`
      : "";
  const checkForm = `<form method="post" action="/ops/check-updates" class="check-form"><button type="submit">Check now</button></form>`;
  if (!update || typeof update !== "object" || update.offline || update.latest == null) {
    return `<p class="dim">Update status unknown (offline or never checked).</p>${checkForm}${last}`;
  }
  const checkedAtText = (() => {
    if (update.checkedAt == null) return "";
    const d = new Date(update.checkedAt);
    return Number.isNaN(d.getTime()) ? String(update.checkedAt) : d.toISOString().replace("T", " ").slice(0, 19) + "Z";
  })();
  const checked = update.checkedAt == null ? "" : ` <span class="dim">(checked ${escapeHtml(checkedAtText)})</span>`;
  if (update.update) {
    return `<p>Update available: ${escapeHtml(update.current)} → ${escapeHtml(update.latest)}${checked}</p>` +
      `<form method="post" action="/ops/update" class="update-form" data-confirm="Update hyperv-agent ${escapeHtml(update.current)} to ${escapeHtml(update.latest)} now?">` +
      `<input type="hidden" name="idempotencyKey" value=""><button type="submit">Update</button></form>` +
      `${checkForm}${last}`;
  }
  const canReinstall = typeof update.current === "string" && update.current !== "";
  const reinstallForm = canReinstall
    ? `<form method="post" action="/ops/update" class="update-form" data-confirm="Reinstall hyperv-agent ${escapeHtml(update.current)} now? Runs the full update pipeline on the current version."><input type="hidden" name="idempotencyKey" value=""><input type="hidden" name="reinstall" value="1"><button type="submit">Reinstall</button></form>`
    : "";
  return `<p class="dim">Up to date (${escapeHtml(update.current)}).${checked}</p>${checkForm}${reinstallForm}${last}`;
}

const LOADING_CLEAR = `<script>var l=document.getElementById("loading");if(l)l.remove();</script>`;

// Streaming shell: flushed before the PowerShell queries resolve so the
// browser shows progress instead of a blank tab during the slow spawns.
// renderOpsPage stays as shell+body for direct callers.
function renderOpsShell() {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Local ops</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3em auto;padding:0 1em;color:#222}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:.5em;text-align:left}
.actions{display:flex;gap:.4em;flex-wrap:wrap}.power-form{margin:0}.power-form button{padding:.4em .8em;font-size:.9em}
input,select,textarea{box-sizing:border-box;max-width:100%}
.error{background:#fde8e8;border:1px solid #d66;padding:.6em 1em}.empty{color:#666;font-style:italic}
.dim{color:#666;font-size:.85em}.hint{color:#666;font-size:.85em}
#modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.4)}
#modal>div{background:#fff;max-width:24em;margin:20vh auto;padding:1.5em;border-radius:.5em}
#modal button{margin:.5em .5em 0 0;padding:.5em 1.2em}:focus-visible{outline:2px solid #0a66d8;outline-offset:2px}.tablewrap{overflow-x:auto}</style>
</head><body>
<h1>Local ops</h1>
<p>PowerShell runs here on this host. No portal connection needed.</p>
<p><a href="/provision">Offline provisioning</a> · <a href="/docs">API docs</a></p>
<p id="loading">Loading virtual machines…</p>
`;
}

// Host identity badge: one line naming this host's platform so the operator
// can tell an Azure-nested Hyper-V host from on-prem hardware at a glance.
// Shown on the ops list and every VM detail page. Unknown/absent identity
// degrades to on-prem; hostile metadata is escaped like everything else.
function renderHostBadge(azure) {
  if (azure && azure.isAzure === true) {
    const bits = [azure.vmName, azure.location]
      .filter((s) => typeof s === "string" && s.trim() !== "")
      .map((s) => escapeHtml(s.trim()));
    return `<p class="dim">Host: Azure VM${bits.length > 0 ? ` (${bits.join(", ")})` : ""}</p>`;
  }
  return `<p class="dim">Host: on-prem Hyper-V</p>`;
}

function renderOpsTop({ setupUrl = null, update = null, upgradeResult = null, azure = null } = {}) {
  const setupLink = setupUrl
    ? `<p><a href="${escapeHtml(setupUrl)}">Agent setup</a> <span class="dim">— change connection settings on demand</span></p>`
    : "";
  const updatesSection = renderUpdatesSection(update, upgradeResult);
  return `${renderHostBadge(azure)}${setupLink}
<h2>Updates</h2>
<p id="update-status" aria-live="polite"></p>
${updatesSection}`;
}

// Encrypted guest-password card for one VM's page: status line plus a
// change form (username prefilled from that VM's stored value,
// `administrator` when nothing is stored) and a clear button. The stored
// value is never rendered — only the username and the update time.
// Each VM keeps its own pair: guest installs and guest commands on a VM
// use that VM's credential only.
function renderCredentialSection(vmName, stored) {
  const st = stored && typeof stored === "object" ? stored : null;
  const set = !!(st && typeof st.user === "string" && st.user !== "");
  const user = set ? st.user : "";
  const updated = st && typeof st.updatedAt === "string" ? st.updatedAt : "";
  const status = set
    ? `<p>Set for <strong>${escapeHtml(user)}</strong>${updated !== "" ? `, updated ${escapeHtml(updated)}` : ""}.</p>`
    : `<p class="dim">Not set — guest installs and guest commands on this VM need it.</p>`;
  const prefill = set ? user : "administrator";
  return `<h2>Guest access</h2>
<p class="dim">One encrypted username + password pair for <strong>${escapeHtml(vmName)}</strong>'s guest installs and guest commands. The value is never shown back. Stored with Windows DPAPI (user scope): it stops naked-eye and backup scraping, not code running as this agent user or local admins.</p>
${status}
<p id="cred-status" aria-live="polite"></p>
<form method="post" action="/ops/guest-password/set" class="cred-form">
<input type="hidden" name="vmName" value="${escapeHtml(vmName)}">
<label>User <input name="user" value="${escapeHtml(prefill)}"></label>
<label>Password <input type="password" name="password"></label>
<button type="submit">${set ? "Change" : "Save"}</button></form>
<form method="post" action="/ops/guest-password/clear" class="cred-form">
<input type="hidden" name="vmName" value="${escapeHtml(vmName)}">
<button type="submit">Clear</button></form>`;
}

function renderOpsRest(vms, { error = null, activity = [], activityPage = 1, activityPages = 1, unmapped = [], unmappedPending = false, natError = null, guestIps = null, ipsPending = false } = {}) {
  const banner = error
    ? `<p class="error">Could not list VMs: ${escapeHtml(error)}</p>`
    : "";
  // Group rows by client name via Task 1's groupVms: one section per
  // client, unparseable names in a trailing "Other" section. Cells keep
  // the full VM name for detail links and power forms but display
  // server ?? name.
  const byName = new Map(vms.map((vm) => [vm.name, vm]));
  const groups = groupVms(
    vms.map((vm) => ({
      name: vm.name,
      state: vm.state,
      actionable: vm.actionable,
      guestIp: guestIps ? guestIps[vm.name] : undefined,
    }))
  );
  const vmTable =
    groups.length === 0
      ? `<div class="tablewrap"><table><tr><th>Server</th><th>IP</th><th>State</th><th>Power</th></tr><tr><td colspan="4" class="empty">No VMs on this host.</td></tr></table></div>`
      : groups
          .map((g) => {
            const rows = g.servers
              .map((s) => {
                const full = byName.get(s.name);
                const uptime = full ? full.uptime : undefined;
                const forms = powerFormsHtml({ name: s.name, actionable: s.actionable });
                // ipsPending: first paint happens before the 20s+ adapter
                // scan lands; cells carry the VM name and the fill script
                // below swaps in the address (or "address unknown").
                const ip = ipsPending
                  ? `<span data-guest-ip="${escapeHtml(s.name)}"><span class="dim">resolving…</span></span>`
                  : s.ip === null ? `<span class="dim">address unknown</span>` : escapeHtml(s.ip);
                return `<tr><td><a href="/ops/vm?name=${encodeURIComponent(s.name)}">${escapeHtml(s.server)}</a></td><td>${ip}</td><td>${escapeHtml(s.state)}${uptime ? ` <span class="dim">(${escapeHtml(String(uptime))})</span>` : ""}</td><td class="actions">${forms}</td></tr>`;
              })
              .join("");
            return `<h3>${escapeHtml(g.label)}</h3><div class="tablewrap"><table><tr><th>Server</th><th>IP</th><th>State</th><th>Power</th></tr>${rows}</table></div>`;
          })
          .join("");
  const natSection =
    natError !== null && natError !== undefined
      ? `<p class="error">Could not read the forwarding table: ${escapeHtml(natError)}</p>`
      : unmappedPending
        ? `<p class="dim" id="unmapped">resolving forwarding table…</p>`
        : unmapped.length === 0
          ? `<p class="dim">No unmapped forwards: every forwarding-table row points at a current VM.</p>`
          : `<ul>${unmapped.map((f) => `<li>${escapeHtml(f.externalAddr)}:${f.externalPort} → ${escapeHtml(f.internalAddr)}:${f.internalPort}</li>`).join("")}</ul>`;
  const feed =
    activity.length === 0
      ? "<li>no recent activity</li>"
      : activity
          .map(
            (e) =>
              `<li class="activity-item">${escapeHtml(e.action)} — ${escapeHtml(e.target == null ? "" : String(e.target))} <span class="dim">${escapeHtml(e.at == null ? "" : String(e.at))}</span></li>`
          )
          .join("");
  const pager =
    activityPages > 1
      ? `<p class="dim">Page ${activityPage} of ${activityPages} (last 48 hours)${
          activityPage > 1 ? ` <a href="/ops?apage=${activityPage - 1}">Prev</a>` : ""
        }${
          activityPage < activityPages ? ` <a href="/ops?apage=${activityPage + 1}">Next</a>` : ""
        }</p>`
      : "";
  return `${banner}
<h2>Virtual machines</h2>
<p id="power-status" aria-live="polite"></p>
${vmTable}
<h2>Unmapped forwards</h2>
<p class="dim">Forwarding-table rows pointing at an address no VM currently has — usually a deleted VM's leftover.</p>
${natSection}
<h2>Recent activity</h2>
<ul id="activity">${feed}</ul>
${pager}
${modalHtml()}
${powerPageScriptHtml()}
${ipsPending ? guestIpsScriptHtml() : ""}
${LOADING_CLEAR}
</body></html>`;
}

// Async fill for first paint: the list table renders after Get-VM alone
// (the adapter scan can stall 20s+ per unreachable guest), then this
// fetches /ops/guest-ips and swaps the resolving cells for addresses —
// textContent only, so a hostile VM name can never become markup.
function guestIpsScriptHtml() {
  return `<script>
(function(){
fetch('/ops/guest-ips').then(function(res){if(!res.ok)throw new Error('status '+res.status);return res.json();}).then(function(p){
var ips=(p&&p.ips)||{};
Array.prototype.forEach.call(document.querySelectorAll('[data-guest-ip]'),function(el){
var name=el.getAttribute('data-guest-ip')||'';
var ip=Object.prototype.hasOwnProperty.call(ips,name)?ips[name]:undefined;
if(ip===undefined||ip===null||ip===''){el.innerHTML='<span class="dim">address unknown</span>';}
else{el.textContent=ip;}
});
var un=(p&&p.unmapped)||null;
var box=document.getElementById('unmapped');
if(box){
if(!Array.isArray(un)){box.textContent='Could not load the forwarding table.';return;}
if(un.length===0){box.innerHTML='<span class="dim">No unmapped forwards: every forwarding-table row points at a current VM.</span>';return;}
var ul=document.createElement('ul');
un.forEach(function(f){var li=document.createElement('li');li.textContent=f.externalAddr+':'+f.externalPort+' -> '+f.internalAddr+':'+f.internalPort;ul.appendChild(li);});
box.innerHTML='';box.appendChild(ul);
}
}).catch(function(){var box=document.getElementById('unmapped');if(box)box.textContent='Could not load the forwarding table.';});
})();
</script>`;
}

function renderOpsBody(vms, opts = {}) {
  return renderOpsTop(opts) + renderOpsRest(vms, opts);
}

function renderOpsPage(vms, opts = {}) {
  return renderOpsShell() + renderOpsBody(vms, opts);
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
//
// Self-update options (Task 2 defines these names; agent.js wires them):
// getUpdateInfo()/refreshUpdateInfo() return the cached check shape
// { current, latest, offline, update, checkedAt }; isBlocked() is true
// while an update runs elsewhere (power POSTs refuse 409); runningJobs()
// is true while a provision run is non-terminal (update POSTs refuse 409);
// spawnDetached(script, meta) detaches the updater (default: detached
// powershell.exe + unref); exitFn(code) exits after detaching (default:
// process.exit); execPath must be the SEA agent.exe or the update is
// refused as manual; taskName names the scheduled task (default:
// AGENT_TASK_NAME || "HyperVAgent"); fetchImpl/verifySpawnFn are the
// hermetic seams for discovery/download and --version boot checks;
// blockState ({ updateRunning }) is kept in sync when provided.
function createOpsApi({
  runPs,
  stateDir,
  log = () => {},
  getUpdateInfo,
  refreshUpdateInfo,
  isBlocked,
  runningJobs,
  spawnDetached,
  exitFn,
  execPath,
  taskName,
  // `interactive` overrides console auto-detection in tests; it only
  // decides the flag the detached updater receives (direct relaunch
  // fallback for console runs vs. scheduled-task restart). The updater
  // carries AGENT_INTERACTIVE_CONSOLE to the relaunched successor so a
  // detached child still idles on the setup page (see setup-ui).
  interactive,
  fetchImpl,
  verifySpawnFn,
  blockState,
  setupUrl,
  // Boot-probed host identity; see azure-env.js. Defaults to on-prem.
  azure,
  // Private-disk root for vm/delete: disks are removed only under
  // <imageDir>/private/ (per-VM copies); the shared cache beside it is
  // never mutated. Defaults to the state dir's images/ folder, mirroring
  // provision-ui's imageCacheDir convention.
  imageDir,
  // How long to wait for the detached updater's proof of life before
  // giving up and failing loudly (the old binary keeps running). The
  // default covers a cold spawn plus a slow disk; tests override it
  // with milliseconds.
  updateProofTimeoutMs = 60000,
  updateProofTickMs = 200,
  // Grace before the stillborn check below: a healthy updater needs a
  // moment to boot powershell and write its first transcript line.
  // Overridable for hermetic tests like the proof timeouts.
  updateLivenessGraceMs = 2000,
  // Cap for one guest app install (download + silent install in one guest
  // spawn). Overridable for hermetic tests; production waits 30 minutes.
  appInstallTimeoutMs,
  // Cap for one guarded guest-console command (single guest spawn).
  // Overridable for hermetic tests; production waits 120 seconds.
  guestExecTimeoutMs,
} = {}) {
  const jobs = new Map();
  const updateKeys = new Map();
  let counter = 0;
  // Display-read cache shared by every page and the fill endpoint, backed
  // by display-cache.json next to the state dir: preloaded on boot so a
  // restarted agent paints from disk, written through on every store so
  // each fresh scan updates what the next screen reads. In-flight promise
  // markers stay memory-only; TTLs still apply on read and busts still
  // drop entries. Deleting the file is always safe: it is pure cache and
  // the agent rebuilds it scan by scan.
  const psCache = new DisplayCache(stateDir);
  const imageDirResolved = imageDir || (stateDir ? path.join(stateDir, "images") : null);
  // Short-lived cache for the slowest fixed query (guest-address
  // enumeration stalls on unreachable guests). Display paths read
  // through it; validation and mutation paths use runPs directly.
  // Long-lived process: cap retained jobs, evicting the oldest insert
  // first so the map cannot grow without bound.
  const MAX_JOBS = 100;
  function evictOldestJobs() {
    while (jobs.size > MAX_JOBS) {
      const oldest = jobs.keys().next().value;
      jobs.delete(oldest);
      for (const [k, v] of updateKeys) {
        if (v === oldest) updateKeys.delete(k);
      }
    }
  }
  const getUpdateInfoFn =
    typeof getUpdateInfo === "function"
      ? getUpdateInfo
      : async () => ({ current: require("./version"), latest: null, offline: true, update: false, checkedAt: null });
  const refreshUpdateInfoFn = typeof refreshUpdateInfo === "function" ? refreshUpdateInfo : null;
  const runningJobsFn = typeof runningJobs === "function" ? runningJobs : () => false;
  const fetchImplFn = fetchImpl || globalThis.fetch;
  const taskNameStr = taskName || process.env.AGENT_TASK_NAME || "HyperVAgent";
  const execPathStr = execPath || process.execPath;
  const exitFnFn = typeof exitFn === "function" ? exitFn : (code) => process.exit(code);
  const spawnDetachedFn =
    typeof spawnDetached === "function"
      ? spawnDetached
      : (script) => {
          const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.unref();
          return child;
        };
  // Audit writes must never reject execute(): log-and-continue so the job
  // outcome is still recorded in memory even when the spool is unwritable.
  function safeAudit(entry) {
    try {
      appendAudit(stateDir, entry);
    } catch (err) {
      log(`audit write failed (continuing): ${err && err.message}`);
    }
  }

  function publicJob(j) {
    return { id: j.id, vmName: j.vmName, action: j.action, status: j.status, log: [...j.log] };
  }

  function publicUpdateJob(j) {
    return { id: j.id, action: j.action, status: j.status, log: [...j.log], from: j.from, to: j.to };
  }

  function hasRunningPower() {
    for (const j of jobs.values()) {
      if (j.action !== "upgrade" && j.status === "running") return true;
    }
    return false;
  }

  function hasRunningUpdate() {
    for (const j of jobs.values()) {
      if (j.action === "upgrade" && j.status === "running") return true;
    }
    return false;
  }

  async function execute(id) {
    const job = jobs.get(id);
    if (!job || job.running) return;
    job.running = true;
    try {
      const script = buildPowerScript(job.vmName, job.action, { allowSpaces: true });
      job.log.push(`powershell> ${script}`);
      const r = await runPs(script);
      job.log.push(String(r.stdout || ""));
      if (r.code !== 0) {
        job.status = "failed";
        job.log.push(`failed: ${r.stderr || `exit code ${r.code}`}`);
        safeAudit({ idempotencyKey: `${id}:failed`, action: "power.failed", target: job.vmName });
      } else {
        job.status = "done";
        job.log.push("done");
        safeAudit({ idempotencyKey: `${id}:done`, action: "power.done", target: job.vmName });
      }
    } catch (err) {
      job.status = "failed";
      job.log.push(`failed: ${err && err.message}`);
      safeAudit({ idempotencyKey: `${id}:failed`, action: "power.failed", target: job.vmName });
    } finally {
      job.running = false;
      // Power transitions can change guest addresses and VM states, so drop
      // every cached display scan (adapters host-wide and per-VM, plus the
      // VM list): the next page load re-reads once instead of serving the
      // pre-transition view for the full TTL.
      try {
        bustAdapterCache(psCache);
        psCache.delete(buildVmListScript());
      } catch {
        // cache hygiene only; the job outcome above is what matters
      }
    }
    log(`power ${job.action} ${job.vmName}: ${job.status}`);
  }

  async function executeUpdate(id) {
    const job = jobs.get(id);
    if (!job || job.running) return;
    job.running = true;
    if (blockState && typeof blockState === "object") blockState.updateRunning = true;
    try {
      job.log.push(`downloading hyperv-agent ${job.to}`);
      // Reinstalls pin the exact current version instead of taking the
      // max, so the same fetch-verify-swap pipeline doubles as an
      // on-demand updater test.
      const disc = job.reinstall
        ? await getReleaseAsset({ fetchImpl: fetchImplFn, version: job.to })
        : await getLatestContinuous({ fetchImpl: fetchImplFn });
      if (!disc || !disc.version || !disc.zipUrl || !disc.shaUrl) {
        throw new Error("no downloadable release found");
      }
      // The offer was cached at check time; the release may have advanced
      // since. Downloading would hash the old filename against new bytes,
      // so abort and ask for a fresh Check now instead.
      if (disc.version !== job.to) {
        throw new Error(`release changed since check (cached ${job.to}, latest is ${disc.version}) — press Check now and retry`);
      }
      // Stage in a temp dir, then move the verified candidate to a stable
      // path beside the state dir before spawning: the temp dir is removed
      // on both paths, while the detached updater keeps a candidate that
      // outlives this process (it runs after we exit).
      let tmpDir = null;
      let staged = null;
      const stagedCompanions = [];
      try {
        tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hv-update-"));
        const dl = await downloadAndVerify({
          version: job.to,
          zipUrl: disc.zipUrl,
          shaUrl: disc.shaUrl,
          fetchImpl: fetchImplFn,
          tmpDir,
        });
        await verifyBoot(dl.exePath, job.to, verifySpawnFn);
        job.log.push("verified");
        staged = path.join(stateDir, "agent.exe.new");
        await fs.promises.copyFile(dl.exePath, staged);
        // Companion files ride the same staging: verified zip bytes copied
        // to stable paths beside the state dir for the updater to move in
        // place. A name outside the plain-file allowlist is never staged.
        const incoming = Array.isArray(dl.companions) ? dl.companions : [];
        for (const c of incoming) {
          if (!c || typeof c.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(c.name)) continue;
          if (typeof c.path !== "string" || !c.path) continue;
          const dest = path.join(stateDir, `${c.name}.new`);
          await fs.promises.copyFile(c.path, dest);
          stagedCompanions.push({ name: c.name, stagedPath: dest });
        }
        await fs.promises.rm(tmpDir, { recursive: true, force: true });
        tmpDir = null;
        try {
          saveUpgradeResult(stateDir, { from: job.from, to: job.to, at: new Date().toISOString(), restart: "pending" });
        } catch (err) {
          throw new Error(`cannot write upgrade-result.json: ${err && err.message}`);
        }
        // The agent can never replace its own binary on Windows (the
        // running image is locked, so an in-process rename always fails
        // with EPERM) — every run, interactive or not, hands the swap to
        // the detached updater below: the agent exits, the updater waits
        // for the PID to go away, swaps, verify-boots, and restarts via
        // the scheduled task (or a direct relaunch for console runs).
        const interactiveRun = typeof interactive === "boolean" ? interactive : isInteractiveConsole();
        const script = buildUpdaterScript({
          pid: process.pid,
          currentExe: execPathStr,
          candidateExe: staged,
          taskName: taskNameStr,
          interactive: interactiveRun,
          stateDir,
          fromVersion: job.from,
          toVersion: job.to,
          runId: job.id,
          companions: stagedCompanions,
        });
        job.log.push("spawning updater");
        const updaterChild = await spawnDetachedFn(script, {
          currentExe: execPathStr,
          candidateExe: staged,
          companions: stagedCompanions,
          taskName: taskNameStr,
          from: job.from,
          to: job.to,
          stateDir,
        });
        // The pid lets the operator correlate with the host (Task Manager,
        // Defender protection history) when the updater never reports back.
        const updaterPid = updaterChild && typeof updaterChild.pid === "number" ? updaterChild.pid : null;
        if (updaterPid !== null) job.log.push(`spawning updater pid ${updaterPid}`);
        let spawnError = null;
        if (updaterChild && typeof updaterChild.on === "function") {
          try {
            updaterChild.on("error", (err) => {
              spawnError = err;
            });
          } catch {
            // listener best-effort only; the liveness check below still applies
          }
        }
        // Brief grace, then liveness: a stillborn updater (blocked or killed
        // before its first line, so upgrade.log never appears) must fail
        // fast with a precise error instead of burning the full proof
        // timeout on a mystery message.
        await new Promise((r) => setTimeout(r, updateLivenessGraceMs));
        if (spawnError) {
          throw new Error(`updater failed to start: ${spawnError && spawnError.message ? spawnError.message : spawnError}`);
        }
        const updaterExit = updaterChild && typeof updaterChild.exitCode === "number" ? updaterChild.exitCode : null;
        if (updaterExit !== null) {
          throw new Error(
            `updater process exited immediately with code ${updaterExit} (likely blocked) before writing its proof-of-life transcript; check Defender protection history for a blocked powershell launch`
          );
        }
        // Do not relinquish the running agent until the detached updater
        // proves it is alive: a silently dead updater used to strand the
        // host with no agent and a stuck "pending" marker. A timeout here
        // fails the job loudly and the old binary keeps running.
        job.log.push("waiting for updater proof of life");
        await waitForUpdaterStart({
          readLog: async () => {
            try {
              return fs.readFileSync(path.join(stateDir, "upgrade.log"), "utf8");
            } catch {
              return "";
            }
          },
          runId: job.id,
          timeoutMs: updateProofTimeoutMs,
          tickMs: updateProofTickMs,
        });
      } catch (err) {
        if (tmpDir) {
          try {
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
          } catch {
            // staging cleanup is best-effort; the job failure below is what matters
          }
        }
        if (staged) {
          try {
            await fs.promises.rm(staged, { force: true });
          } catch {
            // staging cleanup is best-effort; the job failure below is what matters
          }
        }
        for (const c of stagedCompanions) {
          try {
            await fs.promises.rm(c.stagedPath, { force: true });
          } catch {
            // staging cleanup is best-effort; the job failure below is what matters
          }
        }
        throw err;
      }
      job.status = "done";
      job.log.push("restarting");
      safeAudit({ idempotencyKey: `${id}:done`, action: "upgrade.done", target: "hyperv-agent", from: job.from, to: job.to });
      log(`upgrade ${job.from} -> ${job.to}: done`);
      try {
        exitFnFn(0);
      } catch {
        // test fakes must never throw; production exits here
      }
    } catch (err) {
      job.status = "failed";
      job.log.push(`failed: ${err && err.message}`);
      safeAudit({
        idempotencyKey: `${id}:failed`,
        action: "upgrade.failed",
        target: "hyperv-agent",
        from: job.from,
        to: job.to,
      });
      try {
        saveUpgradeResult(stateDir, {
          from: job.from,
          to: job.to,
          at: new Date().toISOString(),
          restart: "failed",
          error: err && err.message,
        });
      } catch {
        // marker best-effort only; the job status already records the failure
      }
      log(`upgrade ${job.from} -> ${job.to}: failed (${err && err.message})`);
    } finally {
      job.running = false;
      if (blockState && typeof blockState === "object") blockState.updateRunning = false;
    }
  }

  // URL app install in the guest: one PowerShell Direct spawn downloads
  // $env:APP_URL to $env:TEMP\<fileName> and runs it silently; the URL,
  // args, and guest password all ride child-process env, never the script
  // text or any log. Exit 3010 (msiexec reboot-required) counts as done
  // with a note; any other non-zero exit, download failure, or spawn error
  // fails loudly with the stderr tail. A stuck guest fails on the
  // 30-minute race timeout instead of parking the job forever. The timer
  // is injectable for hermetic tests, always cleared, and unrefd so it
  // never holds the test process open.
  async function executeAppInstall(id) {
    const job = jobs.get(id);
    if (!job || job.running) return;
    job.running = true;
    const timeoutMs =
      typeof appInstallTimeoutMs === "number" && Number.isFinite(appInstallTimeoutMs) && appInstallTimeoutMs > 0
        ? appInstallTimeoutMs
        : APP_INSTALL_TIMEOUT_MS;
    let timer = null;
    try {
      let script;
      try {
        script = buildAppInstallScript({ vm: job.vmName, user: job.user, fileName: job.fileName });
      } catch (err) {
        job.status = "failed";
        job.log.push(`failed: ${job.fileName} install failed: ${(err && err.message) || String(err)}`);
        safeAudit({ idempotencyKey: `${id}:failed`, action: "app-install.failed", target: job.vmName });
        return;
      }
      job.log.push(`installing ${job.fileName} on ${job.vmName}`);
      const run = runPs(script, { HYPERV_GUEST_PASSWORD: job.password, APP_URL: job.url, APP_ARGS: job.args });
      const r = await Promise.race([
        run,
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `install timed out after ${timeoutMs >= 60000 ? `${Math.round(timeoutMs / 60000)} minutes` : `${timeoutMs}ms`}`
                )
              ),
            timeoutMs
          );
          if (timer && typeof timer.unref === "function") timer.unref();
        }),
      ]);
      if (!r || typeof r.code !== "number") {
        throw new Error("install spawn returned no exit code");
      }
      if (r.code === 0 || r.code === 3010) {
        job.status = "done";
        job.log.push(
          r.code === 3010
            ? `done: ${job.fileName} installed (exit code 3010, reboot required)`
            : `done: ${job.fileName} installed (exit code 0)`
        );
        safeAudit({ idempotencyKey: `${id}:done`, action: "app-install.done", target: job.vmName });
      } else {
        const tail = redactInstallUrl(installTail(r.stderr), job.url, job.fileName);
        job.status = "failed";
        job.log.push(`failed: ${job.fileName} install failed with exit code ${r.code}${tail ? `: ${tail}` : ""}`);
        safeAudit({ idempotencyKey: `${id}:failed`, action: "app-install.failed", target: job.vmName });
      }
    } catch (err) {
      const msg = redactInstallUrl((err && err.message) || String(err), job.url, job.fileName);
      job.status = "failed";
      job.log.push(`failed: ${job.fileName} install failed: ${msg}`);
      safeAudit({ idempotencyKey: `${id}:failed`, action: "app-install.failed", target: job.vmName });
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        delete job.password;
        delete job.url;
        delete job.args;
      } catch {
        // memory hygiene only; the job outcome above is what matters
      }
      job.running = false;
    }
    log(`app-install ${job.fileName} on ${job.vmName}: ${job.status}`);
  }

  // Guarded guest console: runs the operator's fixed-form command in ONE
  // guest over PowerShell Direct with the stored credential. The command
  // rides env (never interpolated); outputs land in the job log, password
  // and raw command are wiped in `finally`. 120s race timeout.
  async function executeGuestExec(id) {
    const job = jobs.get(id);
    if (!job || job.running) return;
    job.running = true;
    const timeoutMs =
      typeof guestExecTimeoutMs === "number" && Number.isFinite(guestExecTimeoutMs) && guestExecTimeoutMs > 0
        ? guestExecTimeoutMs
        : GUEST_COMMAND_TIMEOUT_MS;
    let timer = null;
    try {
      const script = buildGuestExecScript({ vm: job.vmName, user: job.user });
      job.log.push(`running on ${job.vmName}: ${job.commandSummary}`);
      const run = runPs(script, { HYPERV_GUEST_PASSWORD: job.password, APP_COMMAND: job.command });
      const r = await Promise.race([
        run,
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `command timed out after ${timeoutMs >= 60000 ? `${Math.round(timeoutMs / 60000)} minutes` : `${timeoutMs}ms`}`
                )
              ),
            timeoutMs
          );
          if (timer && typeof timer.unref === "function") timer.unref();
        }),
      ]);
      if (!r || typeof r.code !== "number") {
        throw new Error("console spawn returned no exit code");
      }
      const outTail = guestExecTail(r.stdout);
      if (r.code === 0) {
        job.status = "done";
        job.log.push(`done${outTail ? `: ${outTail}` : ""}`);
        safeAudit({ idempotencyKey: `${id}:done`, action: "guest-exec.done", target: job.vmName });
      } else {
        const tail = guestExecTail(r.stderr) || outTail;
        job.status = "failed";
        job.log.push(`failed with exit code ${r.code}${tail ? `: ${tail}` : ""}`);
        safeAudit({ idempotencyKey: `${id}:failed`, action: "guest-exec.failed", target: job.vmName });
      }
    } catch (err) {
      job.status = "failed";
      job.log.push(`failed: ${(err && err.message) || String(err)}`);
      safeAudit({ idempotencyKey: `${id}:failed`, action: "guest-exec.failed", target: job.vmName });
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        delete job.password;
        delete job.command;
      } catch {
        // memory hygiene only; the job outcome above is what matters
      }
      job.running = false;
    }
    log(`guest-exec on ${job.vmName}: ${job.status}`);
  }

  const api = {
    jobs,
    // Boot-time host identity (Azure VM vs on-prem), probed once in
    // agent.js. Unused by current endpoints; the NSG-allow work reads it
    // to scope rules to this host's own NIC.
    azure: azure && typeof azure === "object" ? azure : { isAzure: false },
    async handle(req, res) {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/ops") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.write(renderOpsShell());
        // First paint is the client-grouped VM list, which needs Get-VM
        // alone: the NetNat dump takes seconds on a loaded host and the
        // adapter scan stalls 20s+ per unreachable guest. Both are warmed
        // here without blocking (shared display caches) and the IP cells
        // plus the unmapped section fill in from /ops/guest-ips when they
        // land. NSG/LB detail stays on the VM page, never on this list.
        const vmsPromise = cachedListVms(runPs, psCache);
        cachedRun(runPs, psCache, buildNetNatScript()).catch(() => {});
        cachedRun(runPs, psCache, buildAdaptersScript(), ADAPTER_DISPLAY_TTL_MS).catch(() => {});
        let updateInfo = null;
        try {
          updateInfo = await getUpdateInfoFn();
        } catch {
          updateInfo = null;
        }
        let upgradeResult = null;
        try {
          upgradeResult = loadUpgradeResult(stateDir);
        } catch {
          upgradeResult = null;
        }
        res.write(renderOpsTop({ update: updateInfo, upgradeResult, setupUrl: typeof setupUrl === "string" ? setupUrl : null, azure }));
        let vms = [];
        let error = null;
        try {
          vms = await vmsPromise;
        } catch (err) {
          error = err && err.message ? err.message : String(err);
        }
        const activityAll = loadRecentAudit(stateDir);
        const perPage = 10;
        const pages = Math.max(1, Math.ceil(activityAll.length / perPage));
        let activityPage = parseInt(url.searchParams.get("apage"), 10);
        if (!Number.isSafeInteger(activityPage) || activityPage < 1) activityPage = 1;
        if (activityPage > pages) activityPage = pages;
        const activity = activityAll.slice((activityPage - 1) * perPage, activityPage * perPage);
        const rest = error
          ? renderOpsRest(vms, { error, activity, activityPage, activityPages: pages, unmapped: [], natError: "VM list unavailable; forwarding-table rows not matched." })
          : renderOpsRest(vms, { activity, activityPage, activityPages: pages, unmapped: [], unmappedPending: true, guestIps: null, ipsPending: true });
        res.write(rest);
        res.end();
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/guest-ips") {
        // Fill endpoint for the list page's first paint: guest IPs per VM
        // plus unmapped forwarding rows. Same display caches the page
        // warms, so repeat views rarely spawn; validation paths still read
        // fresh via runPs and never touch this.
        let pp;
        let ad;
        try {
          [pp, ad] = await Promise.all([
            cachedRun(runPs, psCache, buildNetNatScript()),
            cachedRun(runPs, psCache, buildAdaptersScript(), ADAPTER_DISPLAY_TTL_MS),
          ]);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "scan failed" }));
          return true;
        }
        if (!pp || pp.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `forwarding table: ${String((pp && pp.stderr) || `exit code ${pp && pp.code}`).slice(0, 200)}` }));
          return true;
        }
        if (!ad || ad.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `adapters: ${String((ad && ad.stderr) || `exit code ${ad && ad.code}`).slice(0, 200)}` }));
          return true;
        }
        let table;
        try {
          const raw = String(ad.stdout || "").trim();
          table = adaptersTable(JSON.parse(raw === "" ? "[]" : raw));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `adapters: unreadable JSON (${(err && err.message) || err})`.slice(0, 200) }));
          return true;
        }
        // Unmapped without a Get-VM round trip: a forward is claimed when
        // some live guest holds its internal address. The adapter table
        // only contains live VMs, so values-inclusion matches the join the
        // detail page does with matchNetNat.
        const liveIps = new Set(Object.values(table));
        const unmapped = parseNetNat(pp.stdout).filter((f) => !liveIps.has(f.internalAddr));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ips: table, unmapped }));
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
        if (hasRunningUpdate()) {
          res.writeHead(409, { "Content-Type": "text/plain" });
          res.end("update in progress");
          return true;
        }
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
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        let valid;
        try {
          // Standalone host operator: fleet names contain spaces, which are
          // safe inside the single-quoted embedding. Quotes, separators and
          // expansions stay rejected (see allowlist).
          valid = validatePower({ vmName: form.vmName, action: form.action }, { allowSpaces: true });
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
        evictOldestJobs();
        appendAudit(stateDir, { idempotencyKey: `${id}:start`, action: "power.start", target: valid.vmName });
        void execute(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/power-status") {
        const id = url.searchParams.get("id") || "";
        const job = jobs.get(id);
        if (!job || job.action === "upgrade") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown job" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(publicJob(job)));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/check-updates") {
        let info = null;
        try {
          info = refreshUpdateInfoFn ? await refreshUpdateInfoFn() : await getUpdateInfoFn();
        } catch {
          info = null;
        }
        if (!info || typeof info !== "object") {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("update status unknown");
          return true;
        }
        const out = {
          checkedAt: info.checkedAt == null ? null : info.checkedAt,
          current: info.current == null ? null : info.current,
          latest: info.latest == null ? null : info.latest,
          offline: Boolean(info.offline),
          update: Boolean(info.update),
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/update") {
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const key = String(form.idempotencyKey == null ? "" : form.idempotencyKey);
        if (key === "") {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("missing idempotencyKey");
          return true;
        }
        if (updateKeys.has(key)) {
          const existingId = updateKeys.get(key);
          if (jobs.has(existingId)) {
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: existingId }));
            return true;
          }
          updateKeys.delete(key);
        }
        if (hasRunningUpdate()) {
          res.writeHead(409, { "Content-Type": "text/plain" });
          res.end("update already running");
          return true;
        }
        let info = null;
        try {
          info = await getUpdateInfoFn();
        } catch {
          info = null;
        }
        if (!info || info.offline) {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("update status unknown (never checked or offline)");
          return true;
        }
        const reinstall = String((form && form.reinstall) || "") === "1";
        let to;
        if (reinstall) {
          if (info.current == null || info.current === "") {
            res.writeHead(503, { "Content-Type": "text/plain" });
            res.end("update status unknown (never checked or offline)");
            return true;
          }
          to = String(info.current);
        } else {
          if (info.latest == null) {
            res.writeHead(503, { "Content-Type": "text/plain" });
            res.end("update status unknown (never checked or offline)");
            return true;
          }
          if (!isNewer(info.current, info.latest)) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end("no update available");
            return true;
          }
          to = info.latest;
        }
        const base = String(execPathStr == null ? "" : execPathStr).split(/[\\/]/).pop();
        if (base !== "agent.exe") {
          res.writeHead(409, { "Content-Type": "text/plain" });
          res.end(`manual update required: not running agent.exe (see ${RELEASE_PAGE})`);
          return true;
        }
        let externalBusy = false;
        try {
          externalBusy = Boolean(await runningJobsFn());
        } catch {
          externalBusy = false;
        }
        if (hasRunningPower() || externalBusy) {
          res.writeHead(409, { "Content-Type": "text/plain" });
          res.end("another job is running");
          return true;
        }
        counter += 1;
        const id = `update-${Date.now().toString(36)}-${counter}`;
        const job = { id, action: "upgrade", status: "running", log: [], from: info.current, to, running: false, reinstall };
        jobs.set(id, job);
        evictOldestJobs();
        updateKeys.set(key, id);
        safeAudit({ idempotencyKey: `${id}:start`, action: "upgrade.start", target: "hyperv-agent", from: job.from, to: job.to });
        void executeUpdate(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/update-status") {
        const id = url.searchParams.get("id") || "";
        const job = jobs.get(id);
        if (!job || job.action !== "upgrade") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown job" }));
          return true;
        }
        let status = job.status;
        const log = [...job.log];
        if (status === "done") {
          let marker = null;
          try {
            marker = loadUpgradeResult(stateDir);
          } catch {
            marker = null;
          }
          if (!marker) {
            status = "failed";
            log.push("missing upgrade-result.json");
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: job.id, action: job.action, status, log, from: job.from, to: job.to }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/vm") {
        const name = url.searchParams.get("name") || "";
        if (!VM_NAME_RE_SPACED.test(name)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: name must match ${VM_NAME_RE_SPACED.source}`);
          return true;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.write(renderOpsVmShell(name));
        // The detail page needs this VM's guest IP only: a targeted scan
        // stays fast while a host-wide one stalls on every other
        // unreachable guest. NetNat stays fresh (cheap, and attribution
        // must reflect the latest mapping).
        const [vmsSettled, ppSettled, adSettled] = await Promise.allSettled([
          cachedListVms(runPs, psCache),
          runPs(buildNetNatScript()),
          cachedRun(runPs, psCache, buildVmAdaptersScript(name), ADAPTER_DISPLAY_TTL_MS),
        ]);
        if (vmsSettled.status !== "fulfilled") {
          const msg =
            vmsSettled.reason && vmsSettled.reason.message ? vmsSettled.reason.message : String(vmsSettled.reason);
          res.write(`<p class="error">Could not list VMs: ${escapeHtml(msg)}</p>${LOADING_CLEAR}</body></html>`);
          res.end();
          return true;
        }
        const vms = vmsSettled.value;
        const vm = vms.find((v) => v.name === name);
        if (!vm) {
          res.write(`<p class="error">unknown VM: ${escapeHtml(name)}</p>${LOADING_CLEAR}</body></html>`);
          res.end();
          return true;
        }
        const nat = readNatInputs(vms, ppSettled, adSettled);
        const rows = nat.byVm.get(name) || [];
        const record = validRecord(loadNatMap(stateDir)[name]);
        const guestPorts = loadGuestOps(stateDir).ports || {};
        const allExternalPorts = [...nat.byVm.values(), nat.unmapped || []].flat().map((f) => f.externalPort);
        // NSG coverage for the forwards table: which of this VM's managed
        // rules (AA-<name>-TCP/UDP) covers each mapped port (Azure hosts
        // only; best effort, cached reads). null means unknown — rows render
        // "unknown", never a wrong state. nsgForeign names a pre-existing
        // non-managed rule that already allows the port (display only —
        // writes still go to this VM's managed pair alone). nsgManaged
        // previews both managed rules for the sync section, including the
        // exact name to be created when absent.
        let nsgCoverage = null;
        let nsgForeign = null;
        let nsgManaged = null;
        let nsgName = "";
        const azureHost = !!(azure && azure.isAzure === true);
        // NSG and LB discovery are independent read-only scans that each
        // cost several sequential az calls (~2-4s apiece on the host), so
        // they run concurrently and each degrades to its own null section
        // on failure instead of failing the page. Identity lookups cache
        // an hour, lists/shows five minutes (busted on every write).
        let nsgSettled = null;
        let lbSettled = null;
        if (azureHost) {
          [nsgSettled, lbSettled] = await Promise.allSettled([
            readHostNsg(azureDisplayRun(runPs, psCache), azure),
            readHostLbTargets(azureDisplayRun(runPs, psCache), azure),
          ]);
        }
        if (nsgSettled !== null) {
          if (nsgSettled.status === "fulfilled") {
            const host = nsgSettled.value;
            const rules = Array.isArray(host.rules) ? host.rules : [];
            nsgName = typeof host.nsgName === "string" ? host.nsgName : "";
            nsgCoverage = {};
            nsgForeign = {};
            nsgManaged = {};
            for (const proto of ["TCP", "UDP"]) {
              const ruleName = azureAgentRuleName(name, proto);
              nsgManaged[proto] = {
                rule: ruleName,
                exists: rules.some((r) => r && r.name === ruleName),
                covered: [],
                missing: [],
              };
            }
            for (const f of rows) {
              const proto = String((f && f.protocol) || "TCP").toUpperCase() === "UDP" ? "UDP" : "TCP";
              const st = azurePortNsgState(rules, f.externalPort, proto, nsgManaged[proto].rule);
              nsgCoverage[`${st.proto}:${f.externalPort}`] = st.coveredBy || "";
              nsgForeign[`${st.proto}:${f.externalPort}`] = st.allowedBy || "";
              if (st.coveredBy) nsgManaged[st.proto].covered.push(f.externalPort);
              else nsgManaged[st.proto].missing.push(f.externalPort);
            }
          } else {
            nsgCoverage = null;
            nsgForeign = null;
            nsgManaged = null;
            nsgName = "";
          }
        }
        // Load-balancer inbound NAT rules targeting this host (Azure only;
        // best effort, cached reads). Joined against this VM's rows for the
        // relationship view; rows mapped on other VMs are left to their own
        // pages, rows mapped nowhere are flagged actionable.
        let lbRows = null;
        let lbError = null;
        let lbStats = null;
        let lbFrontends = null;
        let lbList = null;
        if (lbSettled !== null) {
          if (lbSettled.status === "fulfilled") {
            const found = lbSettled.value;
            lbStats = { lbs: found.lbs, rules: found.rulesSeen };
            lbFrontends = found.frontends;
            lbList = found.loadBalancers;
            lbRows = found.targets
              .map((t) => {
                const mine = rows.find((f) => f.externalPort === t.backendPort && (t.protocol === "All" || String(f.protocol || "TCP").toUpperCase() === t.protocol));
                return {
                  lb: t.lb,
                  lbId: t.lbId,
                  rule: t.rule,
                  frontend: t.frontend,
                  frontendIp: t.frontendIp,
                  frontendPort: t.frontendPort,
                  backendPort: t.backendPort,
                  protocol: t.protocol,
                  guest: mine ? `${mine.internalAddr}:${mine.internalPort}` : null,
                  mapped: allExternalPorts.includes(t.backendPort),
                };
              })
              .filter((r) => r.guest !== null || !r.mapped);
          } else {
            lbRows = null;
            lbError = String((lbSettled.reason && lbSettled.reason.message) || lbSettled.reason).slice(0, 200);
          }
        }
        // This VM's stored guest credential (set on this page only).
        const storedCred = (loadGuestOps(stateDir).adminCredentials || {})[name];
        const credential = storedCred && typeof storedCred.user === "string" && storedCred.user !== ""
          ? { set: true, user: storedCred.user, updatedAt: typeof storedCred.updatedAt === "string" ? storedCred.updatedAt : null }
          : { set: false, user: "", updatedAt: null };
        res.write(
          renderOpsVmBody(vm, {
            guestIp: nat.table[name],
            rows,
            credential,
            record,
            natError: nat.natError,
            ports: Array.isArray(guestPorts[name]) ? guestPorts[name] : [],
            nsgCoverage,
            nsgForeign,
            nsgManaged,
            nsgName,
            azureHost,
            azure,
            lbRows,
            lbError,
            lbStats,
            lbFrontends,
            lbList,
          })
        );
        res.end();
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/public-ip") {
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: vmName must match ${VM_NAME_RE_SPACED.source}`);
          return true;
        }
        const rawIp = form.publicIp === undefined || form.publicIp === null ? "" : String(form.publicIp).trim();
        let publicPort = 3389;
        if (rawIp !== "") {
          try {
            validateIpv4(rawIp, "publicIp");
          } catch (err) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end(`invalid input: ${err && err.message}`);
            return true;
          }
          const rawPort = form.publicPort === undefined || form.publicPort === null ? "" : String(form.publicPort).trim();
          if (rawPort !== "") {
            if (!/^\d+$/.test(rawPort)) {
              res.writeHead(400, { "Content-Type": "text/plain" });
              res.end("invalid input: publicPort must be an integer 1-65535");
              return true;
            }
            const n = Number(rawPort);
            if (!Number.isSafeInteger(n) || n < 1 || n > 65535) {
              res.writeHead(400, { "Content-Type": "text/plain" });
              res.end("invalid input: publicPort must be an integer 1-65535");
              return true;
            }
            publicPort = n;
          }
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`could not list VMs: ${err && err.message ? err.message : String(err)}`);
          return true;
        }
        if (!vms.some((v) => v.name === vmName)) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("unknown VM");
          return true;
        }
        counter += 1;
        const id = `nat-${Date.now().toString(36)}-${counter}`;
        if (rawIp === "") {
          const map = loadNatMap(stateDir);
          if (map[vmName] !== undefined) {
            delete map[vmName];
            saveNatMap(stateDir, map);
          }
          safeAudit({ idempotencyKey: `${id}:cleared`, action: "nat.cleared", target: vmName });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, cleared: true }));
          return true;
        }
        const map = loadNatMap(stateDir);
        map[vmName] = { publicIp: rawIp, publicPort };
        saveNatMap(stateDir, map);
        safeAudit({ idempotencyKey: `${id}:recorded`, action: "nat.recorded", target: vmName });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, publicIp: rawIp, publicPort }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/ports") {
        // Per-VM port watchlist backing the VM page's Port health section:
        // full replace from repeated `ports` keys; absent keys clear the
        // entry. Unknown VM names are accepted (a watchlist may precede its
        // VM); the page only renders entries for VMs that exist. No spawn
        // here — validation (400) runs before the file write.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: vmName must match ${VM_NAME_RE_SPACED.source}`);
          return true;
        }
        // querystring.parse yields a string for one key and an array for
        // repeated keys; a single key may itself carry a comma-joined list
        // (URLSearchParams stringifies an array value), so split on commas
        // before validating each port.
        const rawValues = form.ports === undefined ? null : Array.isArray(form.ports) ? form.ports : [form.ports];
        let ports = [];
        if (rawValues !== null) {
          for (const v of rawValues) {
            for (const piece of String(v).split(",")) {
              const t = piece.trim();
              if (!/^\d+$/.test(t)) {
                res.writeHead(400, { "Content-Type": "text/plain" });
                res.end("invalid input: ports must be integers 1-65535");
                return true;
              }
              const n = Number(t);
              if (!Number.isSafeInteger(n) || n < 1 || n > 65535) {
                res.writeHead(400, { "Content-Type": "text/plain" });
                res.end("invalid input: ports must be integers 1-65535");
                return true;
              }
              if (!ports.includes(n)) ports.push(n);
            }
          }
          ports = ports.slice(0, 20);
        }
        const ops = loadGuestOps(stateDir);
        const next = { ...(ops.ports || {}) };
        if (rawValues === null || ports.length === 0) {
          delete next[vmName];
        } else {
          next[vmName] = ports;
        }
        saveGuestOps(stateDir, { ports: next, adminCredentials: ops.adminCredentials });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rawValues === null || ports.length === 0 ? { ok: true, cleared: true } : { ok: true, ports }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/guest-password/set") {
        // Per-VM encrypted admin credential: the username + password pair
        // this VM's guest installs and guest commands use. The user keeps
        // the guest-step gate (non-empty, no quotes/separators/backtick);
        // the password is DPAPI-protected via child env only and stored as
        // { user, enc, updatedAt } under the VM's name. The value is never
        // rendered, logged, or audited — audits name the VM only.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: vmName must match ${VM_NAME_RE_SPACED.source}`);
          return true;
        }
        const rawUser = form.user === undefined || form.user === null ? "" : String(form.user);
        const user = rawUser.trim();
        if (user === "" || /["';\r\n`]/.test(user)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid input: user is required (no quotes, separators, or newlines)");
          return true;
        }
        const password = form.password === undefined || form.password === null ? "" : String(form.password);
        if (password === "") {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid input: password is required");
          return true;
        }
        let blob;
        try {
          blob = await protectAdminPassword(runPs, password);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(`could not protect password: ${err && err.message ? err.message : String(err)}`);
          return true;
        }
        // Clone-on-set: build a fresh record and fresh maps, never mutate
        // the objects loadGuestOps returned (they are shared by reference).
        const ops = loadGuestOps(stateDir);
        const record = { user, enc: blob, updatedAt: new Date().toISOString() };
        saveGuestOps(stateDir, { ports: { ...(ops.ports || {}) }, adminCredentials: { ...(ops.adminCredentials || {}), [vmName]: record } });
        counter += 1;
        const id = `gpw-${Date.now().toString(36)}-${counter}`;
        safeAudit({ idempotencyKey: `${id}:set`, action: "guest-password.set", target: vmName });
        log(`guest password set for ${user} on ${vmName}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/guest-password/clear") {
        // Drop this VM's stored pair; the operator re-enters it on demand.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: vmName must match ${VM_NAME_RE_SPACED.source}`);
          return true;
        }
        const ops = loadGuestOps(stateDir);
        const next = { ...(ops.adminCredentials || {}) };
        const had = Object.prototype.hasOwnProperty.call(next, vmName);
        delete next[vmName];
        saveGuestOps(stateDir, { ports: { ...(ops.ports || {}) }, adminCredentials: next });
        counter += 1;
        const id = `gpw-${Date.now().toString(36)}-${counter}`;
        safeAudit({ idempotencyKey: `${id}:clear`, action: "guest-password.clear", target: vmName });
        log(`guest password cleared for ${vmName}${had ? "" : " (nothing was stored)"}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, cleared: true }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/nat") {
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("unreadable form");
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: vmName must match ${VM_NAME_RE_SPACED.source}`);
          return true;
        }
        const intOrNull = (v) => {
          const t = v === undefined || v === null ? "" : String(v).trim();
          if (t === "") return null;
          if (!/^\d+$/.test(t)) return NaN;
          return Number(t);
        };
        const extPort = intOrNull(form.externalPort);
        if (!Number.isInteger(extPort) || extPort < 1 || extPort > 65535) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid input: externalPort must be an integer 1-65535");
          return true;
        }
        let intPort = intOrNull(form.internalPort);
        if (intPort === null || Number.isNaN(intPort)) {
          if (form.internalPort !== undefined && String(form.internalPort).trim() !== "") {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end("invalid input: internalPort must be an integer 1-65535");
            return true;
          }
          intPort = 3389;
        }
        if (!Number.isInteger(intPort) || intPort < 1 || intPort > 65535) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid input: internalPort must be an integer 1-65535");
          return true;
        }
        const proto = form.protocol === undefined || form.protocol === null || String(form.protocol).trim() === "" ? "TCP" : String(form.protocol).trim().toUpperCase();
        if (proto !== "TCP" && proto !== "UDP") {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("invalid input: protocol must be TCP or UDP");
          return true;
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === vmName);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let table = {};
        try {
          const ad = await runPs(buildAdaptersScript());
          if (ad.code !== 0) throw new Error(ad.stderr || `exit code ${ad.code}`);
          table = adaptersTable(JSON.parse(String(ad.stdout || "").trim() === "" ? "[]" : ad.stdout));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read adapters: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const guestIp = table[vmName];
        if (typeof guestIp !== "string" || guestIp === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "VM has no guest address: cannot map a forward to it" }));
          return true;
        }
        let natNames;
        try {
          natNames = await listNatNames(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "nat list failed" }));
          return true;
        }
        if (!Array.isArray(natNames) || natNames.length !== 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `ambiguous host NAT (found ${(natNames || []).join(", ") || "none"}): this page maps through exactly one host NAT` }));
          return true;
        }
        let forwards = [];
        try {
          const fr = await runPs(buildNetNatScript());
          if (fr.code !== 0) throw new Error(fr.stderr || `exit code ${fr.code}`);
          forwards = parseNetNat(fr.stdout);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read forwarding table: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const clash = forwards.find((f) => f.externalAddr === EXTERNAL_ADDR && f.externalPort === extPort && (f.protocol || "TCP") === proto);
        if (clash) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `already mapped: ${EXTERNAL_ADDR}:${extPort}/${proto} points at ${clash.internalAddr}:${clash.internalPort}` }));
          return true;
        }
        // A host listener owns the port: the mapping would lose to it, so
        // refuse loudly instead of standing up a dead forward. NAT-table
        // misses (query failure) fall through to the mapping attempt, which
        // fails loudly on its own if the port really is busy.
        try {
          const lr = await runPs(buildHostListenerScript());
          if (lr && lr.code === 0 && parseHostListeners(lr.stdout).includes(extPort)) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `port in use on this host: ${EXTERNAL_ADDR}:${extPort} already has a listener` }));
            return true;
          }
        } catch {
          // fall through to the mapping attempt below
        }
        let script;
        try {
          script = buildAddNetNatScript({ natName: natNames[0], protocol: proto, externalAddr: EXTERNAL_ADDR, externalPort: extPort, internalAddr: guestIp, internalPort: intPort });
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: ${err && err.message}`);
          return true;
        }
        const done = await runPs(script);
        if (done.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: done.stderr || `exit code ${done.code}` }));
          return true;
        }
        const id = `nat-${Date.now().toString(36)}-${(counter += 1)}`;
        safeAudit({ idempotencyKey: `${id}:created`, action: "nat.created", target: vmName });
        log(`nat add ${EXTERNAL_ADDR}:${extPort}/${proto} -> ${guestIp}:${intPort} for ${vmName}`);
        bustAzureDisplayCache(psCache);
        // Azure-hosted host: the mapped port is only reachable externally
        // if the host NIC's NSG allows it. Best effort AFTER the local
        // forward stands — LAN use must never break on Azure hiccups; the
        // outcome rides along in the response for the page to surface.
        // This VM's forwards (plus the new one) reconcile its own
        // AA-<vm>-TCP/UDP pair; other VMs' pairs are left untouched.
        let nsg = null;
        if (azure && azure.isAzure === true) {
          try {
            const mine = azureUnionPorts([
              ...forwards
                .filter((f) => f.internalAddr === guestIp)
                .map((f) => ({ externalPort: f.externalPort, protocol: f.protocol })),
              { externalPort: extPort, protocol: proto },
            ]);
            const rec = await reconcileAzureNsg(runPs, azure, { [vmName]: mine });
            nsg = { allowed: rec.allowed, covered: rec.covered, added: rec.added, removed: rec.removed, deleted: rec.deleted, rules: rec.rules, preexisting: rec.preexisting || [], orphaned: rec.orphaned || [] };
            if (!rec.allowed) nsg.error = rec.error;
            else if (rec.added.length > 0 || rec.deleted.length > 0) {
              safeAudit({ idempotencyKey: `${id}:nsg`, action: "nsg-rule.updated", target: rec.added.concat(rec.removed).map((e) => `${e.proto}:${e.port}`).join(",") || "cleanup" });
            }
          } catch (err) {
            nsg = { allowed: false, covered: [], added: [], removed: [], deleted: [], rules: {}, error: String((err && err.message) || err).slice(0, 200) };
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, nsg: nsg === null ? null : { allowed: nsg.allowed, covered: nsg.covered, added: nsg.added, removed: nsg.removed, deleted: nsg.deleted, rules: nsg.rules, preexisting: nsg.preexisting || [], orphaned: nsg.orphaned || [], error: nsg.error } }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/nat/suggest") {
        // Bulk-add staging: comma-separated internal ports per protocol in,
        // staged rows with free external ports out. Suggestions are
        // sequential — each suggestion joins the taken set for the next —
        // and skip NAT-mapped plus host-listening ports. Read-only.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        let wanted;
        try {
          wanted = [];
          for (const [field, proto] of [["tcp", "TCP"], ["udp", "UDP"]]) {
            const raw = form[field];
            if (raw === undefined || raw === null || String(raw).trim() === "") continue;
            for (const p of parsePortCsv(raw)) wanted.push({ internalPort: p, protocol: proto });
          }
          if (wanted.length === 0) throw new Error("no ports given: fill the TCP box, the UDP box, or both");
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: ${err && err.message}` }));
          return true;
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === vmName);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let table = {};
        try {
          const ad = await runPs(buildAdaptersScript());
          if (ad.code !== 0) throw new Error(ad.stderr || `exit code ${ad.code}`);
          table = adaptersTable(JSON.parse(String(ad.stdout || "").trim() === "" ? "[]" : ad.stdout));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read adapters: ${err && err.message ? err.message : err}` }));
          return true;
        }
        if (typeof table[vmName] !== "string" || table[vmName] === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "VM has no guest address: cannot map forwards to it" }));
          return true;
        }
        let forwards = [];
        try {
          const fr = await runPs(buildNetNatScript());
          if (fr.code !== 0) throw new Error(fr.stderr || `exit code ${fr.code}`);
          forwards = parseNetNat(fr.stdout);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read forwarding table: ${err && err.message ? err.message : err}` }));
          return true;
        }
        let hostUsed = [];
        try {
          const lr = await runPs(buildHostListenerScript());
          if (lr && lr.code === 0) hostUsed = parseHostListeners(lr.stdout);
        } catch {
          hostUsed = [];
        }
        const taken = [...forwards.map((f) => f.externalPort), ...hostUsed];
        const rows = [];
        for (const w of wanted) {
          const ext = suggestExternalPort([], taken);
          rows.push({ internalPort: w.internalPort, externalPort: ext, protocol: w.protocol });
          if (ext !== null) taken.push(ext);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, rows }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/nat/bulk") {
        // Bulk map: validate every row against the NAT table and host
        // listeners BEFORE creating anything (one loud 409 names the
        // offender), then create all rows, then reconcile this VM's NSG
        // pair once for the whole batch.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        let mappings;
        try {
          mappings = JSON.parse(String(form.mappings === undefined || form.mappings === null ? "" : form.mappings));
        } catch {
          mappings = null;
        }
        if (!Array.isArray(mappings) || mappings.length === 0 || mappings.length > 50) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: mappings must be a JSON array of 1-50 {externalPort, internalPort, protocol}" }));
          return true;
        }
        const rows = [];
        const seenBatch = new Set();
        for (const m of mappings) {
          const proto = m && (m.protocol === undefined || m.protocol === null || String(m.protocol).trim() === "") ? "TCP" : String(m.protocol).trim().toUpperCase();
          const ext = m ? Number(m.externalPort) : NaN;
          const int = m ? Number(m.internalPort) : NaN;
          if (proto !== "TCP" && proto !== "UDP") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: protocol must be TCP or UDP" }));
            return true;
          }
          if (!Number.isInteger(ext) || ext < 1 || ext > 65535 || !Number.isInteger(int) || int < 1 || int > 65535) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: externalPort and internalPort must be integers 1-65535" }));
            return true;
          }
          const key = `${proto}:${ext}`;
          if (seenBatch.has(key)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `invalid input: duplicate row ${EXTERNAL_ADDR}:${ext}/${proto} in this batch` }));
            return true;
          }
          seenBatch.add(key);
          // Optional load-balancer leg for this row: { lbId, frontend,
          // frontendPort }. Any one present requires all three valid.
          let lb = null;
          if (m && m.lb !== undefined && m.lb !== null) {
            if (typeof m.lb !== "object" || Array.isArray(m.lb)) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid input: lb must be {lbId, frontend, frontendPort}" }));
              return true;
            }
            const lbId = typeof m.lb.lbId === "string" ? m.lb.lbId : "";
            const frontend = typeof m.lb.frontend === "string" ? m.lb.frontend : "";
            const frontendPort = m.lb.frontendPort === undefined || m.lb.frontendPort === null ? NaN : Number(m.lb.frontendPort);
            if (lbId === "" || frontend === "" || !Number.isInteger(frontendPort) || frontendPort < 1 || frontendPort > 65534) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid input: lb needs a known lbId, a frontend name, and a frontendPort 1-65534" }));
              return true;
            }
            lb = { lbId, frontend, frontendPort };
          }
          rows.push({ externalPort: ext, internalPort: int, protocol: proto, lb });
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === vmName);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let table = {};
        try {
          const ad = await runPs(buildAdaptersScript());
          if (ad.code !== 0) throw new Error(ad.stderr || `exit code ${ad.code}`);
          table = adaptersTable(JSON.parse(String(ad.stdout || "").trim() === "" ? "[]" : ad.stdout));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read adapters: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const guestIp = table[vmName];
        if (typeof guestIp !== "string" || guestIp === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "VM has no guest address: cannot map forwards to it" }));
          return true;
        }
        let natNames;
        try {
          natNames = await listNatNames(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "nat list failed" }));
          return true;
        }
        if (!Array.isArray(natNames) || natNames.length !== 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `ambiguous host NAT (found ${(natNames || []).join(", ") || "none"}): this page maps through exactly one host NAT` }));
          return true;
        }
        let forwards = [];
        try {
          const fr = await runPs(buildNetNatScript());
          if (fr.code !== 0) throw new Error(fr.stderr || `exit code ${fr.code}`);
          forwards = parseNetNat(fr.stdout);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read forwarding table: ${err && err.message ? err.message : err}` }));
          return true;
        }
        let hostUsed = [];
        try {
          const lr = await runPs(buildHostListenerScript());
          if (lr && lr.code === 0) hostUsed = parseHostListeners(lr.stdout);
        } catch {
          hostUsed = [];
        }
        for (const r of rows) {
          const clash = forwards.find((f) => f.externalAddr === EXTERNAL_ADDR && f.externalPort === r.externalPort && (f.protocol || "TCP") === r.protocol);
          if (clash) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `already mapped: ${EXTERNAL_ADDR}:${r.externalPort}/${r.protocol} points at ${clash.internalAddr}:${clash.internalPort}` }));
            return true;
          }
          if (hostUsed.includes(r.externalPort)) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `port in use on this host: ${EXTERNAL_ADDR}:${r.externalPort} already has a listener` }));
            return true;
          }
        }
        // Load-balancer legs validate read-only up front: the frontend must
        // exist on a known balancer, the frontend port must be free there,
        // and the agent-managed rule name must be unused. Azure only.
        const wantsLb = rows.some((r) => r.lb !== null);
        if (wantsLb && (!azure || azure.isAzure !== true)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: LB mapping needs an Azure host" }));
          return true;
        }
        if (wantsLb) {
          let found;
          try {
            found = await readHostLbTargets(runPs, azure);
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `could not read load balancers: ${err && err.message ? err.message : err}` }));
            return true;
          }
          for (const r of rows) {
            if (!r.lb) continue;
            const fe = found.frontends.find((f) => f.lbId.toLowerCase() === r.lb.lbId.toLowerCase() && f.name === r.lb.frontend);
            if (!fe) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: `invalid input: unknown load balancer frontend ${r.lb.frontend} (pick one from the list)` }));
              return true;
            }
            r.lb.lb = fe.lb;
            const ruleName = azureLbRuleName(vmName, r.protocol, r.lb.frontendPort);
            if (found.rules.some((x) => String(x.lbId || "").toLowerCase() === r.lb.lbId.toLowerCase() && x.rule === ruleName)) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: `LB rule name taken: ${ruleName} already exists on ${fe.lb}` }));
              return true;
            }
            const clash = found.rules.find((x) => String(x.lbId || "").toLowerCase() === r.lb.lbId.toLowerCase() && x.frontend === r.lb.frontend && x.frontendPort === r.lb.frontendPort && (String(x.protocol || "").toUpperCase() === r.protocol || String(x.protocol || "").toUpperCase() === "ALL"));
            if (clash) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: `LB frontend port in use: ${fe.lb}/${clash.rule} already serves ${r.lb.frontend}:${r.lb.frontendPort}` }));
              return true;
            }
            r.lb.lbName = fe.lb;
            r.lb.rule = ruleName;
          }
        }
        const created = [];
        for (const r of rows) {
          let script;
          try {
            script = buildAddNetNatScript({ natName: natNames[0], protocol: r.protocol, externalAddr: EXTERNAL_ADDR, externalPort: r.externalPort, internalAddr: guestIp, internalPort: r.internalPort });
          } catch (err) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end(`invalid input: ${err && err.message}`);
            return true;
          }
          const done = await runPs(script);
          if (done.code !== 0) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: done.stderr || `exit code ${done.code}`, created }));
            return true;
          }
          const id = `nat-${Date.now().toString(36)}-${(counter += 1)}`;
          safeAudit({ idempotencyKey: `${id}:created`, action: "nat.created", target: vmName });
          created.push(r);
        }
        log(`nat bulk add ${created.map((r) => `${EXTERNAL_ADDR}:${r.externalPort}/${r.protocol} -> ${guestIp}:${r.internalPort}`).join(", ")} for ${vmName}`);
        bustAzureDisplayCache(psCache);
        let nsg = null;
        if (azure && azure.isAzure === true) {
          try {
            const mine = azureUnionPorts([
              ...forwards
                .filter((f) => f.internalAddr === guestIp)
                .map((f) => ({ externalPort: f.externalPort, protocol: f.protocol })),
              ...created.map((r) => ({ externalPort: r.externalPort, protocol: r.protocol })),
            ]);
            const rec = await reconcileAzureNsg(runPs, azure, { [vmName]: mine });
            nsg = { allowed: rec.allowed, covered: rec.covered, added: rec.added, removed: rec.removed, deleted: rec.deleted, rules: rec.rules, preexisting: rec.preexisting || [], orphaned: rec.orphaned || [] };
            if (!rec.allowed) nsg.error = rec.error;
            else if (rec.added.length > 0 || rec.deleted.length > 0) {
              safeAudit({ idempotencyKey: `${Date.now().toString(36)}:nsg`, action: "nsg-rule.updated", target: rec.added.concat(rec.removed).map((e) => `${e.proto}:${e.port}`).join(",") || "cleanup" });
            }
          } catch (err) {
            nsg = { allowed: false, covered: [], added: [], removed: [], deleted: [], rules: {}, error: String((err && err.message) || err).slice(0, 200) };
          }
        }
        // Load-balancer legs last: host mapping stands on LB hiccups, and
        // the NSG pair already covers the new ports either way. Per-row
        // outcomes ride along in created[].lb.
        if (wantsLb) {
          let nicId = null;
          try {
            nicId = (await resolveHostNicId(runPs, azure)).nicId;
          } catch (err) {
            for (const r of created) {
              if (r.lb) r.lb = { error: String((err && err.message) || err).slice(0, 200) };
            }
          }
          if (nicId !== null) {
            for (const r of created) {
              if (!r.lb) continue;
              try {
                const made = await createHostLbNatRule(runPs, azure, nicId, {
                  lbId: r.lb.lbId,
                  frontend: r.lb.frontend,
                  frontendPort: r.lb.frontendPort,
                  backendPort: r.externalPort,
                  proto: r.protocol,
                  vmName,
                });
                safeAudit({ idempotencyKey: `${Date.now().toString(36)}:lb-${r.externalPort}`, action: "lb-rule.created", target: `${r.lb.lbName}/${made.rule}` });
                r.lb = { action: "created", rule: made.rule, lb: r.lb.lbName, frontend: r.lb.frontend, frontendPort: r.lb.frontendPort };
              } catch (err) {
                r.lb = { error: String((err && err.message) || err).slice(0, 200) };
              }
            }
          }
        }
        const createdOut = created.map((r) => ({
          externalPort: r.externalPort,
          internalPort: r.internalPort,
          protocol: r.protocol,
          lb: r.lb === undefined || r.lb === null ? null : r.lb.error ? { error: r.lb.error } : { action: r.lb.action, rule: r.lb.rule },
        }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, created: createdOut, nsg }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/lb/frontend") {
        // Add a frontend IP to a load balancer: allocate a Standard static
        // public IP, then attach it as a frontend IP configuration. Purely
        // additive — nothing existing is touched. The name must be fresh on
        // both the address and the balancer.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        if (!azure || azure.isAzure !== true) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "load balancer frontends need an Azure host" }));
          return true;
        }
        const rawLb = form.lbId === undefined || form.lbId === null ? "" : String(form.lbId).trim();
        const rawName = form.name === undefined || form.name === null ? "" : String(form.name).trim();
        if (rawLb === "" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,78}[A-Za-z0-9_]$/.test(rawName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: pick a load balancer and a frontend name (letters, digits, dot, underscore, hyphen; starts alnum, ends alnum/underscore; max 80)" }));
          return true;
        }
        const pipName = `${rawName}-pip`;
        if (pipName.length > 80) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: frontend name too long once the -pip suffix is added (max 76)" }));
          return true;
        }
        const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
        let found;
        try {
          found = await readHostLbTargets(runPs, azure);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read load balancers: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const lb = found.loadBalancers.find((l) => String(l.id || "").toLowerCase() === rawLb.toLowerCase());
        if (!lb) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: unknown load balancer (pick one from the list)" }));
          return true;
        }
        if (found.frontends.some((f) => String(f.lbId || "").toLowerCase() === rawLb.toLowerCase() && f.name.toLowerCase() === rawName.toLowerCase())) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `frontend name taken: ${lb.name}/${rawName} already exists` }));
          return true;
        }
        const rgMatch = /^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Network\/loadBalancers\/[^/]+$/i.exec(lb.id);
        if (!rgMatch) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "load balancer id unreadable: cannot scope the write" }));
          return true;
        }
        const rg = rgMatch[1];
        const loc = lb && typeof lb.location === "string" ? lb.location.trim() : "";
        if (loc === "") {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "load balancer location unreadable: cannot place the public IP" }));
          return true;
        }
        // `az network public-ip create -o json` wraps the address as
        // { publicIp: { id, ipAddress, ... } } while `show` returns the
        // flat object; accept either shape so a successful create is never
        // mistaken for unreadable JSON.
        const parsePip = (stdout) => {
          let root;
          try {
            root = JSON.parse(String(stdout || "").trim() === "" ? "{}" : stdout);
          } catch {
            return { id: "", ip: "", attached: false, keys: "" };
          }
          const obj = root && typeof root === "object" ? root : {};
          const cand =
            obj.publicIp && typeof obj.publicIp === "object"
              ? obj.publicIp
              : obj.PublicIp && typeof obj.PublicIp === "object"
                ? obj.PublicIp
                : obj;
          const id = typeof cand.id === "string" ? cand.id : "";
          const ip =
            typeof cand.ipAddress === "string"
              ? cand.ipAddress
              : cand.properties && typeof cand.properties.ipAddress === "string"
                ? cand.properties.ipAddress
                : "";
          const cfg = cand.ipConfiguration;
          const attached =
            cfg !== null &&
            cfg !== undefined &&
            cfg !== "" &&
            !(typeof cfg === "object" && Object.keys(cfg).length === 0);
          let keys = "";
          try {
            keys = Object.keys(obj).slice(0, 8).join(",");
          } catch {
            keys = "";
          }
          return { id, ip, attached, keys };
        };
        const existsRes = await runPs(`az network public-ip show --resource-group ${q(rg)} --name ${q(pipName)} -o json`);
        let pipId = "";
        let pipAddr = "";
        if (existsRes && existsRes.code === 0) {
          // Same name, previous attempt left an orphan address behind (the
          // create succeeded but the attach never ran): reuse it instead of
          // forcing a rename. An address already attached elsewhere stays a
          // 409 — only a detached orphan is recycled.
          const found = parsePip(existsRes.stdout);
          if (found.id !== "" && !found.attached) {
            pipId = found.id;
            pipAddr = found.ip;
          } else {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `public IP taken: ${pipName} already exists in ${rg}; pick another frontend name` }));
            return true;
          }
        }
        if (pipId === "") {
          const mkRes = await runPs(`az network public-ip create --resource-group ${q(rg)} --name ${q(pipName)} --sku Standard --allocation-method Static --location ${q(loc)} -o json`);
          if (!mkRes || mkRes.code !== 0) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `az public-ip create failed: ${String((mkRes && mkRes.stderr) || `exit code ${mkRes && mkRes.code}`).slice(0, 200)}` }));
            return true;
          }
          const made = parsePip(mkRes.stdout);
          pipId = made.id;
          pipAddr = made.ip;
          if (pipId === "") {
            // The address was created (code 0) but the create output was an
            // unexpected shape: re-read it with `show` (flat shape) rather
            // than orphaning the address and failing.
            try {
              const reRes = await runPs(`az network public-ip show --resource-group ${q(rg)} --name ${q(pipName)} -o json`);
              if (reRes && reRes.code === 0) {
                const re = parsePip(reRes.stdout);
                if (re.id !== "") {
                  pipId = re.id;
                  pipAddr = re.ip;
                }
              }
            } catch {}
          }
          if (pipId === "") {
            const keys = made.keys !== "" ? ` (keys: ${made.keys})` : "";
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `az public-ip create returned unreadable JSON${keys}; ${pipName} was created in ${rg} — check the portal before retrying` }));
            return true;
          }
        }
        const feRes = await runPs(`az network lb frontend-ip create --resource-group ${q(rg)} --lb-name ${q(lb.name)} --name ${q(rawName)} --public-ip-address ${q(pipId)} -o json`);
        if (!feRes || feRes.code !== 0) {
          try {
            await runPs(`az network public-ip delete --resource-group ${q(rg)} --name ${q(pipName)}`);
          } catch {}
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `az lb frontend-ip create failed: ${String((feRes && feRes.stderr) || `exit code ${feRes && feRes.code}`).slice(0, 200)} (unused public IP removed)` }));
          return true;
        }
        safeAudit({ idempotencyKey: `${Date.now().toString(36)}:lb-fe`, action: "lb-frontend.created", target: `${lb.name}/${rawName}` });
        log(`lb frontend create ${lb.name}/${rawName} -> ${pipAddr || pipId}`);
        // New frontend / rule / address state: drop cached Azure display
        // reads so the next page load reports the new topology, not the
        // pre-write view.
        bustAzureDisplayCache(psCache);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, frontend: { lb: lb.name, name: rawName, ip: pipAddr } }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/nsg/sync") {
        // Reconcile every VM's AA-<vm>-TCP/UDP pair with that VM's mapped
        // host ports: adds missing coverage, prunes stale entries, deletes
        // a pair left empty. Forwarding rows pointing at no current VM are
        // reported as unmanaged, never touched. Foreign rules are never
        // written or deleted — only exact AA-<vm>-TCP/UDP names for VMs in
        // the listing are ever created/updated/deleted.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        if (!azure || azure.isAzure !== true) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not an Azure host: nothing to sync" }));
          return true;
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!vms.some((v) => v.name === vmName)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let forwards;
        try {
          const fr = await runPs(buildNetNatScript());
          if (fr.code !== 0) throw new Error(fr.stderr || `exit code ${fr.code}`);
          forwards = parseNetNat(fr.stdout);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read forwarding table: ${err && err.message ? err.message : err}` }));
          return true;
        }
        let table = {};
        try {
          const ad = await runPs(buildAdaptersScript());
          if (ad.code !== 0) throw new Error(ad.stderr || `exit code ${ad.code}`);
          table = adaptersTable(JSON.parse(String(ad.stdout || "").trim() === "" ? "[]" : ad.stdout));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read adapters: ${err && err.message ? err.message : err}` }));
          return true;
        }
        // Attribute each forward to its VM by guest address. Rows no VM
        // has stay unmanaged: reported, never assigned to a pair.
        const perVm = {};
        for (const v of vms) {
          if (v && typeof v.name === "string" && v.name !== "") perVm[v.name] = [];
        }
        const unmanaged = [];
        for (const f of forwards) {
          const owner = typeof f.internalAddr === "string" && f.internalAddr !== ""
            ? Object.keys(perVm).find((name) => table[name] !== undefined && table[name] === f.internalAddr)
            : undefined;
          if (owner) {
            perVm[owner].push({ externalPort: f.externalPort, protocol: f.protocol });
          } else {
            unmanaged.push({ externalAddr: f.externalAddr, externalPort: f.externalPort, internalAddr: f.internalAddr, internalPort: f.internalPort, protocol: f.protocol || "TCP" });
          }
        }
        for (const name of Object.keys(perVm)) perVm[name] = azureUnionPorts(perVm[name]);
        let rec;
        try {
          rec = await reconcileAzureNsg(runPs, azure, perVm);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String((err && err.message) || err).slice(0, 200) }));
          return true;
        }
        if (!rec.allowed) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: rec.error || "NSG sync failed" }));
          return true;
        }
        safeAudit({ idempotencyKey: `${Date.now().toString(36)}:nsg-sync`, action: "nsg.sync", target: vmName });
        log(`nsg sync for ${vmName}: covered ${rec.covered.length}, added ${rec.added.length}, removed ${rec.removed.length}, unmanaged ${unmanaged.length}`);
        bustAzureDisplayCache(psCache);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, covered: rec.covered, added: rec.added, removed: rec.removed, deleted: rec.deleted, rules: rec.rules, preexisting: rec.preexisting || [], orphaned: rec.orphaned || [], unmanaged }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/nat/update") {
        // Change one forward's guest (internal) port in place: remove then
        // re-add with the same external address, port and protocol. The NSG
        // pair is untouched (same external port, same coverage). A failed
        // re-add restores the old mapping and reports loudly.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        const rawPort = form.externalPort === undefined || form.externalPort === null ? "" : String(form.externalPort).trim();
        if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: externalPort must be an integer 1-65535" }));
          return true;
        }
        const extPort = Number(rawPort);
        const proto = form.protocol === undefined || form.protocol === null || String(form.protocol).trim() === "" ? "TCP" : String(form.protocol).trim().toUpperCase();
        if (proto !== "TCP" && proto !== "UDP") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: protocol must be TCP or UDP" }));
          return true;
        }
        const rawInt = form.internalPort === undefined || form.internalPort === null ? "" : String(form.internalPort).trim();
        if (!/^\d+$/.test(rawInt) || Number(rawInt) < 1 || Number(rawInt) > 65535) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: internalPort must be an integer 1-65535" }));
          return true;
        }
        const intPort = Number(rawInt);
        // Optional load-balancer leg: absent means leave LB rules alone,
        // {} means remove any matched rule, {lbId, frontend, frontendPort}
        // means ensure that rule. Anything present-but-partial is a 400.
        // Azure only: LB writes go through az.
        let lbWant = null;
        if (form.lb !== undefined && form.lb !== null && String(form.lb).trim() !== "") {
          try {
            lbWant = JSON.parse(String(form.lb));
          } catch {
            lbWant = null;
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: lb must be JSON {lbId, frontend, frontendPort} or {}" }));
            return true;
          }
          if (typeof lbWant !== "object" || Array.isArray(lbWant) || lbWant === null) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: lb must be JSON {lbId, frontend, frontendPort} or {}" }));
            return true;
          }
          const hasAny = lbWant.lbId !== undefined || lbWant.frontend !== undefined || lbWant.frontendPort !== undefined;
          const lbId = typeof lbWant.lbId === "string" ? lbWant.lbId : "";
          const frontend = typeof lbWant.frontend === "string" ? lbWant.frontend : "";
          const frontendPort = lbWant.frontendPort === undefined || lbWant.frontendPort === null ? NaN : Number(lbWant.frontendPort);
          if (hasAny && (lbId === "" || frontend === "" || !Number.isInteger(frontendPort) || frontendPort < 1 || frontendPort > 65534)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: lb needs a known lbId, a frontend name, and a frontendPort 1-65534" }));
            return true;
          }
          lbWant = hasAny ? { lbId, frontend, frontendPort } : {};
          if (hasAny && (!azure || azure.isAzure !== true)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: LB mapping needs an Azure host" }));
            return true;
          }
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!vms.some((v) => v.name === vmName)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let table = {};
        try {
          const ad = await runPs(buildAdaptersScript());
          if (ad.code !== 0) throw new Error(ad.stderr || `exit code ${ad.code}`);
          table = adaptersTable(JSON.parse(String(ad.stdout || "").trim() === "" ? "[]" : ad.stdout));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read adapters: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const guestIp = table[vmName];
        if (typeof guestIp !== "string" || guestIp === "") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "VM has no guest address: cannot map forwards to it" }));
          return true;
        }
        let natNames;
        try {
          natNames = await listNatNames(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "nat list failed" }));
          return true;
        }
        if (!Array.isArray(natNames) || natNames.length !== 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `ambiguous host NAT (found ${(natNames || []).join(", ") || "none"})` }));
          return true;
        }
        let forwards;
        try {
          const fr = await runPs(buildNetNatScript());
          if (fr.code !== 0) throw new Error(fr.stderr || `exit code ${fr.code}`);
          forwards = parseNetNat(fr.stdout);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read forwarding table: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const hit = forwards.find((f) => f.externalAddr === EXTERNAL_ADDR && f.externalPort === extPort && (f.protocol || "TCP") === proto);
        if (!hit) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "no such forward on this host" }));
          return true;
        }
        if (hit.internalPort === intPort && hit.internalAddr === guestIp && lbWant === null) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, unchanged: true }));
          return true;
        }
        // Load-balancer validation up front (read-only): frontend membership,
        // frontend-port clash and rule-name reuse all fail before anything
        // is created, mirroring the bulk endpoint. The currently matched
        // rule (same backend port on this host) is excluded from both.
        let lbFound = null;
        let lbMatched = null;
        if (lbWant !== null && azure && azure.isAzure === true) {
          try {
            lbFound = await readHostLbTargets(runPs, azure);
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `could not read load balancers: ${err && err.message ? err.message : err}` }));
            return true;
          }
          lbMatched = lbFound.targets.find((t) => t.backendPort === extPort && (t.protocol === "All" || t.protocol === proto)) || null;
          if (Object.keys(lbWant).length > 0) {
            const fe = lbFound.frontends.find((f) => f.lbId.toLowerCase() === lbWant.lbId.toLowerCase() && f.name === lbWant.frontend);
            if (!fe) {
              res.writeHead(400, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: `invalid input: unknown load balancer frontend ${lbWant.frontend} (pick one from the list)` }));
              return true;
            }
            lbWant.lbName = fe.lb;
            const ruleName = azureLbRuleName(vmName, proto, lbWant.frontendPort);
            if (lbFound.rules.some((x) => String(x.lbId || "").toLowerCase() === lbWant.lbId.toLowerCase() && x.rule === ruleName && (!lbMatched || x.rule !== lbMatched.rule))) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: `LB rule name taken: ${ruleName} already exists on ${fe.lb}` }));
              return true;
            }
            const clash = lbFound.rules.find((x) => String(x.lbId || "").toLowerCase() === lbWant.lbId.toLowerCase() && x.frontend === lbWant.frontend && x.frontendPort === lbWant.frontendPort && (String(x.protocol || "").toUpperCase() === proto || String(x.protocol || "").toUpperCase() === "ALL") && (!lbMatched || x.rule !== lbMatched.rule));
            if (clash) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: `LB frontend port in use: ${fe.lb}/${clash.rule} already serves ${lbWant.frontend}:${lbWant.frontendPort}` }));
              return true;
            }
            lbWant.rule = ruleName;
            const sameLb = lbMatched !== null && String(lbMatched.lbId || "").toLowerCase() === lbWant.lbId.toLowerCase() && lbMatched.frontend === lbWant.frontend && lbMatched.frontendPort === lbWant.frontendPort;
            if (sameLb && hit.internalPort === intPort && hit.internalAddr === guestIp) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: true, unchanged: true, lb: { action: "unchanged", rule: lbMatched.rule } }));
              return true;
            }
          }
        }
        const id = `nat-${Date.now().toString(36)}-${(counter += 1)}`;
        const rmScript = buildRemoveNetNatScript({ natName: natNames[0], protocol: proto, externalAddr: EXTERNAL_ADDR, externalPort: extPort });
        const rm = await runPs(rmScript);
        if (rm.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: rm.stderr || `exit code ${rm.code}` }));
          return true;
        }
        let addScript;
        try {
          addScript = buildAddNetNatScript({ natName: natNames[0], protocol: proto, externalAddr: EXTERNAL_ADDR, externalPort: extPort, internalAddr: guestIp, internalPort: intPort });
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: ${err && err.message}`);
          return true;
        }
        const done = await runPs(addScript);
        if (done.code !== 0) {
          try {
            await runPs(buildAddNetNatScript({ natName: natNames[0], protocol: proto, externalAddr: EXTERNAL_ADDR, externalPort: extPort, internalAddr: hit.internalAddr, internalPort: hit.internalPort }));
          } catch {}
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: done.stderr || `exit code ${done.code}`, restored: true }));
          return true;
        }
        safeAudit({ idempotencyKey: `${id}:updated`, action: "nat.updated", target: vmName });
        log(`nat update ${EXTERNAL_ADDR}:${extPort}/${proto} -> ${guestIp}:${intPort} (was ${hit.internalAddr}:${hit.internalPort}) for ${vmName}`);
        bustAzureDisplayCache(psCache);
        // Load-balancer leg, best effort: the guest mapping above already
        // stands, so LB failures report per-row instead of failing the
        // request. Empty lbWant removes a matched rule; a full one creates
        // (or replaces) it and binds it to the host NIC.
        let lb = null;
        if (lbWant !== null && azure && azure.isAzure === true) {
          try {
            const found = lbFound || await readHostLbTargets(runPs, azure);
            const matched = found.targets.find((t) => t.backendPort === extPort && (t.protocol === "All" || t.protocol === proto)) || null;
            if (Object.keys(lbWant).length === 0) {
              if (matched) {
                await deleteLbNatRule(runPs, matched.lbId, matched.rule);
                safeAudit({ idempotencyKey: `${id}:lb-del`, action: "lb-rule.deleted", target: `${matched.lb}/${matched.rule}` });
                log(`nat update ${vmName}: removed LB rule ${matched.lb}/${matched.rule}`);
                lb = { action: "deleted", rule: matched.rule };
              }
            } else {
              const sameLb = matched !== null && String(matched.lbId || "").toLowerCase() === lbWant.lbId.toLowerCase() && matched.frontend === lbWant.frontend && matched.frontendPort === lbWant.frontendPort;
              if (sameLb) {
                lb = { action: "unchanged", rule: matched.rule };
              } else {
                if (matched) {
                  try {
                    await deleteLbNatRule(runPs, matched.lbId, matched.rule);
                    safeAudit({ idempotencyKey: `${id}:lb-rep`, action: "lb-rule.deleted", target: `${matched.lb}/${matched.rule}` });
                  } catch (delErr) {
                    log(`nat update ${vmName}: could not remove old LB rule ${matched.lb}/${matched.rule} (${(delErr && delErr.message) || delErr})`);
                  }
                }
                const nicId = found.nicId;
                const made = await createHostLbNatRule(runPs, azure, nicId, {
                  lbId: lbWant.lbId, frontend: lbWant.frontend, frontendPort: lbWant.frontendPort,
                  backendPort: extPort, proto, vmName,
                });
                safeAudit({ idempotencyKey: `${id}:lb`, action: "lb-rule.created", target: `${lbWant.lbName}/${made.rule}` });
                log(`nat update ${vmName}: created LB rule ${lbWant.lbName}/${made.rule}`);
                lb = { action: "created", rule: made.rule };
              }
            }
          } catch (err) {
            lb = { error: String((err && err.message) || err).slice(0, 200) };
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        const out = { ok: true, updated: { externalPort: extPort, protocol: proto, internalPort: intPort } };
        if (lb !== null) out.lb = lb;
        res.end(JSON.stringify(out));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/nat/delete") {
        // Remove one host forwarding (mirror of the add path). The NSG
        // entry itself is left alone — run nsg sync afterwards to prune it.
        // withLb=1 also removes the inbound NAT rule targeting this host
        // port (best effort, audited); the reply carries its outcome.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        const rawPort = form.externalPort === undefined || form.externalPort === null ? "" : String(form.externalPort).trim();
        if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: externalPort must be an integer 1-65535" }));
          return true;
        }
        const extPort = Number(rawPort);
        const proto = form.protocol === undefined || form.protocol === null || String(form.protocol).trim() === "" ? "TCP" : String(form.protocol).trim().toUpperCase();
        if (proto !== "TCP" && proto !== "UDP") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: protocol must be TCP or UDP" }));
          return true;
        }
        const withLb = form.withLb === true || (typeof form.withLb === "string" && ["1", "true", "yes"].includes(form.withLb.trim().toLowerCase()));
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!vms.some((v) => v.name === vmName)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let natNames;
        try {
          natNames = await listNatNames(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "nat list failed" }));
          return true;
        }
        if (!Array.isArray(natNames) || natNames.length !== 1) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `ambiguous host NAT (found ${(natNames || []).join(", ") || "none"})` }));
          return true;
        }
        let forwards;
        try {
          const fr = await runPs(buildNetNatScript());
          if (fr.code !== 0) throw new Error(fr.stderr || `exit code ${fr.code}`);
          forwards = parseNetNat(fr.stdout);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `could not read forwarding table: ${err && err.message ? err.message : err}` }));
          return true;
        }
        const hit = forwards.find((f) => f.externalAddr === EXTERNAL_ADDR && f.externalPort === extPort && (f.protocol || "TCP") === proto);
        if (!hit) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "no such forward on this host" }));
          return true;
        }
        let script;
        try {
          script = buildRemoveNetNatScript({ natName: natNames[0], protocol: proto, externalAddr: EXTERNAL_ADDR, externalPort: extPort });
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(`invalid input: ${err && err.message}`);
          return true;
        }
        const done = await runPs(script);
        if (done.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: done.stderr || `exit code ${done.code}` }));
          return true;
        }
        safeAudit({ idempotencyKey: `${Date.now().toString(36)}:nat-removed`, action: "nat.removed", target: vmName });
        log(`nat remove ${EXTERNAL_ADDR}:${extPort}/${proto} (was -> ${hit.internalAddr}:${hit.internalPort})`);
        bustAzureDisplayCache(psCache);
        let lb = null;
        if (withLb && azure && azure.isAzure === true) {
          try {
            const found = await readHostLbTargets(runPs, azure);
            const matched = found.targets.find((t) => t.backendPort === extPort && (t.protocol === "All" || t.protocol === proto)) || null;
            if (matched) {
              await deleteLbNatRule(runPs, matched.lbId, matched.rule);
              safeAudit({ idempotencyKey: `${Date.now().toString(36)}:lb-del`, action: "lb-rule.deleted", target: `${matched.lb}/${matched.rule}` });
              log(`nat remove ${vmName}: deleted LB rule ${matched.lb}/${matched.rule}`);
              lb = { action: "deleted", rule: matched.rule };
            }
          } catch (err) {
            lb = { error: String((err && err.message) || err).slice(0, 200) };
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(lb === null ? { ok: true } : { ok: true, lb }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/switches") {
        try {
          const switches = await listSwitches(runPs);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ switches }));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
        }
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/suggest-range") {
        // Optional ?switch= is echoed back; the suggestion scans the
        // shared 172.31 pool across every guest address AND every host
        // interface address, so a fresh switch with no VMs on it yet
        // still draws the next free group octet — and never one already
        // on another vNIC (a second .1 on the host 5010s in host-net).
        // The switch-scoped fields (used/group/suggested) let the
        // provisioning form show the addresses a chosen switch already
        // holds and offer max+1; an empty or unknown switch falls back
        // to pool base + .2.
        const wanted = url.searchParams.get("switch") || "";
        try {
          const map = await listAdapterSwitches(runPs, (sc) => cachedRun(runPs, psCache, sc));
          let hostOctets = new Set();
          try {
            const hr = await cachedRun(runPs, psCache, buildHostSubnetScript());
            if (hr && hr.code === 0) hostOctets = usedOctets(parseHostAddresses(hr.stdout));
          } catch {
            hostOctets = new Set();
          }
          const poolIps = [...map.flatMap((m) => m.ips), ...[...hostOctets].map((n) => `172.31.${n}.2`)];
          const octet = suggestNextOctet(poolIps);
          if (octet === null) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "address pool exhausted: every 172.31.1-254 octet is in use" }));
          } else {
            const { suggestSwitchIp } = require("./clientnet");
            const onSwitch =
              wanted === ""
                ? []
                : map
                    .filter((m) => m && m.switchName === wanted)
                    .flatMap((m) => (Array.isArray(m.ips) ? m.ips : []));
            const per = suggestSwitchIp(onSwitch);
            let group = per.group;
            let suggested = per.suggested;
            if (group === null && wanted !== "" && SWITCH_NAME_RE.test(wanted)) {
              // No addressed VMs on this switch: ask the host vNIC
              // (vEthernet (<switch>), typically the .1 gateway the
              // operator remembers setting) so the offer stays in the
              // switch's own group instead of jumping to the pool-wide
              // next group. Invalid names never reach the script; a
              // missing vNIC (external switch) just yields no addresses.
              let hostIps = [];
              try {
                const hr = await cachedRun(runPs, psCache, buildHostAddressListScript(hostInterfaceAlias(wanted)));
                if (hr && hr.code === 0) hostIps = parseHostAddresses(hr.stdout);
              } catch {
                hostIps = [];
              }
              const octets = usedOctets(hostIps);
              if (octets.size > 0) {
                group = Math.max(...octets);
                suggested = `172.31.${group}.2`;
              }
            }
            if (suggested === null) suggested = `172.31.${octet}.2`;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                switch: wanted,
                octet,
                base: `172.31.${octet}`,
                used: per.used,
                group,
                groupBase: group === null ? null : `172.31.${group}`,
                suggested,
              })
            );
          }
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "suggest failed" }));
        }
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/vm/status") {
        // Machine-readable per-VM status for loopback checks (the HTML
        // detail page at /ops/vm is for operators, not scripts). Guest
        // addresses come from the cached adapter scan (shared 60s TTL with
        // suggest-range); the heartbeat is always queried live.
        const name = url.searchParams.get("name") || "";
        if (!VM_NAME_RE_SPACED.test(name)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: name must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === name);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let ips = [];
        try {
          const map = await listAdapterSwitches(runPs, (sc) => cachedRun(runPs, psCache, sc));
          const hit = map.find((m) => m.vmName === name);
          if (hit && Array.isArray(hit.ips)) ips = hit.ips;
        } catch {
          // Adapter enumeration stalls on unreachable guests; a missing
          // address list must not fail the status read.
          ips = [];
        }
        let heartbeat = null;
        try {
          const hb = await runPs(buildHeartbeatScript(name));
          if (hb && hb.code === 0 && typeof hb.stdout === "string" && hb.stdout.trim() !== "") {
            heartbeat = hb.stdout.trim();
          }
        } catch {
          heartbeat = null;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: vm.name, state: vm.state, heartbeat, ips, actionable: vm.actionable }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/ping") {
        // Host-side reachability probe for loopback checks: resolves the
        // guest IP live (a cached scan could miss an address that appeared
        // seconds ago) and pings it from this host.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        const rawCount = form.count === undefined || form.count === null ? "2" : String(form.count).trim();
        if (!/^\d+$/.test(rawCount) || Number(rawCount) < 1 || Number(rawCount) > 10) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: count must be an integer 1-10" }));
          return true;
        }
        const count = Number(rawCount);
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!vms.some((v) => v.name === vmName)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let ip = null;
        try {
          const map = await listAdapterSwitches(runPs);
          const hit = map.find((m) => m.vmName === vmName);
          const ips = hit && Array.isArray(hit.ips) ? hit.ips : [];
          ip = ips.find((a) => typeof a === "string" && !a.includes(":") && !a.startsWith("127.") && !a.startsWith("169.254.")) || null;
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "adapter scan failed" }));
          return true;
        }
        if (ip === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "VM has no usable guest address: cannot ping it" }));
          return true;
        }
        try {
          validateIpv4(ip, "internalAddr");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "invalid guest address" }));
          return true;
        }
        let r;
        try {
          r = await runPs(`Test-Connection -ComputerName '${ip}' -Count ${count} -Quiet`);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "ping failed" }));
          return true;
        }
        if (!r || typeof r.code !== "number" || r.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: r && r.stderr ? String(r.stderr) : "ping failed" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ip, replies: String(r.stdout || "").trim() === "True", count }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/port") {
        // Host-side TCP probe for loopback checks: resolves the guest IP
        // live and speaks the X.224 handshake at the given port, so the
        // self-check proves the RDP stack answers — not just that TCP
        // accepts. Closed ports are a 200 answer, never an error.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        const rawPort = form.port === undefined || form.port === null ? "" : String(form.port).trim();
        if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: port must be an integer 1-65535" }));
          return true;
        }
        const probePort = Number(rawPort);
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!vms.some((v) => v.name === vmName)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        let ip = null;
        try {
          const map = await listAdapterSwitches(runPs);
          const hit = map.find((m) => m.vmName === vmName);
          const ips = hit && Array.isArray(hit.ips) ? hit.ips : [];
          ip = ips.find((a) => typeof a === "string" && !a.includes(":") && !a.startsWith("127.") && !a.startsWith("169.254.")) || null;
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "adapter scan failed" }));
          return true;
        }
        if (ip === null) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "VM has no usable guest address: cannot probe it" }));
          return true;
        }
        try {
          validateIpv4(ip, "internalAddr");
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "invalid guest address" }));
          return true;
        }
        let r;
        try {
          r = await runPs(buildPortProbeScript(ip, probePort));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "port probe failed" }));
          return true;
        }
        if (!r || typeof r.code !== "number" || r.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: r && r.stderr ? String(r.stderr) : "port probe failed" }));
          return true;
        }
        const parts = String(r.stdout || "").trim().split("|");
        const open = parts[0] === "True";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, ip, port: probePort, open, rdp: open && parts[1] === "rdp" }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/app-install") {
        // Async guest app install: validated name, URL, args, and basename
        // first (400 before any spawn); the VM must exist (404) and be
        // Running (400 — start it first, no auto-start); the stored guest
        // credential must decrypt (400 when unset). Responds 202 { id };
        // the download + silent install runs async under executeAppInstall.
        // The URL may carry SAS tokens and the args may carry keys, so only
        // the VM name ever reaches the audit spool — never URL or args.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        let cleaned;
        try {
          cleaned = validateImageUrl(form.url);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: ${err && err.message ? err.message : String(err)}` }));
          return true;
        }
        const rawArgs = form.args === undefined || form.args === null ? "" : String(form.args);
        if (rawArgs.includes("\0") || rawArgs.length > 2048) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid input: args must be at most 2048 chars with no NUL" }));
          return true;
        }
        const rawBase = urlRawBasename(cleaned);
        if (rawBase === "" || rawBase.length > 100 || !APP_FILE_RE.test(rawBase)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid input: url must end in a plain file name (letters, digits, dot, underscore, hyphen; max 100 chars)",
            })
          );
          return true;
        }
        const fileName = urlBasename(cleaned);
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === vmName);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        if (vm.state !== "Running") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `VM ${JSON.stringify(vmName)} is not running (state: ${vm.state}): start it first` }));
          return true;
        }
        const stored = (loadGuestOps(stateDir).adminCredentials || {})[vmName];
        let password = null;
        if (stored) {
          try {
            password = await unprotectAdminPassword(runPs, stored.enc);
          } catch {
            password = null;
          }
        }
        // unprotectAdminPassword degrades to null on decrypt failure and
        // returns "" on code-0 empty stdout — any falsy result is unset.
        if (!password) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `no stored admin password for this VM (set it on its page: /ops/vm?name=${encodeURIComponent(vmName)})` }));
          return true;
        }
        counter += 1;
        const id = `app-install-${Date.now().toString(36)}-${counter}`;
        const job = {
          id,
          vmName,
          action: "app-install",
          status: "running",
          log: [],
          running: false,
          user: stored.user,
          fileName,
          url: cleaned,
          args: rawArgs,
          password,
        };
        jobs.set(id, job);
        evictOldestJobs();
        safeAudit({ idempotencyKey: `${id}:start`, action: "app-install.start", target: vmName });
        log(`app-install ${fileName} on ${vmName}: started`);
        void executeAppInstall(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/vm/app-install/status") {
        const id = url.searchParams.get("id") || "";
        const job = jobs.get(id);
        if (!job || job.action !== "app-install") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown job" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(publicJob(job)));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/exec") {
        // Guarded guest console: validated name + command first (400
        // before any spawn); the VM must exist (404) and be Running
        // (400 — start it first, no auto-start); the stored credential
        // must decrypt (400 when unset). The operator text rides env
        // ($env:APP_COMMAND -> [scriptblock]::Create) — never
        // interpolated. Responds 202 { id } like app-install; the run
        // and its output tail live in the job log (command wiped after).
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        let command;
        try {
          command = validateGuestCommand(form.command);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: ${err && err.message ? err.message : String(err)}` }));
          return true;
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === vmName);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        if (vm.state !== "Running") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `VM ${JSON.stringify(vmName)} is not running (state: ${vm.state}): start it first` }));
          return true;
        }
        const stored = (loadGuestOps(stateDir).adminCredentials || {})[vmName];
        let password = null;
        if (stored) {
          try {
            password = await unprotectAdminPassword(runPs, stored.enc);
          } catch {
            password = null;
          }
        }
        // unprotectAdminPassword degrades to null on decrypt failure and
        // returns "" on code-0 empty stdout — any falsy result is unset.
        if (!password) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `no stored admin password for this VM (set it on its page: /ops/vm?name=${encodeURIComponent(vmName)})` }));
          return true;
        }
        counter += 1;
        const id = `guest-exec-${Date.now().toString(36)}-${counter}`;
        const job = {
          id,
          vmName,
          action: "guest-exec",
          status: "running",
          log: [],
          running: false,
          user: stored.user,
          command,
          commandSummary: command.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3).join(" "),
          password,
        };
        jobs.set(id, job);
        evictOldestJobs();
        safeAudit({ idempotencyKey: `${id}:start`, action: "guest-exec.start", target: vmName });
        log(`guest-exec on ${vmName}: started`);
        void executeGuestExec(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/ops/vm/exec/status") {
        const id = url.searchParams.get("id") || "";
        const job = jobs.get(id);
        if (!job || job.action !== "guest-exec") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown job" }));
          return true;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(publicJob(job)));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/vm/delete") {
        // Loopback VM removal for self-check cleanup: validated name only,
        // TurnOff when the VM is not already Off, then Remove-VM. A
        // deleteDisk flag additionally removes the attached VHD only when
        // it lives under <imageDir>/private/ (per-VM copies); shared
        // cache bytes beside it are reported kept, never deleted.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        const vmName = form.vmName;
        if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: vmName must match ${VM_NAME_RE_SPACED.source}` }));
          return true;
        }
        let vms;
        try {
          vms = await listVms(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        const vm = vms.find((v) => v.name === vmName);
        if (!vm) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unknown VM" }));
          return true;
        }
        counter += 1;
        const id = `vmdel-${Date.now().toString(36)}-${counter}`;
        safeAudit({ idempotencyKey: `${id}:start`, action: "vm.delete.start", target: vmName });
        const wantDisk = isTruthyFlag(form.deleteDisk);
        // Read-only disk-path query first: no VM or filesystem mutation, so
        // a loud 500 here leaves the VM untouched and retryable. The
        // filesystem rm happens only after Stop+Remove below: a running VM
        // locks its VHD (rm first would 500 before cleanup) and an rm
        // failure can no longer orphan a diskless VM.
        let diskPaths = [];
        if (wantDisk) {
          let dr;
          try {
            dr = await runPs(buildVmDiskScript(vmName));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: (err && err.message) || "disk query failed" }));
            return true;
          }
          if (!dr || typeof dr.code !== "number" || dr.code !== 0) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: (dr && dr.stderr) || "disk query failed" }));
            return true;
          }
          diskPaths = String(dr.stdout || "")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s !== "");
        }
        if (vm.state !== "Off") {
          let sr;
          try {
            sr = await runPs(buildVmStopScript(vmName));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: (err && err.message) || "stop failed" }));
            return true;
          }
          if (!sr || typeof sr.code !== "number" || sr.code !== 0) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: (sr && sr.stderr) || "stop failed" }));
            return true;
          }
        }
        let rr;
        try {
          rr = await runPs(buildVmRemoveScript(vmName));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "remove failed" }));
          return true;
        }
        if (!rr || typeof rr.code !== "number" || rr.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (rr && rr.stderr) || "remove failed" }));
          return true;
        }
        const privateDir = imageDirResolved ? path.join(imageDirResolved, "private") : null;
        const removed = [];
        const keptList = [];
        const claimedDirs = new Set();
        for (const p of diskPaths) {
          let claimed = null;
          if (!(privateDir && isUnderDir(p, privateDir))) {
            // Outside the private cache a VHD is only ours when a library
            // marker in an ancestor dir names this exact VM — the marker is
            // written by move-storage into a dir the non-empty guard proved
            // empty, so everything under it traces to that one move.
            claimed = findClaimedDir(p, vmName);
          }
          if (privateDir && isUnderDir(p, privateDir)) {
            try {
              await fs.promises.rm(p, { force: true });
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: (err && err.message) || "disk remove failed" }));
              return true;
            }
            removed.push(p);
          } else if (claimed) {
            try {
              await fs.promises.rm(p, { force: true });
            } catch (err) {
              res.writeHead(500, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: (err && err.message) || "disk remove failed" }));
              return true;
            }
            removed.push(p);
            claimedDirs.add(claimed);
          } else {
            keptList.push({ path: p, reason: `not under private dir (${privateDir || "unknown"}), kept` });
          }
        }
        // The marker-claimed dir held only this VM's files at move time
        // (the non-empty guard proved it), so removing the whole tree
        // leaves no trace. Anything the operator added later goes with it
        // — the marker file documents this. A failure is loud, like the
        // VHD removals above.
        const claimedRemoved = [];
        for (const dir of claimedDirs) {
          try {
            await fs.promises.rm(dir, { recursive: true, force: true });
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `library dir cleanup failed for ${dir}: ${(err && err.message) || err}` }));
            return true;
          }
          claimedRemoved.push(dir);
        }
        // Best-effort removal of this VM's own NSG pair (AA-<name>-TCP/UDP)
        // on Azure hosts: the VM is already gone, so its pair can never
        // cover anything again. Never fails the delete, never touches
        // anything but the two exact pair names; every outcome is audited.
        if (azure && azure.isAzure === true) {
          try {
            const host = await readHostNsg(runPs, azure);
            const existingRules = Array.isArray(host.rules) ? host.rules : [];
            for (const proto of ["TCP", "UDP"]) {
              const ruleName = azureAgentRuleName(vmName, proto);
              if (!existingRules.some((r) => r && r.name === ruleName)) continue;
              const qn = `'${ruleName.replace(/'/g, "''")}'`;
              const del = await runPs(
                `az network nsg rule delete --subscription '${String(host.subscriptionId).replace(/'/g, "''")}' --resource-group '${String(host.resourceGroup).replace(/'/g, "''")}' --nsg-name '${String(host.nsgName).replace(/'/g, "''")}' --name ${qn}`
              );
              if (del && del.code === 0) {
                safeAudit({ idempotencyKey: `${id}:nsg-${proto}`, action: "nsg-rule.deleted", target: ruleName });
                log(`vm delete ${vmName}: removed NSG pair rule ${ruleName}`);
              } else {
                safeAudit({ idempotencyKey: `${id}:nsg-${proto}-kept`, action: "nsg-rule.delete-failed", target: ruleName });
                log(`vm delete ${vmName}: could not remove NSG rule ${ruleName} (${(del && (del.stderr || `exit code ${del.code}`)) || "spawn failed"})`);
              }
            }
          } catch (err) {
            safeAudit({ idempotencyKey: `${id}:nsg-failed`, action: "nsg-rule.delete-failed", target: vmName });
            log(`vm delete ${vmName}: NSG pair cleanup skipped (${(err && err.message) || err})`);
          }
        }
        safeAudit({ idempotencyKey: `${id}:done`, action: "vm.delete.done", target: vmName });
        log(`vm delete ${vmName}: done`);
        const out = { ok: true };
        if (removed.length === 1) out.diskRemoved = removed[0];
        else if (removed.length > 1) out.diskRemoved = removed;
        if (claimedRemoved.length === 1) out.libraryRemoved = claimedRemoved[0];
        else if (claimedRemoved.length > 1) out.libraryRemoved = claimedRemoved;
        if (keptList.length === 1) out.diskKept = keptList[0];
        else if (keptList.length > 1) out.diskKept = keptList;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/switches/delete") {
        // Loopback switch removal: strict name check first (no spawn on
        // hostile input), then unknown-switch 400, then attached-VM 400
        // naming the users, else Remove-VMSwitch.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        let switchName;
        try {
          switchName = validateSwitchName(form.switchName);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: ${err && err.message}` }));
          return true;
        }
        let switches;
        try {
          switches = await listSwitches(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!switches.includes(switchName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `unknown switch ${JSON.stringify(switchName)}: not on this host` }));
          return true;
        }
        let attached;
        try {
          attached = await listAdapterSwitches(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "adapter scan failed" }));
          return true;
        }
        const users = [...new Set(attached.filter((m) => m.switchName === switchName).map((m) => m.vmName))];
        if (users.length > 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `switch in use by VMs: ${users.join(", ")}` }));
          return true;
        }
        counter += 1;
        const id = `swdel-${Date.now().toString(36)}-${counter}`;
        safeAudit({ idempotencyKey: `${id}:start`, action: "switch.delete.start", target: switchName });
        let r;
        try {
          r = await runPs(buildSwitchRemoveScript(switchName));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "remove failed" }));
          return true;
        }
        if (!r || typeof r.code !== "number" || r.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (r && r.stderr) || "remove failed" }));
          return true;
        }
        safeAudit({ idempotencyKey: `${id}:done`, action: "switch.delete.done", target: switchName });
        log(`switch delete ${switchName}: done`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return true;
      }
      if (req.method === "POST" && url.pathname === "/ops/switches/host-address") {
        // Loopback host vNIC address for the self-check's static-IP plan:
        // set {switchName, ip} is idempotent (second call reports
        // existed), {switchName, clear:true} removes the vNIC's IPv4s.
        let form;
        try {
          form = await readOpsBody(req);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "unreadable form" }));
          return true;
        }
        let switchName;
        try {
          switchName = validateSwitchName(form.switchName);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `invalid input: ${err && err.message}` }));
          return true;
        }
        const clear = isTruthyFlag(form.clear);
        let ip = null;
        if (!clear) {
          const raw = form.ip === undefined || form.ip === null ? "" : String(form.ip).trim();
          if (raw === "") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid input: ip is required (or clear:true)" }));
            return true;
          }
          try {
            validateIpv4(raw, "ip");
          } catch (err) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `invalid input: ${err && err.message}` }));
            return true;
          }
          ip = raw;
        }
        let switches;
        try {
          switches = await listSwitches(runPs);
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "list failed" }));
          return true;
        }
        if (!switches.includes(switchName)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: `unknown switch ${JSON.stringify(switchName)}: not on this host` }));
          return true;
        }
        const interfaceAlias = hostInterfaceAlias(switchName);
        counter += 1;
        const id = `hostaddr-${Date.now().toString(36)}-${counter}`;
        safeAudit({ idempotencyKey: `${id}:start`, action: "host-address.start", target: switchName });
        if (clear) {
          let r;
          try {
            r = await runPs(buildHostAddressClearScript(interfaceAlias));
          } catch (err) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: (err && err.message) || "clear failed" }));
            return true;
          }
          if (!r || typeof r.code !== "number" || r.code !== 0) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: (r && r.stderr) || "clear failed" }));
            return true;
          }
          safeAudit({ idempotencyKey: `${id}:done`, action: "host-address.done", target: switchName });
          log(`host-address clear ${switchName}: done`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, interfaceAlias, cleared: true }));
          return true;
        }
        let current = [];
        try {
          const lr = await runPs(buildHostAddressListScript(interfaceAlias));
          if (lr && lr.code === 0) current = parseHostAddresses(String(lr.stdout || ""));
        } catch {
          current = [];
        }
        if (current.includes(ip)) {
          safeAudit({ idempotencyKey: `${id}:done`, action: "host-address.done", target: switchName });
          log(`host-address set ${switchName} ${ip}: done (existed)`);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, interfaceAlias, ip, existed: true }));
          return true;
        }
        let sr;
        try {
          sr = await runPs(buildHostAddressSetScript(interfaceAlias, ip));
        } catch (err) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (err && err.message) || "set failed" }));
          return true;
        }
        if (!sr || typeof sr.code !== "number" || sr.code !== 0) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: (sr && sr.stderr) || "set failed" }));
          return true;
        }
        safeAudit({ idempotencyKey: `${id}:done`, action: "host-address.done", target: switchName });
        log(`host-address set ${switchName} ${ip}: done`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, interfaceAlias, ip, existed: false }));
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

// ---------------------------------------------------------------------------
// Per-VM NAT chain data core: fixed Get-NetNatStaticMapping/adapters readers
// plus pure parsing/matching. All scripts are fixed text with no
// interpolation, so untrusted input can never reach powershell.exe through
// them. The host forwards through Windows NAT (not netsh portproxy), so the
// mapping table comes from Get-NetNatStaticMapping.


// Add-NetNatStaticMapping is built only from validated parts: the NAT name
// comes from the host's own Get-NetNat output and must still match the
// strict name pattern, IPs pass validateIpv4, ports are integers 1-65535,
// protocol is TCP or UDP. Numbers ride bare; strings ride single-quoted,
// which is safe exactly because quotes and separators are rejected above.
const NAT_PROTOCOLS = new Set(["TCP", "UDP"]);
const NAT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const EXTERNAL_ADDR = "0.0.0.0";

// Azure NSG helpers for the host-forward flow: on an Azure-hosted host,
// mapping an external port is only half the job — the host NIC's NSG
// must also allow it. One consolidated pair per VM (AA-<vm>-TCP /
// AA-<vm>-UDP) accumulates that VM's mapped ports, so the NSG never fills
// with one-rule-per-port entries. Only exact AA-<vm>-TCP/UDP names for VMs
// in the listing are ever written or deleted; anything else in the NSG is
// left untouched.
const AZURE_NSG_BASE_PRIORITY = 1000;
const AZURE_NSG_MAX_PRIORITY = 4096;
const AZURE_NSG_MAX_ENTRIES = 200;

function azureAgentRuleName(vmName, proto) {
  const p = String(proto || "").toUpperCase();
  if (p !== "TCP" && p !== "UDP") throw new Error(`invalid protocol for NSG rule: ${JSON.stringify(proto)}`);
  // Azure rule names allow letters, digits, dot, underscore, hyphen only
  // (no spaces) and cap at 80 chars; the AA- prefix keeps agent-managed
  // rules identifiable per VM in the portal.
  const clean = String(vmName || "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 60);
  return `AA-${clean || "vm"}-${p}`.slice(0, 80);
}

// Managed-rule name pattern (AA-<anything>-TCP/UDP): used to spot orphaned
// agent rules whose VM is gone. Reported only — never written or deleted
// by pattern; writes and deletes target exact expected names.
const AZURE_NSG_ORPHAN_RE = /^AA-.+-(TCP|UDP)$/;

// Read-only NSG state for one host port against one VM's managed rule:
// which managed rule covers it (AA-<vm>-TCP/UDP only — the only names the
// agent ever writes for this VM) and whether some other pre-existing rule
// already allows it. Foreign names surface here for display only, so the
// page can show a port was mapped before in the NSG; writes still go to
// the managed rules alone.
function azurePortNsgState(rules, port, proto, managedName) {
  const p = String(proto || "TCP").toUpperCase() === "UDP" ? "UDP" : "TCP";
  const list = Array.isArray(rules) ? rules : [];
  const managedRule = managedName ? list.find((r) => r && r.name === managedName) : undefined;
  const coveredBy = managedRule && azureRuleCoversPort(managedRule, port, p) ? managedName : null;
  const allowedByRule = coveredBy
    ? null
    : list.find((r) => r && r.name !== managedName && azureRuleCoversPort(r, port, p));
  return {
    proto: p,
    rule: managedName || null,
    managedExists: !!managedRule,
    coveredBy,
    allowedBy: allowedByRule ? String(allowedByRule.name || "") : null,
  };
}

// Union of mapped external ports per protocol from NAT table rows.
function azureUnionPorts(forwards) {
  const out = { TCP: [], UDP: [] };
  const seen = { TCP: new Set(), UDP: new Set() };
  for (const f of Array.isArray(forwards) ? forwards : []) {
    const port = f && typeof f.externalPort === "number" ? f.externalPort : Number(f && f.externalPort);
    const proto = String((f && f.protocol) || "TCP").toUpperCase();
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (proto !== "TCP" && proto !== "UDP") continue;
    if (!seen[proto].has(port)) {
      seen[proto].add(port);
      out[proto].push(port);
    }
  }
  out.TCP.sort((a, b) => a - b);
  out.UDP.sort((a, b) => a - b);
  return out;
}

function azureNextPriority(rules) {
  const nums = (Array.isArray(rules) ? rules : [])
    .map((r) => (r && typeof r.priority === "number" ? r.priority : Number(r && r.priority)))
    .filter((n) => Number.isInteger(n) && n >= 100 && n <= AZURE_NSG_MAX_PRIORITY);
  if (nums.length === 0) return AZURE_NSG_BASE_PRIORITY;
  const next = Math.max(...nums) + 10;
  return next <= AZURE_NSG_MAX_PRIORITY ? next : null;
}

function azurePortCovered(portRanges, port) {
  const list = Array.isArray(portRanges) ? portRanges : portRanges === undefined || portRanges === null ? [] : [portRanges];
  for (const entry of list) {
    const t = String(entry == null ? "" : entry).trim();
    if (t === "") continue;
    if (t === "*") return true;
    if (/^\d+$/.test(t)) {
      if (Number(t) === port) return true;
      continue;
    }
    const m = /^(\d+)-(\d+)$/.exec(t);
    if (m && Number(m[1]) <= port && port <= Number(m[2])) return true;
  }
  return false;
}

function azureRuleCoversPort(rule, port, proto) {
  if (!rule || typeof rule !== "object") return false;
  if (String(rule.direction || "").toLowerCase() !== "inbound") return false;
  if (String(rule.access || "").toLowerCase() !== "allow") return false;
  const p = String(rule.protocol || "").toLowerCase();
  const want = String(proto || "").toLowerCase();
  if (p !== "*" && p !== want) return false;
  const ranges = [];
  if (rule.destinationPortRange !== undefined) ranges.push(rule.destinationPortRange);
  if (Array.isArray(rule.destinationPortRanges)) ranges.push(...rule.destinationPortRanges);
  return azurePortCovered(ranges, port);
}

// Resolve this host's NIC id (Azure hosts only): vm -> first NIC id.
// Shared by the NSG and load-balancer lookups. Throws with a loud reason.
async function resolveHostNicId(runPs, azure) {
  const ident = azure && typeof azure === "object" ? azure : null;
  if (!ident || ident.isAzure !== true) throw new Error("not an Azure host");
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  const subscriptionId = typeof ident.subscriptionId === "string" ? ident.subscriptionId.trim() : "";
  const resourceGroup = typeof ident.resourceGroup === "string" ? ident.resourceGroup.trim() : "";
  const hostVm = typeof ident.vmName === "string" ? ident.vmName.trim() : "";
  if (!/^[0-9a-fA-F-]{36}$/.test(subscriptionId) || !/^[A-Za-z0-9()._-]+$/.test(resourceGroup) || hostVm === "") {
    throw new Error("host Azure identity incomplete: cannot scope the lookup");
  }
  const nicRes = await runPs(
    `az vm show --subscription ${q(subscriptionId)} --name ${q(hostVm)} --resource-group ${q(resourceGroup)} --query networkProfile.networkInterfaces[0].id -o tsv`
  );
  if (!nicRes || nicRes.code !== 0) {
    throw new Error(`az vm show failed: ${String((nicRes && nicRes.stderr) || `exit code ${nicRes && nicRes.code}`).slice(0, 200)}`);
  }
  const nicId = String(nicRes.stdout || "").trim();
  if (!nicId.startsWith("/subscriptions/") || /[\s'";]/.test(nicId)) {
    throw new Error("host NIC id unreadable: cannot scope the lookup");
  }
  return { subscriptionId, resourceGroup, nicId };
}

// Resolve the host NIC's NSG and list its rules (Azure hosts only).
// Mirrors the operator's az workflow: nic -> nsg -> rule list.
// Throws on any failure (unreadable NIC, missing NSG, bad JSON) — callers
// turn that into a loud, specific error or a degraded page section.
async function readHostNsg(runPs, azure) {
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  try {
    const { subscriptionId, resourceGroup, nicId } = await resolveHostNicId(runPs, azure);
    const nsgRes = await runPs(`az network nic show --ids ${q(nicId)} --query networkSecurityGroup.id -o tsv`);
    if (!nsgRes || nsgRes.code !== 0) {
      throw new Error(`az network nic show failed: ${String((nsgRes && nsgRes.stderr) || `exit code ${nsgRes && nsgRes.code}`).slice(0, 200)}`);
    }
    const nsgId = String(nsgRes.stdout || "").trim();
    const nsgName = nsgId === "" || nsgId.toLowerCase() === "null" ? "" : nsgId.split("/").pop();
    if (nsgName === "" || !/^[A-Za-z0-9_.-]+$/.test(nsgName)) {
      throw new Error("no NSG on the host NIC: attach one in Azure first");
    }
    const listRes = await runPs(`az network nsg rule list --subscription ${q(subscriptionId)} --resource-group ${q(resourceGroup)} --nsg-name ${q(nsgName)} -o json`);
    if (!listRes || listRes.code !== 0) {
      throw new Error(`az nsg rule list failed: ${String((listRes && listRes.stderr) || `exit code ${listRes && listRes.code}`).slice(0, 200)}`);
    }
    let rules;
    try {
      rules = JSON.parse(String(listRes.stdout || "").trim() === "" ? "[]" : listRes.stdout);
    } catch {
      throw new Error("az nsg rule list returned unreadable JSON");
    }
    if (!Array.isArray(rules)) throw new Error("az nsg rule list returned unreadable JSON");
    return { subscriptionId, resourceGroup, nsgName, rules };
  } catch (err) {
    throw new Error(String((err && err.message) || err).slice(0, 200));
  }
}

// Parse one `az network lb show` document into frontend configs, backend
// pools and inbound NAT rules, tolerating properties-or-flat shapes and
// single ports vs ranges. Pure: unknown shapes yield no rows, never a throw.
// Pools matter because an inbound NAT rule can target a backend pool
// (all its NICs) instead of one NIC directly.
function parseLbShow(doc) {
  const d = doc && typeof doc === "object" ? doc : {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  const prop = (o) => (o && typeof o === "object" && o.properties && typeof o.properties === "object" ? o.properties : o && typeof o === "object" ? o : {});
  const tail = (id) => String(id || "").split("/").pop();
  const num = (v) => {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  };
  // First usable port wins: single-value fields come back as 0 (or junk)
  // when the rule uses ranges, so fall through to the range starts.
  const pickPort = (...vals) => {
    for (const v of vals) {
      const n = num(v);
      if (n !== null) return n;
    }
    return null;
  };
  const frontends = arr(d.frontendIPConfigurations || d.frontendIpConfigurations)
    .map((f) => {
      const p = prop(f);
      const pip = p.publicIPAddress || p.publicIpAddress || {};
      return { name: String((f && f.name) || ""), ipId: String((pip && (pip.id || pip.Id)) || "") };
    })
    .filter((f) => f.name !== "");
  const pools = arr(d.backendAddressPools || d.backendPools)
    .map((b) => {
      const p = prop(b);
      const members = arr(p.backendIPConfigurations || p.backendIpConfigurations)
        .map((m) => String((m && (m.id || m.Id)) || ""))
        .filter((id) => id !== "");
      return { name: String((b && b.name) || ""), id: String((b && b.id) || ""), members };
    })
    .filter((b) => b.id !== "");
  const rules = arr(d.inboundNatRules)
    .map((r) => {
      const p = prop(r);
      const fip = p.frontendIPConfiguration || p.frontendIpConfiguration || {};
      const bip = p.backendIPConfiguration || p.backendIpConfiguration || {};
      const pool = p.backendAddressPool || p.backendPool || {};
      const protoRaw = String(p.protocol || (r && r.protocol) || "");
      const protocol = /^tcp$/i.test(protoRaw) ? "TCP" : /^udp$/i.test(protoRaw) ? "UDP" : /^all$/i.test(protoRaw) ? "All" : "";
      return {
        name: String((r && r.name) || ""),
        frontend: tail(fip.id || fip.Id),
        frontendPort: pickPort(p.frontendPort, r && r.frontendPort, p.frontendPortRangeStart, p.frontendPortRangeEnd),
        backendPort: pickPort(p.backendPort, r && r.backendPort, p.backendPortRangeStart, p.backendPortRangeEnd),
        protocol,
        target: String(bip.id || bip.Id || ""),
        pool: String(pool.id || pool.Id || ""),
      };
    })
    .filter((r) => r.name !== "" && r.backendPort !== null);
  return { frontends, pools, rules };
}

// Inbound NAT rules of every load balancer in the subscription that target
// this host's NIC, with frontend IPs resolved to dotted strings. Read-only;
// throws on any failure (callers degrade: the page omits the section or
// notes it unreadable).
// Returns { targets, frontends, rules, loadBalancers, lbs, rulesSeen }: targets hit this
// host (each with lbId for later writes); frontends lists every frontend
// config for the page's LB picker; rules lists every inbound NAT rule for
// clash checks on write; loadBalancers lists every balancer with location
// for creating new frontend IPs. Protocol is TCP/UDP/All as Azure reports it
// (All matches either proto).
async function readHostLbTargets(runPs, azure) {
  // Load balancers are often parked in a networking resource group, not the
  // host's, so list subscription-wide and address each LB by id. A NAT rule
  // counts when it names this host's NIC directly OR lands in a backend
  // pool holding the NIC (portal Target column shows the VM either way).
  const { subscriptionId, nicId } = await resolveHostNicId(runPs, azure);
  const nicName = nicId.split("/").pop().toLowerCase();
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  const parseJson = (stdout, what) => {
    let parsed;
    try {
      parsed = JSON.parse(String(stdout || "").trim() === "" ? "[]" : stdout);
    } catch {
      throw new Error(`az ${what} returned unreadable JSON`);
    }
    return parsed;
  };
  const nicHit = (id) => String(id || "").toLowerCase().includes(`/networkinterfaces/${nicName}/`);
  const listRes = await runPs(`az network lb list --subscription ${q(subscriptionId)} -o json`);
  if (!listRes || listRes.code !== 0) {
    throw new Error(`az network lb list failed: ${String((listRes && listRes.stderr) || `exit code ${listRes && listRes.code}`).slice(0, 200)}`);
  }
  const lbs = parseJson(listRes.stdout, "network lb list");
  const ids = (Array.isArray(lbs) ? lbs : []).map((lb) => (lb && typeof lb.id === "string" ? lb.id : "")).filter((n) => n !== "");
  const out = [];
  const allFrontends = [];
  const allRules = [];
  const allLbs = [];
  const ipIds = new Set();
  const pending = [];
  let rulesSeen = 0;
  for (const lbId of ids) {
    const showRes = await runPs(`az network lb show --ids ${q(lbId)} -o json`);
    if (!showRes || showRes.code !== 0) {
      throw new Error(`az network lb show failed for ${lbId}: ${String((showRes && showRes.stderr) || `exit code ${showRes && showRes.code}`).slice(0, 200)}`);
    }
    const doc = parseJson(showRes.stdout, "network lb show");
    const lbName = doc && typeof doc.name === "string" && doc.name !== "" ? doc.name : lbId.split("/").pop();
    allLbs.push({ name: lbName, id: lbId, location: doc && typeof doc.location === "string" ? doc.location : "" });
    const { frontends, pools, rules } = parseLbShow(doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {});
    rulesSeen += rules.length;
    const poolHitsNic = {};
    for (const pool of pools) {
      poolHitsNic[pool.id.toLowerCase()] = pool.members.some(nicHit);
    }
    const ipByName = {};
    for (const f of frontends) {
      ipByName[f.name] = f.ipId;
      if (f.ipId !== "") ipIds.add(f.ipId);
      allFrontends.push({ lb: lbName, lbId, name: f.name, ipId: f.ipId });
    }
    for (const r of rules) {
      allRules.push({ lb: lbName, lbId, rule: r.name, frontend: r.frontend, frontendPort: r.frontendPort, backendPort: r.backendPort, protocol: r.protocol });
      const pooled = r.pool !== "" && !!poolHitsNic[r.pool.toLowerCase()];
      if (!nicHit(r.target) && !pooled) continue;
      pending.push({ lb: lbName, lbId, rule: r.name, frontend: r.frontend, ipId: ipByName[r.frontend] || "", frontendPort: r.frontendPort, backendPort: r.backendPort, protocol: r.protocol });
    }
  }
  const ipById = {};
  if (ipIds.size > 0) {
    try {
      const pubRes = await runPs(`az network public-ip list --subscription ${q(subscriptionId)} -o json`);
      if (pubRes && pubRes.code === 0) {
        const pubs = parseJson(pubRes.stdout, "network public-ip list");
        for (const p of Array.isArray(pubs) ? pubs : []) {
          if (p && typeof p.id === "string" && typeof p.ipAddress === "string" && p.ipAddress !== "") {
            ipById[p.id.toLowerCase()] = p.ipAddress;
          }
        }
      }
    } catch {
      // Fall back to frontend config names below; rows stay useful.
    }
  }
  for (const row of pending) {
    out.push({
      lb: row.lb,
      lbId: row.lbId,
      rule: row.rule,
      frontend: row.frontend,
      frontendIp: row.ipId !== "" ? ipById[row.ipId.toLowerCase()] || "" : "",
      frontendPort: row.frontendPort,
      backendPort: row.backendPort,
      protocol: row.protocol,
    });
  }
  for (const f of allFrontends) {
    f.ip = f.ipId !== "" ? ipById[f.ipId.toLowerCase()] || "" : "";
    delete f.ipId;
  }
  return { targets: out, frontends: allFrontends, rules: allRules, loadBalancers: allLbs, lbs: ids.length, rulesSeen, nicId };
}

// Agent-managed LB inbound NAT rule name: AA-<vm>-<TCP|UDP>-<frontendPort>.
// Same sanitizer as the NSG pair names; unique per VM, protocol and
// frontend port so parallel mappings never collide in the portal.
function azureLbRuleName(vmName, proto, frontendPort) {
  const p = String(proto || "").toUpperCase();
  if (p !== "TCP" && p !== "UDP") throw new Error(`invalid protocol for LB rule: ${JSON.stringify(proto)}`);
  if (!Number.isInteger(frontendPort) || frontendPort < 1 || frontendPort > 65534) {
    throw new Error(`invalid frontend port for LB rule: ${JSON.stringify(frontendPort)}`);
  }
  const clean = String(vmName || "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
  return `AA-${clean || "vm"}-${p}-${frontendPort}`;
}

// Strict Azure resource-id splits. Null when the id is not the expected
// shape — callers turn that into a loud 400/500 instead of a weird az call.
function parseLbIdParts(lbId) {
  const m = /^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Network\/loadBalancers\/([^/]+)$/i.exec(String(lbId || ""));
  return m ? { rg: m[1], name: m[2] } : null;
}

function parseNicIdParts(nicId) {
  const m = /^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)\/providers\/Microsoft\.Network\/networkInterfaces\/([^/]+)$/i.exec(String(nicId || ""));
  return m ? { rg: m[1], name: m[2] } : null;
}

// Create one inbound NAT rule on the LB and attach it to the host NIC
// ( LB frontend ip:port -> backend port ), then bind the rule to the
// host's first IP configuration. Rolls the rule back when the attach
// fails. Returns { rule }. Throws with a loud reason otherwise.
async function createHostLbNatRule(runPs, azure, nicId, { lbId, frontend, frontendPort, backendPort, proto, vmName }) {
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  const lb = parseLbIdParts(lbId);
  if (!lb) throw new Error("unknown load balancer: pick one from the list");
  const nic = parseNicIdParts(nicId);
  if (!nic) throw new Error("host NIC id unreadable: cannot attach the LB rule");
  const ruleName = azureLbRuleName(vmName, proto, frontendPort);
  const azProto = String(proto).toUpperCase() === "UDP" ? "Udp" : "Tcp";
  const create = await runPs(
    `az network lb inbound-nat-rule create --resource-group ${q(lb.rg)} --lb-name ${q(lb.name)} ` +
      `--name ${q(ruleName)} --protocol ${azProto} --frontend-ip-name ${q(frontend)} --frontend-port ${frontendPort} --backend-port ${backendPort}`
  );
  if (!create || create.code !== 0) {
    throw new Error(`az lb nat rule create failed: ${String((create && create.stderr) || `exit code ${create && create.code}`).slice(0, 200)}`);
  }
  try {
    const cfgRes = await runPs(`az network nic show --ids ${q(nicId)} --query ipConfigurations[0].name -o tsv`);
    const cfgName = String((cfgRes && cfgRes.stdout) || "").trim();
    if (!cfgRes || cfgRes.code !== 0 || cfgName === "") {
      throw new Error(`az network nic show failed: ${String((cfgRes && cfgRes.stderr) || `exit code ${cfgRes && cfgRes.code}`).slice(0, 200)}`);
    }
    const attach = await runPs(
      `az network nic ip-config inbound-nat-rule add --resource-group ${q(nic.rg)} --nic-name ${q(nic.name)} --ip-config-name ${q(cfgName)} --lb-name ${q(lb.name)} --inbound-nat-rule ${q(ruleName)}`
    );
    if (!attach || attach.code !== 0) {
      throw new Error(`az nic nat rule attach failed: ${String((attach && attach.stderr) || `exit code ${attach && attach.code}`).slice(0, 200)}`);
    }
  } catch (err) {
    try {
      await runPs(`az network lb inbound-nat-rule delete --resource-group ${q(lb.rg)} --lb-name ${q(lb.name)} --name ${q(ruleName)}`);
    } catch {}
    throw err;
  }
  return { rule: ruleName };
}

// Delete one inbound NAT rule from its load balancer. Throws loudly.
async function deleteLbNatRule(runPs, lbId, ruleName) {
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  const lb = parseLbIdParts(lbId);
  if (!lb) throw new Error("unknown load balancer: cannot delete the rule");
  const del = await runPs(`az network lb inbound-nat-rule delete --resource-group ${q(lb.rg)} --lb-name ${q(lb.name)} --name ${q(ruleName)}`);
  if (!del || del.code !== 0) {
    throw new Error(`az lb nat rule delete failed: ${String((del && del.stderr) || `exit code ${del && del.code}`).slice(0, 200)}`);
  }
}

// Reconcile one AA-<vm>-TCP/UDP pair per VM with that VM's mapped ports.
// perVm maps each VM name to its wanted ports ({ TCP: [...], UDP: [...] }).
// Adds missing coverage, prunes stale entries, deletes a pair left empty —
// and never touches anything else, so foreign rules are always safe.
// Managed-pattern names (AA-*-TCP/UDP) with no owning VM are reported as
// orphaned, never written or deleted. Returns per-port coverage plus what
// changed; throws nothing (failures come back as allowed:false).
async function reconcileAzureNsg(runPs, azure, perVm) {
  const ident = azure && typeof azure === "object" ? azure : null;
  if (!ident || ident.isAzure !== true) return null;
  const covered = [];
  const added = [];
  const removed = [];
  const deleted = [];
  const preexisting = [];
  const orphaned = [];
  const rulesOut = {};
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  try {
    const { subscriptionId, resourceGroup, nsgName, rules } = await readHostNsg(runPs, azure);
    const expected = new Set();
    const want = {};
    for (const [vmName, union] of Object.entries(perVm && typeof perVm === "object" ? perVm : {})) {
      if (typeof vmName !== "string" || vmName === "") continue;
      want[vmName] = { TCP: [], UDP: [] };
      for (const proto of ["TCP", "UDP"]) {
        expected.add(azureAgentRuleName(vmName, proto));
        const list = union && Array.isArray(union[proto]) ? union[proto] : [];
        const seen = new Set();
        for (const p of list) {
          if (Number.isInteger(p) && p >= 1 && p <= 65535 && !seen.has(p)) {
            seen.add(p);
            want[vmName][proto].push(p);
          }
        }
        want[vmName][proto].sort((a, b) => a - b);
      }
    }
    for (const vmName of Object.keys(want)) {
      rulesOut[vmName] = {};
      for (const proto of ["TCP", "UDP"]) {
        const w = want[vmName][proto];
        const ruleName = azureAgentRuleName(vmName, proto);
        const existing = rules.find((r) => r && r.name === ruleName);
        const current = existing ? azureManagedEntries(existing) : [];
        const keep = current.filter((e) => e === "*" || (e.range && w.some((p) => p >= e.lo && p <= e.hi)) || (!e.range && w.includes(e.port)));
        const missing = w.filter((p) => !azurePortCovered(keep.map(azureEntryText), p));
        let next = [...keep.map(azureEntryText), ...missing.map(String)];
        next = [...new Set(next)];
        if (next.length > AZURE_NSG_MAX_ENTRIES) {
          return { allowed: false, covered, added, removed, deleted, rules: rulesOut, error: `managed rule ${ruleName} would exceed ${AZURE_NSG_MAX_ENTRIES} entries` };
        }
        if (!existing) {
          if (w.length === 0) continue;
          const priority = azureNextPriority(rules);
          if (priority === null) {
            return { allowed: false, covered, added, removed, deleted, rules: rulesOut, error: "no free NSG priority (100-4096 exhausted)" };
          }
          const azProto = proto === "UDP" ? "Udp" : "Tcp";
          const createRes = await runPs(
            `az network nsg rule create --subscription ${q(subscriptionId)} --resource-group ${q(resourceGroup)} --nsg-name ${q(nsgName)} ` +
              `--name ${q(ruleName)} --description ${q(`agent managed ports for ${vmName}`)} --priority ${priority} ` +
              `--direction Inbound --access Allow --protocol ${azProto} --source-address-prefixes '*' --source-port-ranges '*' ` +
              `--destination-address-prefixes '*' --destination-port-ranges ${next.map((p) => `'${p}'`).join(" ")}`
          );
          if (!createRes || createRes.code !== 0) {
            return { allowed: false, covered, added, removed, deleted, rules: rulesOut, error: `az nsg rule create failed: ${String((createRes && createRes.stderr) || `exit code ${createRes && createRes.code}`).slice(0, 200)}` };
          }
          for (const p of w) {
            covered.push({ port: p, proto, rule: ruleName });
            added.push({ port: p, proto, rule: ruleName });
          }
          rulesOut[vmName][proto] = { rule: ruleName, action: "created" };
          continue;
        }
        const same = next.length === current.map(azureEntryText).length && next.every((e) => current.map(azureEntryText).includes(e));
        if (same) {
          for (const p of w) covered.push({ port: p, proto, rule: ruleName });
          if (w.length > 0) rulesOut[vmName][proto] = { rule: ruleName, action: "covered" };
          continue;
        }
        if (next.length === 0) {
          const delRes = await runPs(
            `az network nsg rule delete --subscription ${q(subscriptionId)} --resource-group ${q(resourceGroup)} --nsg-name ${q(nsgName)} --name ${q(ruleName)}`
          );
          if (!delRes || delRes.code !== 0) {
            return { allowed: false, covered, added, removed, deleted, rules: rulesOut, error: `az nsg rule delete failed: ${String((delRes && delRes.stderr) || `exit code ${delRes && delRes.code}`).slice(0, 200)}` };
          }
          deleted.push(ruleName);
          rulesOut[vmName][proto] = { rule: ruleName, action: "deleted" };
          continue;
        }
        const updateRes = await runPs(
          `az network nsg rule update --subscription ${q(subscriptionId)} --resource-group ${q(resourceGroup)} --nsg-name ${q(nsgName)} --name ${q(ruleName)} ` +
            `--destination-port-ranges ${next.map((p) => `'${p}'`).join(" ")}`
        );
        if (!updateRes || updateRes.code !== 0) {
          return { allowed: false, covered, added, removed, deleted, rules: rulesOut, error: `az nsg rule update failed: ${String((updateRes && updateRes.stderr) || `exit code ${updateRes && updateRes.code}`).slice(0, 200)}` };
        }
        for (const p of w) covered.push({ port: p, proto, rule: ruleName });
        const before = new Set(current.map(azureEntryText));
        for (const e of next) {
          if (!before.has(e)) {
            const n = /^\d+$/.test(e) ? Number(e) : null;
            if (n !== null && w.includes(n)) added.push({ port: n, proto, rule: ruleName });
          }
        }
        for (const e of current.map(azureEntryText)) {
          if (!next.includes(e)) {
            const n = /^\d+$/.test(e) ? Number(e) : null;
            removed.push({ port: n, proto, rule: ruleName, entry: e });
          }
        }
        rulesOut[vmName][proto] = { rule: ruleName, action: "updated" };
      }
    }
    // Ports wanted per VM that a pre-existing non-managed rule already
    // allows: read-only context ("mapped before in the NSG"). Writes still
    // go to the managed pairs alone — managed coverage is what counts.
    for (const [vmName, w] of Object.entries(want)) {
      for (const proto of ["TCP", "UDP"]) {
        for (const port of w[proto]) {
          const hit = rules.find((r) => r && !expected.has(r.name) && azureRuleCoversPort(r, port, proto));
          if (hit) preexisting.push({ port, proto, rule: String(hit.name || ""), vm: vmName });
        }
      }
    }
    for (const r of rules) {
      if (r && typeof r.name === "string" && AZURE_NSG_ORPHAN_RE.test(r.name) && !expected.has(r.name) && !orphaned.includes(r.name)) {
        orphaned.push(r.name);
      }
    }
    return { allowed: true, covered, added, removed, deleted, rules: rulesOut, preexisting, orphaned };
  } catch (err) {
    return { allowed: false, covered, added, removed, deleted, rules: rulesOut, error: String((err && err.message) || err).slice(0, 200) };
  }
}

// Managed-rule entries in structured form: { range: bool, lo, hi, port }.
function azureManagedEntries(rule) {
  const out = [];
  const push = (text) => {
    const t = String(text == null ? "" : text).trim();
    if (t === "" || t === "*") {
      if (t === "*") out.push({ range: true, lo: 1, hi: 65535, text: t });
      return;
    }
    const m = /^(\d+)-(\d+)$/.exec(t);
    if (m) {
      out.push({ range: true, lo: Number(m[1]), hi: Number(m[2]), text: t });
      return;
    }
    if (/^\d+$/.test(t)) out.push({ range: false, port: Number(t), text: t });
  };
  if (rule && rule.destinationPortRange !== undefined) push(rule.destinationPortRange);
  if (rule && Array.isArray(rule.destinationPortRanges)) rule.destinationPortRanges.forEach(push);
  return out;
}

function azureEntryText(e) {
  return e && typeof e.text === "string" ? e.text : "";
}

function buildAddNetNatScript({ natName, protocol, externalAddr, externalPort, internalAddr, internalPort } = {}) {
  if (typeof natName !== "string" || !NAT_NAME_RE.test(natName)) {
    throw new Error(`invalid natName: must match ${NAT_NAME_RE.source}`);
  }
  if (protocol !== "TCP" && protocol !== "UDP") {
    throw new Error(`invalid protocol: must be TCP or UDP (got ${JSON.stringify(protocol)})`);
  }
  validateIpv4(externalAddr, "externalAddr");
  validateIpv4(internalAddr, "internalAddr");
  for (const [which, value] of [["externalPort", externalPort], ["internalPort", internalPort]]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`invalid ${which}: must be an integer 1-65535 (got ${JSON.stringify(value)})`);
    }
  }
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  return `Add-NetNatStaticMapping -NatName ${q(natName)} -Protocol ${protocol} -ExternalIPAddress ${q(externalAddr)} -ExternalPort ${externalPort} -InternalIPAddress ${q(internalAddr)} -InternalPort ${internalPort}`;
}

function buildRemoveNetNatScript({ natName, protocol, externalAddr, externalPort } = {}) {
  if (typeof natName !== "string" || !NAT_NAME_RE.test(natName)) {
    throw new Error(`invalid natName: must match ${NAT_NAME_RE.source}`);
  }
  if (protocol !== "TCP" && protocol !== "UDP") {
    throw new Error(`invalid protocol: must be TCP or UDP (got ${JSON.stringify(protocol)})`);
  }
  validateIpv4(externalAddr, "externalAddr");
  if (!Number.isInteger(externalPort) || externalPort < 1 || externalPort > 65535) {
    throw new Error(`invalid externalPort: must be an integer 1-65535 (got ${JSON.stringify(externalPort)})`);
  }
  // Remove-NetNatStaticMapping takes no -Protocol/-External* parameters: it
  // removes -StaticMapping input objects. Filter the NAT's mappings on the
  // external tuple (address + port + protocol) and pipe the match to Remove.
  // The protocol compares as a string or its IP number (TCP=6, UDP=17)
  // because the mapping object may surface either shape.
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  const protoTest = protocol === "TCP" ? "($_.Protocol -eq 'TCP' -or $_.Protocol -eq 6)" : "($_.Protocol -eq 'UDP' -or $_.Protocol -eq 17)";
  return `Get-NetNatStaticMapping -NatName ${q(natName)} | Where-Object { $_.ExternalIPAddress -eq ${q(externalAddr)} -and $_.ExternalPort -eq ${externalPort} -and ${protoTest} } | Remove-NetNatStaticMapping -Confirm:$false`;
}

function buildNatListScript() {
  return "Get-NetNat | Select-Object Name | ConvertTo-Json -Compress";
}

async function listNatNames(runPs) {
  const r = await runPs(buildNatListScript());
  if (r.code !== 0) {
    throw new Error(r.stderr || `Get-NetNat failed with exit code ${r.code}`);
  }
  return parseSwitchList(String(r.stdout || ""));
}

function buildNetNatScript() {
  return "@(foreach ($n in (Get-NetNat)) { Get-NetNatStaticMapping -NatName $n.Name }) | Select-Object ExternalIPAddress,ExternalPort,InternalIPAddress,InternalPort,Protocol | ConvertTo-Json -Compress";
}

// One row per static mapping. Exact fixed shape; anything else is skipped
// (non-IPv4 addresses, non-integer ports, malformed rows).
function parseNetNat(stdout) {
  const raw = String(stdout || "").trim();
  if (raw === "") return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const externalAddr = typeof row.ExternalIPAddress === "string" ? row.ExternalIPAddress : "";
    const internalAddr = typeof row.InternalIPAddress === "string" ? row.InternalIPAddress : "";
    if (!/^\d+$/.test(String(row.ExternalPort ?? "")) || !/^\d+$/.test(String(row.InternalPort ?? ""))) continue;
    try {
      validateIpv4(externalAddr, "externalAddr");
      validateIpv4(internalAddr, "internalAddr");
    } catch {
      continue;
    }
    const entry = {
      externalAddr,
      externalPort: Number(row.ExternalPort),
      internalAddr,
      internalPort: Number(row.InternalPort),
    };
    // PowerShell 5.1 ConvertTo-Json serializes enums as numbers (the same
    // reason normalizeState maps VMState ints): a UDP mapping can arrive
    // as 17, "Udp", or "UDP". Canonicalize to TCP/UDP; anything else is
    // dropped and reads as the historical TCP default. Dropping is what
    // silently turned UDP forwards into TCP everywhere downstream
    // (display, clash checks, edit/delete/LB legs all key off protocol).
    const proto = normalizeNatProtocol(row.Protocol);
    if (proto !== null) entry.protocol = proto;
    out.push(entry);
  }
  return out;
}

// Canonical NAT protocol or null when unusable (caller defaults to TCP,
// matching the pre-existing display and clash behavior).
function normalizeNatProtocol(value) {
  if (typeof value === "number" && Number.isInteger(value)) {
    if (value === 6) return "TCP";
    if (value === 17) return "UDP";
    return null;
  }
  if (typeof value === "string") {
    const p = value.trim().toUpperCase();
    if (p === "TCP" || p === "UDP") return p;
  }
  return null;
}

function buildAdaptersScript() {
  return "Get-VMNetworkAdapter -All | Select-Object VMName,IPAddresses | ConvertTo-Json -Compress";
}

// One VM's adapters only: the detail page needs this VM's guest IP, not a
// host-wide scan that stalls on every other unreachable guest. Same
// projection as the -All scan, so adaptersTable consumes either shape.
function buildVmAdaptersScript(vmName) {
  if (typeof vmName !== "string" || !VM_NAME_RE_SPACED.test(vmName)) {
    throw new Error(`invalid vmName: must match ${VM_NAME_RE_SPACED.source}`);
  }
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  return `Get-VMNetworkAdapter -VMName ${q(vmName)} | Select-Object VMName,IPAddresses | ConvertTo-Json -Compress`;
}

// First usable guest IPv4 from a VMNetworkAdapter IPAddresses array:
// dotted-decimal only (anything with ":" is v6 and skipped), excluding
// loopback (127.*) and link-local APIPA (169.254.*).
function guestIpFor(addresses) {
  if (!Array.isArray(addresses)) return undefined;
  for (const a of addresses) {
    if (typeof a !== "string" || a.includes(":")) continue;
    let ip;
    try {
      ip = validateIpv4(a);
    } catch {
      continue;
    }
    if (ip.startsWith("127.") || ip.startsWith("169.254.")) continue;
    return ip;
  }
  return undefined;
}

// Join parsed NAT static mappings onto listVms rows via a { vmName: ip }
// guest-IP map on the mapping's internal address. Every VM gets an entry
// (possibly empty); forwards matching no VM land in unmapped.
function matchNetNat(vms, adapters, forwards) {
  const byVm = new Map();
  for (const vm of vms || []) {
    if (vm && typeof vm.name === "string" && !byVm.has(vm.name)) {
      byVm.set(vm.name, []);
    }
  }
  const unmapped = [];
  const table = adapters && typeof adapters === "object" ? adapters : {};
  for (const f of forwards || []) {
    let placed = false;
    for (const [name, rows] of byVm) {
      if (table[name] !== undefined && table[name] === f.internalAddr) {
        rows.push(f);
        placed = true;
        break;
      }
    }
    if (!placed) unmapped.push(f);
  }
  return { byVm, unmapped };
}

// Adapter JSON (Get-VMNetworkAdapter projection) is an array, or a single
// object when only one adapter exists. Reduce it to { vmName: guestIp },
// keeping only VMs with a usable address; the rest render "address
// unknown" on the detail view. Corrupt JSON is the caller's problem —
// readNatInputs catches it and turns it into an inline section error.
function adaptersTable(parsed) {
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const table = {};
  for (const row of rows) {
    if (!row || typeof row.VMName !== "string") continue;
    const ip = guestIpFor(row.IPAddresses);
    if (ip !== undefined && table[row.VMName] === undefined) {
      table[row.VMName] = ip;
    }
  }
  return table;
}

// Parse a comma-separated port box from the bulk-add form into a deduped
// list of valid ports. Throws with a human-readable reason (400 paths
// surface it verbatim); max 50 per call bounds the suggestion work.
function parsePortCsv(raw, max = 50) {
  const parts = String(raw === undefined || raw === null ? "" : raw)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  if (parts.length === 0) throw new Error("no ports given: enter comma-separated ports 1-65535");
  if (parts.length > max) throw new Error(`too many ports (max ${max} per call)`);
  const out = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) throw new Error(`invalid port ${JSON.stringify(part)}: must be an integer 1-65535`);
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`invalid port ${JSON.stringify(part)}: must be an integer 1-65535`);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

// New external ports scan upward from this floor: first empty port wins.
const SUGGESTED_PORT_FLOOR = 3333;

// Next free external port for the add-forward form: the first empty port
// at or above SUGGESTED_PORT_FLOOR, skipping anything taken host-wide
// (external ports must be unique per address) and anything already
// listening on this host (a NAT mapping cannot win against a local
// listener). vmPorts/allPorts/usedPorts all join the taken set: a mapped
// or listening port is never suggested, wherever it came from. Null when
// the range up to 65535 is full means "no suggestion".
function suggestExternalPort(vmPorts, allPorts, usedPorts = []) {
  const nums = (arr) => [...new Set((Array.isArray(arr) ? arr : []).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535))];
  const taken = new Set([...nums(vmPorts), ...nums(allPorts), ...nums(usedPorts)]);
  let cand = SUGGESTED_PORT_FLOOR;
  while (cand <= 65535 && taken.has(cand)) cand += 1;
  return cand <= 65535 ? cand : null;
}

// Host-listening ports (TCP listeners + UDP endpoints) in one cheap spawn.
// The add-forward suggestion skips these so a mapped port is never one
// another process on this host already owns. Single values come back as a
// JSON scalar (ConvertTo-Json unwraps one-element arrays); garbage parses
// to no ports, never a throw — the caller falls back to NAT-only data.
function buildHostListenerScript() {
  return [
    `$tcp = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort)`,
    `$udp = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort)`,
    `@($tcp + $udp | Sort-Object -Unique) | ConvertTo-Json -Compress`,
  ].join("\n");
}

function parseHostListeners(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || "").trim() === "" ? "[]" : stdout);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const out = [];
  for (const p of rows) {
    const n = typeof p === "number" ? p : Number(p);
    if (Number.isInteger(n) && n >= 1 && n <= 65535 && !out.includes(n)) out.push(n);
  }
  return out;
}

// Fold the two best-effort NAT queries (as Promise.allSettled results) into
// a match plus an optional inline error. Any failure — rejection,
// non-zero exit, or corrupt adapter JSON — leaves the VM table standing and
// surfaces only in the forwarding section.
function readNatInputs(vms, ppSettled, adSettled) {
  const table = {};
  let forwards = [];
  const problems = [];
  if (ppSettled.status === "fulfilled" && ppSettled.value.code === 0) {
    forwards = parseNetNat(ppSettled.value.stdout);
  } else if (ppSettled.status !== "fulfilled") {
    problems.push(
      `forwarding table: ${ppSettled.reason && ppSettled.reason.message ? ppSettled.reason.message : String(ppSettled.reason)}`
    );
  } else {
    problems.push(`forwarding table: ${ppSettled.value.stderr || `exit code ${ppSettled.value.code}`}`);
  }
  if (adSettled.status === "fulfilled" && adSettled.value.code === 0) {
    try {
      const raw = String(adSettled.value.stdout || "");
      Object.assign(table, adaptersTable(JSON.parse(raw.trim() === "" ? "[]" : raw)));
    } catch (err) {
      problems.push(`adapters: ${err && err.message ? err.message : String(err)}`);
    }
  } else if (adSettled.status !== "fulfilled") {
    problems.push(
      `adapters: ${adSettled.reason && adSettled.reason.message ? adSettled.reason.message : String(adSettled.reason)}`
    );
  } else {
    problems.push(`adapters: ${adSettled.value.stderr || `exit code ${adSettled.value.code}`}`);
  }
  const { byVm, unmapped } = matchNetNat(vms, table, forwards);
  return { table, byVm, unmapped, natError: problems.length === 0 ? null : problems.join("; ") };
}

// nat-map.json is hand-editable: validate a stored entry once at load so a
// garbage IP or a non-integer port renders the unrecorded prompt instead of
// a confident headline hop. Used for BOTH the headline and the primary-row
// pick so a string port cannot silently change ranking.
function validRecord(stored) {
  if (!stored || typeof stored !== "object" || typeof stored.publicIp !== "string") return undefined;
  try {
    validateIpv4(stored.publicIp, "publicIp");
  } catch {
    return undefined;
  }
  if (!Number.isInteger(stored.publicPort) || stored.publicPort < 1 || stored.publicPort > 65535) {
    return undefined;
  }
  return stored;
}

// Per-VM detail view: status, power buttons (same markup as the table row),
// and the unified chain table (load balancer -> host port + NSG rule ->
// guest, one row per forward plus unmapped LB backends). The recorded
// public endpoint fills the LB cell where no LB rule matches.
// Detail shell: flushed before the queries resolve, same streaming pattern
// as the list page. renderOpsVmPage stays as shell+body for direct callers.
function renderOpsVmShell(name) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(name)} — Local ops</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3em auto;padding:0 1em;color:#222}
.actions{display:flex;gap:.4em;flex-wrap:wrap}.power-form{margin:0}.power-form button{padding:.4em .8em;font-size:.9em}
input,select,textarea{box-sizing:border-box;max-width:100%}
.nat-form{margin:.6em 0}.nat-form label,.ports-form label,.install-form label,.bulk-form label,.lb-frontend-form label,.cred-form label{display:inline-block;white-space:nowrap;margin:.2em .8em .3em 0}.nat-form input,.nat-form select,.ports-form input,.install-form input,.bulk-form input,.bulk-form select,.lb-frontend-form input,.lb-frontend-form select,.cred-form input{padding:.4em;margin-left:.3em;max-width:12em}.nat-form button,.ports-form button,.install-form button,.exec-form button,.bulk-form button,.lb-frontend-form button,.cred-form button{padding:.4em .8em}.exec-form textarea{width:100%;max-width:26em;vertical-align:top}
.error{background:#fde8e8;border:1px solid #d66;padding:.6em 1em}.empty{color:#666;font-style:italic}
.dim{color:#666;font-size:.85em}.hint{color:#666;font-size:.85em}
#modal{display:none;position:fixed;inset:0;background:rgba(0,0,0,.4)}
#modal>div{background:#fff;max-width:24em;margin:20vh auto;padding:1.5em;border-radius:.5em}
#modal button{margin:.5em .5em 0 0;padding:.5em 1.2em}:focus-visible{outline:2px solid #0a66d8;outline-offset:2px}.tablewrap{overflow-x:auto}
.chain-table{border-collapse:collapse;width:100%}.chain-table th,.chain-table td{border:1px solid #ccc;padding:.5em;text-align:left;vertical-align:top}.chain-table input{padding:.4em;max-width:9em}.chain-table select{padding:.4em;max-width:16em}.chain-table button{padding:.4em .8em}</style>
</head><body>
<p><a href="/ops">All VMs</a></p>
<h1>${escapeHtml(name)}</h1>
<p id="loading">Loading virtual machine…</p>
`;
}

// Per-VM port watchlist ("Port health"): the saved list, each row with a
// live status span plus a per-row re-check, a check-all button, an add form
// (port number), and a remove button per row. Saves go through
// POST /ops/vm/ports as full replaces (each remove form carries the
// surviving ports as hidden keys, so it still works as a plain post without
// JS); probes go through the existing POST /ops/vm/port. On load every saved
// port is auto-probed in parallel. Each probe is single-shot: like the run
// page, a non-OK response stops polling that row instead of retrying it.
function renderPortsSection(vm, ports) {
  const safePorts = Array.isArray(ports) ? ports.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535) : [];
  const vmNameHtml = escapeHtml(vm.name);
  // Defense in depth: the name is allowlisted (no markup), but this lands
  // inside a script string, so neutralize a literal </script> anyway.
  const vmNameJs = JSON.stringify(vm.name).replace(/</g, "\\u003c");
  const portRows = safePorts
    .map(
      (p) =>
        `<li data-port="${p}"><strong>${p}</strong> <span class="port-status" data-port-status="${p}">checking...</span> ` +
        `<button type="button" data-recheck="${p}">Re-check</button> ` +
        `<form method="post" action="/ops/vm/ports" class="ports-form">` +
        `<input type="hidden" name="vmName" value="${vmNameHtml}">` +
        safePorts
          .filter((q) => q !== p)
          .map((q) => `<input type="hidden" name="ports" value="${q}">`)
          .join("") +
        `<button type="submit">Remove</button></form></li>`
    )
    .join("");
  const list =
    safePorts.length === 0
      ? `<p class="dim">No watched ports yet — add one below.</p>`
      : `<ul id="ports-list">${portRows}</ul>`;
  const checkAll = safePorts.length === 0 ? "" : `<p><button type="button" id="ports-check-all">Check all</button></p>`;
  const hidden = safePorts.map((p) => `<input type="hidden" name="ports" value="${p}">`).join("");
  return `<h2>Port health</h2>
<p id="ports-status" aria-live="polite"></p>
${checkAll}
${list}
<form method="post" action="/ops/vm/ports" class="ports-form">
<input type="hidden" name="vmName" value="${vmNameHtml}">
${hidden}
<label>Add port <input name="ports" placeholder="e.g. 80"></label>
<button type="submit">Watch port</button></form>
<script>
(function(){
var vmName=${vmNameJs};
function setPorts(s){var el=document.getElementById('ports-status');if(el)el.textContent=s;}
function spanFor(port){return document.querySelector('[data-port-status="'+port+'"]');}
async function probePort(port){
var span=spanFor(port);
if(span)span.textContent='checking...';
var data=new URLSearchParams({vmName:vmName,port:String(port)}).toString();
try{
var res=await fetch('/ops/vm/port',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data});
if(!res.ok){if(span)span.textContent='check failed ('+res.status+'). Polling stopped.';return;}
var body=await res.json();
if(span)span.textContent=body.open?('open'+(body.rdp?' (RDP)':'')):'closed';
}catch(e){if(span)span.textContent='check failed. Polling stopped.';}
}
var checkAllBtn=document.getElementById('ports-check-all');
if(checkAllBtn)checkAllBtn.addEventListener('click',function(){
setPorts('Checking...');
Array.prototype.forEach.call(document.querySelectorAll('#ports-list [data-port]'),function(li){probePort(li.getAttribute('data-port'));});
});
Array.prototype.forEach.call(document.querySelectorAll('[data-recheck]'),function(btn){
btn.addEventListener('click',function(){probePort(btn.getAttribute('data-recheck'));});
});
Array.prototype.forEach.call(document.querySelectorAll('.ports-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
setPorts('Saving...');
var fd=new FormData(f);
var params=[];
fd.forEach(function(value,key){if(key==='ports'&&String(value).trim()==='')return;params.push(encodeURIComponent(key)+'='+encodeURIComponent(value));});
fetch(f.getAttribute('action')||'/ops/vm/ports',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:params.join('&')}).then(function(res){
if(!res.ok){setPorts('Save failed: '+res.status);return;}
setPorts('Saved. Refreshing...');window.location.reload();
}).catch(function(){setPorts('Save failed.');});
});
});
Array.prototype.forEach.call(document.querySelectorAll('#ports-list [data-port]'),function(li){probePort(li.getAttribute('data-port'));});
})();
</script>`;
}

// Post-init app install ("Install application"): installer URL + silent
// args, posted to POST /ops/vm/app-install; the returned job id is polled
// on GET /ops/vm/app-install/status every few seconds until done/failed
// like the run page, with the job log appended to an inline <pre>. Like
// the port probes, a non-OK status stops polling that job instead of
// retrying it.
// Guarded guest console ("Guest command"): free-form PowerShell text plus
// the two Windows Update one-click presets. The form POSTs to
// POST /ops/vm/exec (202 { id }), polled like app install; a confirm
// dialog names the target VM and the command before anything runs. The
// command rides $env:APP_COMMAND host-side — never interpolated — so
// quotes in the textarea stay literal. Check-updates first triggers a
// detection scan (UsoClient) then lists pending; install-updates runs
// PSWindowsUpdate's install with the same acceptance defaults (reboot
// prompted, not forced — see log).
function renderGuestExecSection(vm) {
  const vmNameHtml = escapeHtml(vm.name);
  return `<h2>Guest command</h2>
<p class="dim">Runs ONE PowerShell command in this guest as the stored user. A confirm dialog names the VM first. Long commands time out after 2 minutes.</p>
<p id="exec-status" aria-live="polite"></p>
<form method="post" action="/ops/vm/exec" class="exec-form">
<input type="hidden" name="vmName" value="${vmNameHtml}">
<label>Command <textarea name="command" rows="3" placeholder="e.g. Get-ChildItem C:\\Windows\\Temp"></textarea></label>
<button type="submit">Run command</button></form>
<p><button type="button" data-exec-preset="check">Check updates</button> <button type="button" data-exec-preset="install">Install updates</button></p>
<pre id="exec-log"></pre>
<script>
(function(){
var status=document.getElementById('exec-status');
var pre=document.getElementById('exec-log');
var vmName=${JSON.stringify(vm.name).replace(/</g, "\\u003c")};
function set(s){if(status)status.textContent=s;}
function showLog(lines){if(pre)pre.textContent=(lines||[]).join('\\n');}
async function pollExec(id){
for(var i=0;i<90;i++){
await new Promise(function(r){setTimeout(r,2000);});
var res=await fetch('/ops/vm/exec/status?id='+encodeURIComponent(id));
if(!res.ok){set('Status check failed: '+res.status+'. Polling stopped.');return;}
var job=await res.json();
showLog(job.log);
if(job.status==='done'){set('Done.');return;}
if(job.status==='failed'){set('Failed.');return;}
set('Running...');
}
set('Still running — check again later.');
}
function runCommand(command){
var short=command.length>160?command.slice(0,160)+'...':command;
if(!window.confirm('Run this in guest '+vmName+'?\\n\\n'+short))return;
var data=new URLSearchParams({vmName:vmName,command:command}).toString();
set('Starting...');
showLog([]);
fetch('/ops/vm/exec',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Request failed: '+res.status);return;}
return res.json().then(function(payload){set('Running...');pollExec(payload.id);});
}).catch(function(){set('Request failed.');});
}
Array.prototype.forEach.call(document.querySelectorAll('.exec-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
var ta=f.querySelector('textarea[name="command"]');
runCommand(ta?ta.value:'');
});
});
var presets={
check:'UsoClient StartScan; Get-WUList',
install:'Get-WUInstall -AcceptAll -IgnoreReboot'
};
Array.prototype.forEach.call(document.querySelectorAll('[data-exec-preset]'),function(btn){
btn.addEventListener('click',function(){runCommand(presets[btn.getAttribute('data-exec-preset')]||'');});
});
})();
</script>`;
}

function renderInstallSection(vm) {
  const vmNameHtml = escapeHtml(vm.name);
  return `<h2>Install application</h2>
<p class="dim">Download an installer URL in the guest and run it silently with the stored guest password. Only the file name is ever logged.</p>
<p id="install-status" aria-live="polite"></p>
<form method="post" action="/ops/vm/app-install" class="install-form">
<input type="hidden" name="vmName" value="${vmNameHtml}">
<label>Installer URL <input name="url" placeholder="https://example.com/agent.msi"></label>
<label>Silent args <input name="args" placeholder="/quiet /norestart"></label>
<button type="submit">Install</button></form>
<pre id="install-log"></pre>
<script>
(function(){
var status=document.getElementById('install-status');
var pre=document.getElementById('install-log');
function set(s){if(status)status.textContent=s;}
function showLog(lines){if(pre)pre.textContent=(lines||[]).join('\\n');}
async function pollInstall(id){
for(var i=0;i<900;i++){
await new Promise(function(r){setTimeout(r,2000);});
var res=await fetch('/ops/vm/app-install/status?id='+encodeURIComponent(id));
if(!res.ok){set('Status check failed: '+res.status+'. Polling stopped.');return;}
var job=await res.json();
showLog(job.log);
if(job.status==='done'){set('Done.');return;}
if(job.status==='failed'){set('Failed.');return;}
set('Installing...');
}
set('Still running — check again later.');
}
Array.prototype.forEach.call(document.querySelectorAll('.install-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
set('Starting...');
showLog([]);
var data=new URLSearchParams(new FormData(f)).toString();
fetch(f.getAttribute('action')||'/ops/vm/app-install',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Install request failed: '+res.status);return;}
return res.json().then(function(payload){set('Running...');pollInstall(payload.id);});
}).catch(function(){set('Install request failed.');});
});
});
})();
</script>`;
}

function renderOpsVmBody(vm, { guestIp, rows = [], record, natError = null, ports = [], credential = null, nsgCoverage = null, nsgForeign = null, nsgManaged = null, nsgName = "", azureHost = false, azure = null, lbRows = null, lbError = null, lbStats = null, lbFrontends = null, lbList = null } = {}) {
  const banner = natError
    ? `<p class="error">Could not read the forwarding table: ${escapeHtml(natError)}</p>`
    : "";
  const portsSection = renderPortsSection(vm, ports);
  const installSection = renderInstallSection(vm);
  const execSection = renderGuestExecSection(vm);
  const credentialSection = renderCredentialSection(vm.name, credential);
  const covText = (f) => {
    if (nsgCoverage === null || nsgCoverage === undefined) {
      return azureHost ? ` <span class="dim">(NSG: unknown — sync to retry)</span>` : "";
    }
    const proto = `${String((f && f.protocol) || "TCP").toUpperCase()}`;
    const key = `${proto}:${f && f.externalPort}`;
    const rule = nsgCoverage[key];
    if (rule) return ` <span class="dim">(NSG: ${escapeHtml(rule)})</span>`;
    const foreign = nsgForeign ? nsgForeign[key] : "";
    if (foreign) return ` <span class="dim">(NSG: allowed by ${escapeHtml(foreign)} — not managed)</span>`;
    return ` <span class="dim">(NSG: needs sync)</span>`;
  };
  // Managed-rule preview for the sync section: which of the two rules
  // exists, what it covers, and — when absent — the exact name sync will
  // create, so the operator sees it before anything is written.
  const syncPreview =
    azureHost && nsgManaged
      ? `<ul>${["TCP", "UDP"]
          .map((p) => {
            const m = nsgManaged[p];
            if (!m) return "";
            if (!m.exists) return `<li>${escapeHtml(m.rule)}: not yet created (sync will create it)</li>`;
            const lacking = Array.isArray(m.missing) ? m.missing : [];
            const have = Array.isArray(m.covered) ? m.covered : [];
            if (lacking.length > 0) {
              const haveText = have.length > 0 ? ` (covers ${have.map((n) => escapeHtml(String(n))).join(", ")})` : "";
              return `<li>${escapeHtml(m.rule)}: missing ${lacking.map((n) => escapeHtml(String(n))).join(", ")}${haveText} — sync to add</li>`;
            }
            if (have.length > 0) {
              return `<li>${escapeHtml(m.rule)}: covers this VM's ports (${have.map((n) => escapeHtml(String(n))).join(", ")})</li>`;
            }
            return `<li>${escapeHtml(m.rule)}: exists (this VM has no ${p} forwards)</li>`;
          })
          .join("")}</ul>`
      : "";
  const guestLine = guestIp !== undefined
    ? `<p>Guest address <strong>${escapeHtml(guestIp)}</strong> <span class="dim">(Hyper-V)</span></p>`
    : `<p>Guest address <strong>address unknown</strong> <span class="dim">(Hyper-V reported no address)</span></p>`;
  // Load-balancer frontend options, shared by the bulk staging rows and
  // each chain row's editor. Value is JSON the API endpoints parse back.
  const lbOptions = (selected) => {
    const list = Array.isArray(lbFrontends) ? lbFrontends : [];
    const opts = list.map((f) => {
      const value = JSON.stringify({ lbId: f.lbId, frontend: f.name });
      const sel = selected && String(selected.lbId || "").toLowerCase() === String(f.lbId || "").toLowerCase() && selected.frontend === f.name ? " selected" : "";
      return `<option value="${escapeHtml(value)}"${sel}>${escapeHtml(`${f.lb} / ${f.name}${f.ip ? ` (${f.ip})` : ""}`)}</option>`;
    });
    return `<option value="">— no LB rule —</option>` + opts.join("");
  };
  // One simplified chain table with one column per hop: load balancer ->
  // NSG rule -> host NAT mapping -> guest service port. One row per host
  // forward, plus load-balancer backends with no host mapping yet
  // (actionable via the bulk form below). The recorded public endpoint
  // fills the left cell where no LB rule matches.
  const chainRows = [];
  for (const f of rows) {
    const proto = String((f && f.protocol) || "TCP").toUpperCase();
    const lb = Array.isArray(lbRows)
      ? lbRows.find((r) => r.backendPort === f.externalPort && (r.protocol === "All" || r.protocol === proto))
      : undefined;
    const left = lb
      ? `${escapeHtml(lb.frontendIp !== "" ? lb.frontendIp : lb.frontend)}:${lb.frontendPort == null ? "?" : escapeHtml(String(lb.frontendPort))} <span class="dim">(${escapeHtml(lb.lb)}/${escapeHtml(lb.rule)})</span>`
      : record && record.publicIp
        ? `${escapeHtml(record.publicIp)}:${escapeHtml(String(record.publicPort))} <span class="dim">(recorded)</span>`
        : "—";
    const lbm = lb || null;
    chainRows.push({
      externalPort: f.externalPort,
      protocol: proto,
      internalPort: f.internalPort,
      left,
      nsg: covText(f),
      nat: `:${escapeHtml(String(f.externalPort))} (${escapeHtml(proto)}) → ${escapeHtml(f.internalAddr)}:${escapeHtml(String(f.internalPort))}`,
      vmPort: escapeHtml(String(f.internalPort)),
      guest: `${f.internalAddr}:${f.internalPort}`,
      mine: true,
      lbm,
    });
  }
  if (Array.isArray(lbRows)) {
    for (const r of lbRows) {
      if (r.guest || r.mapped) continue;
      chainRows.push({
        externalPort: r.backendPort,
        protocol: r.protocol === "All" ? "TCP" : r.protocol,
        internalPort: null,
        left: `${escapeHtml(r.frontendIp !== "" ? r.frontendIp : r.frontend)}:${r.frontendPort == null ? "?" : escapeHtml(String(r.frontendPort))} <span class="dim">(${escapeHtml(r.lb)}/${escapeHtml(r.rule)})</span>`,
        nsg: "",
        nat: `<span class="dim">no host mapping for :${escapeHtml(String(r.backendPort))} — add it below</span>`,
        vmPort: null,
        guest: null,
        mine: false,
      });
    }
  }
  // Frontend already serving this VM: the first chained rule on one of
  // this VM's own forwards. New inbound NAT rules reuse it by default
  // (pickers preselect it), and the add-frontend form below hides — one
  // public IP per VM unless the operator goes through the portal.
  const assignedLb = chainRows.find((c) => c.mine && c.lbm) || null;
  const assignedSel = assignedLb ? { lbId: assignedLb.lbm.lbId, frontend: assignedLb.lbm.frontend } : null;
  const chainTable = chainRows.length === 0
    ? `<p class="dim">no host forwarding found for this VM.</p>`
    : `<div class="tablewrap"><table class="chain-table"><thead><tr><th>Load balancer</th><th>NSG</th><th>NAT mapping</th><th>VM port</th><th></th></tr></thead><tbody>${chainRows
      .map((c, i) => (`<tr data-external="${escapeHtml(String(c.externalPort))}" data-proto="${escapeHtml(c.protocol)}" data-guest="${escapeHtml(c.guest || "")}" data-lb="${c.lbm ? escapeHtml(`${c.lbm.lb}/${c.lbm.rule}`) : ""}">` +
        `<td>${c.left}</td>` +
        `<td>${c.nsg === "" ? `<span class="dim">—</span>` : c.nsg}</td>` +
        `<td>${c.nat}</td>` +
        (c.guest
          ? `<td>${c.vmPort}</td><td><button type="button" data-chain-edit="${i}">Edit</button> <button type="button" data-chain-delete="${i}">Delete</button></td>`
          : `<td><span class="dim">—</span></td><td></td>`) +
        `</tr>` +
        (c.mine
          ? `<tr class="chain-editor" hidden data-editor-for="${i}"><td colspan="5">New internal port <input name="edit-internal" value="${escapeHtml(String(c.internalPort))}" inputmode="numeric"> LB <select name="edit-lb">${lbOptions(c.lbm ? { lbId: c.lbm.lbId, frontend: c.lbm.frontend } : assignedSel)}</select> Frontend port <input name="edit-frontport" value="${escapeHtml(String(c.lbm && c.lbm.frontendPort != null ? c.lbm.frontendPort : c.internalPort))}" inputmode="numeric"> <button type="button" data-chain-save="${i}">Save</button> <button type="button" data-chain-cancel>Cancel</button> <span data-edit-status role="status"></span><br><span class="dim">LB empty = host mapping only; picking one creates/updates the inbound NAT rule on save.</span></td></tr>`
          : "")))
      .join("")}</tbody></table></div>`;
  const lbNote = !azureHost
    ? ""
    : lbRows === null
      ? `<p class="dim">Load balancer rules unreadable (${escapeHtml(lbError || "unknown error")}).</p>`
      : lbRows.length === 0
        ? `<p class="dim">No inbound NAT rules target this host.${lbStats && typeof lbStats.lbs === "number" ? ` (checked ${lbStats.lbs} balancer${lbStats.lbs === 1 ? "" : "s"}, ${lbStats.rules} rule${lbStats.rules === 1 ? "" : "s"})` : ""}</p>`
        : "";
  const chainSection = `<h2>Chain: load balancer → host → guest</h2>
<p class="dim">One row per host forward: load-balancer frontend, NSG rule${typeof nsgName === "string" && nsgName !== "" ? ` on ${escapeHtml(nsgName)}` : ""}, host → guest NAT mapping, guest service port. Edit changes a row's guest port. Only this VM's AA-*-TCP/UDP rules are ever written — any other rule name is read-only context.</p>
<p id="chain-status" aria-live="polite"></p>
${lbNote}
${chainTable}`;
  const lbAddSection = !azureHost || !Array.isArray(lbList) || lbList.length === 0
    ? ""
    : assignedLb
      ? `<h4>Add a frontend IP to a load balancer</h4>
<p class="dim">This VM already uses frontend <strong>${escapeHtml(assignedLb.lbm.frontend)}</strong>${assignedLb.lbm.frontendIp !== "" ? ` (${escapeHtml(assignedLb.lbm.frontendIp)})` : ""} on ${escapeHtml(assignedLb.lbm.lb)} — new inbound NAT rules reuse it by default (see the LB pickers above). To attach a different public IP, add it in the Azure portal first; it will appear in the pickers.</p>`
      : `<h4>Add a frontend IP to a load balancer</h4>
<p class="dim">Allocates a new Standard static public IP and attaches it as a frontend IP configuration, which then appears in every LB picker above.</p>
<p id="lbfront-status" aria-live="polite"></p>
<form method="post" action="/ops/lb/frontend" class="lb-frontend-form">
<label>Load balancer <select name="lbId">${lbList.map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.name)}${l.location ? ` (${escapeHtml(l.location)})` : ""}</option>`).join("")}</select></label>
<label>New frontend name <input name="name" placeholder="e.g. fe-2"></label>
<button type="submit">Add frontend IP</button></form>`;
  const natSection = `<h4>Add host forwards in bulk</h4>
<p class="dim">Comma-separated internal (guest) ports per protocol. Add stages each row with a free external port; optionally pick a load-balancer frontend and frontend port per row (defaults to the internal port). Save maps them all at once, creating any LB inbound NAT rules needed.</p>
<p id="bulk-status" aria-live="polite"></p>
<form method="post" action="/ops/vm/nat/bulk" class="bulk-form">
<input type="hidden" name="vmName" value="${escapeHtml(vm.name)}">
<label>TCP internal ports <input name="tcpPorts" placeholder="e.g. 3389, 80, 443"></label>
<label>UDP internal ports <input name="udpPorts" placeholder="e.g. 53, 123"></label>
<button type="button" data-bulk-add>Add to table</button>
<ul data-bulk-rows></ul>
<button type="submit">Save mappings</button></form>
<select id="lb-frontend-template" hidden>${lbOptions(assignedSel)}</select>`;
  const syncSection = azureHost
    ? `<h4>NSG sync</h4>` +
      `<p class="dim">Ensure this VM's managed inbound rules cover its mapped ports. Only ${escapeHtml(azureAgentRuleName(vm.name, "TCP"))} / ${escapeHtml(azureAgentRuleName(vm.name, "UDP"))} are ever written here.</p>` +
      syncPreview +
      `<p id="nsg-status" aria-live="polite"></p>` +
      `<form method="post" action="/ops/vm/nsg/sync" class="nsg-sync-form" data-confirm="Sync NSG rules with this VM's mapped ports? Only ${escapeHtml(azureAgentRuleName(vm.name, "TCP"))} / ${escapeHtml(azureAgentRuleName(vm.name, "UDP"))} are ever written.">` +
      `<input type="hidden" name="vmName" value="${escapeHtml(vm.name)}">` +
      `<button type="submit">Sync NSG</button></form>`
    : "";
  return `${renderHostBadge(azure)}<p>State: ${escapeHtml(vm.state)}${vm.uptime ? ` <span class="dim">(${escapeHtml(String(vm.uptime))})</span>` : ""}</p>
${guestLine}
<p id="power-status" aria-live="polite"></p>
<div class="actions">${powerFormsHtml(vm)}</div>
${banner}
${chainSection}
${lbAddSection}
${natSection}
${syncSection}
<h2>Public endpoint</h2>
<p id="nat-status" aria-live="polite"></p>
<form method="post" action="/ops/vm/public-ip" class="nat-form">
<input type="hidden" name="vmName" value="${escapeHtml(vm.name)}">
<label>Public IP <input name="publicIp" value="${record ? escapeHtml(record.publicIp) : ""}"></label>
<label>Public port <input name="publicPort" value="${record ? escapeHtml(String(record.publicPort)) : ""}" placeholder="3389"></label>
<button type="submit">Record</button></form>
<form method="post" action="/ops/vm/public-ip" class="nat-form">
<input type="hidden" name="vmName" value="${escapeHtml(vm.name)}">
<input type="hidden" name="publicIp" value="">
<button type="submit">Clear</button></form>
${portsSection}
${credentialSection}
${installSection}
${execSection}
${modalHtml()}
${powerPageScriptHtml()}
<script>
(function(){
var status=document.getElementById('nat-status');
function set(s){if(status)status.textContent=s;}
try{
var notice=window.sessionStorage?window.sessionStorage.getItem('nsgNotice'):null;
if(notice){set(notice);try{window.sessionStorage.removeItem('nsgNotice');}catch(e){}}
}catch(e){}
function nsgText(n){
if(!n)return '';
if(!n.allowed)return 'NSG: '+(n.error||'not opened — external access may fail.');
function byRule(list){var m={};(list||[]).forEach(function(e){var r=e&&e.rule?String(e.rule):'?';var p=e&&e.port!=null?String(e.port):'?';(m[r]=m[r]||[]).push(p);});return Object.keys(m).map(function(r){return r+' ('+m[r].join(', ')+')';});}
var bits=[];
var add=byRule(n.added);
if(add.length)bits.push('opened '+add.join('; '));
var rem=byRule(n.removed);
if(rem.length)bits.push('pruned '+rem.join('; '));
var pre=byRule(n.preexisting);
if(pre.length)bits.push('already allowed by '+pre.join('; '));
if(bits.length)return 'NSG: '+bits.join('; ')+'.';
var cov=byRule(n.covered);
return cov.length?('NSG: already covered by '+cov.join('; ')+'.'):'NSG: already covered.';
}
Array.prototype.forEach.call(document.querySelectorAll('.cred-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
var status=document.getElementById('cred-status');
function set(s){if(status)status.textContent=s;}
set('Saving…');
var data=new URLSearchParams(new FormData(f)).toString();
fetch(f.getAttribute('action'),{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Save failed: '+res.status);return;}
set('Saved. Refreshing…');window.location.reload();
}).catch(function(){set('Save failed.');});
});
});
Array.prototype.forEach.call(document.querySelectorAll('.nat-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
if(f.hasAttribute('data-confirm')&&!window.confirm(f.getAttribute('data-confirm')))return;
set('Saving…');
var data=new URLSearchParams(new FormData(f)).toString();
fetch(f.getAttribute('action')||'/ops/vm/public-ip',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Save failed: '+res.status);return;}
set('Saved. Refreshing…');window.location.reload();
}).catch(function(){set('Save failed.');});
});
});
Array.prototype.forEach.call(document.querySelectorAll('.bulk-form'),function(f){
var vmName=(f.querySelector('input[name="vmName"]')||{}).value||'';
var list=f.querySelector('[data-bulk-rows]');
function setBulk(s){var el=document.getElementById('bulk-status');if(el)el.textContent=s;}
function stagedRows(){
var rows=[];
Array.prototype.forEach.call(list.querySelectorAll('li[data-internal]'),function(li){
var ext=li.querySelector('input[data-external]');
var lbSel=li.querySelector('select[data-lb]');
var fp=li.querySelector('input[data-frontport]');
var lb=null;
if(lbSel&&lbSel.value){
try{lb=JSON.parse(lbSel.value);}catch(e){lb=null;}
if(lb)lb={lbId:lb.lbId,frontend:lb.frontend,frontendPort:fp&&fp.value!==''?Number(fp.value):null};
if(lb&&lb.frontendPort==null)lb=null;
}
rows.push({internalPort:Number(li.getAttribute('data-internal')),externalPort:ext&&ext.value!==''?Number(ext.value):null,protocol:li.getAttribute('data-proto'),lb:lb});
});
return rows;
}
Array.prototype.forEach.call(f.querySelectorAll('[data-bulk-add]'),function(btn){
btn.addEventListener('click',function(){
setBulk('Suggesting…');
var tcp=(f.querySelector('input[name="tcpPorts"]')||{}).value||'';
var udp=(f.querySelector('input[name="udpPorts"]')||{}).value||'';
var data=new URLSearchParams({vmName:vmName,tcp:tcp,udp:udp}).toString();
fetch('/ops/vm/nat/suggest',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){setBulk('Suggest failed: '+res.status);return;}
return res.json().then(function(payload){
var added=0;
(payload.rows||[]).forEach(function(r){
if(!r||r.externalPort==null)return;
var dup=list.querySelector('li[data-internal="'+r.internalPort+'"][data-proto="'+r.protocol+'"]');
if(dup){var ex=dup.querySelector('input[data-external]');if(ex)ex.value=r.externalPort;return;}
var li=document.createElement('li');
li.setAttribute('data-internal',String(r.internalPort));
li.setAttribute('data-proto',r.protocol);
li.textContent=r.protocol+' '+r.internalPort+' → ';
var inp=document.createElement('input');
inp.setAttribute('data-external','');
inp.value=r.externalPort;
li.appendChild(inp);
li.appendChild(document.createTextNode(' LB '));
var sel=document.createElement('select');
sel.setAttribute('data-lb','');
var tpl=document.getElementById('lb-frontend-template');
if(tpl)sel.innerHTML=tpl.innerHTML;
li.appendChild(sel);
li.appendChild(document.createTextNode(' :'));
var fp=document.createElement('input');
fp.setAttribute('data-frontport','');
fp.value=r.internalPort;
li.appendChild(fp);
li.appendChild(document.createTextNode(' '));
var rm=document.createElement('button');
rm.setAttribute('type','button');
rm.setAttribute('data-bulk-remove','');
rm.textContent='Remove';
li.appendChild(rm);
list.appendChild(li);
added+=1;
});
setBulk(added?('Staged '+added+' row(s). Adjust externals, then Save.'):'Nothing new to stage.');
});
}).catch(function(){setBulk('Suggest failed.');});
});
});
if(list)list.addEventListener('click',function(ev){
var t=ev.target||{};
if(t.getAttribute&&t.getAttribute('data-bulk-remove')!==null){var li=t.closest? t.closest('li'):null;if(li&&li.parentNode)li.parentNode.removeChild(li);}
});
f.addEventListener('submit',function(ev){
ev.preventDefault();
var rows=stagedRows().filter(function(r){return r.externalPort!==null;});
if(!rows.length){setBulk('Stage ports with Add first (every row needs an external port).');return;}
setBulk('Saving…');
var data=new URLSearchParams({vmName:vmName,mappings:JSON.stringify(rows)}).toString();
fetch('/ops/vm/nat/bulk',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){setBulk('Save failed: '+res.status);return;}
return res.json().then(function(payload){
var msg='Saved '+rows.length+' forward(s).';
if(payload&&payload.nsg){msg+=' '+nsgText(payload.nsg);}
var lbOk=(payload&&payload.created||[]).filter(function(r){return r.lb&&!r.lb.error;});
var lbBad=(payload&&payload.created||[]).filter(function(r){return r.lb&&r.lb.error;});
if(lbOk.length||lbBad.length){
msg+=' LB: '+lbOk.length+' rule(s) created'+(lbBad.length?'; '+lbBad.length+' failed ('+lbBad.map(function(r){return r.lb.error;}).join('; ')+')':'')+'.';
}
if(payload&&(payload.nsg||lbOk.length||lbBad.length)){
try{if(window.sessionStorage)window.sessionStorage.setItem('nsgNotice',msg);}catch(e){}}
setBulk(msg+' Refreshing…');window.location.reload();
},function(){setBulk('Saved. Refreshing…');window.location.reload();});
}).catch(function(){setBulk('Save failed.');});
});
});
Array.prototype.forEach.call(document.querySelectorAll('[data-chain-edit]'),function(btn){
btn.addEventListener('click',function(){
var ed=document.querySelector('[data-editor-for="'+btn.getAttribute('data-chain-edit')+'"]');
if(ed)ed.hidden=!ed.hidden;
});
});
Array.prototype.forEach.call(document.querySelectorAll('[data-chain-cancel]'),function(btn){
btn.addEventListener('click',function(){
var ed=btn.closest?btn.closest('tr'):null;
if(ed)ed.hidden=true;
});
});
Array.prototype.forEach.call(document.querySelectorAll('[data-chain-save]'),function(btn){
btn.addEventListener('click',function(){
var ed=btn.closest?btn.closest('tr'):null;
var inp=ed?ed.querySelector('input[name="edit-internal"]'):null;
var stat=ed?ed.querySelector('[data-edit-status]'):null;
function set(s){if(stat)stat.textContent=s;}
var vmNameInput=document.querySelector('.bulk-form input[name="vmName"]');
var vmName=vmNameInput?vmNameInput.value:'';
var tr=ed&&ed.previousElementSibling?ed.previousElementSibling:null;
if(!tr){set('Row lost. Reload and retry.');return;}
var lbSel=ed?ed.querySelector('select[name="edit-lb"]'):null;
var lbFp=ed?ed.querySelector('input[name="edit-frontport"]'):null;
var lb=null;
if(lbSel&&lbSel.value){
try{lb=JSON.parse(lbSel.value);}catch(e){lb=null;}
if(lb)lb={lbId:lb.lbId,frontend:lb.frontend,frontendPort:lbFp&&lbFp.value!==''?Number(lbFp.value):null};
if(lb&&lb.frontendPort==null)lb=null;
}
var data=new URLSearchParams({vmName:vmName,externalPort:tr.getAttribute('data-external')||'',protocol:tr.getAttribute('data-proto')||'',internalPort:inp?inp.value:'',lb:lb?JSON.stringify(lb):''}).toString();
set('Saving…');
fetch('/ops/vm/nat/update',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Save failed: '+res.status);return;}
return res.json().then(function(payload){
var msg='Saved.';
if(payload&&payload.lb){msg+=' LB: '+(payload.lb.error||(payload.lb.action+' '+payload.lb.rule))+'.';}
set(msg+' Refreshing…');window.location.reload();
},function(){set('Saved. Refreshing…');window.location.reload();});
}).catch(function(){set('Save failed.');});
});
});
Array.prototype.forEach.call(document.querySelectorAll('[data-chain-delete]'),function(btn){
btn.addEventListener('click',function(){
var tr=btn.closest?btn.closest('tr'):null;
if(!tr)return;
var vmNameInput=document.querySelector('.bulk-form input[name="vmName"]');
var vmName=vmNameInput?vmNameInput.value:'';
var ext=tr.getAttribute('data-external')||'';
var guest=tr.getAttribute('data-guest')||'';
var lbRule=tr.getAttribute('data-lb')||'';
var msg='Delete host forward :'+ext+(guest?' → '+guest:'')+'?';
if(lbRule)msg+=' Its load balancer rule '+lbRule+' is removed too.';
msg+=' Run Sync NSG afterwards to prune coverage.';
if(!window.confirm(msg))return;
var set=function(s){var el=document.getElementById('chain-status');if(el)el.textContent=s;};
set('Deleting…');
var data=new URLSearchParams({vmName:vmName,externalPort:ext,protocol:tr.getAttribute('data-proto')||'TCP',withLb:'1'}).toString();
fetch('/ops/vm/nat/delete',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Delete failed: '+res.status);return;}
return res.json().then(function(payload){
var done='Deleted.';
if(payload&&payload.lb){done+=' LB: '+(payload.lb.error||(payload.lb.action+' '+payload.lb.rule))+'.';}
done+=' Sync NSG to prune coverage.';
set(done+' Refreshing…');window.location.reload();
},function(){set('Deleted. Refreshing…');window.location.reload();});
}).catch(function(){var el=document.getElementById('chain-status');if(el)el.textContent='Delete failed.';});
});
});
Array.prototype.forEach.call(document.querySelectorAll('.lb-frontend-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
var status=document.getElementById('lbfront-status');
function set(s){if(status)status.textContent=s;}
set('Adding…');
var data=new URLSearchParams(new FormData(f)).toString();
fetch('/ops/lb/frontend',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Add failed: '+res.status);return;}
return res.json().then(function(payload){
set('Added '+(payload.frontend?payload.frontend.name+' ('+payload.frontend.ip+')':'frontend')+'. Refreshing…');window.location.reload();
},function(){set('Added. Refreshing…');window.location.reload();});
}).catch(function(){set('Add failed.');});
});
});
Array.prototype.forEach.call(document.querySelectorAll('.nsg-sync-form'),function(f){
f.addEventListener('submit',function(ev){
ev.preventDefault();
var msg=f.getAttribute('data-confirm')||'Sync NSG rules with this VM mapped ports?';
if(!window.confirm(msg))return;
set('Syncing…');
var data=new URLSearchParams(new FormData(f)).toString();
fetch('/ops/vm/nsg/sync',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:data}).then(function(res){
if(!res.ok){set('Sync failed: '+res.status);return;}
return res.json().then(function(payload){
var parts=[];
if(payload.added&&payload.added.length)parts.push('opened '+payload.added.map(function(e){return e.port;}).join(', '));
if(payload.removed&&payload.removed.length)parts.push('pruned '+payload.removed.map(function(e){return e.port;}).join(', '));
if(payload.deleted&&payload.deleted.length)parts.push('removed rule '+payload.deleted.join(', '));
if(payload.orphaned&&payload.orphaned.length)parts.push('orphaned rule left alone: '+payload.orphaned.join(', '));
if(payload.unmanaged&&payload.unmanaged.length)parts.push('left unmapped (no VM): '+payload.unmanaged.map(function(e){return e.externalPort;}).join(', '));
set(parts.length?('Synced: '+parts.join('; ')+'.'):'Already covered. Refreshing…');window.location.reload();
},function(){set('Synced. Refreshing…');window.location.reload();});
}).catch(function(){set('Sync failed.');});
});
});
})();
</script>
${LOADING_CLEAR}
</body></html>`;
}

function renderOpsVmPage(vm, opts = {}) {
  return renderOpsVmShell(vm.name) + renderOpsVmBody(vm, opts);
}

// ---------------------------------------------------------------------------
// Client-networking inventory: switch list plus a per-adapter switch map.
// Both scripts are fixed text with no interpolation, so untrusted input can
// never reach powershell.exe through them. The adapter-switch query is a
// SEPARATE projection (VMName,SwitchName,IPAddresses) from the NAT plan's
// pinned buildAdaptersScript contract, which is left untouched.

// Get-VMSwitch JSON is an array, or a single object when one switch exists.
// Reduced to [name], skipping rows without a usable name. A text-table
// header captured as data ({Name:"Name",...}) is skipped the same way.
function buildSwitchListScript() {
  return "Get-VMSwitch | Select-Object Name,SwitchType | ConvertTo-Json -Compress";
}

function parseSwitchList(stdout) {
  const raw = String(stdout == null ? "" : stdout).trim();
  if (raw === "") {
    return [];
  }
  const parsed = JSON.parse(raw);
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const switches = [];
  for (const row of rows) {
    if (!row || typeof row.Name !== "string") {
      continue;
    }
    const name = row.Name.trim();
    if (name === "" || name === "Name") {
      continue;
    }
    switches.push(name);
  }
  return switches;
}

async function listSwitches(runPs) {
  const r = await runPs(buildSwitchListScript());
  if (r.code !== 0) {
    throw new Error(r.stderr || `Get-VMSwitch failed with exit code ${r.code}`);
  }
  return parseSwitchList(String(r.stdout || ""));
}

function buildAdapterSwitchScript() {
  return "Get-VMNetworkAdapter -All | Select-Object VMName,SwitchName,IPAddresses | ConvertTo-Json -Compress";
}

// Usable guest IPv4s from an adapter IPAddresses array: dotted-decimal only
// (anything with ":" is v6 and skipped), excluding loopback (127.*) and
// link-local APIPA (169.254.*). Mirrors guestIpFor but keeps every address,
// not just the first.
function switchIpsFor(addresses) {
  if (!Array.isArray(addresses)) return [];
  const out = [];
  for (const a of addresses) {
    if (typeof a !== "string" || a.includes(":")) continue;
    let ip;
    try {
      ip = validateIpv4(a);
    } catch {
      continue;
    }
    if (ip.startsWith("127.") || ip.startsWith("169.254.")) continue;
    out.push(ip);
  }
  return out;
}

// Fixed per-VM integration query for the ops status endpoint, in the
// file's validated-name style: callers validate with VM_NAME_RE_SPACED
// first (quotes cannot occur), so plain single-quote wrapping is exact.
// One VM only, so an unreachable guest cannot stall a whole-table scan.
// A non-zero exit or empty output means "unknown", never an error.
function buildHeartbeatScript(vmName) {
  return `Get-VMIntegrationService -VMName '${vmName}' -Name Heartbeat | Select-Object -ExpandProperty PrimaryStatusDescription`;
}

// ---------------------------------------------------------------------------
// Task 4: destructive loopback endpoints (vm/delete, switches/delete,
// switches/host-address). Every script is fixed text with a single-quoted
// validated name (VM names via VM_NAME_RE_SPACED, switch names via
// SWITCH_NAME_RE) — quotes, separators, parens and newlines are rejected
// by the validators, so untrusted input can never reach powershell.exe
// outside the quotes. Disks are removed only under <imageDir>/private/
// (per-VM copies); shared cache bytes beside it are reported kept.

// Switch names allow the same spaced-allowlist shape as VM names: letters,
// digits, dot, underscore, hyphen and spaces — quotes, separators, parens
// and newlines stay rejected, which is exactly what keeps the
// single-quoted embedding safe.
const SWITCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\- ]{0,63}$/;

function validateSwitchName(value, what = "switchName") {
  if (typeof value !== "string" || !SWITCH_NAME_RE.test(value)) {
    throw new Error(`invalid ${what}: must match ${SWITCH_NAME_RE.source}`);
  }
  return value;
}

// Form flags arrive as strings ("true"/"1"/"on"); accept those plus real
// booleans so loopback clients can post either shape.
function isTruthyFlag(v) {
  if (v === true) return true;
  if (typeof v === "number") return v !== 0;
  const t = String(v == null ? "" : v).trim().toLowerCase();
  return t === "1" || t === "true" || t === "on" || t === "yes";
}

// True when candidate resolves inside dir (the private-prefix guard).
// Both sides are resolved first so `..` segments cannot escape.
function isUnderDir(candidate, dir) {
  if (typeof candidate !== "string" || candidate === "" || !dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function buildVmDiskScript(vmName) {
  return `Get-VMHardDiskDrive -VMName '${vmName}' -ErrorAction Stop | Select-Object -ExpandProperty Path`;
}

function buildVmStopScript(vmName) {
  return `Stop-VM -Name '${vmName}' -TurnOff -Confirm:$false`;
}

function buildVmRemoveScript(vmName) {
  return `Remove-VM -Name '${vmName}' -Force -Confirm:$false`;
}

function buildSwitchRemoveScript(switchName) {
  return `Remove-VMSwitch -Name '${switchName}' -Force -Confirm:$false`;
}

// The host vNIC for an internal switch is vEthernet (<switchName>).
function hostInterfaceAlias(switchName) {
  return `vEthernet (${switchName})`;
}

function buildHostAddressListScript(interfaceAlias) {
  return `Get-NetIPAddress -InterfaceAlias '${interfaceAlias}' -AddressFamily IPv4 | Select-Object IPAddress | ConvertTo-Json -Compress`;
}

// Host-wide IPv4 list (all interfaces): feeds the pool scan so a new
// group is never one already on another vNIC. Fixed shape, no input.
function buildHostSubnetScript() {
  return `Get-NetIPAddress -AddressFamily IPv4 | Select-Object IPAddress | ConvertTo-Json -Compress`;
}

// TCP + X.224 handshake probe for one guest port (the self-check's 3389
// proof that termsrv answers, not just that TCP accepts). Fixed shape:
// the validated IP and port are the only interpolation, single-quoted.
// Output is one line: True|rdp when the RDP stack answered the handshake,
// True|unknown when TCP opened without one, False|unknown when closed.
function buildPortProbeScript(ip, port) {
  const addr = validateIpv4(ip, "internalAddr");
  const p = Number(port);
  if (!Number.isSafeInteger(p) || p < 1 || p > 65535) throw new Error(`invalid input: port must be an integer 1-65535 (got ${JSON.stringify(port)})`);
  return [
    `$ip = '${addr}'`,
    `$port = ${p}`,
    `$open = $false`,
    `$banner = 'unknown'`,
    `try {`,
    `  $c = New-Object Net.Sockets.TcpClient`,
    `  $iar = $c.BeginConnect($ip, $port, $null, $null)`,
    `  if ($iar.AsyncWaitHandle.WaitOne(3000) -and $c.Connected) {`,
    `    $open = $true`,
    `    try {`,
    `      $s = $c.GetStream()`,
    `      $s.WriteTimeout = 3000`,
    `      $s.ReadTimeout = 3000`,
    `      $cr = [byte[]](3,0,0,11,6,224,0,0,0,0,0)`,
    `      $s.Write($cr, 0, $cr.Length)`,
    `      $buf = New-Object byte[] 32`,
    `      $n = $s.Read($buf, 0, $buf.Length)`,
    `      if ($n -ge 7 -and $buf[0] -eq 3 -and $buf[5] -eq 208) { $banner = 'rdp' }`,
    `    } catch { }`,
    `  }`,
    `  $c.Close()`,
    `} catch { }`,
    `$open.ToString() + '|' + $banner`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Encrypted admin credential (DPAPI, user scope): the OS holds the key, so
// no key file is managed. The plaintext travels in child-process env only
// ($env:APP_PASSWORD in, $env:APP_BLOB in for decrypt) and is never
// interpolated into script text. Both scripts are fixed ASCII text with no
// double quotes, so there is nothing to validate before the spawn.
function buildProtectScript() {
  return '$sec = ConvertTo-SecureString $env:APP_PASSWORD -AsPlainText -Force; ConvertFrom-SecureString $sec';
}

function buildUnprotectScript() {
  return '$sec = ConvertTo-SecureString $env:APP_BLOB; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec); try { [Runtime.InteropServices.Marshal]::PtrToStringAuto($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }';
}

// Encrypt one admin password via DPAPI. Rejects an empty password before
// any spawn; a non-zero exit throws (the set handler turns it into a 500).
// The blob returns trimmed on stdout; an empty blob throws instead of
// storing enc: "" — the password itself only ever rides
// the child env, never the logged script text.
async function protectAdminPassword(runPs, password) {
  if (typeof password !== "string" || password === "") {
    throw new Error("invalid input: password is required");
  }
  const r = await runPs(buildProtectScript(), { APP_PASSWORD: password });
  if (!r || typeof r.code !== "number" || r.code !== 0) {
    const tail = String((r && r.stderr) || "")
      .trim()
      .split(/\r?\n/)
      .slice(-2)
      .join(" ")
      .slice(-200);
    throw new Error(`protect failed with exit code ${r && r.code}${tail ? `: ${tail}` : ""}`);
  }
  const blob = String(r.stdout || "").trim();
  if (blob === "") {
    throw new Error("protect failed: empty blob");
  }
  return blob;
}

// Decrypt one DPAPI blob. Returns null on ANY failure (bad blob, changed
// service account, spawn error, empty stdout) — never throws, so callers
// degrade to unset instead of erroring the page. Success returns stdout
// with only trailing line breaks stripped, preserving significant
// surrounding whitespace in the recovered password.
async function unprotectAdminPassword(runPs, blob) {
  try {
    if (typeof blob !== "string" || blob === "") return null;
    const r = await runPs(buildUnprotectScript(), { APP_BLOB: blob });
    if (!r || typeof r.code !== "number" || r.code !== 0) return null;
    const s = String(r.stdout || "").replace(/[\r\n]+$/, "");
    if (s.trim() === "") return null;
    return s;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// URL app install in the guest (Task 3): the guest downloads $env:APP_URL
// to Join-Path $env:TEMP '<fileName>' (Invoke-WebRequest), then .msi goes
// through msiexec while anything else runs via Start-Process -Wait. The
// URL, args, and guest password all ride child-process env and are never
// interpolated into the script text, which stays single-quoted ASCII.

// Cap for one guest app install (download + silent install in one guest
// spawn); injectable per createOpsApi for hermetic tests.
const APP_INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

// Plain installer file names only: no separators, no leading dot, no
// wildcards — exactly what keeps the single-quoted embedding safe.
const APP_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function buildAppInstallScript({ vm, user, fileName } = {}) {
  if (typeof vm !== "string" || !VM_NAME_RE_SPACED.test(vm)) {
    throw new Error(`invalid vm: must match ${VM_NAME_RE_SPACED.source}`);
  }
  const u = typeof user === "string" ? user.trim() : "";
  if (u === "" || /["';\r\n`]/.test(u)) {
    throw new Error("invalid user: required (no quotes, separators, or newlines)");
  }
  if (typeof fileName !== "string" || fileName === "" || fileName.length > 100 || !APP_FILE_RE.test(fileName)) {
    throw new Error(`invalid fileName: must match ${APP_FILE_RE.source} (max 100 chars)`);
  }
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  // Branch on the extension at build time: msiexec takes the MSI package
  // plus args as separate argv entries (no quoting games, spaces safe),
  // anything else runs as its own executable and waits. Both report the
  // installer exit code as the scriptblock output for `exit` below.
  const install = /\.msi$/i.test(fileName)
    ? [
        `  $installArgs = @('/i', $file)`,
        `  if ($using:appArgs -ne '') { $installArgs += $using:appArgs }`,
        `  $p = Start-Process -FilePath 'msiexec' -ArgumentList $installArgs -Wait -PassThru`,
      ].join("\n")
    : [
        `  if ($using:appArgs -ne '') { $p = Start-Process -FilePath $file -ArgumentList $using:appArgs -Wait -PassThru }`,
        `  else { $p = Start-Process -FilePath $file -Wait -PassThru }`,
      ].join("\n");
  return [
    credBlock(q(u)),
    `$appUrl = $env:APP_URL`,
    `$appArgs = $env:APP_ARGS`,
    `$code = Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  $ErrorActionPreference = 'Stop'`,
    `  $file = Join-Path $env:TEMP ${q(fileName)}`,
    `  Invoke-WebRequest -Uri $using:appUrl -OutFile $file`,
    install,
    `  $p.ExitCode`,
    `}`,
    `exit $code`,
  ].join("\n");
}

// Guarded guest console: the operator's command text rides child-process
// env ($env:APP_COMMAND) and is invoked as a scriptblock inside the guest
// over PowerShell Direct. The script text itself is fixed and
// single-quoted; operator text is never interpolated. Validation mirrors
// the app-install endpoints: VM name allowlist, user charset, command
// length and NUL.
const GUEST_COMMAND_TIMEOUT_MS = 120 * 1000;
const GUEST_COMMAND_MAX_CHARS = 4096;

function buildGuestExecScript({ vm, user } = {}) {
  if (typeof vm !== "string" || !VM_NAME_RE_SPACED.test(vm)) {
    throw new Error(`invalid vm: must match ${VM_NAME_RE_SPACED.source}`);
  }
  const u = typeof user === "string" ? user.trim() : "";
  if (u === "" || /["';\r\n`]/.test(u)) {
    throw new Error("invalid user: required (no quotes, separators, or newlines)");
  }
  const q = (str) => "'" + String(str).replace(/'/g, "''") + "'";
  return [
    credBlock(q(u)),
    `$appCommand = $env:APP_COMMAND`,
    `Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  $ErrorActionPreference = 'Stop'`,
    `  $sb = [scriptblock]::Create($using:appCommand)`,
    `  & $sb`,
    `}`,
  ].join("\n");
}

// Validate the operator command pre-spawn (400 before any PowerShell).
function validateGuestCommand(command) {
  if (typeof command !== "string" || command.trim() === "") {
    throw new Error("invalid command: required (non-empty)");
  }
  if (command.includes("\0")) {
    throw new Error("invalid command: NUL is not allowed");
  }
  if (command.length > GUEST_COMMAND_MAX_CHARS) {
    throw new Error(`invalid command: must be at most ${GUEST_COMMAND_MAX_CHARS} chars`);
  }
  return command;
}

// Command output tail for the job log (multi-line guest output is kept,
// capped so one chatty command can't flood the poll response).
function guestExecTail(text) {
  return String(text || "")
    .trim()
    .split(/\r?\n/)
    .slice(-20)
    .join("\n")
    .slice(-2000);
}

// Decoded last path segment of an installer URL, before urlBasename's
// friendly sanitizing (spaces to underscores, empty to image.bin): the
// file-name matrix runs on this raw value so 'https://x/' and
// 'https://x/my app.msi' 400 instead of silently becoming something else.
function urlRawBasename(url) {
  let seg = "";
  try {
    seg = new URL(String(url)).pathname.split("/").filter(Boolean).pop() || "";
  } catch {
    seg = String(url).split(/[?#]/)[0].split("/").filter(Boolean).pop() || "";
  }
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

// PowerShell errors echo the failing URI, which may carry SAS tokens —
// scrub the full URL from any text before it reaches the job log, leaving
// the basename behind. The URL is server-side only; logs carry the
// basename and the exit code, never the full URL.
function redactInstallUrl(text, urlValue, fileName) {
  const s = String(text == null ? "" : text);
  if (typeof urlValue !== "string" || urlValue === "") return s;
  return s.split(urlValue).join(fileName);
}

// Capped stderr tail for a failed install spawn, mirroring the protect
// helper's shape (last lines, bounded length).
function installTail(stderr) {
  return String(stderr || "")
    .trim()
    .split(/\r?\n/)
    .slice(-2)
    .join(" ")
    .slice(-200);
}

// Every 172.31 third octet present on host interfaces, sorted. Throws on
// query failure — callers that can degrade (suggest pool, inventory)
// catch and fall back to guest-only data.
async function listHostOctets(runPs, run = runPs) {
  const r = await run(buildHostSubnetScript());
  if (!r || r.code !== 0) throw new Error((r && r.stderr) || `host address scan failed with exit code ${r && r.code}`);
  return [...usedOctets(parseHostAddresses(String((r && r.stdout) || "")))].sort((a, b) => a - b);
}

function buildHostAddressSetScript(interfaceAlias, ip) {
  return `New-NetIPAddress -InterfaceAlias '${interfaceAlias}' -IPAddress '${ip}' -PrefixLength 24 -Confirm:$false`;
}

function buildHostAddressClearScript(interfaceAlias) {
  return `Get-NetIPAddress -InterfaceAlias '${interfaceAlias}' -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false`;
}

// Host-address list JSON is an array, a single object for one address, or
// empty; reduced to plain IP strings.
function parseHostAddresses(stdout) {
  const raw = String(stdout == null ? "" : stdout).trim();
  if (raw === "") return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const out = [];
  for (const row of rows) {
    if (row && typeof row.IPAddress === "string" && row.IPAddress !== "") out.push(row.IPAddress);
    else if (typeof row === "string" && row !== "") out.push(row);
  }
  return out;
}

// Adapter-switch JSON is an array, or a single object for one adapter.
// Reduced to [{ vmName, switchName, ips }], keeping only rows with a VM
// name; rows without one cannot be attributed and are dropped.
function parseAdapterSwitches(stdout) {
  const raw = String(stdout == null ? "" : stdout).trim();
  if (raw === "") {
    return [];
  }
  const parsed = JSON.parse(raw);
  const rows = parsed === null || parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed];
  const map = [];
  for (const row of rows) {
    if (!row || typeof row.VMName !== "string" || row.VMName === "") {
      continue;
    }
    map.push({
      vmName: row.VMName,
      switchName: typeof row.SwitchName === "string" ? row.SwitchName : "",
      ips: switchIpsFor(row.IPAddresses),
    });
  }
  return map;
}

// The runner defaults to runPs itself; callers that may reuse a recent
// result (the suggest endpoint) pass a caching wrapper instead, while
// validation paths keep calling with the live runner for fresh data.
async function listAdapterSwitches(runPs, run = runPs) {
  const r = await run(buildAdapterSwitchScript());
  if (r.code !== 0) {
    throw new Error(r.stderr || `Get-VMNetworkAdapter failed with exit code ${r.code}`);
  }
  return parseAdapterSwitches(String(r.stdout || ""));
}

// Short-lived cache for the slowest fixed query (guest-address enumeration
// can stall for seconds per unreachable guest). Keyed by exact script text
// — the scripts are fixed strings, so the key set stays tiny. Only
// successful runs (code 0) are stored; failures always re-run. Display
// paths (/ops, /ops/vm, suggest) read through the cache; validation and
// mutation paths use runPs directly so enforcement never sees stale data.
const ADAPTER_CACHE_TTL_MS = 60 * 1000;
// Display-only guest-address scan TTL: Get-VMNetworkAdapter stalls on
// unreachable guests (20s+ on the host), so page loads reuse the scan for
// five minutes. Power transitions invalidate the entry (see execute), and
// all validation/mutation paths read fresh via runPs, so staleness only
// ever affects display attribution, never enforcement.
const ADAPTER_DISPLAY_TTL_MS = 5 * 60 * 1000;

// Display-only VM list TTL: Get-VM costs seconds on a loaded host and the
// table just re-renders it. Power transitions bust the entry (see
// execute); every validation and mutation path reads fresh via listVms.
// Live power/job status still polls its own endpoints, so a state change
// surfaces there even inside the window.
const LIST_TTL_MS = 30 * 1000;

async function cachedListVms(runPs, cache) {
  const r = await cachedRun(runPs, cache, buildVmListScript(), LIST_TTL_MS);
  if (!r || r.code !== 0) {
    throw new Error((r && r.stderr) || `Get-VM failed with exit code ${r && r.code}`);
  }
  return parseVmList(String(r.stdout || ""));
}

// File-backed display cache: same Map contract cachedRun expects, plus
// preload from and write-through to display-cache.json. Only settled
// code-0 results are persisted (in-flight markers and failures stay
// memory-only); every entry is re-validated on load and TTLs apply on
// read exactly as with a plain Map.
class DisplayCache extends Map {
  constructor(dir) {
    super();
    this.dir = typeof dir === "string" && dir !== "" ? dir : null;
    if (this.dir) {
      for (const [k, v] of Object.entries(loadDisplayCache(this.dir))) super.set(k, v);
    }
  }
  save() {
    if (!this.dir) return;
    try {
      const plain = {};
      for (const [k, v] of super.entries()) {
        if (v && typeof v === "object" && !v.promise && v.result !== undefined) plain[k] = v;
      }
      saveDisplayCache(this.dir, plain);
    } catch {
      // cache hygiene only; display reads still work from memory
    }
  }
  set(k, v) {
    const r = super.set(k, v);
    if (!(v && typeof v === "object" && v.promise)) this.save();
    return r;
  }
  delete(k) {
    const r = super.delete(k);
    this.save();
    return r;
  }
  clear() {
    super.clear();
    this.save();
  }
}

async function cachedRun(runPs, cache, script, ttlMs = ADAPTER_CACHE_TTL_MS, nowMs = Date.now()) {
  const hit = cache instanceof Map ? cache.get(script) : undefined;
  if (hit && hit.result !== undefined && typeof hit.at === "number" && nowMs - hit.at < ttlMs) {
    return hit.result;
  }
  // In-flight dedup: concurrent requests for the same script (parallel page
  // scans, or the NSG + LB discoveries sharing resolveHostNicId) await one
  // spawn instead of each paying full price. Only successes are stored;
  // failures clear the entry so the next caller retries.
  if (hit && hit.promise && typeof hit.promise.then === "function") {
    return hit.promise;
  }
  const task = Promise.resolve().then(() => runPs(script));
  if (cache instanceof Map) cache.set(script, { at: nowMs, promise: task });
  try {
    const result = await task;
    if (cache instanceof Map) {
      if (result && result.code === 0) cache.set(script, { at: nowMs, result });
      else if (cache.get(script) && cache.get(script).promise === task) cache.delete(script);
    }
    return result;
  } catch (err) {
    if (cache instanceof Map && cache.get(script) && cache.get(script).promise === task) cache.delete(script);
    throw err;
  }
}

// Drop every cached adapter scan (host-wide and per-VM keys): power
// transitions can change guest addresses, so the next load re-scans once.
function bustAdapterCache(cache) {
  if (!(cache instanceof Map)) return;
  for (const key of cache.keys()) {
    if (typeof key === "string" && key.includes("Get-VMNetworkAdapter")) cache.delete(key);
  }
}

// Display-only Azure lookup TTLs (mutations pass raw runPs and are
// unaffected): identity lookups (host NIC id, its NSG id) never change
// short of a host rebuild, so they cache an hour; lists and shows change
// through our own write endpoints — which bust them via
// bustAzureDisplayCache — so they cache five minutes.
const AZURE_IDENTITY_TTL_MS = 60 * 60 * 1000;
const AZURE_DISPLAY_TTL_MS = 5 * 60 * 1000;

function azureDisplayRun(runPs, cache) {
  return (script) => {
    const s = String(script || "");
    const identity =
      s.includes("--query networkProfile.networkInterfaces[0].id") || s.includes("--query networkSecurityGroup.id");
    return cachedRun(runPs, cache, script, identity ? AZURE_IDENTITY_TTL_MS : AZURE_DISPLAY_TTL_MS);
  };
}

// Drop every cached Azure display read after a write endpoint changes what
// it reports (NSG sync, LB frontend/rule create/delete, NAT mapping
// changes): the next page load re-reads once instead of serving the
// pre-write view for the full TTL.
function bustAzureDisplayCache(cache) {
  if (!(cache instanceof Map)) return;
  for (const key of cache.keys()) {
    if (typeof key !== "string") continue;
    if (key.includes("az network ") || key.startsWith("az vm show ")) cache.delete(key);
  }
}

module.exports = { buildVmListScript, listVms, createOpsApi, renderOpsPage, renderOpsShell, renderOpsBody, renderOpsTop, renderOpsRest, renderOpsVmPage, renderOpsVmShell, renderOpsVmBody, chainHandles, buildNetNatScript, parseNetNat, renderHostBadge, buildAddNetNatScript, buildNatListScript, listNatNames, buildAdaptersScript, buildVmAdaptersScript, guestIpFor, matchNetNat, buildSwitchListScript, parseSwitchList, listSwitches, buildAdapterSwitchScript, parseAdapterSwitches, listAdapterSwitches, cachedRun, SWITCH_NAME_RE, validateSwitchName, isTruthyFlag, isUnderDir, buildVmDiskScript, buildVmStopScript, buildVmRemoveScript, buildSwitchRemoveScript, hostInterfaceAlias, buildHostAddressListScript, buildHostSubnetScript, buildPortProbeScript, listHostOctets, buildHostAddressSetScript, buildHostAddressClearScript, buildRemoveNetNatScript, parseHostAddresses, buildProtectScript, buildUnprotectScript, protectAdminPassword, unprotectAdminPassword, buildAppInstallScript, buildGuestExecScript, validateGuestCommand, renderGuestExecSection, suggestExternalPort, parsePortCsv, buildHostListenerScript, parseHostListeners, azurePortNsgState, resolveHostNicId, readHostNsg, readHostLbTargets, parseLbShow, azureLbRuleName, parseLbIdParts, parseNicIdParts, createHostLbNatRule, deleteLbNatRule, azureNextPriority, azureRuleCoversPort, azureAgentRuleName, azureUnionPorts, reconcileAzureNsg };

