"use strict";

// Wraps a runPs so every spawned PowerShell command is traced to the log,
// letting an operator follow exactly what the agent executed and when.
// Only the script text is logged: the `extra` env carries guest passwords
// (HYPERV_GUEST_PASSWORD) and is passed through untouched, never rendered.
// Each execution gets a per-process sequence id (`ps1`, `ps2`, ...) shared
// by its start and completion lines, so interleaved concurrent spawns pair
// up (`powershell ps1> ...` ... `powershell ps1 done (code 0, 1342ms)`).
// Completion lines carry the exit code and wall-clock duration so slow
// spawns stand out.

function withCommandLog(runPs, log = () => {}, now = () => Date.now()) {
  let seq = 0;
  return async function loggedRunPs(script, extra) {
    seq += 1;
    const id = `ps${seq}`;
    const started = now();
    try {
      log(`powershell ${id}> ${script}`);
    } catch {
      // Logging must never break execution.
    }
    const result = await runPs(script, extra);
    try {
      const code = result && typeof result.code === "number" ? result.code : "?";
      log(`powershell ${id} done (code ${code}, ${now() - started}ms)`);
    } catch {
      // Logging must never break execution.
    }
    return result;
  };
}

module.exports = { withCommandLog };
