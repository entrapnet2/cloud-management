"use strict";

// Offline try-it docs page: GET /docs serves a self-contained HTML page
// (no external URLs) that fetches /openapi.json live and builds one try-it
// form per operation. Every other path/method falls through the chain.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { handleSwagger, renderDocsPage } = require("../src/swagger-ui");

function fakeRes() {
  const res = {
    status: null,
    headers: null,
    body: "",
    writeHead(s, h) {
      res.status = s;
      res.headers = h;
    },
    end(b) {
      res.body += b == null ? "" : String(b);
    },
  };
  return res;
}

test("GET /docs serves offline try-it page and ignores other paths", async () => {
  const res = fakeRes();
  const handled = await handleSwagger({ method: "GET", url: "/docs" }, res);
  assert.equal(handled, true);
  assert.equal(res.status, 200);
  assert.ok(String(res.headers["Content-Type"]).includes("text/html"), "html content type");
  // Page drives itself from the live contract ...
  assert.ok(res.body.includes("/openapi.json"), "page fetches /openapi.json");
  // ... and documents a try-it form for /ops/power (noscript fallback form).
  assert.ok(res.body.includes("/ops/power"), "page references /ops/power");
  assert.ok(/<form/i.test(res.body), "page contains a form");
  // Offline: no external URLs, no CDN.
  assert.ok(!res.body.includes("https://"), "no https URLs");
  assert.ok(!res.body.includes("http://"), "no http URLs");
  assert.ok(!res.body.includes("src=\"http"), "no remote scripts");
  assert.ok(!res.body.includes("href=\"http"), "no remote links");

  const untouched = await handleSwagger({ method: "GET", url: "/other" }, fakeRes());
  assert.equal(untouched, false, "other paths fall through the chain");

  const postTouched = await handleSwagger({ method: "POST", url: "/docs" }, fakeRes());
  assert.equal(postTouched, false, "only GET handled");
});

test("GET /docs matches exact pathname (query ok, prefix/trailing slash fall through)", async () => {
  const withQuery = await handleSwagger({ method: "GET", url: "/docs?x=1" }, fakeRes());
  assert.equal(withQuery, true, "query string still matches /docs");
  const trailing = await handleSwagger({ method: "GET", url: "/docs/" }, fakeRes());
  assert.equal(trailing, false, "exact pathname only");
  const bad = await handleSwagger({ method: "GET", url: "http://[" }, fakeRes());
  assert.equal(bad, false, "malformed URL falls through");
});

test("renderDocsPage returns the served page", () => {
  const page = renderDocsPage();
  assert.equal(typeof page, "string");
  assert.ok(page.includes("/openapi.json"));
  assert.ok(page.includes("/ops/power"));
});
