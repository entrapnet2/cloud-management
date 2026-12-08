"use strict";

// Wraps a runPs so every spawned PowerShell command is traced to the log,
// letting an operator follow exactly what the agent executed and when.
// Only the script text is logged: the `extra` env carries guest passwords
// (HYPERV_GUEST_PASSWORD) and is passed through untouched, never rendered.
// Completion lines carry the exit code and wall-clock duration so slow
// spawns stand out (`powershell done (code 0, 1342ms)`).

function withCommandLog(runPs, log = () => {}, now = () => Date.now()) {
  return async function loggedRunPs(script, extra) {
    const started = now();
    try {
      log(`powershell> ${script}`);
    } catch {
      // Logging must never break execution.
    }
    const result = await runPs(script, extra);
    try {
      const code = result && typeof result.code === "number" ? result.code : "?";
      log(`powershell done (code ${code}, ${now() - started}ms)`);
    } catch {
      // Logging must never break execution.
    }
    return result;
  };
}

module.exports = { withCommandLog };
