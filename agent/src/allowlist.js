"use strict";

// Task 2: allowlist validation for the Hyper-V Windows agent.
//
// Only VM names matching VM_NAME_RE ever reach powershell.exe, and only
// via spawn() with an argv array (never a shell string). The pattern admits
// letters, digits, dot, underscore and hyphen — no spaces, quotes,
// semicolons, pipes, ampersands, backticks, dollar signs or slashes — so a
// validated name cannot break out of the PowerShell statement it is embedded
// in. Actions are a closed enum matching the Task 1 power contract
// (restart, shutdown, poweron, plus the admin-gated turnoff).

const VM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;

const ACTIONS = new Set(["restart", "shutdown", "poweron", "turnoff"]);

function validatePower({ vmName, action } = {}) {
  if (typeof vmName !== "string" || !VM_NAME_RE.test(vmName)) {
    throw new Error(`invalid vmName: must match ${VM_NAME_RE.source}`);
  }
  if (typeof action !== "string" || !ACTIONS.has(action)) {
    throw new Error(`invalid action: must be one of ${[...ACTIONS].join(", ")}`);
  }
  return { vmName, action };
}

module.exports = { VM_NAME_RE, ACTIONS, validatePower };
