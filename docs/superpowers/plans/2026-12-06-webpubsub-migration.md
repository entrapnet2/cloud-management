# Web PubSub Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the NATS transport with Azure Web PubSub behind a transport interface, add per-host token auth and a first-setup health check with auto-fix, and remove NATS — with zero lost power commands.

**Architecture:** Task 1 puts a `Transport` interface in front of the existing NATS publish path with no behavior change. Tasks 2–3 add the Web PubSub transport (SDK send-to-group, Event Handler webhook receiver, negotiate endpoint, agent WebSocket client) as a config-selected alternative. Task 4 adds first setup plus degraded-mode gating. Task 5 migrates hosts in batches and deletes NATS after soak.

**Tech Stack:** TypeScript Node 20, `@azure/web-pubsub` server SDK, plain WebSocket client in agent, MySQL 8, existing Express-style `api/src/app.js` wiring.

**Spec:** `docs/superpowers/specs/2026-12-05-vm-portal-design.md` (2026-12-06 amendment)

## Global Constraints

- One Server row = one VM; one company tenant can mix Hyper-V and Azure VMs.
- Admin accounts restricted to `@globalconnect.com.my` emails enforced at invite + login.
- Login = email code each login unless trusted-device cookie set; JWT short-lived for API.
- Destructive/admin actions require second verification (fresh OTP) + confirmation UI.
- API validates tenant ownership on every call; agents accept only allowlisted commands with validated args.
- Web PubSub access keys live in vault/env, never exposed to clients; agent connections authenticated per host group.
- All state in MySQL; agent step events arrive via Event Handler webhook and are persisted by the API to DB.
- Offline host leaves its job `queued`; retry re-dispatches; per-action idempotency keys make redelivery safe; the API is the only writer to job state.
- Healthy means subscription reachable, hub present, Event Handler URL correct and signed, and one test round-trip succeeding.
- Degraded mode: messaging unhealthy blocks power/provisioning UI but never blocks viewing servers or the admin health page.
- Tier: Free to start (20 connections, 20k messages/day); Standard (~$49/month per unit) is the upgrade path.

## Review Focus

- Host offline when power is clicked: job stays `queued` with a plain "host unreachable" status, retry re-dispatches, no double execution.
- Duplicate webhook delivery of the same step event: second delivery changes nothing (idempotent event apply).
- Forged webhook call with wrong secret: rejected 403 with no state change and an audit entry.
- Expired host token mid-session: agent renegotiates and resumes its group without operator action.
- Setup with valid credentials but missing hub: hub is auto-created, the fix is reported and audited, setup unblocks.

---

### Task 1: Transport interface with NATS adapter (no behavior change)

**Files:**
- Create: `api/src/transport.js`
- Modify: `api/src/power.js`, `api/src/provision.js`
- Test: `api/test/transport.test.js`

**Interfaces:**
- Consumes: existing `publishToHost` call sites in `power.js`, `provision.js`.
- Produces: `createTransport(kind)` -> `{ sendToHost({hostId, message}) }`; `createMemoryTransport()` fake recording sends; `createNatsTransport(natsClient)` wrapping current behavior. Later tasks add `createWebPubSubTransport`.

- [ ] **Step 1: Write the failing test**

```js
test("memory transport records sends per host group", () => {
  const t = createMemoryTransport();
  t.sendToHost({hostId: "host-2", message: {jobId: "j1"}});
  assert.deepStrictEqual(t.sentFor("host-2"), [{jobId: "j1"}]);
});
test("power dispatch uses injected transport, not nats directly", async () => {
  const res = await api.post(`/servers/${vm}/power`, {action: "restart", idempotencyKey: "k1"}, token);
  expect(res.body.jobState).toBe("dispatched");
  expect(memTransport.sentFor("host-1").length).toBe(1);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- transport.test.js`
Expected: FAIL with transport module not defined.

- [ ] **Step 3: Implement `createTransport`, `createMemoryTransport`, `createNatsTransport` in `api/src/transport.js`**

Move the existing NATS publish call verbatim into `createNatsTransport`; wire `power.js`/`provision.js` to accept an injected transport defaulting to the NATS one.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- transport.test.js power.test.js provision.test.js`
Expected: PASS, no behavior change in power/provision suites.

- [ ] **Step 5: Commit**

```bash
git add api/src/transport.js api/src/power.js api/src/provision.js api/test/transport.test.js
git commit -m "feat: transport interface with NATS adapter"
```

### Task 2: Web PubSub transport and Event Handler webhook

**Files:**
- Create: `api/src/webpubsub.js`
- Modify: `api/src/app.js`
- Test: `api/test/webpubsub.test.js`

**Interfaces:**
- Consumes: `createTransport` contract from Task 1; `saveStep`/`setState` job stores.
- Produces: `createWebPubSubTransport(sdkClient)` implementing `sendToHost` via send-to-group `hyperv.{hostId}`; `POST /hooks/webpubsub` verifying the shared secret and applying step events idempotently.

- [ ] **Step 1: Write the failing test**

```js
test("webhook applies step event once despite duplicate delivery", async () => {
  const evt = {jobId: job.id, step: 2, state: "done", nonce: "n1"};
  await postHook(evt, goodSecret); await postHook(evt, goodSecret);
  expect(await stepCount(job.id, 2)).toBe(1);
});
test("webhook with wrong secret changes nothing", async () => {
  const r = await postHook({jobId: job.id, step: 2}, "wrong");
  expect(r.status).toBe(403); expect(await stepCount(job.id, 2)).toBe(0);
});
test("transport send failure leaves job queued for retry", async () => {
  failSends();
  const r = await api.post(`/servers/${vm}/power`, {action: "restart", idempotencyKey: "q9"}, token);
  expect(r.status).toBe(503); expect(r.body.jobState).toBe("queued");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- webpubsub.test.js`
Expected: FAIL with route/module not defined.

- [ ] **Step 3: Implement `createWebPubSubTransport` in `api/src/webpubsub.js` and `POST /hooks/webpubsub` in `api/src/app.js`**

Group name `hyperv.{hostId}`; payload keeps `{jobId, tenantId, serverId, hostId, vmName, action, idempotencyKey}`; deduplicate on `(jobId, step, nonce)`; shared secret from env compared with timing-safe equality.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- webpubsub.test.js power.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/src/webpubsub.js api/src/app.js api/test/webpubsub.test.js
git commit -m "feat: web pubsub transport and event webhook"
```

### Task 3: Negotiate endpoint and agent WebSocket client

**Files:**
- Create: `api/src/negotiate.js`
- Modify: `api/src/app.js`, `agent/src/agent.js`
- Test: `api/test/negotiate.test.js`, `agent/test/agent.test.js`

**Interfaces:**
- Consumes: Web PubSub SDK client from Task 2; `validatePower` allowlist (unchanged).
- Produces: `POST /negotiate {hostId, hostSecret}` -> `{url}` short-lived group-scoped connection URL; agent connects, subscribes to its group, handles power messages, renews before expiry.

- [ ] **Step 1: Write the failing test**

```js
test("negotiate mints group-scoped short-lived url for known host", async () => {
  const r = await api.post("/negotiate", {hostId: "host-1", hostSecret: "s1"}, adminToken);
  expect(r.status).toBe(200);
  expect(r.body.url).toMatch(/hyperv\.host-1/);
});
test("negotiate rejects unknown host", async () => {
  const r = await api.post("/negotiate", {hostId: "nope", hostSecret: "x"}, adminToken);
  expect(r.status).toBe(404);
});
test("agent refetches token on unauthorized and resumes group", async () => {
  expireToken();
  await agent.pollOnce();
  expect(agent.negotiateCalls).toBe(2); expect(agent.group).toBe("hyperv.host-1");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- negotiate.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement `mintHostToken(hostId)` in `api/src/negotiate.js` plus route, and agent WebSocket connect/renew in `agent/src/agent.js`**

Token TTL 6 hours, renew at 5 hours; agent keeps NATS code path behind config flag `TRANSPORT=nats|webpubsub` (default nats until Task 5). PowerShell execution untouched.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- negotiate.test.js` and `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/src/negotiate.js api/src/app.js agent/src/agent.js api/test/negotiate.test.js agent/test/agent.test.js
git commit -m "feat: host token negotiate and agent websocket client"
```

### Task 4: First setup, health check with auto-fix, degraded mode

**Files:**
- Create: `api/src/setup.js`
- Modify: `api/src/app.js`, `web/src/app/setup.component.ts`
- Test: `api/test/setup.test.js`

**Interfaces:**
- Consumes: Web PubSub SDK management calls; tenants/users stores; audit writer.
- Produces: `POST /admin/setup {subscriptionId, tenantId, clientSecret, apiPublicUrl}`; `GET /admin/health`; `setupState` (blocking until healthy); degraded-mode flag consumed by web power components.

- [ ] **Step 1: Write the failing test**

```js
test("setup auto-creates missing hub and unblocks", async () => {
  const r = await api.post("/admin/setup", validCredsNoHub, firstAdminToken);
  expect(r.body.fixed).toContain("hub-created");
  expect(r.body.healthy).toBe(true);
});
test("degraded mode blocks power but allows viewing", async () => {
  forceUnhealthy();
  expect((await api.get("/servers", token)).status).toBe(200);
  expect((await api.post(`/servers/${vm}/power`, {action: "restart", idempotencyKey: "d1"}, token)).status).toBe(503);
});
test("unconfigured instance sends admin to setup", async () => {
  resetSetup();
  expect((await api.get("/admin/health", firstAdminToken)).body.configured).toBe(false);
  expect((await api.post(`/servers/${vm}/power`, {action: "restart", idempotencyKey: "d2"}, token)).status).toBe(503);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- setup.test.js`
Expected: FAIL.

- [ ] **Step 3: Implement setup flow in `api/src/setup.js`**

Validate subscription reachable; check hub exists (create if missing); verify/set Event Handler URL to `{apiPublicUrl}/hooks/webpubsub` with generated secret stored to env/vault; run test round-trip; auto-fix what is fixable, 400 with plain-language error otherwise; audit every fix. `apiPublicUrl` is a required field.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix api test -- setup.test.js servers.test.js power.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add api/src/setup.js api/src/app.js web/src/app/setup.component.ts api/test/setup.test.js
git commit -m "feat: first setup health check with auto-fix"
```

### Task 5: Batch migration, NATS removal, usage reporting

**Files:**
- Modify: `docker-compose.yml`
- Delete: `nats/`, `infra/render-nats-conf.sh`
- Create: `docs/webpubsub-migration.md`
- Test: `infra/test_compose.py`

**Interfaces:**
- Consumes: cutover runbook executed per host batch; usage counters from Task 2 transport.
- Produces: NATS-free compose; runbook doc; `GET /admin/health` reports messages/connections against Free-tier caps.

- [ ] **Step 1: Write the failing test**

```python
def test_compose_has_no_nats():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    assert "nats" not in doc["services"]
    assert "webpubsub" not in doc["services"]  # managed, nothing to run
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest infra/test_compose.py -v`
Expected: FAIL (nats still present).

- [ ] **Step 3: Remove `nats` service, NATS config/template, render script; add usage reporting to health endpoint; write `docs/webpubsub-migration.md` runbook**

Runbook: per-host batch order, verify group join + test round-trip per host, flip `TRANSPORT=webpubsub` per host, soak period, delete fallback. Health reports current connections/messages vs Free caps (20 / 20k/day) with Standard upgrade note.

- [ ] **Step 4: Run tests to verify they pass**

Run: `python3 -m pytest infra/test_compose.py -v` and full `npm --prefix api test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml nats infra docs/webpubsub-migration.md api/test
git commit -m "chore: remove NATS, complete web pubsub cutover"
```
