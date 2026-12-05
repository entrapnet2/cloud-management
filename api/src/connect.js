"use strict";

// Task 3 (portal-ui): single-use tenant-bound connect tokens for in-browser
// SSH/RDP via Guacamole.
//
// Consumes `requireAuth` callers + `audit` from api/src/auth.js and the
// server table (api/src/servers.js). Produces the service layer behind
// `POST /servers/:id/connect` (route wiring lives in api/src/app.js per the
// foundation-plan ruling: app.js owns wiring only, all logic here).
//
// Contract: POST /servers/:id/connect with `{}` issues { token, protocol };
// POST with `{ reuse: "<token>" }` redeems a previously issued token for the
// Guacamole tunnel handshake. Tokens are:
// - tenant-bound: bound to (tenantId, serverId) at issue; redeeming from
//   another tenant (or for another server) is 404, never 403, and writes a
//   `connect.access-denied` audit row so cross-tenant probes are visible
//   without revealing whether the server or token exists;
// - single-use: a successful redeem consumes the token; replaying it is 404;
// - short-lived: 60s TTL; expired tokens are dropped and redeem as 404.
//
// Protocol rule: `rdp` for windows guests, `ssh` otherwise (linux default).
// Detection tokenizes server.os/guestOs/image/vmName/plan on
// non-alphanumerics and matches a standalone win/windows token with an
// optional version (win10, windows2022); substrings like darwin never match.
//
// Credential rule: the Guacamole connection (hostname, port, VM credentials)
// is built server-side only via buildGuacamoleConnection(). It never leaves
// the process — the HTTP response carries just { token, protocol } and the
// frontend never sees VM creds. Credentials come from the injected
// getCredentials() (production wires a vault/env lookup); the default
// resolves non-secret connection endpoints with no password material.

const crypto = require("node:crypto");
const { HttpError } = require("./auth");

const CONNECT_TTL_MS = 60 * 1000;

// In-memory token table: token -> { tenantId, serverId, protocol,
// expiresAtMs }. Test/dev and single-process production stand-in; a
// multi-instance deployment would back this with shared storage, where
// take() MUST stay a single atomic step (e.g. DELETE .. RETURNING) —
// redeem correctness depends on it.
function createMemoryTokenStore() {
  const tokens = new Map();
  return {
    kind: "memory",
    async save(token, record) {
      tokens.set(String(token), { ...record });
    },
    async take(token) {
      const rec = tokens.get(String(token));
      if (rec) tokens.delete(String(token));
      return rec ? { ...rec } : null;
    },
    async peek(token) {
      const rec = tokens.get(String(token));
      return rec ? { ...rec } : null;
    },
    async remove(token) {
      tokens.delete(String(token));
    },
  };
}

function protocolFor(server) {
  // Tokenize on non-alphanumerics so "vm-win-1" yields a standalone "win"
  // token while "darwin" stays one token. A token counts as windows when it
  // is win/windows optionally followed by a version (win10, windows2022).
  // Anything else — ubuntu, darwin, twin, winter — is ssh.
  const tokens = [server && server.os, server && server.guestOs, server && server.image,
    server && server.vmName, server && server.vm_name, server && server.plan]
    .filter((v) => typeof v === "string")
    .join(" ")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return tokens.some((t) => /^win(dows)?\d*$/.test(t)) ? "rdp" : "ssh";
}

// Server-side Guacamole connection parameters. Returned to the tunnel
// layer only — never serialized to the HTTP response.
function buildGuacamoleConnection(server, protocol, getCredentials) {
  const creds =
    typeof getCredentials === "function" ? getCredentials(server, protocol) || {} : {};
  const defaults =
    protocol === "rdp"
      ? { port: 3389, username: "Administrator" }
      : { port: 22, username: "azureuser" };
  return {
    protocol,
    hostname: server.hostId || server.host_id || `server-${server.id}`,
    port: creds.port || defaults.port,
    username: creds.username || defaults.username,
    // Password material stays here, inside the process. Callers must not
    // spread this object into an HTTP response.
    password: creds.password || null,
  };
}

function newToken() {
  return crypto.randomBytes(32).toString("hex");
}

function createConnect({ auth, serverStore, tokenStore, getCredentials, now } = {}) {
  if (!auth) throw new Error("createConnect requires auth");
  if (!serverStore) throw new Error("createConnect requires serverStore");
  const tokens = tokenStore || createMemoryTokenStore();
  const clock = typeof now === "function" ? now : () => Date.now();

  async function gateServer(caller, serverId) {
    const numId = Number(serverId);
    const server =
      Number.isInteger(numId) && numId > 0 ? await serverStore.findById(numId) : null;
    if (!server || server.tenantId !== Number(caller.tenantId)) {
      await auth.audit("connect.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `server:${String(serverId)}`,
      });
      throw new HttpError(404, "server not found");
    }
    return server;
  }

  // Issue a fresh token: { token, protocol }. The Guacamole connection is
  // materialized server-side now (so unknown hosts fail fast) but only the
  // token reference is handed out.
  async function createConnectToken(caller, server) {
    const protocol = protocolFor(server);
    buildGuacamoleConnection(server, protocol, getCredentials);
    const token = newToken();
    await tokens.save(token, {
      tenantId: Number(caller.tenantId),
      serverId: Number(server.id),
      protocol,
      expiresAtMs: clock() + CONNECT_TTL_MS,
    });
    await auth.audit("connect.issue", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `server:${server.id}`,
    });
    return { token, protocol };
  }

  // Redeem a token for the tunnel handshake. The claim is atomic: take()
  // removes the token in one step, so concurrent redeems admit exactly one
  // winner and every loser sees no token (404). A peek->check->remove
  // sequence would let two overlapping redeems both observe the token and
  // both succeed, breaking single-use. Any mismatch (unknown, expired,
  // foreign tenant, wrong server) is 404. A binding mismatch restores the
  // token instead of burning it, so a cross-tenant probe cannot DoS the
  // owner's single use.
  async function redeemConnectToken(caller, serverId, token) {
    const rec = await tokens.take(String(token));
    if (!rec || rec.expiresAtMs <= clock()) {
      await auth.audit("connect.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `server:${String(serverId)}`,
      });
      throw new HttpError(404, "server not found");
    }
    if (rec.tenantId !== Number(caller.tenantId) || rec.serverId !== Number(serverId)) {
      await tokens.save(String(token), rec);
      await auth.audit("connect.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `server:${String(serverId)}`,
      });
      throw new HttpError(404, "server not found");
    }
    await auth.audit("connect.redeem", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `server:${rec.serverId}`,
    });
    return { token: String(token), protocol: rec.protocol };
  }

  async function requestConnect(caller, serverId, body = {}) {
    const server = await gateServer(caller, serverId);
    if (body && typeof body.reuse === "string" && body.reuse.length > 0) {
      return await redeemConnectToken(caller, server.id, body.reuse);
    }
    return await createConnectToken(caller, server);
  }

  return {
    requestConnect,
    createConnectToken,
    redeemConnectToken,
    protocolFor,
    buildGuacamoleConnection: (server, protocol) =>
      buildGuacamoleConnection(server, protocol, getCredentials),
  };
}

module.exports = {
  CONNECT_TTL_MS,
  createMemoryTokenStore,
  protocolFor,
  buildGuacamoleConnection,
  createConnect,
};
