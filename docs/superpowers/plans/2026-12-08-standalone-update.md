# Standalone Agent Self-Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Trigger an agent upgrade from the local `/ops` page: check for updates, download and verify the new exe, swap it in, and restart — all from the browser.

**Architecture:** New `agent/src/update.js` holds pure, injectable update primitives (discovery, download+verify, verify-boot, updater-script builder, result marker); `update-check.js` migrates to the `continuous` release endpoint; the ops API gains update jobs that reuse the power-job async shape; `agent.js` shares one bidirectional block flag between the update, power, and provision paths; CI publishes `SHA256SUMS.txt`.

**Tech Stack:** Node 22 built-ins only; node:test hermetic fakes (canned release JSON + zip bytes, fake spawn, temp dirs, loopback HTTP).

**Spec:** `docs/superpowers/specs/2026-12-08-standalone-update-design.md`

## Global Constraints

- Node built-ins only (the exe is a Node 22 SEA bundle; no new deps).
- Downloads allowed ONLY from this repo's release assets (`browser_download_url` of the `continuous` release); SHA256 from that release's `SHA256SUMS.txt` must match before any swap, abort otherwise leaving the old binary untouched.
- New binary must pass `new.exe --version` (exit 0, exact `hyperv-agent <expected>`) before it replaces the running one; keep one `agent.exe.bak` generation.
- Refuse upgrade while any provision run or power job is non-terminal (409); refuse while an update is already running (409 busy / idempotency replay); refuse downgrades and current-or-newer targets (400).
- Only `{ idempotencyKey, action, target }`-shaped spool content; upgrade audits carry from→to versions with target `hyperv-agent`.
- Form posts urlencoded, success JSON (`202 { id }`), errors plain-text with status codes; confirm modal for Update, same as destructive power actions.
- Tests stay hermetic: fake `fetchImpl`, fake spawn, temp dirs, loopback HTTP. Nothing touches the network or real GitHub in the suite.

## Review Focus

- GitHub answers 404 / empty assets / garbage JSON for the `continuous` release — the page degrades to the offline wording, nothing throws, no update offered — pinned by Task 1's discovery-failure test.
- Zip bytes do not match `SHA256SUMS.txt` — download aborts, candidate deleted, old binary untouched, job `failed` with reason — pinned by Task 1's hash-mismatch test.
- Update POST while a power job runs, and power POST while an update runs — both 409 with no spawn and no audit — pinned by Task 2's bidirectional-block tests.
- Task restart fails after a good swap (missing task + non-interactive) — marker records `restartFailed`, binaries stay correct in place, page shows the manual restart command — pinned by Task 1's updater-script branch test plus Task 2's marker-display test.
- A stale cache offering a downgrade (latest <= current) — Update answers 400, nothing downloads — pinned by Task 2's stale-cache test.

---

### Task 1: Update core and discovery migration

**Files:**
- Create: `agent/src/update.js`
- Modify: `agent/src/update-check.js` (migrate off `releases/latest` to the `continuous` tag endpoint; keep function names/signatures)
- Test: create `agent/test/update.test.js`; modify `agent/test/update-check.test.js` (updated endpoint + fixtures)

**Interfaces:**
- Consumes: `parseVersion`/`isNewer` from `agent/src/update-check.js`; `validateIpv4`-style pure validation patterns (no new deps).
- Produces: `getLatestContinuous({ fetchImpl } = {}) -> Promise<{ version, zipUrl, shaUrl } | null>`, `downloadAndVerify({ version, zipUrl, shaUrl, fetchImpl, tmpDir }) -> Promise<{ dir, exePath }>`, `verifyBoot(exePath, expectedVersion, spawnFn) -> Promise<void>`, `buildUpdaterScript({ pid, currentExe, candidateExe, taskName, interactive }) -> string`, `saveUpgradeResult(stateDir, result)` / `loadUpgradeResult(stateDir) -> object | null` for Task 2.

- [ ] **Step 1: Write the failing test**

```js
test("discovers the max asset version from the continuous release", async () => {
  const r = await getLatestContinuous({ fetchImpl: cannedRelease(["hyperv-agent-1.9.zip", "hyperv-agent-1.13.zip"]) });
  assert.equal(r.version, "1.13");
  assert.match(r.zipUrl, /hyperv-agent-1\.13\.zip$/);
});
test("unreachable or empty release resolves to null, never throws", async () => {
  assert.equal(await getLatestContinuous({ fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await getLatestContinuous({ fetchImpl: async () => ({ ok: true, json: async () => ({ assets: [] }) }) }), null);
});
test("hash mismatch aborts and removes the candidate", async () => {
  await assert.rejects(downloadAndVerify({ version: "9.9", zipUrl: "u", shaUrl: "s", fetchImpl: tampered, tmpDir }), /hash/i);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
});
test("verify-boot rejects wrong exit code and wrong version string", async () => {
  await assert.rejects(verifyBoot("n.exe", "1.13", async () => ({ code: 1, stdout: "" })), /exit/i);
  await assert.rejects(verifyBoot("n.exe", "1.13", async () => ({ code: 0, stdout: "hyperv-agent 1.12\n" })), /1\.13/);
});
test("updater script waits for pid, swaps with bak restore, restarts task or relaunches", () => {
  const s = buildUpdaterScript({ pid: 1234, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "HyperVAgent", interactive: true });
  assert.ok(s.includes("1234") && s.includes(".bak") && s.includes("schtasks") && s.includes("agent.exe"));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- update.test.js`
Expected: FAIL with function not defined.

- [ ] **Step 3: Implement the five functions in `agent/src/update.js` and migrate `update-check.js` to the continuous endpoint**

Discovery: `GET https://api.github.com/repos/entrapnet2/cloud-management/releases/tags/continuous` (10s abort timeout like `fetchLatest`), match asset names against `^hyperv-agent-(\d+)\.(\d+)\.zip$`, numeric max compare, `browser_download_url` for the zip, same release's `SHA256SUMS.txt` asset URL for `shaUrl`. `checkForUpdate` keeps its return shape; boot banner copy unchanged. Updater script: wait for PID exit, move current→`.bak`, candidate→in place, verify-boot in place, restore `.bak` on verify failure, `schtasks /run /tn <task>` then interactive relaunch fallback.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS (update-check tests updated to the new endpoint in the same commit).

- [ ] **Step 5: Commit**

```bash
git add agent/src/update.js agent/src/update-check.js agent/test/update.test.js agent/test/update-check.test.js
git commit -m "feat: standalone update core (discover, verify, updater script)"
```

### Task 2: Ops update endpoints, page, and bidirectional lockout

**Files:**
- Modify: `agent/src/ops.js` (Updates section, `POST /ops/check-updates`, `POST /ops/update`, `GET /ops/update-status`, `isBlocked` support in power + provision paths)
- Modify: `agent/src/provision-ui.js` (`isBlocked` support in `/provision/start` + `/provision/resume` → 409)
- Test: append to `agent/test/ops-ui.test.js`; append 409 cases to `agent/test/provision-ui.test.js`

**Interfaces:**
- Consumes: Task 1's six functions; `getUpdateInfo()` getter, `isBlocked()` predicate, `{ spawnDetached, exitFn, execPath, taskName }` deps injected through `createOpsApi` options (defaults: real spawn, `process.exit`, `process.execPath`, `AGENT_TASK_NAME || "HyperVAgent"`); `blockState = { updateRunning: false }` holder created in `agent.js` (Task 3) — Task 2 defines the option names it reads.
- Produces: update jobs in the ops jobs map (`{ id, action: "upgrade", status, log, from, to }`), `upgrade.start/done/failed/cleared`-style audit entries, Updates section HTML for Task 3's wiring.

- [ ] **Step 1: Write the failing test**

```js
test("check-updates returns the cached shape and refreshes on demand", async (t) => {
  const res = await postForm(port, "/ops/check-updates", {});
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(JSON.parse(res.body)).sort(), ["checkedAt", "current", "latest", "offline", "update"]);
});
test("update runs async with poll, audit, and exact-version boot gate", async (t) => {
  const started = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  assert.equal(started.status, 202);
  const done = await pollUpdateUntil(port, JSON.parse(started.body).id);
  assert.equal(done.status, "done");
  assert.ok(loadAudit(dir).some((e) => e.action === "upgrade.done"));
  assert.equal(fs.readFileSync(path.join(dir, "agent.exe"), "utf8"), "NEW-BINARY");
});
test("same idempotency key replays the id, a second key while running gets 409", async (t) => {
  const a = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  const b = await postForm(port, "/ops/update", { idempotencyKey: "u1" });
  assert.equal(JSON.parse(a.body).id, JSON.parse(b.body).id);
  const c = await postForm(port, "/ops/update", { idempotencyKey: "u2" });
  assert.equal(c.status, 409);
});
test("update refused while a power job runs; power refused while updating", async (t) => {
  const hungPower = await withOpsServer(t, { hangPower: true });
  await postForm(hungPower.port, "/ops/power", { vmName: "web-01", action: "restart" });
  assert.equal((await postForm(hungPower.port, "/ops/update", { idempotencyKey: "u9" })).status, 409);
  const hungUpdate = await withOpsServer(t, { hangUpdate: true });
  await postForm(hungUpdate.port, "/ops/update", { idempotencyKey: "u10" });
  assert.equal((await postForm(hungUpdate.port, "/ops/power", { vmName: "web-01", action: "poweron" })).status, 409);
});
test("stale cache offering no upgrade answers 400 with no download", async (t) => {
  assert.equal((await postForm(port, "/ops/update", { idempotencyKey: "u-stale" })).status, 400);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- ops-ui.test.js`
Expected: FAIL (no `/ops/update` route; 404 on the endpoint).

- [ ] **Step 3: Implement the update jobs, endpoints, page section, and `isBlocked` checks in `agent/src/ops.js` + `agent/src/provision-ui.js`**

Update job lifecycle mirrors power jobs (`running`/`done`/`failed`, in-memory log, `publicJob` shape plus `from`/`to`). Pre-swap gates in order: cached `getUpdateInfo()` newer-than-current else 400 (or 503 when never-checked/offline); SEA check (`execPath` basename is `agent.exe`) else 409 manual-update; `runningJobs()` non-terminal (provision runs map + power jobs map, passed in) else 409; download+verify+verify-boot (abort → `failed`, old binary untouched); write `upgrade-result.json` pending; spawn detached updater; mark `restarting`; `exitFn(0)`. Power/provision POSTs check `isBlocked?.()` first → `409 update in progress` plain text. `withOpsServer` gains `hangPower` (exists) and `hangUpdate` fakes; the provision 409 path is pinned in `provision-ui.test.js` via an `isBlocked`-wired provision server (`/provision/start` and `/provision/resume` → 409 when blocked, normal otherwise). Spool entries carry from→to versions, target `hyperv-agent`; idempotency replays return the same id with no new audit.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/src/ops.js agent/src/provision-ui.js agent/test/ops-ui.test.js agent/test/provision-ui.test.js
git commit -m "feat: local ops update endpoints with bidirectional lockout"
```

### Task 3: Runtime wiring, installer task name, CI checksums, docs

**Files:**
- Modify: `agent/src/agent.js` (build `getUpdateInfo` over the existing recheck state, `blockState`, pass update deps into `createOpsApi`/`createProvisionApi`)
- Modify: `scripts/Install-Agent.ps1` (write `$env:AGENT_TASK_NAME` into the wrapper from `-TaskName`)
- Modify: `.github/workflows/build-agent-exe.yml` (compute `SHA256SUMS.txt` for the versioned zip, upload with the release)
- Modify: `docs/webpubsub-host-install.md` (Updates section: check-now, confirm, what happens, `.bak` + result file, custom task names)
- Test: append marker-display + startup-wiring coverage to `agent/test/ops-ui.test.js` (boot reads `upgrade-result.json` into the Updates section)

**Interfaces:**
- Consumes: Task 2's endpoints/options; Task 1's primitives.
- Produces: running agent serves check/update; CI publishes checksums; docs describe the flow.

- [ ] **Step 1: Write the failing test**

```js
test("updates section shows the last upgrade result after boot", async (t) => {
  fs.writeFileSync(path.join(dir, "upgrade-result.json"), JSON.stringify({ from: "1.11", to: "1.12", at: "2026-01-01", restart: "ok" }));
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("1.11") && res.body.includes("1.12"));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- ops-ui.test.js`
Expected: FAIL (no result file read in the page).

- [ ] **Step 3: Implement the wiring: `getUpdateInfo` closure, shared `blockState`, update deps, installer env line, CI checksum step, docs**

`agent.js` passes `getUpdateInfo: () => ({ current: AGENT_VERSION, latest: announced, update: ..., checkedAt: lastCheckMs, offline })`, `isBlocked: () => blockState.updateRunning`, `runningJobs` predicate over the provision runs map + ops jobs map, and `{ execPath: process.execPath, taskName: process.env.AGENT_TASK_NAME, spawnDetached, exitFn }`. Boot reads `upgrade-result.json` (via Task 1's loader) into the Updates section and logs one banner line. Installer: one line writing `AGENT_TASK_NAME` from `$TaskName`. CI: `Get-FileHash` step writing `SHA256SUMS.txt` (`"<hash>  <zip>"`), added to both release uploads.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit and verify CI publishes checksums**

```bash
git add agent/src/agent.js agent/test/ops-ui.test.js scripts/Install-Agent.ps1 .github/workflows/build-agent-exe.yml docs/webpubsub-host-install.md
git commit -m "feat: wire standalone self-update into the runtime and releases"
```

Then push (controller) and confirm the run is green and the `continuous` release carries `SHA256SUMS.txt`.
```
