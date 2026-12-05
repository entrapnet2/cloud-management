# Control Plane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Power operations fan out to Hyper-V via NATS agent or Azure directly with idempotent jobs and live events.

**Architecture:** API publishes `hyperv.{hostId}.power` requests with idempotency keys; Windows Server 2025 agent service subscribes, runs allowlisted PowerShell, publishes step events; API persists to MySQL and streams to web. Azure path calls Azure SDK in API with same job model.

**Tech Stack:** Node 20 NATS client (`nats.js`), Windows service (`node-windows`), PowerShell Hyper-V module, Azure SDK for JS.

**Spec:** `docs/superpowers/specs/2026-12-05-vm-portal-design.md`

## Global Constraints

- One Server row = one VM; restart/shutdown/power applies to that single VM only.
- API validates tenant ownership before any NATS publish or Azure call.
- Agents accept only allowlisted commands with validated args; NATS auth + TLS.
- Idempotency key per power click; double click creates one job.
- Audit every power action; destructive TurnOff/admin paths need second verification.
- NATS subjects: `hyperv.{hostId}.power`, `hyperv.{hostId}.events`, `jobs.{jobId}.steps`.

## Review Focus

- Power request for another tenant's server is rejected before NATS publish and audited.
- NATS down returns 503 with job state `queued`, retry resumes without duplicate VM action.
- `vm_name` with shell metachars is rejected by allowlist validation, never passed to PowerShell.
- Azure failure surfaces provider-neutral error, never leaks subscription/RG names to clients.
- TurnOff without fresh second-verification token is rejected even with valid JWT.

---

### Task 1: Power job endpoints with idempotency

**Files:**
- Create: `api/src/power.js`
- Modify: `api/src/app.js`
- Test: `api/test/power.test.js`

**Interfaces:**
- Consumes: `requireAuth` + servers from foundation plan.
- Produces: `POST /servers/:id/power {action, idempotencyKey}` -> `{jobId}`, `GET /jobs/:id`, `GET /jobs/:id/logs`; publishes NATS `hyperv.{hostId}.power` or calls Azure branch.

- [ ] **Step 1: Write the failing test**

```js
test("double click same key makes one job", async () => {
  const k = "idem-123";
  const a = await api.post(`/servers/${vm}/power`, {action:"restart", idempotencyKey:k}, token);
  const b = await api.post(`/servers/${vm}/power`, {action:"restart", idempotencyKey:k}, token);
  expect(a.body.jobId).toBe(b.body.jobId);
});
test("cross-tenant power is 404 and no NATS publish", async () => {
  const res = await api.post(`/servers/${otherTenantVm}/power`, {action:"restart", idempotencyKey:"x"}, tokenB);
  expect(res.status).toBe(404); expect(publishedSubjects()).toEqual([]);
});
test("NATS down queues job for retry", async () => {
  dropNats();
  const r = await api.post(`/servers/${vm}/power`, {action:"restart", idempotencyKey:"q1"}, token);
  expect(r.status).toBe(503); expect(r.body.jobState).toBe("queued");
});
test("azure error stays neutral", async () => {
  const r = await api.post(`/servers/${azureVm}/power`, {action:"restart", idempotencyKey:"az1"}, token);
  if (r.status !== 200) expect(r.body.message).not.toMatch(/subscription|resource group|rg-/i);
});
test("turnoff without second factor is rejected", async () => {
  const r = await api.post(`/servers/${vm}/power`, {action:"turnoff", idempotencyKey:"t1"}, token);
  expect(r.status).toBe(403);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- power.test.js`
Expected: FAIL

- [ ] **Step 3: Implement `requestPower(tenantId,serverId,action,idempotencyKey)` in `api/src/power.js`**

Allowed actions client: `restart,shutdown,poweron`; `turnoff` admin + second-verification header only. Insert job `queued`, publish NATS for `provider=hyperv`, call Azure SDK stub for `provider=azure` with neutral errors.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix api test -- power.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add api/src/power.js api/src/app.js api/test/power.test.js
git commit -m "feat: idempotent power jobs with tenant gate"
```

### Task 2: Hyper-V Windows agent allowlist

**Files:**
- Create: `agent/package.json`
- Create: `agent/src/agent.js`
- Create: `agent/src/allowlist.js`
- Test: `agent/test/allowlist.test.js`

**Interfaces:**
- Consumes: NATS subjects from Task 1.
- Produces: agent subscribing `hyperv.{hostId}.power`, publishing `hyperv.{hostId}.events` + `jobs.{jobId}.steps`.

- [ ] **Step 1: Write the failing test**

```js
test("rejects shell injection in vm_name", () => {
  expect(() => validatePower({vmName:'a; Remove-VM x', action:'restart'})).toThrow(/invalid vm/);
});
test("rejects unknown action", () => {
  expect(() => validatePower({vmName:'web-01', action:'delete'})).toThrow();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- allowlist.test.js`
Expected: FAIL

- [ ] **Step 3: Implement `validatePower({vmName,action})` in `agent/src/allowlist.js` + subscriber in `agent/src/agent.js`**

Regex `^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$` for vmName, enum actions, no string shell — spawn `powershell.exe -NoProfile -Command` with array args only. Publish `started/progress/done/error` events with jobId.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix agent test -- allowlist.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add agent/package.json agent/src/agent.js agent/src/allowlist.js agent/test/allowlist.test.js
git commit -m "feat: hyperv agent with allowlist validation"
```

### Task 3: Provisioning job runner with resume

**Files:**
- Create: `api/src/provision.js`
- Test: `api/test/provision.test.js`

**Interfaces:**
- Consumes: jobs tables + NATS events from Tasks 1-2.
- Produces: `POST /admin/provision {tenantId,clientKey,domain}` creating stepped job; `POST /jobs/:id/retry` resumes from last good step.

- [ ] **Step 1: Write the failing test**

```js
test("failed provision resumes from last good step", async () => {
  const job = await api.post("/admin/provision", {tenantId, clientKey:"ntpm", domain:"ntpm.local"}, adminToken);
  await failStep(job.id, 2);
  const r = await api.post(`/jobs/${job.id}/retry`, {}, adminToken);
  expect(r.body.resumedFromStep).toBe(2);
  expect(executedSteps(job.id)).not.toContain(1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- provision.test.js`
Expected: FAIL

- [ ] **Step 3: Implement step state machine in `api/src/provision.js`**

Steps: ensure-switch -> create-vm -> attach-vhd -> set-ip -> start -> health-poll -> domain-join. Each checks existence first (idempotent), writes `job_steps`, auto-assigns subnet/domain from pool per clientKey.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix api test -- provision.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add api/src/provision.js api/test/provision.test.js
git commit -m "feat: resumable provisioning jobs"
```
