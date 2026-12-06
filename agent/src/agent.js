"use strict";

// Task 2: Hyper-V Windows agent subscriber.
//
// Consumes the Task 1 power contract (`hyperv.{hostId}.power` with payload
// { jobId, tenantId, serverId, hostId, vmName, action, idempotencyKey }) and
// publishes lifecycle events to `hyperv.{hostId}.events` and per-job steps
// to `jobs.{jobId}.steps`, with phases started/progress/done/error.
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
// Re-validates inputs so no caller can reach the shell without allowlist
// approval, even when calling this function (or spawnPower) directly.
function buildPowerScript(vmName, action) {
  const valid = validatePower({ vmName, action });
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

function publish(nats, subject, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  return nats.publish(subject, data);
}

function isPresentId(v) {
  return (typeof v === "string" && v.length > 0) || (typeof v === "number" && Number.isFinite(v));
}

// Handle one power message: envelope check -> validate -> started -> spawn
// -> done/error. Publishes each lifecycle phase to both the host events
// subject and the per-job steps subject. tenantId/serverId are passed
// through untouched; hostId/jobId are required — without them there is no
// trustworthy subject to publish to, so the message is dropped with
// ok:false and no spawn. Never throws.
async function handlePowerMessage(msg, { nats, spawnFn = spawn } = {}) {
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
    let decoded;
    try {
      decoded = Buffer.isBuffer(msg) ? JSON.parse(msg.toString("utf8")) : msg;
    } catch (err) {
      // Undecodable envelope: no trustworthy jobId/hostId exists to address
      // an error event to, so drop and log instead of publishing.
      // eslint-disable-next-line no-console
      console.error(`hyperv agent: dropping undecodable message on ${subject}: ${err.message}`);
      return;
    }
    await handlePowerMessage(decoded, { nats, spawnFn });
  });
  return { subject, subscription };
}

if (require.main === module) {
  const hostId = process.env.HYPERV_HOST_ID || "localhost";
  let selected;
  try {
    selected = transportName();
  } catch (err) {
    // Fail fast (non-zero exit) on a misspelled TRANSPORT: a silent NATS
    // fallback would dispatch into the wrong transport with no signal.
    // eslint-disable-next-line no-console
    console.error(`hyperv agent: ${err.message}; refusing to start`);
    process.exit(1);
  }
  if (selected === "webpubsub") {
    // Standalone host boot: negotiate with the per-host secret, then
    // re-poll every minute (proactive 5h renew + unauthorized resume live
    // in pollOnce). Missing HOST_SECRET/NEGOTIATE_URL fails fast here, at
    // install time, not mid-session.
    const wsAgent = createWebPubSubAgent({
      hostId,
      hostSecret: process.env.HOST_SECRET,
      negotiateUrl: process.env.NEGOTIATE_URL,
    });
    const tick = () =>
      wsAgent.pollOnce().catch((err) => {
        // eslint-disable-next-line no-console
        console.error(`hyperv agent: negotiate/poll failed: ${err.message}`);
      });
    tick().then(() => {
      // eslint-disable-next-line no-console
      console.log(`hyperv agent: host ${hostId}, group ${wsAgent.group} (webpubsub)`);
    });
    setInterval(tick, 60 * 1000);
  } else {
    if (process.env.TRANSPORT && process.env.TRANSPORT !== "nats") {
      // Unreachable: unknown values throw in transportName() above and
      // exit non-zero before reaching this branch. Kept as a guard so a
      // future caller that bypasses transportName() still cannot silently
      // fall back to NATS.
      // eslint-disable-next-line no-console
      console.error(`hyperv agent: unknown TRANSPORT="${process.env.TRANSPORT}", refusing to start`);
      process.exit(1);
    }
    // eslint-disable-next-line no-console
    console.log(`hyperv agent: host ${hostId}, subject ${powerSubject(hostId)} (NATS wiring is host-specific; see createAgent)`);
  }
}

// ---------------------------------------------------------------------------
// Task 3 (WebPubSub migration): agent WebSocket client (TRANSPORT=webpubsub).
//
// NATS path above is retained unwired as the rollback path only; the live
// transport is selected by TRANSPORT (see transportName). The WebSocket
// path below:
//   - negotiates a short-lived group-scoped URL from POST /negotiate with
//     its per-host hostSecret (manual-install step, see
//     docs/webpubsub-host-install.md),
//   - connects to that URL (the token already carries the group
//     membership, so "resuming its group" is reconnecting with a fresh
//     token for the same group),
//   - handles power messages through the SAME handlePowerMessage /
//     validatePower / spawnPower path as NATS — PowerShell execution is
//     unchanged; only the delivery and step-event legs differ,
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
// Upstream step events: NATS publish(subject, payload) becomes a JSON
// frame sent over the socket: { type: "step", subject, payload } with the
// identical payload shape. The service-side Event Handler routes these
// frames to the API webhook (Task 4/5 territory); the provisional frame
// envelope { type, subject, payload } is the contract this client sends.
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

// Transport selection. `TRANSPORT` is `webpubsub` (cutover default) or
// `nats` (rollback path only — the NATS adapter is retained unwired for
// rollback via git history of docker-compose.yml). Unset/empty means
// `nats`. Anything else is a misconfiguration and throws so the host
// boot fails fast (non-zero exit) instead of silently running the wrong
// transport.
function transportName(env = process.env) {
  const value = env ? env.TRANSPORT : undefined;
  if (value === undefined || value === "" || value === "nats") return "nats";
  if (value === "webpubsub") return "webpubsub";
  throw new Error(`unknown TRANSPORT="${value}" (expected "webpubsub" or "nats")`);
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
      // handlePowerMessage serializes to Buffer before publishing (NATS
      // wire shape); decode back so the socket carries plain JSON.
      const body = Buffer.isBuffer(payload) ? JSON.parse(payload.toString("utf8")) : payload;
      const frame = JSON.stringify({ type: "step", subject, payload: body });
      agent.sent.push({ subject, payload: body });
      if (socket) await socket.send(frame);
    };
    return handlePowerMessage(msg, { nats: { publish: upstream }, spawnFn });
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
  powerSubject,
  eventsSubject,
  jobStepsSubject,
  buildPowerScript,
  spawnPower,
  handlePowerMessage,
  createAgent,
  createWebPubSubAgent,
  agentGroupFor,
  transportName,
  TOKEN_TTL_SEC,
  RENEW_AFTER_SEC,
  RENEW_MARGIN_SEC,
};
