"use strict";

// Hyper-V Windows host agent (WebSocket transport only).
//
// Consumes power messages delivered over the host's Web PubSub group
// (`hyperv.{hostId}`) with payload { jobId, tenantId, serverId, hostId,
// vmName, action, idempotencyKey } and reports lifecycle events upstream
// with phases started/progress/done/error (same payload shape).
//
// Safety: every message goes through validatePower first, and buildPowerScript
// / spawnPower re-validate their inputs so no path reaches powershell.exe
// without allowlist approval. PowerShell is
// launched with spawn() and an argv array only — never a shell string — so
// there is no cmd.exe round-trip for an attacker to inject into. The VM name
// is embedded single-quoted in the -Command script, which is safe exactly
// because the allowlist excludes quotes and statement separators.

const { spawn } = require("node:child_process");
const { validatePower } = require("./allowlist");

const POWERSHELL = "powershell.exe";

function eventsSubject(hostId) {
  return `hyperv.${hostId}.events`;
}

function jobStepsSubject(jobId) {
  return `jobs.${jobId}.steps`;
}

// Closed action -> Hyper-V cmdlet mapping. No free-form commands.
// Re-validates inputs so no caller can reach the shell without allowlist
// approval, even when calling this function (or spawnPower) directly.
// `opts` passes through to validatePower (the local ops page allows
// spaces); the service path never passes it.
function buildPowerScript(vmName, action, opts) {
  const valid = validatePower({ vmName, action }, opts);
  const name = `'${valid.vmName}'`;
  switch (valid.action) {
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

// Array-args spawn only. Re-validates before building the script so a direct
// caller cannot bypass handlePowerMessage's check. Returns { code, stderr }.
function spawnPower({ vmName, action } = {}, spawnFn = spawn) {
  const valid = validatePower({ vmName, action });
  const script = buildPowerScript(valid.vmName, valid.action);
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

function isPresentId(v) {
  return (typeof v === "string" && v.length > 0) || (typeof v === "number" && Number.isFinite(v));
}

// Handle one power message: envelope check -> validate -> started -> spawn
// -> done/error. Each lifecycle phase is sent upstream for both the host
// events subject and the per-job steps subject. `send(subject, payload)`
// is a plain async function (the WebSocket agent passes a frame sender).
// tenantId/serverId are passed through untouched; hostId/jobId are
// required — without them there is no trustworthy destination to send to,
// so the message is dropped with ok:false and no spawn. Never throws.
async function handlePowerMessage(msg, { send, spawnFn = spawn } = {}) {
  if (
    !msg ||
    typeof msg !== "object" ||
    typeof msg.hostId !== "string" ||
    msg.hostId.length === 0 ||
    !isPresentId(msg.jobId)
  ) {
    return { ok: false, error: "invalid envelope: non-empty hostId and jobId are required" };
  }

  const publishBoth = (payload) =>
    Promise.all([
      send(eventsSubject(msg.hostId), payload),
      send(jobStepsSubject(msg.jobId), payload),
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
    await publishBoth(eventPayload({ ...msg, vmName, action }, "progress"));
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

if (require.main === module) {
  void main();
}

// Service entry: called directly above for `node src/agent.js`, and
// unconditionally by src/agent-entry.js, which is the esbuild/SEA bundle
// entry. The bundle cannot use `require.main === module` itself: once the
// module graph contains a cycle back to this file (ops.js requires it),
// esbuild wraps the entry in a closure and renames its `module`, so the
// identity is always false and the exe would silently do nothing.
function main() {
  const AGENT_VERSION = require("./version");
  if (process.argv.includes("--version")) {
    process.stdout.write(`hyperv-agent ${AGENT_VERSION}\n`);
    process.exit(0);
  }
  const { ensureConfig, tickOnce, defaultEnvPath } = require("./setup-ui");
  const { installFileLogging } = require("./logger");
  const { checkForUpdate, shouldRecheck, reportUpdate } = require("./update-check");
  const path = require("node:path");
  const envPath = defaultEnvPath();
  const forceSetup = process.argv.includes("--setup");
    const cliFlag = (name) => {
      const argv = process.argv.slice(2);
      for (let i = 0; i < argv.length; i++) {
        if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
        if (argv[i].startsWith(name + "=")) return argv[i].slice(name.length + 1);
      }
      return undefined;
    };
  // Singleton: exactly one agent per state dir. A second copy (console
  // plus service, two consoles) would fight over loopback ports, power
  // jobs, and self-updates, so refuse with the holder pid instead of
  // starting half-broken. No upgrade exception needed: the detached
  // updater relaunches only after the old pid exits, so the handoff
  // always sees a stale lock it can take over.
  {
    const { acquireSingletonLock } = require("./singleton");
    const got = acquireSingletonLock(path.dirname(envPath));
    if (!got.held) {
      // eslint-disable-next-line no-console
      console.error(
        `hyperv agent: another agent (pid ${got.holderPid}) is already running from this state dir — stop it first (taskkill /PID ${got.holderPid} /F if it is stale).`
      );
      process.exitCode = 1;
      return;
    }
  }
  // History: tee everything to logs/agent-YYYY-MM-DD.log next to the exe,
  // one file per day, last 7 days kept. Installed before anything logs so
  // the whole run is captured. Never fatal: if the log dir is unusable
  // the agent still runs on console output alone.
  try {
    installFileLogging({ dir: path.join(path.dirname(envPath), "logs") });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`hyperv agent: file logging disabled (${err && err.message})`);
  }
  return (async () => {
    // First run with no config + an interactive console opens the
    // loopback-only setup page instead of crashing; host and secret are
    // optional for now, and without them the agent idles offline until
    // configured. Services and CI (no TTY) still fail fast here when
    // config is missing.
    // eslint-disable-next-line no-console
    console.log(`hyperv agent ${AGENT_VERSION}`);
    // Post-upgrade banner: the detached updater records upgrade-result.json
    // beside the state dir (Task 1's marker); surface the last outcome once
    // at boot. The /ops Updates section renders the same marker on every
    // page load. Best-effort only — never fatal to the service loop.
    // If this boot *is* the upgrade target, claim the pending marker: the
    // relaunching agent waits for exactly this before it exits, so a
    // successful boot is proof the new binary works.
    try {
      const { loadUpgradeResult, claimPendingUpgrade } = require("./update");
      if (claimPendingUpgrade(path.dirname(envPath), AGENT_VERSION)) {
        // eslint-disable-next-line no-console
        console.log(`hyperv agent: this boot claimed a pending upgrade to ${AGENT_VERSION}`);
      }
      const marker = loadUpgradeResult(path.dirname(envPath));
      if (marker && marker.from != null && marker.to != null) {
        // eslint-disable-next-line no-console
        console.log(`hyperv agent: last upgrade ${marker.from} -> ${marker.to} (restart: ${marker.restart})`);
      }
    } catch {
      // a missing or unreadable marker means no upgrade to report; boot on
    }
    // Version check runs first and always — even with no portal config —
    // since it only needs github.com, not this portal.
    let announcedUpdate = null;
    let lastCheckMs = 0;
    let lastCheck = { current: AGENT_VERSION, latest: null, offline: true, update: false };
    const runCheck = async (always) => {
      lastCheckMs = Date.now();
      const r = await checkForUpdate({ currentVersion: AGENT_VERSION }).catch(() => ({
        current: AGENT_VERSION,
        latest: null,
        offline: true,
        update: false,
      }));
      lastCheck = r;
      const out = reportUpdate(r, announcedUpdate, always);
      announcedUpdate = out.announced;
      for (const line of out.lines) {
        // eslint-disable-next-line no-console
        console.log(line);
      }
      return r;
    };
    await runCheck(true);
    const setup = await ensureConfig({ env: process.env, envPath, isTTY: Boolean(process.stdin.isTTY), forceSetup });
    const setupUrl = setup && typeof setup.setupUrl === "string" ? setup.setupUrl : null;
    // Offline provisioning UI + local ops page: loopback-only pages for
    // create-VM runs (switch / empty VM / AD+RDS pair) with live logs and
    // resume, plus the VM status / power / activity page, served for the
    // life of the process next to the setup page. Never fatal: if
    // it cannot start, the service loop below still runs.
    try {
      const { createProvisionApi, parsePortNumber, startProvisionServer, normalizeMemoryPresets } = require("./provision-ui");
      const { chainHandles, createOpsApi } = require("./ops");
      const { buildProvisionPlan, runProvision, defaultRunPs } = require("./provision");
      const { withCommandLog } = require("./run-ps");
      const localState = require("./local-state");
      const stateDir = path.dirname(envPath);
      // Every PowerShell command the agent spawns is traced to the log so
      // an operator can follow exactly what ran; secrets travel in the
      // child env, which the wrapper never renders.
      // eslint-disable-next-line no-console
      const loggedRunPs = withCommandLog(defaultRunPs, (line) => console.log(`hyperv agent: ${line}`));
      // Azure-or-on-prem detection at boot: the IMDS probe answers only
      // from inside Azure, degrades to on-prem otherwise, and never
      // throws — boot must not depend on it. The result is logged and
      // handed to the ops API for later NSG scoping.
      const { detectAzureEnvironment } = require("./azure-env");
      let azure = { isAzure: false };
      try {
        azure = await detectAzureEnvironment({});
        // eslint-disable-next-line no-console
        console.log(
          azure.isAzure
            ? `hyperv agent: host is an Azure VM (${azure.resourceGroup}/${azure.vmName}, ${azure.location})`
            : "hyperv agent: host is not an Azure VM (on-prem Hyper-V)"
        );
      } catch {
        azure = { isAzure: false };
      }
      // Shared update lock (Task 2 contract): the update endpoint sets
      // updateRunning while it downloads/verifies/spawns; power and
      // provision POSTs refuse 409 while it is set.
      const blockState = { updateRunning: false };
      // Cached-check view over the recheck state above: checkedAt is the
      // local wall clock of the last check (checkForUpdate carries no
      // timestamp of its own).
      const getUpdateInfo = () => ({
        current: AGENT_VERSION,
        latest: lastCheck.latest,
        offline: lastCheck.offline,
        update: lastCheck.update,
        checkedAt: lastCheckMs,
      });
      const refreshUpdateInfo = async () => {
        await runCheck(false);
        return getUpdateInfo();
      };
      const provisionApi = createProvisionApi({
        buildPlan: buildProvisionPlan,
        runProvision,
        saveState: localState.saveState,
        loadState: localState.loadState,
        appendAudit: localState.appendAudit,
        stateDir,
        runPs: loggedRunPs,
        // eslint-disable-next-line no-console
        log: (msg) => console.log(msg),
        isBlocked: () => blockState.updateRunning,
        // Library drive for finished VMs (default F) and memory presets
        // (default 4,8,16,32,64,128 GB) come from .env; the form datalist
        // and Task 5's move-storage step consume them.
        libraryDrive: (process.env.VM_DISK_DRIVE || "F").trim() || "F",
        memoryPresets: normalizeMemoryPresets(process.env.VM_MEMORY_PRESETS),
      });
      // An update must not start while a provision run or a power job is
      // non-terminal; only called at request time, after both APIs exist.
      const runningJobs = () => {
        for (const run of provisionApi.runs.values()) {
          if (run.status === "running") return true;
        }
        for (const job of opsApi.jobs.values()) {
          if (job.action !== "upgrade" && job.status === "running") return true;
        }
        return false;
      };
      const opsApi = createOpsApi({
        runPs: loggedRunPs,
        stateDir,
        // eslint-disable-next-line no-console
        log: (msg) => console.log(msg),
        getUpdateInfo,
        refreshUpdateInfo,
        isBlocked: () => blockState.updateRunning,
        runningJobs,
        execPath: process.execPath,
        taskName: process.env.AGENT_TASK_NAME,
        blockState,
        setupUrl,
        azure,
      });
      // Machine-readable contract for everything chained below, served as
      // GET /openapi.json (offline-friendly: no external UI needed).
      const { openApi } = require("./openapi");
      const { handleSwagger } = require("./swagger-ui");
      // Loopback page port: fixed 8889 by default so bookmarks survive
      // restarts; override with --ops-port or the OPS_PORT env var.
      const opsPort = parsePortNumber(cliFlag("--ops-port") ?? process.env.OPS_PORT, 8889);
      const provision = await startProvisionServer({
        api: chainHandles(provisionApi, opsApi, openApi, { handle: handleSwagger }),
        port: opsPort,
        notePath: path.join(stateDir, "provision.url"),
        extraNotes: ["/ops"],
        // eslint-disable-next-line no-console
        log: (msg) => console.log(`hyperv agent: ${msg}`),
      });
      // eslint-disable-next-line no-console
      console.log(`hyperv agent: offline provisioning at ${provision.url} (loopback only)`);
      // eslint-disable-next-line no-console
      console.log(`hyperv agent: local ops at ${provision.url.replace("/provision", "/ops")} (loopback only)`);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`hyperv agent: provisioning UI unavailable (${err && err.message}) — service loop continues.`);
    }
    const holder = {};
    const tick = async () => {
      if (shouldRecheck(lastCheckMs, Date.now())) await runCheck();
      return tickOnce({
        env: process.env,
        envPath,
        holder,
        createAgent: ({ hostId, hostSecret, negotiateUrl }) =>
          createWebPubSubAgent({ hostId, hostSecret, negotiateUrl }),
        log: (msg) => console.log(msg),
      }).catch((err) => {
        // eslint-disable-next-line no-console
        console.error(`hyperv agent: tick failed: ${err && err.message}`);
      });
    };
    await tick();
    setInterval(tick, 60 * 1000);
  })().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`hyperv agent: ${err && err.message}`);
    process.exitCode = 1;
  });
}

// ---------------------------------------------------------------------------
// Agent WebSocket client: the only host transport.
//
// The agent:
//   - negotiates a short-lived group-scoped URL from POST /negotiate with
//     its per-host hostSecret (manual-install step, see
//     docs/webpubsub-host-install.md),
//   - connects to that URL (the token already carries the group
//     membership, so "resuming its group" is reconnecting with a fresh
//     token for the same group),
//   - handles power messages through handlePowerMessage / validatePower /
//     spawnPower — PowerShell execution is unchanged; only the delivery
//     and step-event legs are WebSocket frames,
//   - renews proactively: token TTL is 6h, pollOnce() renegotiates once
//     past the 5h mark even on a healthy socket, and immediately on an
//     unauthorized close (4401/4403/1008) or dead socket. The returned
//     group is validated against our own hyperv.{hostId}: a token scoped
//     to any other group is dropped and renegotiated.
//
// TTL/renew constants MUST match api/src/negotiate.js (defined below, not
// imported, because the agent ships standalone to Windows hosts and cannot
// require API sources at runtime).
//
// Upstream step events: each lifecycle phase is sent as a JSON frame
// over the socket: { type: "step", subject, payload } with the
// identical payload shape. The service-side Event Handler routes these
// frames to the API webhook; the frame envelope { type, subject,
// payload } is the contract this client sends.
//
// Hermetic tests inject `fetchImpl` (negotiate server) and `connectImpl`
// (WebSocket server) plus a fake clock; no network, no Azure.

const TOKEN_TTL_SEC = 6 * 60 * 60;
const RENEW_AFTER_SEC = 5 * 60 * 60;
const RENEW_MARGIN_SEC = TOKEN_TTL_SEC - RENEW_AFTER_SEC;

// Close codes that mean "this token will never work again": Azure Web
// PubSub rejects expired/revoked client tokens with 4401 (unauthorized)
// or 4403 (forbidden); 1008 is the generic policy-violation close.
const UNAUTHORIZED_CLOSE_CODES = new Set([4401, 4403, 1008]);

function agentGroupFor(hostId) {
  return `hyperv.${hostId}`;
}

// Default socket factory over the Node 22 global WebSocket. `handlers` is
// { onOpen, onMessage(string), onClose(code) }. Test fakes implement the
// same surface ({ send(string), close(), readyState }).
function defaultConnect(url, handlers) {
  const ws = new WebSocket(url);
  ws.onopen = () => handlers.onOpen();
  ws.onmessage = (event) => handlers.onMessage(String(event.data));
  ws.onclose = (event) => handlers.onClose(event && event.code);
  return ws;
}

function createWebPubSubAgent({
  hostId,
  hostSecret,
  negotiateUrl,
  fetchImpl,
  connectImpl,
  spawnFn = spawn,
  clock,
} = {}) {
  if (!hostId) throw new Error("hostId is required");
  if (!hostSecret) throw new Error("hostSecret is required");
  if (!negotiateUrl) throw new Error("negotiateUrl is required");
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") throw new Error("fetch is required (inject fetchImpl)");
  const connectFn = connectImpl || defaultConnect;
  const now = typeof clock === "function" ? clock : () => Date.now();

  const group = agentGroupFor(hostId);
  let socket = null;

  async function handleIncoming(raw) {
    let decoded;
    try {
      decoded = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`hyperv agent: dropping undecodable message for ${group}: ${err.message}`);
      return { ok: false, error: err.message };
    }
    // Accept the raw power payload or the { payload } service wrapper.
    const msg =
      decoded && typeof decoded === "object" && decoded.payload !== undefined ? decoded.payload : decoded;
    const upstream = async (subject, payload) => {
      const frame = JSON.stringify({ type: "step", subject, payload });
      agent.sent.push({ subject, payload });
      if (socket) await socket.send(frame);
    };
    return handlePowerMessage(msg, { send: upstream, spawnFn });
  }

  function dropSocket() {
    if (socket) {
      try {
        socket.close();
      } catch {
        // best-effort; a half-open socket must never block renegotiation
      }
      socket = null;
    }
    agent.connected = false;
  }

  const agent = {
    group,
    negotiateCalls: 0,
    // Every upstream step frame { subject, payload } in send order,
    // including across reconnects (sockets are per-connection).
    sent: [],
    connected: false,
    url: null,
    expiresAtMs: 0,
    renewAtMs: 0,
    unauthorized: false,

    // One maintenance step: reuse the healthy socket while the token is
    // fresh, otherwise renegotiate + reconnect for the same group.
    // A 403 from /negotiate (bad hostSecret) rejects instead of
    // connecting; other failures throw so the host loop can back off.
    // The returned group is validated against our own hyperv.{hostId}: a
    // token scoped to any other group is dropped (no connect, no call
    // counted) and the next poll renegotiates.
    async pollOnce() {
      const t = now();
      if (socket && agent.connected && !agent.unauthorized && t < agent.renewAtMs) {
        return { ok: true, reused: true };
      }
      dropSocket();
      let res;
      try {
        res = await fetchFn(negotiateUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hostId, hostSecret }),
        });
      } catch (err) {
        throw new Error(`negotiate failed: ${err.message}`);
      }
      if (res.status === 403) {
        agent.unauthorized = true;
        throw new Error("negotiate rejected: 403");
      }
      if (!res.ok) {
        throw new Error(`negotiate failed: ${res.status}`);
      }
      const data = await res.json();
      if (!data || typeof data.url !== "string" || !data.url) {
        throw new Error("negotiate returned no url");
      }
      if (data.group !== group) {
        throw new Error(`negotiate group mismatch: expected ${group}`);
      }
      agent.negotiateCalls += 1;
      agent.url = data.url;
      const ttlMs = (Number(data.expiresInSec) || TOKEN_TTL_SEC) * 1000;
      agent.expiresAtMs = t + ttlMs;
      agent.renewAtMs = agent.expiresAtMs - RENEW_MARGIN_SEC * 1000;
      agent.unauthorized = false;
      socket = connectFn(agent.url, {
        onOpen: () => {
          agent.connected = true;
        },
        onMessage: (frame) => {
          void handleIncoming(frame);
        },
        onClose: (code) => {
          agent.connected = false;
          if (UNAUTHORIZED_CLOSE_CODES.has(code)) agent.unauthorized = true;
        },
      });
      // Optimistic: fakes call onOpen synchronously; real sockets confirm
      // async and onClose corrects this if the dial fails. Sends only ever
      // happen in response to inbound messages, so nothing can be lost.
      if (socket && socket.readyState === 1) agent.connected = true;
      return { ok: true, reused: false };
    },

    async close() {
      dropSocket();
    },
  };

  return agent;
}

module.exports = {
  eventsSubject,
  jobStepsSubject,
  buildPowerScript,
  spawnPower,
  handlePowerMessage,
  createWebPubSubAgent,
  agentGroupFor,
  main,
  TOKEN_TTL_SEC,
  RENEW_AFTER_SEC,
  RENEW_MARGIN_SEC,
};
