# Agent Auto-Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Hosts report their agent version, the portal alerts when a newer release exists, and an admin click upgrades a host end-to-end with hash verification.

**Architecture:** Build bakes a version into the exe (`agent/src/version.js` generated in CI) and `--version` exits 0. Heartbeats carry the version; the API tracks the latest GitHub release hourly and flags outdated hosts. Upgrade is a new allowlisted agent command: download from github.com releases only, verify SHA256SUMS, verify-boot the new binary, then self-swap via a detached updater that restarts the scheduled task.

**Tech Stack:** Node 22 SEA (existing pipeline), TypeScript API, Angular 18 existing web patterns, GitHub Releases as the artifact source.

**Spec:** `docs/superpowers/specs/2026-12-05-vm-portal-design.md` (2026-12-07 amendment: admin console + host exe)

## Global Constraints

- Admin-only surface; admin accounts restricted to `@globalconnect.com.my` enforced at invite + login.
- Agent upgrade counts as destructive: requires admin + fresh second factor + explicit confirm, and is audited with from/to versions.
- API validates tenant ownership on every call; agents accept only allowlisted commands with validated args.
- Downloads allowed ONLY from `https://github.com/entrapnet2/cloud-management/releases/`; SHA256 from the release's SHA256SUMS asset must match before any swap, abort otherwise leaving the running binary untouched.
- New binary must pass `agent.exe --version` (exit 0) before it replaces the running one; keep one `agent.exe.bak` generation.
- Heartbeat stays one message per host per 5 minutes (version piggybacks, no extra traffic).
- Offline/unreachable hosts: upgrade controls disabled; API answers 503 on the degraded path.
- Refuse upgrade while the host has non-terminal jobs (409); refuse downgrades unless `allowDowngrade: true` is explicitly set.

## Review Focus

- Forged upgrade command for another tenant's host (or non-admin caller): rejected 403, nothing downloaded, attempt audited.
- Hash mismatch on a tampered download: swap aborted, running version untouched, host flagged in health.
- Upgrade clicked while the host mid-provisions a VM: refused 409 until its jobs settle.
- Downgrade smuggled as an "update" (older version string): refused unless `allowDowngrade` is explicitly true.
- Offline host's Upgrade button: disabled in UI and 503 from API, never queued as a phantom job.

---

### Task 1: Version baking and reporting

**Files:**
- Create: `agent/src/version.js` (generated at build; commit a `dev` default)
- Modify: `agent/src/agent.js`, `agent/test/agent.test.js`
- Test: `agent/test/version.test.js`

**Interfaces:**
- Consumes: nothing new.
- Produces: `getVersion()` -> string; `--version` CLI flag exiting 0 printing it; heartbeat/inventory payloads carry `agentVersion`.

- [ ] **Step 1: Write the failing test**

```js
test("--version prints version and exits 0 without config", async () => {
  const r = await runCli(["--version"], {});
  assert.equal(r.code, 0); assert.match(r.stdout, /^\d+\.\d+/);
});
test("heartbeat carries agentVersion", async () => {
  const h = await buildHeartbeat("host-1");
  assert.match(h.agentVersion, /\d+\.\d+/);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- version.test.js`
Expected: FAIL (no version module, no flag).

- [ ] **Step 3: Implement `agent/src/version.js` (committed as `module.exports = "dev"`; CI overwrites pre-bundle), `--version` early-exit in `agent/src/agent.js` before config checks, `agentVersion` on heartbeat/inventory payloads**

Keep `dev` default so local runs keep working without a build step.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS (existing 18/18 green).

- [ ] **Step 5: Commit**

```bash
git add agent/src/version.js agent/src/agent.js agent/test/version.test.js
git commit -m "feat: baked agent version and --version flag"
```

### Task 2: Latest-release tracking and per-host update flags

**Files:**
- Create: `api/src/releases.js`
- Modify: `api/src/app.js`, `api/src/hosts.js` (or wherever host snapshots live)
- Test: `api/test/releases.test.js`

**Interfaces:**
- Consumes: `host_snapshots` + `agentVersion` from Task 1.
- Produces: `getLatestRelease()` (hourly-cached `{version, assetUrl, shaUrl}` from github releases/latest); `GET /admin/hosts` items gain `{agentVersion, latestVersion, updateAvailable}`.

- [ ] **Step 1: Write the failing test**

```js
test("outdated host is flagged, current host is not", async () => {
  setLatest({version: "1.3"});
  expect(updateAvailable("1.2")).toBe(true);
  expect(updateAvailable("1.3")).toBe(false);
});
test("release fetch failures keep the last known good version", async () => {
  failGithub(); await refreshLatest();
  expect(getLatest().version).toBe("1.3");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- releases.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `getLatestRelease` with 1-hour cache + stale-on-error in `api/src/releases.js`; wire `updateAvailable` into hosts listing**

Compare with semver-ish numeric compare (major, minor); unknown/empty agent version counts as outdated.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- releases.test.js hosts.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/src/releases.js api/src/app.js api/test/releases.test.js
git commit -m "feat: latest-release tracking with per-host update flags"
```

### Task 3: Upgrade command path (agent + API)

**Files:**
- Modify: `agent/src/agent.js`, `agent/src/allowlist.js`, `api/src/power.js` (or new `api/src/upgrade.js` — implementer's call, one place), `api/src/app.js`
- Test: `agent/test/upgrade.test.js`, `api/test/upgrade.test.js`

**Interfaces:**
- Consumes: transport `sendToHost`, job/audit writers, `GET /admin/hosts` shape from Task 2.
- Produces: agent op `upgrade {jobId, assetUrl, sha256, allowDowngrade?}`; `POST /admin/hosts/:id/upgrade {idempotencyKey, allowDowngrame?}`; audit `upgrade.commanded/upgrade.denied/upgrade.failed`.

- [ ] **Step 1: Write the failing test**

```js
test("non-admin upgrade attempt changes nothing", async () => {
  const r = await api.post(`/admin/hosts/host-1/upgrade`, {idempotencyKey:"u1"}, clientToken);
  assert.equal(r.status, 403); assert.equal(sentUpgrades().length, 0);
});
test("same idempotency key does not double-command", async () => {
  await upgrade("k1"); await upgrade("k1");
  assert.equal(sentUpgrades().length, 1);
});
test("hash mismatch aborts before swap", async () => {
  const r = await applyUpgrade({assetSha:"deadbeef...", expected:"cafef00d..."});
  assert.equal(r.ok, false); assert.equal(stillRunning(), true);
});
test("upgrade refused while host has running jobs", async () => {
  startJob(jobRunning);
  const r = await api.post(`/admin/hosts/host-1/upgrade`, {idempotencyKey:"u9"}, adminToken);
  assert.equal(r.status, 409);
});
test("downgrade refused without explicit flag", async () => {
  const r = await applyUpgrade({toVersion:"1.0", current:"1.2"});
  assert.equal(r.ok, false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- upgrade.test.js` and `npm --prefix agent test -- upgrade.test.js`
Expected: FAIL on both.

- [ ] **Step 3: Implement agent `upgrade` handler (allowlisted): download only from the github.com releases prefix, verify SHA256, verify-boot `new.exe --version`, self-swap via detached updater that restarts the `HyperVAgent` task (task name overridable via `AGENT_TASK_NAME`); refuse non-terminal jobs (409) and downgrades unless `allowDowngrade:true`; API endpoint with idempotency keys mirroring the power pattern**

Updater must wait for own PID exit before replacing `agent.exe`, keep one `.bak`, and report failure reasons as step events.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- upgrade.test.js power.test.js servers.test.js` and `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/src/agent.js agent/src/allowlist.js api/src/upgrade.js api/src/app.js api/test/upgrade.test.js agent/test/upgrade.test.js
git commit -m "feat: allowlisted agent self-upgrade with hash verification"
```

### Task 4: Admin UI alert and one-click upgrade

**Files:**
- Create: `web/src/app/admin/hosts.component.ts`
- Test: `web/test/admin-hosts.test.ts` (or `admin.spec.ts` per existing naming)

**Interfaces:**
- Consumes: `GET /admin/hosts` (+updateAvailable) from Task 2; `POST /admin/hosts/:id/upgrade` from Task 3; existing confirm + second-factor UI patterns.
- Produces: hosts list with version cells, "update available vX → vY" banner, per-host Upgrade button with confirm + fresh OTP, progress until heartbeat reports the new version (poll, timeout with plain message).

- [ ] **Step 1: Write the failing test**

```ts
it("outdated host shows banner and enabled button; current host shows neither", () => {
  expect(hostRow({agentVersion:"1.2", latestVersion:"1.3"}).banner).toMatch(/1\.3/);
  expect(hostRow({agentVersion:"1.3", latestVersion:"1.3"}).banner).toBeNull();
});
it("upgrade button is disabled for unreachable hosts", () => {
  expect(hostRow({reachable:false, updateAvailable:true}).canUpgrade).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix web test -- admin-hosts.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `hosts.component.ts` (admin route, non-admin never sees it — mirror existing admin gating)**

Poll hosts every 30s; after commanding upgrade, poll until `agentVersion` changes or 5-minute timeout, then show success/stale message. No auto-upgrade without click.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix web test`
Expected: PASS (existing 20/20 unbroken).

- [ ] **Step 5: Commit**

```bash
git add web/src/app/admin/hosts.component.ts web/test/admin-hosts.test.ts
git commit -m "feat: admin hosts UI with update alerts and one-click upgrade"
```

### Task 5: CI wires version stamp and checksums into the release (PARTLY DONE)

> [!NOTE]
> Partially implemented by the build pipeline: `sea-config.json` points at
> the esbuild bundle, the exe ships as `hyperv-agent-<version>.zip` with the
> version auto-minted per push, and both `continuous` and the versioned
> pre-release carry the zip. Still open in this task: bake the version INTO
> the binary (`agent/src/version.js` generated at build time + `--version`
> printing it and exiting 0), publish `SHA256SUMS.txt`, and switch the smoke
> test to `.\agent.exe --version`.

**Files:**
- Modify: `.github/workflows/build-agent-exe.yml`
- Test: release contains versioned zip `hyperv-agent-<version>.zip` + `SHA256SUMS.txt`; smoke step runs `agent.exe --version` expecting exit 0 + printed version

**Interfaces:**
- Consumes: `needs.version.outputs.version` (already minted per push).
- Produces: generated `agent/src/version.js` before bundle; `SHA256SUMS.txt` release asset; updated smoke test.

- [ ] **Step 1: Write the failing check (extend workflow, verify on next push)**

```yaml
- name: Stamp version into build
  run: node -e "fs.writeFileSync('src/version.js', 'module.exports=' + JSON.stringify(process.env.APP_VERSION || 'dev') + ';\n')"
  env:
    APP_VERSION: ${{ needs.version.outputs.version || github.ref_name }}
```

- [ ] **Step 2: Run (push to branch, watch the Action)**

Expected first run: FAIL if the wiring is wrong — fix forward.

- [ ] **Step 3: Implement the workflow changes: stamp version, compute `SHA256SUMS.txt` (`Get-FileHash`), upload both assets, change smoke test to `.\agent.exe --version` (exit 0 + prints version)**

Keep the no-config fail-fast as a second smoke assertion (`.\agent.exe` without env still exits non-zero).

- [ ] **Step 4: Verify the Action run is green and the release carries both assets**

Expected: `continuous` (and versioned) release contains `agent.exe` + `SHA256SUMS.txt`; smoke steps pass.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/build-agent-exe.yml
git commit -m "ci: stamp version and publish checksums with the exe"
```
