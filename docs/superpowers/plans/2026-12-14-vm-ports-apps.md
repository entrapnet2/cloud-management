# VM Ports, Encrypted Credential, and App Install Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Per-VM port watchlist in a JSON file with live health on the VM page, a DPAPI-encrypted admin credential with set/change/clear UI, and an async URL app-install job in the guest.

**Architecture:** File helpers in `local-state.js` (with `secureWriteFile` perms); all PowerShell builders, handlers, and page sections in `ops.js` reusing the existing jobs registry and `publicJob` shape; secrets travel only via `runPs(script, env)` (production forwards env end-to-end through `withCommandLog`→`defaultRunPs`).

**Tech Stack:** Node (agent), PowerShell (single-quoted, ASCII-only, validated-before-spawn), DPAPI user scope via `runPs`, `node:test` + `node:assert/strict`.

**Spec:** `docs/superpowers/specs/2026-12-14-vm-ports-apps-design.md` — the plan argues from the spec; executors read both.

## Global Constraints

- Loopback only; no auth on the API (the socket bind is the access control).
- Secrets travel only via request/env, never saved state/logs/audit — the encrypted `enc` blob is opaque ciphertext, never plaintext.
- PowerShell is single-quoted, ASCII-only, validated before any spawn; hostile VM names/ports/URLs fail 400 before any spawn.
- New loopback routes are documented in `agent/src/openapi.js` (route-coverage test enforces every `url.pathname` literal).
- TDD RED-first; hermetic unit tests (no pwsh on CI — DPAPI covered via injected/faked `runPs` output, never real DPAPI).
- Full `npm test` green before each commit; commit AND push per task (repo workflow rule).
- Ports are integers 1-65535, deduped, capped at 20 per VM.
- Installer URL is `http(s)` only via provision's `validateImageUrl`; basename must match `^[A-Za-z0-9][A-Za-z0-9._-]*$` and be at most 100 chars; args travel via env, capped at 2048 chars, NUL rejected.
- Install job timeout is 30 minutes; timers are always cleared (and `unref`d when available) so the test process never hangs.

## Review Focus

- DPAPI decrypt fails at install time (stale blob, changed service account) → job 400s "no stored admin password", never throws, never leaks plaintext. (Task 2 pins degrade-to-null; Task 3 pins the 400.)
- Installer URL ending in `/`, carrying a SAS query, or yielding an illegal basename → 400 pre-spawn; logs carry the basename only, never the full URL. (Task 3.)
- Basename or TEMP path containing spaces/quotes → script still single-quoted and safe; hostile basenames rejected by the matrix above. (Task 3.)
- Two concurrent installs on the same VM, and status eviction past 100 jobs → same registry rules as power jobs (separate ids, no new mutual exclusion; eviction may drop old statuses). (Task 3.)
- Watchlist entries for deleted/renamed VMs → linger silently, never error the page; probing them 404s like an unknown VM. (Task 1.)

---

### Task 1: Port watchlist file + VM page health UI

**Files:**
- Modify: `agent/src/local-state.js` (add `loadGuestOps`, `saveGuestOps`)
- Modify: `agent/src/ops.js` (add `POST /ops/vm/ports`, VM-page section, thread `ports` through `renderOpsVmBody` opts and its GET caller)
- Modify: `agent/src/openapi.js` (document `POST /ops/vm/ports`)
- Test: `agent/test/local-state.test.js` (file round-trip), `agent/test/ops-ui.test.js` (endpoint + page contract)

**Interfaces:**
- Consumes: `secureWriteFile`/`restrictFile` (local-state.js, existing), `readOpsBody`, `VM_NAME_RE_SPACED`, `renderOpsVmBody(vm, opts)` (ops.js, existing).
- Produces: `loadGuestOps(dir) -> { ports: {}, adminCredential: null }` (corrupt/missing file degrades to the default; ports filtered to valid ints, capped at 20, unknown names kept); `saveGuestOps(dir, obj)` (writes `guest-ops.json` via `secureWriteFile`); `POST /ops/vm/ports` form fields `vmName` + repeated `ports` keys (full replace; no `ports` keys clears); VM page reads `opts.ports` (array of ints).

- [ ] **Step 1: Write the failing tests**

```js
// agent/test/local-state.test.js
test("guest-ops file round-trips and degrades", () => {
  const { loadGuestOps, saveGuestOps } = require("../src/local-state");
  assert.deepEqual(loadGuestOps(missingDir), { ports: {}, adminCredential: null });
  saveGuestOps(dir, { ports: { "a - b - 172.31.4.2": [3389, 80, 80, 99999] }, adminCredential: null });
  assert.deepEqual(loadGuestOps(dir).ports, { "a - b - 172.31.4.2": [3389, 80] });
});
```

```js
// agent/test/ops-ui.test.js
test("vm ports save, replace, and clear per VM", async (t) => {
  const { port } = await withOpsServer(t, {});
  const saved = await postForm(port, "/ops/vm/ports", { vmName: "EVCO 2", ports: ["3389", "80"] });
  assert.equal(saved.status, 200, saved.body);
  const cleared = await postForm(port, "/ops/vm/ports", { vmName: "EVCO 2" });
  assert.equal(cleared.status, 200);
  const hostile = await postForm(port, "/ops/vm/ports", { vmName: 'x"; Remove-VM *', ports: ["3389"] });
  assert.equal(hostile.status, 400);
});
test("vm page shows the saved ports with a probe hook", async (t) => {
  const { port } = await withOpsServer(t, {});
  await postForm(port, "/ops/vm/ports", { vmName: "EVCO 2", ports: ["3389"] });
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("Port health"), "ports section rendered");
  assert.ok(page.body.includes("/ops/vm/port"), "probes go through the port endpoint");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test --test-name-pattern="guest-ops file round-trips|vm ports save|vm page shows the saved ports" agent/test/local-state.test.js agent/test/ops-ui.test.js`
Expected: FAIL (functions/endpoint/section do not exist)

- [ ] **Step 3: Implement `loadGuestOps(dir)` / `saveGuestOps(dir, obj)` in `agent/src/local-state.js`**

Read via the file's existing JSON reader; write via `secureWriteFile`. Sanitize on load: `ports` must be an object of arrays-of-valid-port-ints (dedupe, cap 20, drop the rest); `adminCredential` must be `{ user: non-empty string, enc: non-empty string }` or null (Task 2 relies on this shape — keep it exact).

- [ ] **Step 4: Implement `POST /ops/vm/ports` + the VM page section in `agent/src/ops.js`**

Handler validates `vmName` with `VM_NAME_RE_SPACED`, validates each `ports` value as integer 1-65535 (400 otherwise), replaces the VM's entry (absent keys clear it), persists, returns 200. Page section: list with per-row status span + re-check button, check-all button, add form (port number), remove per row; auto-probe every saved port on load via `fetch` to `/ops/vm/port`; stop polling a row on non-OK like the run page does. Thread `ports` through `renderOpsVmBody(vm, opts)` and its GET `/ops/vm` caller.

- [ ] **Step 5: Document the route in `agent/src/openapi.js`**

`POST /ops/vm/port`... no — `POST /ops/vm/ports` with `formBody({ vmName, ports })`, 200/400 responses, same shape as the neighboring `/ops/vm/public-ip` entry.

- [ ] **Step 6: Run tests to verify they pass**

Run: `node --test agent/test/local-state.test.js agent/test/ops-ui.test.js`
Expected: PASS
Run: `npm test`
Expected: 0 failures (full suite green)

- [ ] **Step 7: Commit and push**

```bash
git add agent/src/local-state.js agent/src/ops.js agent/src/openapi.js agent/test/local-state.test.js agent/test/ops-ui.test.js
git commit -m "feat(ops): per-VM port watchlist with live health"
git push origin master
```

### Task 2: Encrypted admin credential + ops password card

**Files:**
- Modify: `agent/src/ops.js` (add `buildProtectScript`, `buildUnprotectScript`, `protectAdminPassword`, `unprotectAdminPassword`, `POST /ops/guest-password/set`, `POST /ops/guest-password/clear`, credential card on `/ops` via `renderOpsBody` opts)
- Modify: `agent/src/provision.js` (export `credBlock` for reuse — additive, no behavior change)
- Modify: `agent/src/openapi.js` (document both POSTs)
- Test: `agent/test/ops-ui.test.js` (builders, set/clear/status, page card)

**Interfaces:**
- Consumes: `loadGuestOps`/`saveGuestOps` (Task 1), `secretEnv`-shaped env via `runPs(script, env)` (production forwards env; test fakes match script text), `credBlock` (provision.js), `appendAudit` (ops.js `safeAudit` wrapper).
- Produces: `buildProtectScript()` (reads `$env:APP_PASSWORD`, prints DPAPI blob); `buildUnprotectScript()` (reads `$env:APP_BLOB`, prints plaintext); `protectAdminPassword(runPs, password) -> blob` (throws on non-zero exit); `unprotectAdminPassword(runPs, blob) -> plaintext | null` (null on ANY failure — never throws); `GET /ops` opts carry `credentialStatus: { set: bool, user, updatedAt }` (never the value).

- [ ] **Step 1: Write the failing tests**

```js
test("credential builders round-trip through env only", async (t) => {
  const { buildProtectScript, buildUnprotectScript } = require("../src/ops");
  assert.ok(!buildProtectScript().includes('"'), "single quotes only");
  const seen = [];
  const fake = async (s, e) => { seen.push([String(s), e]); return { code: 0, stdout: "BLOB", stderr: "" }; };
  const { protectAdminPassword, unprotectAdminPassword } = require("../src/ops");
  assert.equal(await protectAdminPassword(fake, "S3cret!"), "BLOB");
  assert.ok(!seen.some(([s]) => s.includes("S3cret!")), "password never interpolated");
  assert.equal(seen[0][1].APP_PASSWORD, "S3cret!", "password travels in env");
  assert.equal(await unprotectAdminPassword(fake, "BLOB"), "BLOB");
  assert.equal(await unprotectAdminPassword(async () => ({ code: 1, stdout: "", stderr: "boom" }), "BLOB"), null);
});
test("guest password set/change/clear round-trips without rendering the value", async (t) => {
  const { port } = await withOpsServer(t, { dpapiProtect: "ENC", dpapiUnprotect: "S3cret!" });
  const bad = await postForm(port, "/ops/guest-password/set", { user: "administrator" });
  assert.equal(bad.status, 400, "password required");
  const set = await postForm(port, "/ops/guest-password/set", { user: "operator", password: "S3cret!" });
  assert.equal(set.status, 200, set.body);
  const page = await getPath(port, "/ops");
  assert.ok(page.body.includes("operator") && !page.body.includes("S3cret!"), "username shown, value never rendered");
  const clear = await postForm(port, "/ops/guest-password/clear", {});
  assert.equal(clear.status, 200);
});
```

(fake `runPs` matches `ConvertFrom-SecureString` → `opts.dpapiProtect`, `SecureStringToBSTR` → `opts.dpapiUnprotect`; extend the shared fake exactly like the existing `portProbe` hook.)

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test --test-name-pattern="credential builders round-trip|guest password set" agent/test/ops-ui.test.js`
Expected: FAIL (builders/handlers do not exist)

- [ ] **Step 3: Implement builders + protect/unprotect in `agent/src/ops.js` and export `credBlock` from `agent/src/provision.js`**

Protect script: `$sec = ConvertTo-SecureString $env:APP_PASSWORD -AsPlainText -Force; ConvertFrom-SecureString $sec`. Unprotect script: `$sec = ConvertTo-SecureString $env:APP_BLOB; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec); try { [Runtime.InteropServices.Marshal]::PtrToStringAuto($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }`. Both validate nothing (env carries the secret); `protectAdminPassword` validates non-empty password pre-spawn and throws on non-zero exit; `unprotectAdminPassword` returns `null` on any failure, trimmed stdout otherwise.

- [ ] **Step 4: Implement set/clear handlers + `/ops` card**

`POST /ops/guest-password/set` validates `user` (non-empty, no `"';\r\n\`` — same gate as guest steps) and non-empty `password`, protects via `runPs`, stores `{ user, enc: blob, updatedAt: iso }`, audits `guest-password.set` (username only). `POST /ops/guest-password/clear` nulls the entry, audits `guest-password.clear`. `/ops` card shows `Set for <user>, updated <time>` / `Not set`, change form (user prefilled from stored value or `administrator`), clear button.

- [ ] **Step 5: Document both routes in `agent/src/openapi.js`** (same `formBody` shape as neighboring POSTs).

- [ ] **Step 6: Run tests to verify they pass**

Run: `node --test agent/test/ops-ui.test.js`
Expected: PASS
Run: `npm test`
Expected: 0 failures

- [ ] **Step 7: Commit and push**

```bash
git add agent/src/ops.js agent/src/provision.js agent/src/openapi.js agent/test/ops-ui.test.js
git commit -m "feat(ops): DPAPI-encrypted admin credential store"
git push origin master
```

### Task 3: URL app-install job + VM page form

**Files:**
- Modify: `agent/src/ops.js` (add `buildAppInstallScript`, `POST /ops/vm/app-install`, `GET /ops/vm/app-install/status`, `executeAppInstall`, VM page install form + polling, exports)
- Modify: `agent/src/openapi.js` (document both routes)
- Test: `agent/test/ops-ui.test.js` (validation matrix, job transitions, page contract)

**Interfaces:**
- Consumes: `unprotectAdminPassword` + `loadGuestOps` (Task 2), `validateImageUrl` + `credBlock` (provision.js), `urlBasename` (os-images.js), jobs registry + `publicJob` + `evictOldestJobs` + `safeAudit` (ops.js, existing).
- Produces: `buildAppInstallScript({ vm, user, fileName })` (env-driven: `$env:APP_URL`, `$env:APP_ARGS`, credential via `credBlock`; `.msi` → `msiexec /i`, else `Start-Process -Wait`); `POST /ops/vm/app-install` form fields `vmName`, `url`, optional `args` → `202 { id }`; `GET /ops/vm/app-install/status?id=` → `publicJob`-shaped `{ id, vmName, action: "app-install", status, log }`.

- [ ] **Step 1: Write the failing tests**

```js
test("app install validates before any spawn and runs silently", async (t) => {
  const { port, calls } = await withOpsServer(t, { dpapiUnprotect: "S3cret!" });
  for (const bad of [{ vmName: "EVCO 2" }, { vmName: "EVCO 2", url: "ftp://x/y.msi" }, { vmName: "EVCO 2", url: "https://x/" }, { vmName: "EVCO 2", url: "https://x/my app.msi" }]) {
    const r = await postForm(port, "/ops/vm/app-install", bad);
    assert.equal(r.status, 400);
  }
  assert.equal(calls.filter((c) => /msiexec|Start-Process/.test(c.script)).length, 0, "nothing spawned for invalid input");
  const started = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/agent.msi", args: "/quiet /norestart" });
  assert.equal(started.status, 202, started.body);
  const { id } = JSON.parse(started.body);
  let state;
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = await getPath(port, "/ops/vm/app-install/status?id=" + encodeURIComponent(id));
    assert.equal(s.status, 200, s.body);
    state = JSON.parse(s.body);
    if (state.status === "done" || state.status === "failed") break;
  }
  assert.equal(state.status, "done", JSON.stringify(state.log));
  assert.ok(!JSON.stringify(state.log).includes("https://example.com/agent.msi"), "logs carry the basename only");
  const unknown = await getPath(port, "/ops/vm/app-install/status?id=nope");
  assert.equal(unknown.status, 404);
});
test("app install needs a stored credential", async (t) => {
  const { port } = await withOpsServer(t, {});
  const r = await postForm(port, "/ops/vm/app-install", { vmName: "EVCO 2", url: "https://example.com/a.msi" });
  assert.equal(r.status, 400, r.body);
  assert.match(JSON.parse(r.body).error, /no stored admin password/);
});
test("app install MSI branch accepts 3010, EXE requires zero", async (t) => {
  // runPs fake returns exit 3010 for msiexec, 0 for Start-Process (matched on script text)
  // ...assert first job status done with reboot note, second done
});
test("vm page offers the installer form with polling", async (t) => {
  const page = await getPath(port, "/ops/vm?name=" + encodeURIComponent("EVCO 2"));
  assert.ok(page.body.includes("Install application"), "install section rendered");
  assert.ok(page.body.includes("/ops/vm/app-install"), "form posts to the job endpoint");
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test --test-name-pattern="app install validates|app install MSI|vm page offers the installer" agent/test/ops-ui.test.js`
Expected: FAIL (builders/handlers/form do not exist)

- [ ] **Step 3: Implement `buildAppInstallScript({ vm, user, fileName })` in `agent/src/ops.js`**

Guest downloads `$env:APP_URL` to `Join-Path $env:TEMP '<fileName>'` (`Invoke-WebRequest`), then `.msi` → `msiexec /i <file> $env:APP_ARGS` else `Start-Process -FilePath <file> -ArgumentList $env:APP_ARGS -Wait`. Single-quoted, ASCII-only, no interpolation of URL/args (env only). `fileName` validated pre-spawn: non-empty, ≤100 chars, `^[A-Za-z0-9][A-Za-z0-9._-]*$`.

- [ ] **Step 4: Implement the job endpoints + `executeAppInstall`**

Validate `vmName` (spaced pattern), `url` (`validateImageUrl`), `args` (≤2048 chars, no NUL; default `""`), basename via `urlBasename` + matrix (400 otherwise), VM must exist (404) and be Running (400 otherwise — mirror the ping lookup, no auto-start). Resolve credential via `unprotectAdminPassword` (400 "no stored admin password" when null). `202 { id }`, async execute: guest download + install with per-spawn stderr tails; `3010` → done with "reboot required" log line; other non-zero → failed with tail; 30-minute race timeout (injectable `timeoutMs`, timer cleared in `finally`, `unref`d when available). Log basename + exit code only, never the full URL. Status endpoint returns the `publicJob` shape for the id (404 unknown id).

- [ ] **Step 5: Add the VM page form + polling, document both routes in `agent/src/openapi.js`**

URL + args inputs (placeholder shows MSI example flags), Install button → `fetch` POST → poll status endpoint every few seconds → stop on done/failed like the run page; log lines appended to an inline `<pre>`.

- [ ] **Step 6: Run tests to verify they pass**

Run: `node --test agent/test/ops-ui.test.js`
Expected: PASS
Run: `npm test`
Expected: 0 failures

- [ ] **Step 7: Commit and push**

```bash
git add agent/src/ops.js agent/src/openapi.js agent/test/ops-ui.test.js
git commit -m "feat(ops): URL app install in the guest via stored credential"
git push origin master
```
