"use strict";

// Task 3 (WebPubSub migration): host token negotiate.
//
// The API holds the Web PubSub access key (vault/env, never given to hosts)
// and mints short-lived, group-scoped client connection URLs. A host proves
// identity with its per-host `hostSecret` (see provisioning below) and gets
// a URL that only lets it join its own group `hyperv.{hostId}`:
//
//   POST /negotiate { hostId, hostSecret } -> 200 { url, group, expiresInSec }
//     unknown host and wrong secret are INDISTINGUISHABLE: both 403
//     { error: "invalid credentials" } (no host-enumeration oracle; not
//     even timing — the compare always runs). Missing fields -> 400.
//     Repeated failures per presented hostId are throttled (429) on the
//     auth.js OTP budget (5/hour); throttle state exists for every id, so
//     429 reveals nothing. Successes never consume budget, so healthy
//     agents (renewing every 5h) cannot lock themselves out.
//
// `createNegotiator({ hosts, getClientToken, tokenTtlSec, audit, nowMs, attemptMax, attemptWindowMs })`:
//   - `hosts`: plain object { hostId: hostSecret }. Copied into a
//     NULL-PROTOTYPE table with hasOwn-guarded lookups, so prototype keys
//     ("__proto__", "constructor", "toString", ...) can neither match nor
//     pollute. Production passes `hostsFromEnv()` (HOST_SECRETS); tests
//     inject a literal map.
//   - `audit(action, {...})`: `negotiate.ok` on mint, `negotiate.denied`
//     on every rejection (both unknown and wrong — same row shape).
//     Defaults to a no-op; app.js wires the auth audit store.
//   - `getClientToken({ userId, groups, minutesToExpire }) -> { url }` is
//     the injected SDK surface (real client: WebPubSubServiceClient from
//     `@azure/web-pubsub` — see `defaultClientTokenMint`). Hermetic tests
//     inject a fake; no Azure dependency is required to run them.
//   - Token TTL is 6h (`TOKEN_TTL_SEC`); agents renew at 5h
//     (`RENEW_AFTER_SEC`) — the 1h `RENEW_MARGIN_SEC` overlap keeps the old
//     connection alive across the cutover.
//
// Secret format convention: mint with `crypto.randomBytes(32).hex` (64
// lowercase hex chars) and paste verbatim on both sides. Comparison is an
// exact timing-safe string match — any non-empty string technically works
// (tests use "s1"), but hex from the mint command is the only supported
// production format: it is URL/body-safe and trivially re-mintable. The
// CSV form of HOST_SECRETS splits pairs on the FIRST ":" — a secret
// containing ":" must use the JSON form.
//
// Host-secret provisioning (pre-flight ruling: this task's scope; Task 4
// setup does NOT manage per-host secrets):
//   1. Operator mints one secret per host, e.g.
//      `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
//   2. Operator stores it server-side: `HOST_SECRETS` env (JSON object or
//      `hostId:secret,...` CSV) consumed by `hostsFromEnv()`.
//   3. Operator installs it on the Windows host alongside the agent —
//      preferred: Windows Credential Manager; fallback: an `agent.env` file
//      readable only by the service account — as `HOST_SECRET`, with
//      `NEGOTIATE_URL=https://<api>/negotiate` and `TRANSPORT=webpubsub`.
//      Full step-by-step: docs/webpubsub-host-install.md.
// A compromised secret is rotated by changing it in both places; the worst
// case is that one host cannot negotiate until its secret is updated
// (per-host, recoverable — no other host is affected).

const { HttpError, OTP_REQUEST_MAX, OTP_REQUEST_WINDOW_MS } = require("./auth");
const { groupFor, secretsEqual } = require("./webpubsub");

const TOKEN_TTL_SEC = 6 * 60 * 60;
const RENEW_AFTER_SEC = 5 * 60 * 60;
const RENEW_MARGIN_SEC = TOKEN_TTL_SEC - RENEW_AFTER_SEC;

const HOST_SECRETS_ENV = "HOST_SECRETS";

// Sentinel compared (and discarded) for unknown hosts so the timing-safe
// compare always runs. It is hardcoded and reachable via JSON (\u0000),
// so it must NEVER authenticate: unknown-host rejection is gated on
// table membership AFTER the compare, never on the compare result.
const DUMMY_SECRET = "\x00no-such-host\x00";

// Parse HOST_SECRETS from env. Accepts a JSON object
// ('{"host-1":"s1"}') or CSV pairs ('host-1:s1,host-2:s2'). Anything
// unparseable (or unset) yields an empty table — fail closed, every host
// then 403s instead of matching a default secret. The table has a null
// prototype so a hostile "__proto__" key becomes a harmless own property
// instead of mutating the object.
function hostsFromEnv(env = process.env) {
  const raw = env ? env[HOST_SECRETS_ENV] : "";
  const out = Object.create(null);
  if (typeof raw !== "string" || raw.trim() === "") return out;
  const text = raw.trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
      for (const [k, v] of Object.entries(parsed)) {
        if (k && typeof v === "string" && v.length > 0) out[k] = v;
      }
      return out;
    } catch {
      return Object.create(null);
    }
  }
  for (const pair of text.split(",")) {
    const idx = pair.indexOf(":");
    if (idx <= 0) continue;
    const id = pair.slice(0, idx).trim();
    const secret = pair.slice(idx + 1).trim();
    if (id && secret) out[id] = secret;
  }
  return out;
}

// Production minter over the Azure SDK. Reads connection config at call
// time (not construction) so late-set env still applies. The SDK is
// lazily required: without `@azure/web-pubsub` installed (e.g. hermetic
// tests) or without env configured, minting throws and the route answers
// 503 so agents retry — never a minted URL without Azure behind it.
//
// Roles follow least privilege: the host may only join/leave its own
// group and send to that group (upstream step events ride the client ->
// hub message path, applied API-side by the Event Handler webhook).
function defaultClientTokenMint(env = process.env) {
  return async ({ userId, groups, minutesToExpire } = {}) => {
    const connectionString = env ? env.WEBPUBSUB_CONNECTION_STRING : "";
    const hub = env ? env.WEBPUBSUB_HUB : "";
    if (!connectionString || !hub) {
      throw new Error("webpubsub unavailable: WEBPUBSUB_CONNECTION_STRING/WEBPUBSUB_HUB not configured");
    }
    let SDK;
    try {
      // eslint-disable-next-line global-require, import/no-unresolved
      SDK = require("@azure/web-pubsub");
    } catch {
      throw new Error("webpubsub unavailable: @azure/web-pubsub not installed");
    }
    const group = Array.isArray(groups) ? groups[0] : groups;
    const client = new SDK.WebPubSubServiceClient(connectionString, hub);
    const token = await client.getClientAccessToken({
      userId: String(userId),
      roles: [`webpubsub.joinLeaveGroup.${group}`, `webpubsub.sendToGroup.${group}`],
      groups: Array.isArray(groups) ? groups : [groups],
      minutesToExpire,
    });
    const url = typeof token === "string" ? token : token && token.url;
    if (!url) throw new Error("webpubsub mint returned no url");
    return { url };
  };
}

function createNegotiator({
  hosts,
  getClientToken,
  tokenTtlSec = TOKEN_TTL_SEC,
  audit,
  nowMs,
  attemptMax = OTP_REQUEST_MAX,
  attemptWindowMs = OTP_REQUEST_WINDOW_MS,
} = {}) {
  // Null-prototype copy: prototype keys can neither match nor pollute, and
  // every lookup below is hasOwn-guarded regardless.
  const table = Object.create(null);
  if (hosts && typeof hosts === "object") {
    for (const [k, v] of Object.entries(hosts)) {
      if (typeof k === "string" && k && typeof v === "string" && v.length > 0) {
        table[k] = v;
      }
    }
  }
  const mint = getClientToken || defaultClientTokenMint();
  const doAudit = typeof audit === "function" ? audit : async () => {};
  const now = typeof nowMs === "function" ? nowMs : () => Date.now();
  // Per-presented-hostId failure buckets (auth.js throttleExceeded pattern).
  // Bounded: hostile scans present unbounded distinct ids.
  const failures = new Map();

  function throttled(id) {
    const t = now();
    let bucket = failures.get(id);
    if (!bucket || t - bucket.windowStart >= attemptWindowMs) {
      bucket = { count: 0, windowStart: t };
      failures.set(id, bucket);
    }
    bucket.count += 1;
    if (failures.size > 1000) {
      failures.delete(failures.keys().next().value);
    }
    return bucket.count > attemptMax;
  }

  async function mintHostToken(hostId) {
    const group = groupFor(hostId);
    const res = await mint({
      userId: String(hostId),
      groups: [group],
      minutesToExpire: Math.ceil(Number(tokenTtlSec) / 60),
    });
    const url = typeof res === "string" ? res : res && res.url;
    if (!url) throw new Error("client token mint returned no url");
    return { url, group, expiresInSec: Number(tokenTtlSec) };
  }

  async function negotiate(hostId, hostSecret) {
    const id = String(hostId === undefined || hostId === null ? "" : hostId);
    const presented = String(hostSecret === undefined || hostSecret === null ? "" : hostSecret);
    if (!id || !presented) {
      throw new HttpError(400, "hostId and hostSecret are required");
    }
    // One code path for known and unknown hosts: the compare always runs
    // (dummy expected for unknown), and both rejections share one status
    // and body — no existence or timing oracle.
    const known = Object.hasOwn(table, id);
    const matches = secretsEqual(presented, known ? table[id] : DUMMY_SECRET);
    if (!known || !matches) {
      const limited = throttled(id);
      await doAudit("negotiate.denied", { actorId: null, target: `host:${id}` });
      if (limited) {
        throw new HttpError(429, "too many requests");
      }
      throw new HttpError(403, "invalid credentials");
    }
    failures.delete(id);
    const result = await mintHostToken(id);
    await doAudit("negotiate.ok", { actorId: null, target: `host:${id}` });
    return result;
  }

  return { negotiate, mintHostToken, tokenTtlSec: Number(tokenTtlSec) };
}

module.exports = {
  TOKEN_TTL_SEC,
  RENEW_AFTER_SEC,
  RENEW_MARGIN_SEC,
  HOST_SECRETS_ENV,
  hostsFromEnv,
  defaultClientTokenMint,
  createNegotiator,
};
