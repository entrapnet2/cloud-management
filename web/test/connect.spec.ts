import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ConnectComponent, tunnelUrl } from "../src/app/connect.component.ts";

describe("connect tunnel redeem", () => {
  it("redeems the token via POST body, never via query string", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = (async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: init?.method, body });
      if (url.endsWith("/connect")) return Response.json({ token: "opaque-123", protocol: "rdp" });
      if (url.endsWith("/guacamole/tunnel")) return Response.json({ protocol: "rdp" });
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    try {
      const comp = new ConnectComponent({ authHeaders: () => ({}) }, "srv-1", "https://portal.test");
      await comp.connect();
      assert.equal(comp.connected, true);
      assert.equal(comp.protocol, "rdp");
      const redeem = calls.find((c) => c.url.endsWith("/guacamole/tunnel"));
      assert.equal(redeem?.method, "POST");
      assert.deepStrictEqual(redeem?.body, { token: "opaque-123" });
      for (const c of calls) assert.ok(!c.url.includes("opaque-123"), `token in URL: ${c.url}`);
      assert.equal(comp.session, null);
      assert.equal(comp.embedSrc, "https://portal.test/guacamole/tunnel");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("tunnel url carries no token", () => {
    assert.equal(tunnelUrl("https://portal.test"), "https://portal.test/guacamole/tunnel");
  });
});
