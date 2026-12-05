import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AuthService } from "../src/app/auth.service.ts";
import { routeFor, serverViewFor, toServerView } from "../src/app/servers.component.ts";
import { ServersComponent } from "../src/app/servers.component.ts";

describe("servers view", () => {
  it("hides provider fields from API payload", () => {
    const view = toServerView({
      id: "1",
      vm_name: "web-01",
      plan: "Standard-4GB",
      status: "running",
      provider: "hyperv",
      host_id: "h1",
    });
    assert.deepStrictEqual(view, { id: "1", name: "web-01", plan: "Standard-4GB", status: "running" });
  });

  it("unknown id shows not-found without data", () => {
    assert.deepStrictEqual(serverViewFor("missing-id", []), { notFound: true });
  });

  it("expired session routes to login", () => {
    assert.equal(routeFor(null), "/login");
  });

  it("401 clears servers + lookup and navigates to /login", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).fetch = (async () =>
      new Response("{}", { status: 401 })) as typeof fetch;
    try {
      const visited: string[] = [];
      const auth = new AuthService();
      const comp = new ServersComponent(auth, "", (p: string) => void visited.push(p));
      comp.servers = [{ id: "1", name: "stale", plan: "m", status: "active" }];
      await comp.loadServers();
      assert.deepStrictEqual(comp.servers, []);
      assert.equal(comp.lookup, null);
      assert.deepStrictEqual(visited, ["/login"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("missing fields default to empty strings, never undefined", () => {
    const view = toServerView({ id: "9" });
    assert.deepStrictEqual(view, { id: "9", name: "", plan: "", status: "" });
  });
});
