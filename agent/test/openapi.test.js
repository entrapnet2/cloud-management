"use strict";

// Machine-readable loopback API contract: GET /openapi.json documents every
// route the agent serves, including the auth model (none on loopback —
// the 127.0.0.1 bind is the access control; the portal API uses JWT).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { openApiDocument, handleOpenApi } = require("../src/openapi");

function routeLiterals(srcFile) {
  const src = fs.readFileSync(srcFile, "utf8");
  const found = new Set();
  const re = /url\.pathname === "([^"]+)"/g;
  let m;
  while ((m = re.exec(src)) !== null) found.add(m[1]);
  return [...found].sort();
}

test("openapi document is valid OpenAPI 3.x", () => {
  assert.match(openApiDocument.openapi, /^3\.\d+\.\d+$/);
  assert.ok(openApiDocument.info && openApiDocument.info.title, "info.title");
  assert.ok(openApiDocument.paths && typeof openApiDocument.paths === "object", "paths");
  for (const [p, item] of Object.entries(openApiDocument.paths)) {
    assert.ok(p.startsWith("/"), `path starts with /: ${p}`);
    assert.ok(
      Object.keys(item).some((k) => ["get", "post", "put", "delete", "patch"].includes(k)),
      `path has an operation: ${p}`
    );
  }
});

test("every loopback route is documented", () => {
  const routes = [
    ...routeLiterals(path.join(__dirname, "..", "src", "ops.js")),
    ...routeLiterals(path.join(__dirname, "..", "src", "provision-ui.js")),
  ];
  assert.ok(routes.length > 10, `route scan finds the surface (got ${routes.length})`);
  const missing = routes.filter((r) => !openApiDocument.paths[r]);
  assert.deepEqual(missing, [], `undocumented routes: ${missing.join(", ")}`);
});

test("auth model is stated: no JWT, loopback bind only", () => {
  const text = JSON.stringify(openApiDocument);
  assert.ok(text.includes("127.0.0.1"), "bind address stated");
  assert.ok(/no authentication|unauthenticated/i.test(text), "no-auth stated");
  assert.ok(/Bearer|JWT/i.test(text), "portal JWT contrast stated");
});

test("handler serves the document as JSON and ignores other paths", async () => {
  let status = null;
  let headers = null;
  let body = "";
  const res = {
    writeHead: (s, h) => {
      status = s;
      headers = h;
    },
    end: (b) => {
      body += b;
    },
  };
  const handled = await handleOpenApi({ method: "GET", url: "/openapi.json" }, res);
  assert.equal(handled, true);
  assert.equal(status, 200);
  assert.ok(String(headers["Content-Type"]).includes("application/json"));
  assert.deepEqual(JSON.parse(body), openApiDocument);
  const untouched = await handleOpenApi({ method: "GET", url: "/ops" }, res);
  assert.equal(untouched, false, "other paths fall through the chain");
});
