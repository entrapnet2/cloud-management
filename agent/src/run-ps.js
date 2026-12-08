"use strict";

// Wraps a runPs so every spawned PowerShell command is traced to the log,
// letting an operator follow exactly what the agent executed and when.
// Only the script text is logged: the `extra` env carries guest passwords
// (HYPERV_GUEST_PASSWORD) and is passed through untouched, never rendered.

function withCommandLog(runPs, log = () => {}) {
  return async function loggedRunPs(script, extra) {
    try {
      log(`powershell> ${script}`);
    } catch {
      // Logging must never break execution.
    }
    return runPs(script, extra);
  };
}

module.exports = { withCommandLog };
