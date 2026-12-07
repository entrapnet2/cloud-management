# Admin Console Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An admin-only Hyper-V-Manager-style web console: hosts with reachability, per-host VM inventory, power actions, VM detail, audit view.

**Architecture:** The agent gains an `inventory` command plus a 5-minute heartbeat, both delivered as signed webhook events through the existing Event Handler path. The API snapshots them into a new `host_snapshots` table. A new Angular admin surface reads new `GET /admin/*` endpoints; client portal code is untouched.

**Tech Stack:** Angular 18 (existing `web/` app structure), TypeScript Node 20 API, MySQL 8, existing Web PubSub webhook auth.

**Spec:** `docs/superpowers/specs/2026-12-05-vm-portal-design.md` (2026-12-07 amendment)

## Global Constraints

- Admin-only surface; admin accounts restricted to `@globalconnect.com.my` emails enforced at invite + login.
- Destructive/admin actions require second verification (fresh OTP) + confirmation UI.
- API validates tenant ownership on every call; agents accept only allowlisted commands with validated args.
- One Server row = one VM; one company tenant can mix Hyper-V and Azure VMs.
- Offline host leaves its job `queued`; retry re-dispatches; per-action idempotency keys make redelivery safe; the API is the only writer to job state.
- Audit every power action, login, invite, provisioning step, destructive attempt.
- Heartbeat is one message per host every 5 minutes (alive + VM name/state list); details come from on-demand `inventory`.
- Snapshot overwrites last state with a timestamp; two missed heartbeats marks a host unreachable; unreachable hosts show last snapshot with its age.
- Admin power reuses the client job model (queued, idempotent, audited, visible to the owning client).
- All state in MySQL; secrets via vault/env, never in repo.

## Review Focus

- Host silent for 11 minutes shows "unreachable, snapshot 11 min old", never current data.
- Admin powers off another tenant's VM: allowed (admin), audited with tenant id, owning client still sees the job.
- Non-admin hits `/admin/hosts`: rejected 403 with no host data leaked.
- Duplicate inventory delivery with same nonce: snapshot applied once.
- Heartbeat burst of 50 VMs from one host stays one message (no per-VM fan-out).

---

### Task 1: Agent inventory command and heartbeat

**Files:**
- Create: `agent/src/inventory.js`
- Modify: `agent/src/agent.js`
- Test: `agent/test/inventory.test.js`

**Interfaces:**
- Consumes: `validatePower`-style allowlist (read-only ops need no allowlist), existing `pollOnce` loop timing.
- Produces: `collectInventory(spawnFn)` -> `{hostId, at, vms:[{name,state,cpu,memoryMB,uptimeS}]}`; `heartbeatDue(lastAt, nowMs)`; agent sends `{type:"inventory"|"heartbeat", ...}` via existing upstream send.

- [ ] **Step 1: Write the failing test**

```js
test("collectInventory parses Get-VM output to name/state list", async () => {
  const inv = await collectInventory(fakeSpawn hypervJson);
  assert.deepStrictEqual(inv.vms.map(v=>v.name), ["web-01","db-01"]);
});
test("heartbeat due only after 5 minutes", () => {
  assert.equal(heartbeatDue(0, 5*60*1000), true);
  assert.equal(heartbeatDue(4*60*1000, 5*60*1000), false);
});
test("heartbeat is one message carrying the whole VM list", async () => {
  const frames = await captureHeartbeat(fakeSocket, threeVms);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.vms.length, 3);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- inventory.test.js`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `collectInventory` + `heartbeatDue` in `agent/src/inventory.js`, wire into `agent/src/agent.js` poll loop**

PowerShell: `Get-VM | Select-Object Name,State,ProcessorCount,MemoryAssigned,Uptime | ConvertTo-Json`. Parse defensively; unknown states pass through as strings.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS (existing 18/18 unbroken).

- [ ] **Step 5: Commit**

```bash
git add agent/src/inventory.js agent/src/agent.js agent/test/inventory.test.js
git commit -m "feat: agent inventory command and heartbeat"
```

### Task 2: API snapshot store and webhook intake

**Files:**
- Create: `api/src/db/migrate-snapshots.js`, `api/src/hosts.js`
- Modify: `api/src/app.js`, `api/src/webpubsub.js`
- Test: `api/test/hosts.test.js`

**Interfaces:**
- Consumes: webhook secret check + CloudEvents envelope parsing from Task 2 of migration plan; `requireAuth` + admin gate pattern from `servers.js`.
- Produces: `host_snapshots(hostId PK, at, reachable, payload)`; `saveSnapshot()`; webhook accepts `{type:"inventory"|"heartbeat"}` bound to envelope hostId.

- [ ] **Step 1: Write the failing test**

```js
test("duplicate inventory delivery applies once", async () => {
  await postHook(inv(1), goodSecret); await postHook(inv(1), goodSecret);
  expect(await snapshotCount("host-1")).toBe(1);
});
test("heartbeat updates reachability without wiping VM detail", async () => {
  await postHook(invFull, goodSecret); await postHook(beat, goodSecret);
  const s = await getSnapshot("host-1");
  expect(s.reachable).toBe(true); expect(s.vms.length).toBe(2);
});
test("non-admin host read is 403 with no data leaked", async () => {
  const r = await api.get("/admin/hosts", clientToken);
  expect(r.status).toBe(403);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- hosts.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `saveSnapshot` in `api/src/hosts.js`, intake branch in `api/src/webpubsub.js`, `GET /admin/hosts` + `GET /admin/hosts/:id/vms` in `api/src/app.js`

Snapshot overwrites per hostId with `at` timestamp; `reachable` derived at read time (now - at < 10 min). Non-admin gets 403 with no data.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- hosts.test.js webpubsub.test.js servers.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/src/hosts.js api/src/db/migrate-snapshots.js api/src/app.js api/src/webpubsub.js api/test/hosts.test.js
git commit -m "feat: host snapshot store and admin reads"
```

### Task 3: Admin audit read endpoint

**Files:**
- Modify: `api/src/app.js`
- Test: `api/test/servers.test.js` (append) or `api/test/audit.test.js`

**Interfaces:**
- Consumes: existing `audit` table + writers.
- Produces: `GET /admin/audit?host=&tenant=&limit=` (admin only, newest first).

- [ ] **Step 1: Write the failing test**

```js
test("non-admin audit read is 403 with no rows leaked", async () => {
  const r = await api.get("/admin/audit", clientToken);
  expect(r.status).toBe(403);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- audit.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `GET /admin/audit` in `api/src/app.js`**

Filter by host/tenant query params; cap limit at 200; never return secret material (audit rows already exclude it).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- audit.test.js servers.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/src/app.js api/test/audit.test.js
git commit -m "feat: admin audit read endpoint"
```

### Task 4: Angular admin console

**Files:**
- Create: `web/src/app/admin/hosts.component.ts`, `web/src/app/admin/host-detail.component.ts`, `web/src/app/admin/audit.component.ts`
- Modify: `web/src/app/app.routes.ts` (or existing routing)
- Test: `web/test/admin.spec.ts`

**Interfaces:**
- Consumes: `GET /admin/hosts`, `GET /admin/hosts/:id/vms`, existing power endpoints + confirm modal pattern from `power.component.ts`, `GET /admin/audit`.
- Produces: admin routes guarded by `isAdmin`; host cards with reachability + snapshot age; VM rows reusing power buttons; audit table.

- [ ] **Step 1: Write the failing test**

```ts
it("unreachable host shows snapshot age, not live data", () => {
  const v = toHostCard({hostId:"h1", reachable:false, at:Date.now()-11*60*1000, vms:[...]});
  expect(v.banner).toMatch(/11 min old/); expect(v.live).toBe(false);
});
test("admin power creates a normal job the owning client can still see", async () => {
  const j = await api.post(`/servers/${vm}/power`, {action:"restart", idempotencyKey:"a1"}, adminToken);
  expect(j.status).toBe(200);
  const seen = await api.get(`/jobs/${j.body.jobId}`, tenantToken);
  expect(seen.status).toBe(200);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix web test -- admin.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement admin components in `web/src/app/admin/`**

Reuse `PowerComponent` confirm/second-factor flow for admin power buttons. Hide entire section when `!isAdmin` (route guard + `*ngIf`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix web test`
Expected: PASS (existing 20/20 unbroken).

- [ ] **Step 5: Commit**

```bash
git add web/src/app/admin web/test/admin.spec.ts web/src/app/app.routes.ts
git commit -m "feat: admin console hosts vms audit"
```
