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

// Local-ops extension: the standalone page serves a host operator (not a
// portal tenant), and real fleet names contain spaces ("EVCO 2"). Spaces
// are safe inside the single-quoted PowerShell embedding the scripts use
// — only the quote character itself could break out, and it stays
// rejected along with every other shell metacharacter. Service-path
// callers never pass the opt, so their contract is byte-identical.
const VM_NAME_RE_SPACED = /^[A-Za-z0-9][A-Za-z0-9._\- ]{0,63}$/;

const ACTIONS = new Set(["restart", "shutdown", "poweron", "turnoff"]);

function validatePower({ vmName, action } = {}, { allowSpaces = false } = {}) {
  const re = allowSpaces ? VM_NAME_RE_SPACED : VM_NAME_RE;
  if (typeof vmName !== "string" || !re.test(vmName)) {
    throw new Error(`invalid vmName: must match ${re.source}`);
  }
  if (typeof action !== "string" || !ACTIONS.has(action)) {
    throw new Error(`invalid action: must be one of ${[...ACTIONS].join(", ")}`);
  }
  return { vmName, action };
}

module.exports = { VM_NAME_RE, VM_NAME_RE_SPACED, ACTIONS, validatePower };
