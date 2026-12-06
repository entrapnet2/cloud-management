import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeForSetup, SetupComponent } from "../src/app/setup.component.ts";
import { PowerComponent } from "../src/app/power.component.ts";

describe("setup routing and form", () => {
  it("sends unconfigured instances to setup", () => {
    assert.equal(routeForSetup(null), "/setup");
    assert.equal(routeForSetup(undefined), "/setup");
    assert.equal(
      routeForSetup({ configured: false, healthy: false, degraded: true, checks: {} }),
      "/setup",
    );
    assert.equal(
      routeForSetup({ configured: true, healthy: true, degraded: false, checks: {} }),
      "/servers",
    );
  });

  it("loads health and navigates to setup when unconfigured", async () => {
    const origFetch = globalThis.fetch;
    const navigated: string[] = [];
    (globalThis as Record<string, unknown>).fetch = (async () =>
      Response.json({ configured: false, healthy: false, degraded: true, checks: {} })) as typeof fetch;
    try {
      const comp = new SetupComponent({ authHeaders: () => ({}) }, "", (p) => navigated.push(p));
      await comp.loadHealth();
      assert.equal(comp.health?.configured, false);
      assert.deepStrictEqual(navigated, ["/setup"]);
      assert.equal(comp.setupRoute, "/setup");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("submits credentials and navigates to servers on success", async () => {
    const origFetch = globalThis.fetch;
    const navigated: string[] = [];
    let posted: unknown;
    (globalThis as Record<string, unknown>).fetch = (async (_url: string, init?: RequestInit) => {
      posted = init?.body ? JSON.parse(String(init.body)) : undefined;
      return Response.json({
        configured: true,
        healthy: true,
        degraded: false,
        hub: "hyperv-hub",
        fixed: ["hub-created"],
        checks: { subscription: "ok", hub: "ok", eventHandler: "ok", roundTrip: "ok" },
      });
    }) as typeof fetch;
    try {
      const comp = new SetupComponent({ authHeaders: () => ({}) }, "", (p) => navigated.push(p));
      comp.credentials = {
        subscriptionId: "sub-123",
        tenantId: "tenant-abc",
        clientSecret: "secret-xyz",
        apiPublicUrl: "https://portal.example.com",
      };
      const ok = await comp.submit();
      assert.equal(ok, true);
      assert.deepStrictEqual(posted, { ...comp.credentials });
      // Adopted from the server, not synthesized locally.
      assert.equal(comp.health?.hub, "hyperv-hub");
      assert.deepStrictEqual(comp.health?.fixed, ["hub-created"]);
      assert.deepStrictEqual(comp.health?.checks, {
        subscription: "ok",
        hub: "ok",
        eventHandler: "ok",
        roundTrip: "ok",
      });
      assert.match(comp.success ?? "", /hub-created/);
      assert.deepStrictEqual(navigated, ["/servers"]);
      assert.equal(comp.loading, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("surfaces plain-language setup errors without navigating", async () => {
    const origFetch = globalThis.fetch;
    const navigated: string[] = [];
    (globalThis as Record<string, unknown>).fetch = (async () =>
      Response.json({ error: "subscription sub-123 is not reachable" }, { status: 400 })) as typeof fetch;
    try {
      const comp = new SetupComponent({ authHeaders: () => ({}) }, "", (p) => navigated.push(p));
      const ok = await comp.submit();
      assert.equal(ok, false);
      assert.match(comp.error ?? "", /not reachable/);
      assert.deepStrictEqual(navigated, []);
      assert.equal(comp.loading, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("power degraded mode", () => {
  it("sets the degraded flag on 503 and clears it on success", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = (async () =>
      Response.json({ error: "service unavailable: setup incomplete or unhealthy", degraded: true }, { status: 503 })) as typeof fetch;
    try {
      const comp = new PowerComponent({ authHeaders: () => ({}) }, "srv-1");
      comp.pendingAction = "restart";
      comp.pendingKey = "k-degraded";
      await comp.confirm();
      assert.equal(comp.degraded, true);
      assert.match(comp.error ?? "", /unavailable/);
    } finally {
      globalThis.fetch = origFetch;
    }

    (globalThis as Record<string, unknown>).fetch = (async () => Response.json({ jobId: 9 })) as typeof fetch;
    try {
      const comp = new PowerComponent({ authHeaders: () => ({}) }, "srv-1");
      comp.degraded = true;
      comp.pendingAction = "restart";
      comp.pendingKey = "k-ok";
      // Stub pollJob's follow-up fetches: confirm() calls pollJob() after POST.
      let calls = 0;
      (globalThis as Record<string, unknown>).fetch = (async (url: string) => {
        calls += 1;
        if (url.includes("/jobs/")) return Response.json({ job: { id: 9, state: "succeeded" }, logs: [] });
        if (url.endsWith("/logs")) return Response.json({ logs: [] });
        return Response.json({ jobId: 9 });
      }) as typeof fetch;
      await comp.confirm();
      comp.stopPolling();
      assert.equal(comp.degraded, false);
      assert.ok(calls >= 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
