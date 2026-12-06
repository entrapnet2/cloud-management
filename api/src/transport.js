"use strict";

// Task 1 (WebPubSub migration): transport interface in front of messaging.
//
// Power dispatch and provision step events previously called a NATS stub's
// `publish(subject, payload)` directly. They now go through an injected
// transport with a single host-scoped send:
//
//   sendToHost({ hostId, message })
//
// `createNatsTransport` wraps the current NATS behavior verbatim (subject
// `hyperv.{hostId}.power`, same payload shape), so this is a no-behavior-
// change seam. Later tasks add `createWebPubSubTransport` against the same
// interface (send-to-group `hyperv.{hostId}`); services keep accepting an
// injected `transport` and default to the NATS adapter when only `nats` is
// passed, so existing tests and wiring keep working unchanged.
//
// `publish(subject, payload)` stays in the interface (not just a NATS
// leak): provision step events (`hyperv.{hostId}.events` + `jobs.{jobId}.steps`)
// use it, and Task 2 implements it for WebPubSub (group send for the host
// leg; API-side fan-out replacing the jobs.* leg per the spec).

function powerSubject(hostId) {
  return `hyperv.${hostId}.power`;
}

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

function createNatsTransport(natsClient) {
  const bus = natsClient || {
    async publish() {
      throw new Error("nats unavailable");
    },
  };
  return {
    kind: "nats",
    async sendToHost({ hostId, message } = {}) {
      await bus.publish(powerSubject(requireHostId(hostId)), message);
    },
    async publish(subject, payload) {
      await bus.publish(subject, payload);
    },
  };
}

function createTransport(kind, client) {
  if (kind === "memory") return createMemoryTransport();
  if (kind === "nats") return createNatsTransport(client);
  if (kind === "webpubsub") {
    // Lazy require: webpubsub.js requires requireHostId from this module,
    // so a top-level require here would be circular.
    const { createWebPubSubTransport } = require("./webpubsub");
    return createWebPubSubTransport(client);
  }
  throw new Error(`unknown transport kind: ${String(kind)}`);
}

module.exports = {
  powerSubject,
  requireHostId,
  createTransport,
  createMemoryTransport,
  createNatsTransport,
};
