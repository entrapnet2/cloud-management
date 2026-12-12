# Agent Swagger UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose a dependency-free Swagger-style docs page on the agent loopback server so operators can see every capability and try POSTs from the browser.

**Architecture:** Add a new `src/swagger-ui.js` handler serving `GET /docs` as inline HTML+JS (no CDN, no npm deps) that fetches the existing `GET /openapi.json` and renders try-it forms; chain it in `agent.js` beside provision/ops/openApi and document `/docs` in `openapi.js`.

**Tech Stack:** Node 22 plain `node:http` (existing pattern), CommonJS, inline HTML/CSS/vanilla JS, no new dependencies.

**Spec:** User request 2026-12-12 ("for us to know what are the capability already in the agent and test the post") plus existing contract in `agent/src/openapi.js` (offline-friendly, no external UI, loopback-only, no auth) and install doc `docs/webpubsub-host-install.md:102-108`.

## Global Constraints

- Node `>=22` (`agent/package.json:engines`).
- No new npm dependencies — SEA single-exe offline bundle via esbuild (`scripts/Build-AgentExe.ps1:50`).
- Loopback only: server binds `127.0.0.1` only (`agent/src/provision-ui.js:701`).
- No auth on loopback: no JWT/tokens, bind is the access control (`agent/src/openapi.js:9-13`).
- No framework: plain `node:http` `handle(req, res) -> bool` chain shape (`agent/src/ops.js:1290-1301`).
- Route-coverage: every `url.pathname === "..."` literal must appear in `openApiDocument.paths` (`agent/test/openapi.test.js:36-44`).
- Never commit `.env`; offline page must work with no portal connection.

## Review Focus

- POST with `application/x-www-form-urlencoded` body rejected or mis-encoded by try-it form — expect exact server status/text echoed back.
- GET with required `?id=` / `?name=` / `?switch=` query omitted — expect browser-side hint plus server 400/404 surfaced.
- HTML injection via VM/switch names in rendered docs — expect escaped output identical to `/ops` escaping.
- `/openapi.json` fetch fails (server restarted mid-page) — expect readable inline error, not blank page.
- Non-GET or unknown path to `/docs` handler — expect fall-through (`false`) so chain returns 404, never a 500.

---

### Task 1: Docs page handler

**Files:**
- Create: `agent/src/swagger-ui.js`
- Test: `agent/test/swagger-ui.test.js`

**Interfaces:**
- Consumes: `openApiDocument` shape from `agent/src/openapi.js:66` (only for link text, not required at runtime — page fetches `/openapi.json` live).
- Produces: `handleSwagger(req, res) -> bool`, `renderDocsPage() -> string` used by Task 2.

- [ ] **Step 1: Write the failing test**

```js
// agent/test/swagger-ui.test.js
test("GET /docs serves offline try-it page and ignores other paths", async () => {
  const { handleSwagger } = require("../src/swagger-ui");
  // GET /docs -> 200 text/html containing /openapi.json and a form for /ops/power
  // GET /other -> false (fall-through)
  // POST /docs -> false (only GET handled)
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node test/run.js swagger-ui.test.js` from `agent/`
Expected: FAIL with "Cannot find module '../src/swagger-ui'"

- [ ] **Step 3: Implement `handleSwagger(req, res)` and `renderDocsPage()` in `agent/src/swagger-ui.js`**

Only GET `/docs` (exact pathname match via `new URL(req.url, "http://127.0.0.1").pathname`, same pattern as `openapi.js:480-486`). Serve `renderDocsPage()` with `200 text/html; charset=utf-8`. All else returns `false`. Page: inline `<style>` + `<script>`, no external URLs; on load `fetch('/openapi.json')`, render each path+method with summary/description, build try-it form per operation (GET: query inputs from `parameters`; POST: form-urlencoded inputs from `requestBody.content['application/x-www-form-urlencoded'].schema.properties`), submit via `fetch` and show status + body text. Escape all spec strings via `escapeHtml` (same regex set as `ops.js:35-41`).

- [ ] **Step 4: Run test to verify it passes**

Run: `node test/run.js swagger-ui.test.js` from `agent/`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add agent/src/swagger-ui.js agent/test/swagger-ui.test.js
git commit -m "feat(agent): offline docs try-it page handler"
```

### Task 2: Chain, document, and link

**Files:**
- Modify: `agent/src/agent.js:322-329`
- Modify: `agent/src/openapi.js:85-99`
- Modify: `agent/src/ops.js` (ops shell nav) and `agent/src/provision-ui.js` (provision page nav)
- Test: `agent/test/openapi.test.js`

**Interfaces:**
- Consumes: `handleSwagger` / `openApi` from Task 1 and `agent/src/openapi.js`.
- Produces: running agent serves `GET /docs` beside `/provision`, `/ops`, `/openapi.json`.

- [ ] **Step 1: Write the failing test**

```js
// extend agent/test/openapi.test.js route scan to include swagger-ui.js
test("every loopback route is documented (incl. /docs)", () => {
  // routes from ops.js + provision-ui.js + swagger-ui.js all in openApiDocument.paths
  // assert /docs in paths with a get operation returning text/html
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node test/run.js openapi.test.js` from `agent/`
Expected: FAIL with "undocumented routes: /docs"

- [ ] **Step 3: Implement wiring in `agent/src/agent.js`, `agent/src/openapi.js`, nav links**

`agent.js`: `const { handleSwagger } = require("./swagger-ui")`-style import beside `openApi`, pass `{ handle: handleSwagger }` into existing `chainHandles(provisionApi, opsApi, openApi, ...)` list. `openapi.js`: add `"/docs": { get: { summary: "Swagger-style try-it page (HTML)", ... } }` mirroring `htmlPage()` helper. `ops.js` shell + `provision-ui.js` page: add `<a href="/docs">API docs</a>` next to existing `/provision` / `/ops` links.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node test/run.js openapi.test.js swagger-ui.test.js` from `agent/`
Expected: PASS (full suite: `node test/run.js` from `agent/` PASS)

- [ ] **Step 5: Commit**

```bash
git add agent/src/agent.js agent/src/openapi.js agent/src/ops.js agent/src/provision-ui.js agent/test/openapi.test.js
git commit -m "feat(agent): serve GET /docs and document it"
```

### Task 3: Install-doc note

**Files:**
- Modify: `docs/webpubsub-host-install.md:102-108`
- Test: manual `curl http://127.0.0.1:8889/docs` contains `openapi.json`

**Interfaces:**
- Consumes: Task 1–2 live server.
- Produces: operators discover `/docs` from the doc.

- [ ] **Step 1: Write the failing check**

```js
// grep docs/webpubsub-host-install.md for "/docs"
```

- [ ] **Step 2: Run check to verify it fails**

Run: `grep -n "/docs" docs/webpubsub-host-install.md`
Expected: no output (exit 1)

- [ ] **Step 3: Implement one-paragraph note in `docs/webpubsub-host-install.md`**

After the `GET /openapi.json` sentence, add: `/docs` serves the offline try-it page (same loopback bind, no auth), with a link from `/ops` and `/provision`.

- [ ] **Step 4: Run check to verify it passes**

Run: `grep -n "/docs" docs/webpubsub-host-install.md`
Expected: shows the new lines; plus `node test/run.js` from `agent/` PASS

- [ ] **Step 5: Commit**

```bash
git add docs/webpubsub-host-install.md
git commit -m "docs(agent): note /docs try-it page"
```
