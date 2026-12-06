"use strict";

// Task 3 (WebPubSub migration): host token negotiate.
//
// The API holds the Web PubSub access key (vault/env, never given to hosts)
// and mints short-lived, group-scoped client connection URLs. A host proves
// identity with its per-host `hostSecret` (see provisioning below) and gets
// a URL that only lets it join its own group `hyperv.{hostId}`:
//
//   POST /negotiate { hostId, hostSecret } -> 200 { url, group, expiresInSec }
//     unknown hostId -> 404; wrong secret -> 403; missing fields -> 400.
//
// `createNegotiator({ hosts, getClientToken, tokenTtlSec })`:
//   - `hosts`: plain object { hostId: hostSecret }. Production passes
//     `hostsFromEnv()` (HOST_SECRETS); tests inject a literal map.
//   - `getClientToken({ userId, groups, minutesToExpire }) -> { url }` is
//     the injected SDK surface (real client: WebPubSubServiceClient from
//     `@azure/web-pubsub` — see `defaultClientTokenMint`). Hermetic tests
//     inject a fake; no Azure dependency is required to run them.
//   - Token TTL is 6h (`TOKEN_TTL_SEC`); agents renew at 5h
//     (`RENEW_AFTER_SEC`) — the 1h `RENEW_MARGIN_SEC` overlap keeps the old
//     connection alive across the cutover.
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

const { HttpError } = require("./auth");
const { groupFor, secretsEqual } = require("./webpubsub");

const TOKEN_TTL_SEC = 6 * 60 * 60;
const RENEW_AFTER_SEC = 5 * 60 * 60;
const RENEW_MARGIN_SEC = TOKEN_TTL_SEC - RENEW_AFTER_SEC;

const HOST_SECRETS_ENV = "HOST_SECRETS";

// Parse HOST_SECRETS from env. Accepts a JSON object
// ('{"host-1":"s1"}') or CSV pairs ('host-1:s1,host-2:s2'). Anything
// unparseable (or unset) yields an empty table — fail closed, every host
// then 404s instead of matching a default secret.
function hostsFromEnv(env = process.env) {
  const raw = env ? env[HOST_SECRETS_ENV] : "";
  if (typeof raw !== "string" || raw.trim() === "") return {};
  const text = raw.trim();
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (k && typeof v === "string" && v.length > 0) out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }
  const out = {};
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

function createNegotiator({ hosts, getClientToken, tokenTtlSec = TOKEN_TTL_SEC } = {}) {
  const table = { ...(hosts || {}) };
  const mint = getClientToken || defaultClientTokenMint();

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
    const expected = table[id];
    if (expected === undefined) {
      throw new HttpError(404, "unknown host");
    }
    if (!secretsEqual(presented, String(expected))) {
      throw new HttpError(403, "invalid hostSecret");
    }
    return mintHostToken(id);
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
