"use strict";

// Loopback provisioning UI: HTML forms for the three provisioning modes,
// async run management with live logs, and resume from persisted state.
// Runs on the loopback setup page so offline operators can provision
// without the portal. Secrets travel only in the triggering request —
// never into saved state, logs, or audit entries.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const querystring = require("node:querystring");

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Datacenter GVLK default for the product-key field: prefilled in the empty
// form, optional on the API (omitted means Task 4's plan default), never
// stored. Validated as 5 groups of 5 alphanumerics before any spawn.
const DEFAULT_PRODUCT_KEY = "YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67";
const PRODUCT_KEY_RE = /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/i;
const DEFAULT_MEMORY_PRESETS = [4, 8, 16, 32, 64, 128];

function normalizeMemoryPresets(raw) {
  const src = raw === undefined || raw === null || String(raw).trim() === "" ? DEFAULT_MEMORY_PRESETS : raw;
  const arr = Array.isArray(src) ? src : String(src).split(",");
  const out = [];
  for (const e of arr) {
    const t = typeof e === "number" ? String(e) : String(e).trim().replace(/GB$/i, "");
    if (t === "") continue;
    const n = Number(t);
    if (!Number.isSafeInteger(n) || n <= 0) continue;
    if (!out.includes(n)) out.push(n);
  }
  out.sort((a, b) => a - b);
  return out.length > 0 ? out : [...DEFAULT_MEMORY_PRESETS];
}

function normalizeLibraryDrive(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return "F";
  return String(raw).trim();
}

// Empty/missing means "use the GVLK default later" (optional field); a
// supplied key must match the 5x5 shape, else 400 before any spawn. Never
// interpolates anything — the caller only stores the trimmed value.
function validateProductKey(value, what = "productKey") {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const t = String(value).trim();
  if (!PRODUCT_KEY_RE.test(t)) throw new Error(`invalid ${what}: ${JSON.stringify(value)}`);
  return t;
}

const MODES = [
  { id: "switch", title: "New virtual switch", fields: [{ name: "switchName", label: "Switch name", placeholder: "ntpm-switch", hint: true }] },
  {
    id: "empty",
    title: "Empty VM (new-vm + attach-vhd)",
    fields: [
      { name: "customer", label: "Customer", kind: "customer", placeholder: "EVCO 2" },
      { name: "server", label: "Server role", placeholder: "RDP" },
      { name: "ip", label: "IP (172.31.x.x)", placeholder: "172.31.4.9", hint: true },
      { name: "switchName", label: "Switch", kind: "switch" },
      { name: "memory", label: "Memory (e.g. 4GB)", placeholder: "4GB" },
      { name: "vhdPath", label: "OS VHD path", placeholder: "e:\\base.vhdx" },
    ],
  },
  {
    id: "ad-rds",
    title: "Full AD + RDS pair",
    fields: [
      { name: "domain", label: "Domain", placeholder: "client.local" },
      { name: "customer", label: "Customer", kind: "customer", placeholder: "EVCO 2" },
      { name: "adIp", label: "AD IP", hint: true },
      { name: "rdsIp", label: "RDS IP", hint: true },
      { name: "switchName", label: "Switch", kind: "switch" },
      { name: "gateway", label: "Gateway" },
      { name: "adminUser", label: "Admin user", placeholder: "administrator" },
      { name: "adminPassword", label: "Admin password (never stored)", secret: true },
    ],
  },
];

function switchOptionsHtml(switches) {
  const opts = (Array.isArray(switches) ? switches : [])
    .map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
    .join("");
  return `${opts}<option value="__new__">New switch…</option>`;
}

// Suggestion hint under the IP field, filled by a page fetch of the
// existing GET /ops/suggest-range endpoint (same fetch pattern as the
// power-status poll: no form submit, inline status element). Scoped
// per-form so each mode's hint follows its own dropdown. The New switch
// form has no dropdown (plain input), so it draws the pool-wide
// suggestion with an empty ?switch= like a __new__ pick does. Picking an
// existing switch lists the addresses its VMs already hold and fills the
// IP with max+1: silently when the field is empty or still the default
// suggestion, and only after a confirm warning when the operator typed a
// custom value (tracked per-field, so a declined overwrite keeps asking).
function suggestScriptHtml() {
  return `<script>
(function(){
var forms=document.querySelectorAll('form');
if(forms.length===0)return;
function toggleNewSwitch(form,sel){
var nu=form.querySelector('input[name="newSwitchName"]');
if(!nu||!nu.closest)return;
var show=!!sel&&sel.value==="__new__";
nu.closest("label").style.display=show?"":"none";
}
async function updateFor(form){
var sel=form.querySelector('select[name="switchName"]');
toggleNewSwitch(form,sel);
var hints=form.querySelectorAll('.suggest-hint');
if(hints.length===0)return;
var ipInp=form.querySelector('input[name="ip"]');
var sw="";
if(sel){
sw=sel.value;
if(sw==="__new__")sw="";
}else{
var inp=form.querySelector('input[name="switchName"]');
if(!inp)return;
sw="";
}
form._suggestSeq=(form._suggestSeq||0)+1;
var mySeq=form._suggestSeq;
try{
var res=await fetch('/ops/suggest-range?switch='+encodeURIComponent(sw||''));
if(form._suggestSeq!==mySeq)return;
if(!res.ok)return;
var data=await res.json();
if(!data||!data.base)return;
if(form._suggestSeq!==mySeq)return;
var curSel=form.querySelector('select[name="switchName"]');
var cur="";
if(curSel){cur=curSel.value;if(cur==="__new__")cur="";}
else{var inp2=form.querySelector('input[name="switchName"]');if(!inp2)return;}
if(cur!==sw)return;
var suggestion=data.suggested||'';
var grown=data.groupBase&&suggestion&&suggestion.indexOf(data.groupBase+'.')!==0;
var usedNote='';
if(data.used&&data.used.length>0){
usedNote=data.used.length>12?data.used.length+' addresses':data.used.join(', ');
}
var text;
if(grown){
text='Group '+data.groupBase+'.x is full ('+usedNote+' in use on '+(data.switch||sw)+') — suggested '+suggestion+' (new group)';
}else if(data.used&&data.used.length>0){
text='In use on '+(data.switch||sw)+': '+usedNote+' — suggested '+suggestion;
}else if(data.groupBase){
text='First address on '+(data.switch||sw)+': '+data.groupBase+'.x — suggested '+suggestion;
}else{
text='Next free group: '+data.base+'.x (e.g. '+data.base+'.2)';
}
for(var i=0;i<hints.length;i++){hints[i].textContent=text;}
if(ipInp&&suggestion){
var cur=ipInp.value||'';
var last=ipInp.getAttribute('data-suggested')||'';
if(cur===''||cur===last){
ipInp.value=suggestion;
ipInp.setAttribute('data-suggested',suggestion);
}else if(window.confirm('Switch '+(data.switch||sw)+' suggests '+suggestion+' (in use: '+usedNote+'). Replace '+cur+'?')){
ipInp.value=suggestion;
ipInp.setAttribute('data-suggested',suggestion);
}
}
}catch(e){}
}
forms.forEach(function(form){
var sel=form.querySelector('select[name="switchName"]');
if(sel)sel.addEventListener('change',function(){updateFor(form);});
updateFor(form);
});
})();
</script>`;
}

function customerOptionsHtml(customers) {
  const opts = (Array.isArray(customers) ? customers : [])
    .map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`)
    .join("");
  return `${opts}<option value="__new__">New customer…</option>`;
}

// Customer dropdown with a new-customer path: picking "__new__" marks the
// form new (customerMode) and reveals the typed-name + new-switch inputs.
// No customers (inventory down) falls back to the free-text Client input.
function customerScriptHtml() {
  return `<script>
(function(){
var forms=document.querySelectorAll('form');
forms.forEach(function(form){
var sel=form.querySelector('select[name="customer"]');
if(!sel)return;
var mode=form.querySelector('input[name="customerMode"]');
var newName=form.querySelector('input[name="client"]');
var swSel=form.querySelector('select[name="switchName"]');
function update(){
var isNew=sel.value==="__new__";
if(mode)mode.value=isNew?"new":"existing";
if(newName&&newName.closest)newName.closest("label").style.display=isNew?"":"none";
if(isNew&&swSel&&swSel.value!=="__new__"){swSel.value="__new__";try{swSel.dispatchEvent(new Event('change'));}catch(e){}}
}
sel.addEventListener("change",update);
update();
});
})();
</script>`;
}

function fieldHtml(f, switches, customers) {
  if (f.kind === "customer") {
    if (!Array.isArray(customers)) {
      const ph = f.placeholder ? ` placeholder="${escapeHtml(f.placeholder)}"` : "";
      return `<label>Client<input name="client"${ph}></label>`;
    }
    return (
      `<label>${escapeHtml(f.label)}<select name="customer">${customerOptionsHtml(customers)}</select></label>` +
      `<input type="hidden" name="customerMode" value="existing">` +
      `<label>New customer name<input name="client" placeholder="New customer name"></label>`
    );
  }
  if (f.kind === "switch") {
    return (
      `<label>${escapeHtml(f.label)}<select name="switchName">${switchOptionsHtml(switches)}</select></label>` +
      `<label>New switch name<input name="newSwitchName" placeholder="vSwitch-NEW"></label>`
    );
  }
  const type = f.secret ? ' type="password" autocomplete="new-password"' : "";
  const ph = f.placeholder ? ` placeholder="${escapeHtml(f.placeholder)}"` : "";
  const out = `<label>${escapeHtml(f.label)}<input name="${f.name}"${ph}${type}></label>`;
  return f.hint ? `${out}<p class="hint suggest-hint" aria-live="polite"></p>` : out;
}

// Shared custom-URL history (everyone opening /provision sees the same
// picks): a small JSON array of URL strings next to the agent state,
// capped at the most recent 20. Corrupt/missing files degrade to [] so
// the page never breaks. Writes are best-effort and never fail a run.
const CUSTOM_URL_HISTORY_LIMIT = 20;

function normalizeHistoryUrl(u) {
  if (typeof u !== "string") return null;
  const t = u.trim();
  if (t === "") return null;
  let parsed;
  try {
    parsed = new URL(t);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return t;
}

function loadCustomUrls(file) {
  try {
    if (!file) return [];
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const arr = Array.isArray(data) ? data : data && Array.isArray(data.urls) ? data.urls : null;
    if (!arr) return [];
    const out = [];
    const seen = new Set();
    for (const e of arr) {
      const u = typeof e === "string" ? normalizeHistoryUrl(e) : normalizeHistoryUrl(e && e.url);
      if (!u || seen.has(u)) continue;
      seen.add(u);
      out.push(u);
      if (out.length >= CUSTOM_URL_HISTORY_LIMIT) break;
    }
    return out;
  } catch {
    return [];
  }
}

function recordCustomUrl(file, url) {
  try {
    const u = normalizeHistoryUrl(url);
    if (!u || !file) return;
    const existing = loadCustomUrls(file);
    const next = [u, ...existing.filter((x) => x !== u)].slice(0, CUSTOM_URL_HISTORY_LIMIT);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch {}
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8");
  } catch {}
}

// OS image source block for the Empty VM form. No usable catalog (missing,
// corrupt, or hand-edited empty — loadCatalog degrades to []) still offers
// local path plus custom URL with shared history, never an error page. A
// loaded catalog adds the preset select between them. The custom URL input
// is a combobox (input + datalist) so a previous URL can be picked or a
// new one typed in the same field.
function customUrlFieldsHtml(customUrls) {
  const list = Array.isArray(customUrls) ? customUrls.map(normalizeHistoryUrl).filter(Boolean) : [];
  const uniq = [...new Set(list)].slice(0, CUSTOM_URL_HISTORY_LIMIT);
  const data = uniq.map((u) => `<option value="${escapeHtml(u)}"></option>`).join("");
  return (
    `<label>Image URL<input name="vhdUrl" list="custom-vhd-urls" placeholder="https://example.com/image.vhdx"></label>` +
    (uniq.length > 0 ? `<datalist id="custom-vhd-urls">${data}</datalist>` : `<datalist id="custom-vhd-urls"></datalist>`) +
    `<label>SHA-256 checksum (optional, recommended)<input name="vhdSha256" placeholder="64 hex characters"></label>`
  );
}

// Sizing + activation inputs for the Empty VM form: memory keeps free-form
// entry but gains a preset datalist (defaults 4,8,16,32,64,128 GB,
// overridable via VM_MEMORY_PRESETS); dynamic memory is a checked checkbox
// (absent means default-on, matching the plan); product key is prefilled
// with the Datacenter GVLK and never stored.
function memoryPresetsDatalistHtml(presets) {
  const list = normalizeMemoryPresets(presets);
  const opts = list.map((n) => `<option value="${n}GB"></option>`).join("");
  return `<datalist id="memory-presets">${opts}</datalist>`;
}

function emptyExtrasHtml(presets, productKey) {
  const key =
    productKey === undefined || productKey === null || String(productKey) === ""
      ? DEFAULT_PRODUCT_KEY
      : String(productKey);
  // Support-logins field, prefilled with the same defaults the plan
  // applies when the field is left blank (single source: provision.js).
  const { DEFAULT_GUEST_USERS } = require("./provision");
  return (
    `<label>Memory (e.g. 4GB)<input name="memory" list="memory-presets" placeholder="4GB"></label>` +
    memoryPresetsDatalistHtml(presets) +
    `<label><input type="checkbox" name="dynamicMemory" checked style="width:auto"> Dynamic memory (on by default)</label>` +
    `<label>Product key (never stored)<input name="productKey" value="${escapeHtml(key)}" placeholder="${escapeHtml(DEFAULT_PRODUCT_KEY)}"></label>` +
    `<label>Guest logins, comma-separated (random passwords; append :user for non-admin)<input name="guestUsers" value="${escapeHtml(DEFAULT_GUEST_USERS.join(", "))}" placeholder="gcr_support, auditor:user"></label>` +
    `<label>Admin user (default administrator)<input name="adminUser" value="" placeholder="administrator"></label>` +
    `<label>Admin password (never stored; enables unattended setup plus guest config)<input type="password" name="adminPassword" placeholder="required for a customized VM"></label>` +
    `<label>Disk size in GB (128 min C:, rest becomes E:)<input name="diskSizeGB" value="128" placeholder="128"></label>`
  );
}

// Local .vhdx picker: the agent images folder (the same cache dir image
// downloads land in) listed as a datalist so a local file is picked, not
// typed. Missing/unreadable folders degrade to an empty list — the typed
// path input always stays, so files kept elsewhere still work. Names are
// full paths escaped at render; the posted value still flows through the
// existing vhdPath validation, so no new path-input vector is opened.
function listLocalVhdx(dir) {
  try {
    if (!dir || typeof dir !== "string") return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e && e.isFile() && /\.vhdx?$/i.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

function localVhdxFieldsHtml(localVhdx) {
  const list = Array.isArray(localVhdx) ? [...new Set(localVhdx.filter((v) => typeof v === "string" && v !== ""))] : [];
  const data = list.map((v) => `<option value="${escapeHtml(v)}"></option>`).join("");
  return `<datalist id="local-vhd-paths">${data}</datalist>`;
}

function imageSourceHtml(images, customUrls, localVhdx) {
  if (!Array.isArray(images) || images.length === 0) {
    return (
      `<label>OS VHD path<input name="vhdPath" list="local-vhd-paths" placeholder="e:\\base.vhdx"></label>` +
      localVhdxFieldsHtml(localVhdx) +
      `<fieldset><legend>Or download a Windows image (custom URL)</legend>` +
      `<label><input type="radio" name="osSource" value="local" checked style="width:auto"> Local path</label>` +
      `<label><input type="radio" name="osSource" value="custom" style="width:auto"> Custom URL</label>` +
      customUrlFieldsHtml(customUrls) +
      `</fieldset>`
    );
  }
  const opts = images
    .map((e) => `<option value="${escapeHtml(e.name)}">${escapeHtml(e.name)}</option>`)
    .join("");
  return (
    `<fieldset><legend>OS image source</legend>` +
    `<label><input type="radio" name="osSource" value="local" checked style="width:auto"> Local path</label>` +
    `<label>OS VHD path<input name="vhdPath" list="local-vhd-paths" placeholder="e:\\base.vhdx"></label>` +
    localVhdxFieldsHtml(localVhdx) +
    `<label><input type="radio" name="osSource" value="preset" style="width:auto"> Preset image</label>` +
    `<label>Preset<select name="imagePreset">${opts}</select></label>` +
    `<label><input type="radio" name="osSource" value="custom" style="width:auto"> Custom URL</label>` +
    customUrlFieldsHtml(customUrls) +
    `</fieldset>`
  );
}

// Translate the Empty VM source radio into the plan shape
// (`osSource: "url"` + vhdUrl + vhdSha256). Presets resolve server-side
// against the catalog so the plan stays pure; an unknown preset (stale
// form, catalog changed since page load) is invalid input, never silent.
function resolveEmptyImageAnswers(answers, catalogFile, readCatalog) {
  if (answers.osSource === "preset") {
    let catalog = [];
    try {
      catalog = catalogFile ? readCatalog(catalogFile) : [];
    } catch {
      catalog = [];
    }
    const wanted = String(answers.imagePreset == null ? "" : answers.imagePreset).trim();
    const entry = Array.isArray(catalog) ? catalog.find((e) => e && e.name === wanted) : null;
    if (!entry) throw new Error(`invalid imagePreset: ${JSON.stringify(answers.imagePreset)}`);
    return { osSource: "url", vhdUrl: entry.url, vhdSha256: entry.sha256 };
  }
  if (answers.osSource === "custom") {
    return { osSource: "url", vhdUrl: answers.vhdUrl, vhdSha256: answers.vhdSha256 };
  }
  return {};
}

function renderProvisionPage(runs, { switches = [], customers, images, customUrls, localVhdx, memoryPresets, productKey } = {}) {
  const sections = MODES.map((m) => {
    let fields;
    if (m.id === "empty") {
      fields =
        m.fields
          .filter((f) => f.name !== "vhdPath" && f.name !== "memory")
          .map((f) => fieldHtml(f, switches, customers))
          .join("") + emptyExtrasHtml(memoryPresets, productKey) + imageSourceHtml(images, customUrls, localVhdx);
    } else {
      fields = m.fields
        .map((f) => fieldHtml(f, switches, customers))
        .join("");
    }
    return `<section><h2>${escapeHtml(m.title)}</h2><form method="post" action="/provision/start"><input type="hidden" name="mode" value="${m.id}">${fields}<button type="submit">Start</button></form></section>`;
  }).join("");
  const rows = runs
    .map((r) => `<li><a href="/provision/run?id=${encodeURIComponent(r.id)}">${escapeHtml(r.id)}</a> — ${escapeHtml(r.mode)} — ${escapeHtml(String(r.status))}</li>`)
    .join("");
  const submitScript = `<script>
document.addEventListener("submit",async(e)=>{
const f=e.target;
if(!(f instanceof HTMLFormElement))return;
const a=f.getAttribute("action")||"";
if(a!=="/provision/start"&&a!=="/provision/resume")return;
e.preventDefault();
const d=new URLSearchParams(new FormData(f));
try{
const r=await fetch(a,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:d});
const t=await r.text();
let id="";
try{id=JSON.parse(t).id||""}catch(e){}
if(r.ok&&id){location.href="/provision/run?id="+encodeURIComponent(id);return;}
alert("Request failed ("+r.status+"): "+t.slice(0,500));
}catch(err){alert("Request failed: "+((err&&err.message)||err));}
});
</script>`;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Offline provisioning</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:3em auto;padding:0 1em;color:#222}
label{display:block;margin:.6em 0 .3em;font-weight:600}input,select{box-sizing:border-box;width:100%;max-width:100%;padding:.5em;font-size:1em}
button{margin:1em 0 2em;padding:.6em 1.4em;font-size:1em}.hint{color:#666;font-size:.85em}:focus-visible{outline:2px solid #0a66d8;outline-offset:2px}</style>
</head><body>
<h1>Offline provisioning</h1>
<p>PowerShell runs here on this host. No portal connection needed. Secrets are never stored.</p>
<p><a href="/ops">Local ops</a> · <a href="/docs">API docs</a></p>
${sections}
<h2>Runs</h2><ul>${rows || "<li>none yet</li>"}</ul>
${suggestScriptHtml()}
${customerScriptHtml()}
${submitScript}
</body></html>`;
}

function renderRunPage(run) {
  const id = run && run.id ? String(run.id) : "";
  const mode = run && run.mode ? String(run.mode) : "";
  const status = run && run.status ? String(run.status) : "";
  const failed = status === "parked" || status === "failed";
  const log = Array.isArray(run.log) ? run.log : [];
  const logHtml = log.map((l) => escapeHtml(String(l))).join("\n");
  const resumeForm = failed
    ? `<h2>Resume</h2><p>This run is ${escapeHtml(status)}. Re-enter secrets to continue; nothing is stored.</p>` +
      `<form method="post" action="/provision/resume?id=${encodeURIComponent(id)}">` +
      `<input type="hidden" name="id" value="${escapeHtml(id)}">` +
      `<label>Admin password<input type="password" name="adminPassword" autocomplete="new-password"></label>` +
      `<label>Product key (optional)<input name="productKey" placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"></label>` +
      `<button type="submit">Resume</button></form>`
    : "";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Run ${escapeHtml(id)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:3em auto;padding:0 1em;color:#222}
pre{background:#f4f4f4;padding:1em;overflow:auto;white-space:pre-wrap}label{display:block;margin:.6em 0 .3em;font-weight:600}
input{box-sizing:border-box;width:100%;max-width:100%;padding:.5em;font-size:1em}button{margin:1em 0;padding:.6em 1.4em;font-size:1em}:focus-visible{outline:2px solid #0a66d8;outline-offset:2px}</style>
</head><body>
<h1>Provisioning run</h1>
<p><a href="/provision">Back to provisioning</a></p>
<p>Run <code>${escapeHtml(id)}</code> — ${escapeHtml(mode)} — <span id="status">${escapeHtml(status)}</span></p>
<h2>Progress</h2><pre id="log">${logHtml}</pre>
<p id="run-error" role="alert" style="display:none;color:#a00"></p>
<div id="resume">${resumeForm}</div>
<script>
const runId=${JSON.stringify(id)};
function showRunError(msg){
try{if(typeof timer!=="undefined")clearInterval(timer);}catch(e){}
var st=document.getElementById("status");
if(st)st.textContent="error";
var box=document.getElementById("run-error");
if(box){box.textContent=msg;box.style.display="";}
var pre=document.getElementById("log");
if(pre)pre.textContent+=(pre.textContent?"\\n":"")+msg;
}
async function refresh(){
try{
const r=await fetch("/provision/status?id="+encodeURIComponent(runId));
if(!r.ok){showRunError("Status check failed ("+r.status+"). This run is no longer available — it may have been lost on restart. Polling stopped.");return;}
const s=await r.json();
const st=document.getElementById("status");
if(st&&s.status)st.textContent=s.status;
const pre=document.getElementById("log");
if(pre&&Array.isArray(s.log))pre.textContent=s.log.join("\\n");
if(s.done||s.failed)clearInterval(timer);
}catch(e){showRunError("Status check failed ("+((e&&e.message)||e)+"). Polling stopped.");}
}
const timer=setInterval(refresh,2000);
refresh();
document.addEventListener("submit",async(e)=>{
const f=e.target;
if(!(f instanceof HTMLFormElement))return;
const a=f.getAttribute("action")||"";
if(a.indexOf("/provision/resume")!==0)return;
});
</script>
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
  const { adminPassword, productKey, ...rest } = answers || {};
  void adminPassword;
  void productKey;
  return rest;
}

// Live inventory for create-time enforcement, built from Task 2's fixed
// queries ({ switches, vms: [{ name, switchName, ips }]}). Query failures
// propagate to the caller: only posts that need inventory (three-part client
// fields) consult it, and an outage there is a 503, never a 400. Late
// require: ops requires provision back, so the lookup happens at request
// time when both are fully loaded.
async function buildLiveInventory(runPs) {
  const { listSwitches, listAdapterSwitches, listHostOctets } = require("./ops");
  const [switches, adapters] = await Promise.all([listSwitches(runPs), listAdapterSwitches(runPs)]);
  let hostOctets = [];
  try {
    hostOctets = await listHostOctets(runPs);
  } catch {
    hostOctets = [];
  }
  return {
    switches,
    vms: adapters.map((a) => ({ name: a.vmName, switchName: a.switchName, ips: a.ips })),
    hostOctets,
  };
}

function createProvisionApi({ buildPlan, runProvision, saveState, loadState, appendAudit, runPs, stateDir, log = () => {}, isBlocked, catalogPath, loadCatalogFn, imageDir, fetchImpl, fetchTimeoutMs, customUrlsPath, libraryDrive: libraryDriveOpt, memoryPresets: memoryPresetsOpt } = {}) {
  const runs = new Map();
  let counter = 0;

  // OS image catalog + cache dir. The catalog file lives next to the agent
  // state (beside the exe in production); a missing or corrupt catalog
  // degrades the form to local-path-only instead of breaking the page.
  // Both are injectable for hermetic tests.
  // Generous download cap for multi-GB images on slow links (see the
  // design constraints): past this the fetch aborts and the run parks
  // loudly instead of hanging forever. Overridable for hermetic tests.
  const FETCH_TIMEOUT_MS = 30 * 60 * 1000;
  const catalogFile = catalogPath || (stateDir ? path.join(stateDir, "os-images.json") : null);
  const readCatalog = typeof loadCatalogFn === "function" ? loadCatalogFn : require("./os-images").loadCatalog;
  const imageCacheDir = imageDir || (stateDir ? path.join(stateDir, "images") : null);
  const customUrlsFile = customUrlsPath || (stateDir ? path.join(stateDir, "custom-image-urls.json") : null);
  const fetchImagesWith = fetchImpl || globalThis.fetch;
  const fetchTimeoutForRuns =
    typeof fetchTimeoutMs === "number" && Number.isFinite(fetchTimeoutMs) && fetchTimeoutMs > 0
      ? fetchTimeoutMs
      : FETCH_TIMEOUT_MS;
  // Library target drive (single letter, default F) and memory preset list
  // (GB numbers, default 4,8,16,32,64,128) come from env via agent.js. The
  // presets drive the empty-form datalist; the drive is stored for Task 5's
  // move-storage step (no spawning here, so no validation yet).
  const libraryDrive = normalizeLibraryDrive(libraryDriveOpt);
  const memoryPresets = normalizeMemoryPresets(memoryPresetsOpt);

  function readImageCatalog() {
    try {
      const found = catalogFile ? readCatalog(catalogFile) : [];
      return Array.isArray(found) ? found : [];
    } catch {
      return [];
    }
  }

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
          fetchImpl: fetchImagesWith,
          imageDir: imageCacheDir,
          fetchTimeoutMs: fetchTimeoutForRuns,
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

  const api = {
    runs,
    async handle(req, res) {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/provision") {
        let switches = [];
        let customers;
        try {
          const inventory = await buildLiveInventory(runPs);
          switches = inventory.switches;
          customers = require("./clientnet").listCustomers(inventory);
        } catch {
          switches = [];
          customers = undefined;
        }
        const body = renderProvisionPage([...runs.values()].map(publicRun), { switches, customers, images: readImageCatalog(), customUrls: loadCustomUrls(customUrlsFile), localVhdx: listLocalVhdx(imageCacheDir), memoryPresets, productKey: DEFAULT_PRODUCT_KEY });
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
          // Product keys are secrets like admin passwords: an absent/blank
          // key means "use the GVLK default later", a supplied one must match
          // the 5x5 shape. Rejected here — before inventory queries or any
          // provisioning spawn — so hostile input never reaches PowerShell.
          if (answers.productKey === undefined || answers.productKey === null || String(answers.productKey).trim() === "") {
            delete answers.productKey;
          } else {
            answers.productKey = validateProductKey(answers.productKey);
          }
          if (mode === "empty") {
            Object.assign(answers, resolveEmptyImageAnswers(answers, catalogFile, readCatalog));
            // The form posts every image field at once, so a custom URL
            // typed earlier lingers when the operator switches back to
            // Local. The radio is the intent: strip the unselected
            // source's fields so a stale box neither fails the plan nor
            // pollutes saved answers and shared URL history.
            if (answers.osSource !== "url") {
              delete answers.vhdUrl;
              delete answers.vhdSha256;
            }
            // A crafted POST must not control the cache-dir string in
            // persisted answers: drop any client-posted imageDir, then pin
            // the server-side cache dir so plan and run agree.
            delete answers.imageDir;
            // Pin the cache dir into URL-plan answers so plan and run agree
            // on the attach path, including across a resume in a new process.
            if (answers.osSource === "url" && answers.imageDir === undefined && imageCacheDir) answers.imageDir = imageCacheDir;
            // Library drive for finished VMs: server-side config (default
            // F), never client input — drop any posted value and pin the
            // configured drive so direct and resumed plans agree on the
            // move-storage target.
            delete answers.libraryDrive;
            answers.libraryDrive = libraryDrive;
          }
          // Re-query inventory live on every client submit so a switch
          // deleted between form load and submit is rejected 400 with no
          // provisioning PowerShell (only the fixed Get-* queries run).
          // Legacy single-name posts skip the queries entirely. An outage
          // of the queries themselves is a 503, never a 400: an empty
          // snapshot must not masquerade as "unknown switch".
          const { requiresInventory } = require("./provision");
          let inventory;
          if (requiresInventory(mode, answers)) {
            try {
              inventory = await buildLiveInventory(runPs);
            } catch {
              res.writeHead(503, { "Content-Type": "text/plain" });
              res.end("inventory unavailable");
              return true;
            }
          }
          plan = buildPlan(mode, answers, inventory);
          // Shared history: a valid custom URL that made it into a plan is
          // remembered for everyone opening /provision next. Best-effort —
          // a history write failure never fails the run. Preset URLs stay
          // in the catalog and are not duplicated here.
          if (mode === "empty" && typeof answers.vhdUrl === "string" && answers.vhdUrl.trim() !== "") {
            const postedSource = String(form.osSource || "");
            if (postedSource !== "preset") {
              const catalog = readImageCatalog();
              const isPresetUrl = Array.isArray(catalog) && catalog.some((e) => e && e.url === answers.vhdUrl);
              if (!isPresetUrl) recordCustomUrl(customUrlsFile, answers.vhdUrl);
            }
          }
        } catch (err) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(`invalid input: ${err && err.message}`);
          return true;
        }
        counter += 1;
        const id = `run-${Date.now().toString(36)}-${counter}`;
        // Persist the composed name(s) so a resume re-validating against a
        // snapshot that already contains this run's VM filters itself out
        // (provision.js withoutSelf) instead of flagging a false duplicate.
        const sanitizedAnswers = sanitizeAnswers(answers);
        if (plan.params && plan.params.vmName !== undefined && sanitizedAnswers.vmName === undefined) {
          sanitizedAnswers.vmName = plan.params.vmName;
        }
        if (plan.params && plan.params.adVm !== undefined && sanitizedAnswers.adVm === undefined) {
          sanitizedAnswers.adVm = plan.params.adVm;
        }
        if (plan.params && plan.params.rdsVm !== undefined && sanitizedAnswers.rdsVm === undefined) {
          sanitizedAnswers.rdsVm = plan.params.rdsVm;
        }
        const run = {
          id,
          mode: plan.mode,
          plan,
          secrets: {
            ...(form.adminPassword ? { adminPassword: String(form.adminPassword) } : {}),
            ...(form.productKey && String(form.productKey).trim() !== ""
              ? { productKey: String(form.productKey).trim() }
              : {}),
          },
          sanitizedAnswers,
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
          let resumeAnswers = null;
          try {
            // A re-supplied product key rides the same path as the admin
            // password: validated up front (400 before any spawn), then
            // folded into the rebuilt answers. Persisted answers never carry
            // either secret (sanitized at save time).
            if (form.productKey !== undefined && form.productKey !== null && String(form.productKey).trim() !== "") {
              validateProductKey(form.productKey);
            }
            const { requiresInventory } = require("./provision");
            let inventory;
            if (requiresInventory(saved.mode, saved.answers || {})) {
              try {
                inventory = await buildLiveInventory(runPs);
              } catch {
                res.writeHead(503, { "Content-Type": "text/plain" });
                res.end("inventory unavailable");
                return true;
              }
            }
            // A parked run's persisted answers never carry the admin
            // password (sanitized at save time); re-supply it here so a
            // resumed unattended run rebuilds the identical private-disk
            // plan. Never persisted: sanitizeAnswers strips it again.
            // Product keys ride the identical path: drop any stale persisted
            // value first (pre-fix files may carry one), then re-supply only
            // from the request — exactly like the admin password.
            resumeAnswers = { ...(saved.answers || {}) };
            delete resumeAnswers.productKey;
            // Pre-fix saved answers carry no drive and a crafted resume
            // must not choose the move target: pin the configured drive so
            // a resumed run rebuilds the identical move-storage step.
            if (saved.mode === "empty") resumeAnswers.libraryDrive = libraryDrive;
            if (form.adminPassword) resumeAnswers.adminPassword = String(form.adminPassword);
            if (form.productKey && String(form.productKey).trim() !== "") {
              resumeAnswers.productKey = validateProductKey(form.productKey);
            }
            plan = buildPlan(saved.mode, resumeAnswers, inventory);
          } catch (err) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end(`cannot resume: ${err && err.message}`);
            return true;
          }
          // A rebuilt run must persist answers like a fresh one, or the
          // *next* resume in a new process finds nothing to rebuild from.
          const resumeSanitized = sanitizeAnswers(resumeAnswers);
          if (plan.params && plan.params.vmName !== undefined && resumeSanitized.vmName === undefined) {
            resumeSanitized.vmName = plan.params.vmName;
          }
          if (plan.params && plan.params.adVm !== undefined && resumeSanitized.adVm === undefined) {
            resumeSanitized.adVm = plan.params.adVm;
          }
          if (plan.params && plan.params.rdsVm !== undefined && resumeSanitized.rdsVm === undefined) {
            resumeSanized.rdsVm = plan.params.rdsVm;
          }
          run = {
            id,
            mode: plan.mode,
            plan,
            secrets: {},
            sanitizedAnswers: resumeSanitized,
            state: saved.state || {},
            log: [],
            status: "parked",
            done: false,
            failedStep: null,
            running: false,
          };
          runs.set(id, run);
        }
        let validatedResumeKey = null;
        if (form.productKey !== undefined && form.productKey !== null && String(form.productKey).trim() !== "") {
          try {
            validatedResumeKey = validateProductKey(form.productKey);
          } catch (err) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            res.end(`invalid input: ${err && err.message}`);
            return true;
          }
        }
        if (form.adminPassword) run.secrets = { ...run.secrets, adminPassword: String(form.adminPassword) };
        if (validatedResumeKey !== null) {
          run.secrets = { ...run.secrets, productKey: validatedResumeKey };
        }
        run.status = "running";
        void execute(id);
        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id }));
        return true;
      }
      if (req.method === "GET" && url.pathname === "/provision/run") {
        const id = url.searchParams.get("id") || "";
        const run = runs.get(id);
        if (!run) {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("unknown run");
          return true;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderRunPage(publicRun(run)));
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
// Loopback port parsing: integer 1-65535, otherwise the fallback. Never
// throws — a bad value must not take the agent down at boot.
function parsePortNumber(raw, fallback) {
  const t = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!/^\d+$/.test(t)) return fallback;
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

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
    const listenOnce = (p) =>
      new Promise((resolveListen, rejectListen) => {
        const onError = (err) => {
          server.removeListener("listening", onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolveListen();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(p, "127.0.0.1");
      });
    (async () => {
      try {
        await listenOnce(port);
      } catch (err) {
        // Never fail the boot over a loopback clash (a second copy of the
        // agent, a leftover socket): fall back to an ephemeral port and
        // keep serving. The note file + startup log carry the real URL.
        if (port !== 0 && err && err.code === "EADDRINUSE") {
          log(`loopback port ${port} is busy — falling back to an ephemeral port (see provision.url for the address)`);
          await listenOnce(0);
        } else {
          throw err;
        }
      }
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
      return { server, url, close: () => new Promise((r) => server.close(() => r())) };
    })().then(resolve, reject);
  });
}

module.exports = { createProvisionApi, renderProvisionPage, renderRunPage, startProvisionServer, parsePortNumber, MODES, loadCustomUrls, recordCustomUrl, imageSourceHtml, listLocalVhdx, buildLiveInventory, sanitizeAnswers, validateProductKey, normalizeMemoryPresets, normalizeLibraryDrive, DEFAULT_PRODUCT_KEY, DEFAULT_MEMORY_PRESETS, PRODUCT_KEY_RE };
