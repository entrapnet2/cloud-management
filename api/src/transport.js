"use strict";

// Transport interface in front of messaging.
//
// Power dispatch and provision step events go through an injected
// transport with a single host-scoped send:
//
//   sendToHost({ hostId, message })
//
// Azure Web PubSub is the only production transport (send-to-group
// `hyperv.{hostId}`); `createMemoryTransport` is the hermetic fake tests
// and dev run against. Unknown kinds throw — boot never dispatches
// nowhere.
//
// `publish(subject, payload)` stays in the interface: provision step
// events (`hyperv.{hostId}.events` + `jobs.{jobId}.steps`) use it, with
// the Web PubSub transport doing the group send for the host leg and
// API-side fan-out for the jobs leg.

function requireHostId(hostId) {
  if (hostId === undefined || hostId === null || String(hostId) === "") {
    throw new Error("sendToHost requires hostId");
  }
  return String(hostId);
}

function createMemoryTransport() {
  const sends = [];
  const published = [];
  return {
    kind: "memory",
    sends,
    published,
    async sendToHost({ hostId, message } = {}) {
      sends.push({ hostId: requireHostId(hostId), message });
    },
    async publish(subject, payload) {
      published.push({ subject, payload });
    },
    // Exact sendToHost sends only — never the publish leg, so host-1 never
    // matches host-10 and power sends never mix with provision step events.
    sentFor(hostId) {
      const h = String(hostId);
      return sends.filter((s) => s.hostId === h).map((s) => s.message);
    },
    // Exact-subject view of the publish leg (provision step events).
    publishedFor(subject) {
      return published
        .filter((p) => p.subject === subject)
        .map((p) => p.payload);
    },
  };
}

function createTransport(kind, client) {
  if (kind === "memory") return createMemoryTransport();
  if (kind === "webpubsub") {
    // Lazy require: webpubsub.js requires requireHostId from this module,
    // so a top-level require here would be circular.
    const { createWebPubSubTransport } = require("./webpubsub");
    return createWebPubSubTransport(client);
  }
  throw new Error(`unknown transport kind: ${String(kind)}`);
}

module.exports = {
  requireHostId,
  createTransport,
  createMemoryTransport,
};
