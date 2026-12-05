"use strict";

// Task 2: Hyper-V Windows agent subscriber.
//
// Consumes the Task 1 power contract (`hyperv.{hostId}.power` with payload
// { jobId, tenantId, serverId, hostId, vmName, action, idempotencyKey }) and
// publishes lifecycle events to `hyperv.{hostId}.events` and per-job steps
// to `jobs.{jobId}.steps`, with phases started/progress/done/error.
//
// Safety: every message goes through validatePower first. PowerShell is
// launched with spawn() and an argv array only — never a shell string — so
// there is no cmd.exe round-trip for an attacker to inject into. The VM name
// is embedded single-quoted in the -Command script, which is safe exactly
// because the allowlist excludes quotes and statement separators.

const { spawn } = require("node:child_process");
const { validatePower } = require("./allowlist");

const POWERSHELL = "powershell.exe";

function powerSubject(hostId) {
  return `hyperv.${hostId}.power`;
}

function eventsSubject(hostId) {
  return `hyperv.${hostId}.events`;
}

function jobStepsSubject(jobId) {
  return `jobs.${jobId}.steps`;
}

// Closed action -> Hyper-V cmdlet mapping. No free-form commands.
function buildPowerScript(vmName, action) {
  const name = `'${vmName}'`;
  switch (action) {
    case "restart":
      return `Restart-VM -Name ${name} -Force`;
    case "shutdown":
      return `Stop-VM -Name ${name}`;
    case "poweron":
      return `Start-VM -Name ${name}`;
    case "turnoff":
      return `Stop-VM -Name ${name} -TurnOff -Force`;
    default:
      throw new Error(`invalid action: ${action}`);
  }
}

// Array-args spawn only. Returns a promise resolving to { code, stderr }.
function spawnPower({ vmName, action }, spawnFn = spawn) {
  const script = buildPowerScript(vmName, action);
  const args = ["-NoProfile", "-NonInteractive", "-Command", script];
  return new Promise((resolve, reject) => {
    const child = spawnFn(POWERSHELL, args, { windowsVerbatimArguments: false });
    let stderr = "";
    child.on("error", reject);
    if (child.stderr && child.stderr.on) {
      child.stderr.on("data", (d) => {
        stderr += String(d);
      });
    }
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function eventPayload(msg, phase, extra = {}) {
  return {
    jobId: msg.jobId,
    tenantId: msg.tenantId,
    serverId: msg.serverId,
    hostId: msg.hostId,
    vmName: msg.vmName,
    action: msg.action,
    phase,
    ...extra,
  };
}

function publish(nats, subject, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  return nats.publish(subject, data);
}

// Handle one power message: validate -> started -> spawn -> done/error.
// Publishes each lifecycle phase to both the host events subject and the
// per-job steps subject. Never throws: failures are published as `error`.
async function handlePowerMessage(msg, { nats, spawnFn = spawn } = {}) {
  const publishBoth = (payload) =>
    Promise.all([
      publish(nats, eventsSubject(msg.hostId), payload),
      publish(nats, jobStepsSubject(msg.jobId), payload),
    ]);

  let vmName;
  let action;
  try {
    ({ vmName, action } = validatePower({ vmName: msg.vmName, action: msg.action }));
  } catch (err) {
    await publishBoth(eventPayload(msg, "error", { error: err.message }));
    return { ok: false, error: err.message };
  }

  await publishBoth(eventPayload({ ...msg, vmName, action }, "started"));
  try {
    await publishBoth(eventPayload({ ...msg, vmName, action }, "progress", { detail: buildPowerScript(vmName, action) }));
    const { code, stderr } = await spawnPower({ vmName, action }, spawnFn);
    if (code !== 0) {
      await publishBoth(eventPayload({ ...msg, vmName, action }, "error", { error: stderr || `exit code ${code}` }));
      return { ok: false, error: stderr || `exit code ${code}` };
    }
    await publishBoth(eventPayload({ ...msg, vmName, action }, "done"));
    return { ok: true };
  } catch (err) {
    await publishBoth(eventPayload({ ...msg, vmName, action }, "error", { error: err.message }));
    return { ok: false, error: err.message };
  }
}

// Subscribe to this host's power subject. `nats` is duck-typed
// ({ subscribe(subject, cb), publish(subject, bytes) }) so the agent works
// with any NATS client without taking a dependency on one.
function createAgent({ hostId, nats, spawnFn = spawn }) {
  if (!hostId) throw new Error("hostId is required");
  if (!nats || typeof nats.subscribe !== "function" || typeof nats.publish !== "function") {
    throw new Error("nats client with subscribe/publish is required");
  }
  const subject = powerSubject(hostId);
  const subscription = nats.subscribe(subject, async (msg) => {
    const decoded = Buffer.isBuffer(msg) ? JSON.parse(msg.toString("utf8")) : msg;
    await handlePowerMessage(decoded, { nats, spawnFn });
  });
  return { subject, subscription };
}

if (require.main === module) {
  const hostId = process.env.HYPERV_HOST_ID || "localhost";
  // eslint-disable-next-line no-console
  console.log(`hyperv agent: host ${hostId}, subject ${powerSubject(hostId)} (NATS wiring is host-specific; see createAgent)`);
}

module.exports = {
  powerSubject,
  eventsSubject,
  jobStepsSubject,
  buildPowerScript,
  spawnPower,
  handlePowerMessage,
  createAgent,
};
