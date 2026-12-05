import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isJobActive,
  needsConfirm,
  newPowerRequest,
  PowerComponent,
} from "../src/app/power.component.ts";

describe("power requests", () => {
  it("generates one idempotency key per click session", () => {
    const k1 = newPowerRequest("restart");
    expect(k1.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("uses a fresh key per intent", () => {
    const a = newPowerRequest("restart");
    const b = newPowerRequest("restart");
    assert.notEqual(a.idempotencyKey, b.idempotencyKey);
  });

  it("requires confirm for shutdown/restart only", () => {
    assert.equal(needsConfirm("restart"), true);
    assert.equal(needsConfirm("shutdown"), true);
    assert.equal(needsConfirm("poweron"), false);
  });

  it("disables buttons while job is queued/running", () => {
    assert.equal(isJobActive("queued"), true);
    assert.equal(isJobActive("running"), true);
    assert.equal(isJobActive("succeeded"), false);
    assert.equal(isJobActive("failed"), false);
  });

  it("posts the stored idempotency key and polls job + logs", async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/logs")) {
        calls.push({ url });
        return Response.json({ logs: [{ step: 0, state: "done", log: "ok" }] });
      }
      if (url.includes("/jobs/")) {
        calls.push({ url });
        return Response.json({ job: { id: 7, state: "succeeded" } });
      }
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      return Response.json({ jobId: 7 });
    }) as typeof fetch;
    try {
      const comp = new PowerComponent({ authHeaders: () => ({}) }, "srv-1");
      await comp.begin("restart");
      const key = comp.pendingKey;
      await comp.confirm();
      comp.stopPolling();
      assert.equal(comp.jobId, 7);
      const post = calls.find((c) => c.url.endsWith("/power"));
      assert.deepStrictEqual(post?.body, { action: "restart", idempotencyKey: key });
      await comp.pollJob();
      assert.equal(comp.job?.state, "succeeded");
      assert.deepStrictEqual(comp.logs, [{ step: 0, state: "done", log: "ok" }]);
      assert.equal(comp.busy, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("confirm is a no-op while a job is queued/running", async () => {
    let posts = 0;
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = (async () => {
      posts += 1;
      return Response.json({ jobId: 1 });
    }) as typeof fetch;
    try {
      const comp = new PowerComponent({ authHeaders: () => ({}) }, "srv-1");
      comp.job = { id: 1, state: "queued" };
      comp.pendingAction = "restart";
      comp.pendingKey = "k-busy";
      await comp.confirm();
      assert.equal(posts, 0);
      assert.equal(comp.jobId, null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("auto re-poll stops on a terminal job without fetching", async () => {
    let fetches = 0;
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = (async () => {
      fetches += 1;
      return Response.json({ job: { id: 7, state: "succeeded" } });
    }) as typeof fetch;
    try {
      const comp = new PowerComponent({ authHeaders: () => ({}) }, "srv-1");
      comp.jobId = 7;
      comp.job = { id: 7, state: "succeeded" };
      comp.startPolling();
      await new Promise((r) => setTimeout(r, 50));
      comp.stopPolling();
      assert.equal(fetches, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("exposes no delete/reinstall actions for clients", async () => {
    const mod = (await import("../src/app/power.component.ts")) as Record<string, unknown>;
    const src = Object.keys(mod).join(" ");
    assert.ok(!src.toLowerCase().includes("delete"));
    assert.ok(!src.toLowerCase().includes("reinstall"));
  });
});

// Minimal jest-compatible shim: the brief snippet uses expect().toMatch().
function expect(actual: string) {
  return {
    toMatch(re: RegExp) {
      assert.match(actual, re);
    },
  };
}
