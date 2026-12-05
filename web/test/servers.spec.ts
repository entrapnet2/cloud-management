import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { routeFor, serverViewFor, toServerView } from "../src/app/servers.component.ts";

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
    assert.deepEqual(view, { id: "1", name: "web-01", plan: "Standard-4GB", status: "running" });
  });

  it("unknown id shows not-found without data", () => {
    assert.deepEqual(serverViewFor("missing-id", []), { notFound: true });
  });

  it("expired session routes to login", () => {
    assert.equal(routeFor(null), "/login");
  });
});
