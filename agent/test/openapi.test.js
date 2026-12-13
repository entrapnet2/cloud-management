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
  const re = /(?:url\.pathname|pathname)\s*(?:===|!==)\s*"([^"]+)"/g;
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

test("every loopback route is documented (incl. /docs)", () => {
  const routes = [
    ...routeLiterals(path.join(__dirname, "..", "src", "ops.js")),
    ...routeLiterals(path.join(__dirname, "..", "src", "provision-ui.js")),
    ...routeLiterals(path.join(__dirname, "..", "src", "swagger-ui.js")),
  ];
  assert.ok(routes.length > 10, `route scan finds the surface (got ${routes.length})`);
  const missing = routes.filter((r) => !openApiDocument.paths[r]);
  assert.deepEqual(missing, [], `undocumented routes: ${missing.join(", ")}`);
  assert.ok(openApiDocument.paths["/docs"], "/docs is documented");
  assert.ok(openApiDocument.paths["/docs"].get, "/docs has a get operation");
  const body = JSON.stringify(openApiDocument.paths["/docs"].get.responses);
  assert.ok(body.includes("text/html"), "/docs get returns text/html");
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

test("provision start documents dynamicMemory and productKey", () => {
  const op = openApiDocument.paths["/provision/start"];
  assert.ok(op && op.post, "/provision/start post exists");
  const props =
    op.post.requestBody.content["application/x-www-form-urlencoded"].schema.properties;
  assert.ok(props.dynamicMemory, "dynamicMemory documented");
  assert.ok(props.productKey, "productKey documented");
  assert.ok(props.guestUsers, "guestUsers documented");
  assert.ok(props.diskSizeGB, "diskSizeGB documented");
});
