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
// `publish(subject, payload)` is the low-level fan-out escape hatch used by
// provision step events (`hyperv.{hostId}.events` + `jobs.{jobId}.steps`);
// the WebPubSub task replaces the jobs.* leg with API-side fan-out.

function powerSubject(hostId) {
  return `hyperv.${hostId}.power`;
}

function createMemoryTransport() {
  const sends = [];
  const published = [];
  return {
    kind: "memory",
    sends,
    published,
    async sendToHost({ hostId, message } = {}) {
      if (hostId === undefined || hostId === null || String(hostId) === "") {
        throw new Error("sendToHost requires hostId");
      }
      sends.push({ hostId: String(hostId), message });
    },
    async publish(subject, payload) {
      published.push({ subject, payload });
    },
    sentFor(hostId) {
      const h = String(hostId);
      const viaSend = sends.filter((s) => s.hostId === h).map((s) => s.message);
      const viaPublish = published
        .filter((p) => typeof p.subject === "string" && p.subject.includes(h))
        .map((p) => p.payload);
      return [...viaSend, ...viaPublish];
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
      await bus.publish(powerSubject(hostId), message);
    },
    async publish(subject, payload) {
      await bus.publish(subject, payload);
    },
  };
}

function createTransport(kind, client) {
  if (kind === "memory") return createMemoryTransport();
  if (kind === "nats") return createNatsTransport(client);
  throw new Error(`unknown transport kind: ${String(kind)}`);
}

module.exports = {
  powerSubject,
  createTransport,
  createMemoryTransport,
  createNatsTransport,
};
