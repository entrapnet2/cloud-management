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

test("client script renders operations and try-it forms from the live contract", async () => {
  const page = renderDocsPage();
  const src = page.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.ok(src.includes("fetch('/openapi.json')"), "script fetches the live contract");
  const stubDoc = {
    paths: {
      "/ops/power": {
        post: {
          summary: "Power <action> on a VM",
          description: 'Does "things" & <stuff>',
          requestBody: {
            content: {
              "application/x-www-form-urlencoded": {
                schema: {
                  properties: {
                    vmName: { type: "string" },
                    action: { type: "string", enum: ["poweron", "turnoff"] },
                  },
                  required: ["vmName", "action"],
                },
              },
            },
          },
        },
      },
      "/ops/vms": {
        get: {
          summary: "List VMs",
          parameters: [{ name: "only", in: "query", required: false, schema: { type: "string" } }],
        },
      },
    },
  };
  const appended = [];
  const fetchCalls = [];
  const statusEl = { textContent: "Loading…" };
  const listEl = {
    appendChild(c) {
      appended.push(c);
      return c;
    },
  };
  function makeSection() {
    const form = {
      listeners: {},
      addEventListener(t, fn) {
        form.listeners[t] = fn;
      },
    };
    return {
      className: "",
      _html: "",
      set innerHTML(v) {
        this._html = String(v);
      },
      get innerHTML() {
        return this._html;
      },
      querySelector(sel) {
        if (sel === "form") return form;
        return { textContent: "" };
      },
      _form: form,
    };
  }
  const documentStub = {
    getElementById(id) {
      if (id === "docs-status") return statusEl;
      if (id === "docs-ops") return listEl;
      return null;
    },
    createElement(tag) {
      assert.equal(tag, "section");
      return makeSection();
    },
  };
  const fetchStub = async (url) => {
    fetchCalls.push(url);
    return { ok: true, json: async () => stubDoc };
  };
  new Function("document", "fetch", src)(documentStub, fetchStub);
  for (let i = 0; i < 50 && appended.length < 2; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.deepEqual(fetchCalls, ["/openapi.json"]);
  assert.equal(appended.length, 2, "one section per operation");
  assert.equal(statusEl.textContent, "", "loading status cleared on success");
  const powerHtml = appended[0]._html;
  assert.ok(powerHtml.includes("POST"), "method rendered");
  assert.ok(powerHtml.includes("/ops/power"), "path rendered");
  assert.ok(powerHtml.includes("Power &lt;action&gt; on a VM"), "summary escaped");
  assert.ok(!powerHtml.includes("<action>"), "raw spec markup not injected");
  assert.ok(powerHtml.includes("Does &quot;things&quot; &amp; &lt;stuff&gt;"), "description escaped");
  assert.ok(powerHtml.includes('<form class="try-form" data-path="/ops/power" data-method="post"'), "try-it form");
  assert.ok(powerHtml.includes('name="vmName"'), "form field vmName");
  assert.ok(powerHtml.includes('name="action"'), "form field action");
  assert.ok(powerHtml.includes("required"), "required marked");
  assert.ok(powerHtml.includes("one of: poweron, turnoff"), "enum hint");
  assert.equal(typeof appended[0]._form.listeners.submit, "function", "submit handler wired");
  const vmsHtml = appended[1]._html;
  assert.ok(vmsHtml.includes("GET"), "method rendered");
  assert.ok(vmsHtml.includes("/ops/vms"), "path rendered");
  assert.ok(vmsHtml.includes('name="only"'), "query param input");
  assert.ok(!vmsHtml.includes("required"), "optional param not marked required");
});
