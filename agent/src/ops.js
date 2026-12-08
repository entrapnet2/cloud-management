"use strict";

// Local ops VM list core: fixed Get-VM query plus a parser that turns its
// JSON output into plain [{ name, state, uptime? }] rows. The script is fixed
// text with no interpolation, so untrusted input can never reach
// powershell.exe through it; rows whose names fail VM_NAME_RE are dropped.

const { VM_NAME_RE } = require("./allowlist");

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

module.exports = { buildVmListScript, listVms };
