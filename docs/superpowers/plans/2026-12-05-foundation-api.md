# Foundation API Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up repo, Docker Compose, MySQL, NATS, and TypeScript REST API with invite auth, tenant isolation, server inventory, and audit.

**Architecture:** Single VPS Docker Compose runs api, web stub, nats, mysql, guacamole. API owns tenants/companies, users, servers, jobs, audit. JWT short-lived, email OTP login with trusted-device cookie, admin domain gate, ownership checks on every route.

**Tech Stack:** TypeScript Node 20 (NestJS recommended), MySQL 8, NATS 2.x official image, Docker Compose, SMTP for OTP.

**Spec:** `docs/superpowers/specs/2026-12-05-vm-portal-design.md`

## Global Constraints

- One Server row = one VM; one company tenant can mix Hyper-V and Azure VMs.
- Tenants are companies (multi-user); v1 admin invites all users, no client-side invites.
- Admin accounts restricted to `@globalconnect.com.my` emails enforced at invite + login.
- Login = email code each login unless trusted-device cookie set; JWT short-lived for API.
- Destructive/admin actions require second verification + confirmation UI.
- API validates tenant ownership on every call; agents allowlist only; NATS publicly reachable for host dial-out but authenticated + TLS, never anonymous.
- Audit every power action, login, invite, provisioning step, destructive attempt.
- Secrets via env/vault, never in repo; single VPS Docker except Windows agents; TLS on public endpoints.
- Hyper-V hosts: Windows Server 2025 with outbound NATS access.

## Review Focus

- Requesting another tenant's server id returns 404 (not 403) and audits the attempt — IDOR probe must not leak existence.
- Expired JWT is rejected with 401 and no DB write occurs.
- Double power click with same idempotency key creates one job, not two.
- Email OTP brute force beyond 5 tries locks code and requires re-request.
- Invite with non-`@globalconnect.com.my` admin email is rejected at invite time.

---

### Task 1: Repo and Compose skeleton

**Files:**
- Create: `docker-compose.yml`
- Create: `api/Dockerfile`
- Create: `api/package.json`
- Create: `.env.example`
- Test: `infra/test_compose.py`

**Interfaces:**
- Consumes: none.
- Produces: `docker-compose.yml` services `api`, `nats`, `db`, `guacamole` with ports and env names later tasks rely on.

- [ ] **Step 1: Write the failing test**

```python
def test_compose_has_required_services():
    import yaml
    doc = yaml.safe_load(open("docker-compose.yml"))
    assert set(["api","nats","db"]) <= set(doc["services"].keys())
    assert doc["services"]["nats"]["image"].startswith("nats:")
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python3 -m pytest infra/test_compose.py -v`
Expected: FAIL with file not found.

- [ ] **Step 3: Implement `docker-compose.yml`, `api/Dockerfile`, `api/package.json`, `.env.example`**

Compose: `db` mysql:8 with volume, `nats` nats:2 with auth config mount, `api` build ./api port 3000, `guacamole` guacamole/guacd stub. `.env.example` lists MYSQL_*, NATS_URL, NATS_USER, NATS_PASSWORD, JWT_SECRET, SMTP_* with empty values.

- [ ] **Step 4: Run test to verify it passes**

Run: `python3 -m pytest infra/test_compose.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml api/Dockerfile api/package.json .env.example infra/test_compose.py
git commit -m "chore: repo and compose skeleton"
```

### Task 2: Tenancy, users, servers schema + migrations

**Files:**
- Create: `api/src/db/schema.sql`
- Create: `api/src/db/migrate.js`
- Test: `api/test/schema.test.js`

**Interfaces:**
- Consumes: MySQL service from Task 1.
- Produces: tables `tenants(id,name)`, `users(id,tenant_id,email,is_admin,trusted_device_token_hash)`, `servers(id,tenant_id,provider,host_id,vm_name,plan,status)`, `jobs(id,tenant_id,server_id,type,state,current_step,idempotency_key)`, `job_steps(id,job_id,step,state,log)`, `audit(id,tenant_id,actor_id,action,target,at)`.

- [ ] **Step 1: Write the failing test**

```js
test("schema creates tenants/users/servers/jobs/audit", async () => {
  const tables = await listTables();
  expect(tables).toEqual(expect.arrayContaining(["tenants","users","servers","jobs","job_steps","audit"]));
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- schema.test.js`
Expected: FAIL with tables missing.

- [ ] **Step 3: Implement `api/src/db/schema.sql` + `migrate.js` in `api/src/db/`**

Foreign keys: users.tenant_id, servers.tenant_id, jobs.tenant_id/server_id. Unique jobs.idempotency_key. MySQL 8 syntax.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix api test -- schema.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add api/src/db/schema.sql api/src/db/migrate.js api/test/schema.test.js
git commit -m "feat: tenancy servers jobs audit schema"
```

### Task 3: Invite + email-code auth with trusted device

**Files:**
- Create: `api/src/auth.js`
- Modify: `api/src/app.js`
- Test: `api/test/auth.test.js`

**Interfaces:**
- Consumes: users table from Task 2.
- Produces: `POST /auth/request-code {email}`, `POST /auth/verify-code {email,code,trustDevice}`, `POST /auth/refresh`, `requireAuth(req)` returning `{userId,tenantId,isAdmin}`; later tasks consume `requireAuth`.

- [ ] **Step 1: Write the failing test**

```js
test("cannot invite admin outside company domain", async () => {
  const res = await api.post("/admin/invites", {email:"boss@gmail.com", isAdmin:true}, adminToken);
  expect(res.status).toBe(400);
});
test("email code login sets trusted cookie when requested", async () => {
  await api.post("/auth/request-code", {email:"a@client.com"});
  const res = await api.post("/auth/verify-code", {email:"a@client.com", code:lastCode(), trustDevice:true});
  expect(res.status).toBe(200); expect(res.cookies.trusted_device).toBeDefined();
});
test("expired JWT writes nothing", async () => {
  const res = await api.get("/servers", expiredToken());
  expect(res.status).toBe(401); expect(await auditCount("server.list")).toBe(0);
});
test("OTP brute force locks code", async () => {
  await api.post("/auth/request-code", {email:"b@client.com"});
  for (let i=0;i<5;i++) await api.post("/auth/verify-code", {email:"b@client.com", code:"000000"});
  const res = await api.post("/auth/verify-code", {email:"b@client.com", code:lastCode()});
  expect(res.status).toBe(429);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- auth.test.js`
Expected: FAIL with route not defined.

- [ ] **Step 3: Implement `requestCode(email)`, `verifyCode(email,code,trustDevice)`, `requireAuth` in `api/src/auth.js`**

OTP 6-digit, 10-min expiry, 5-try lock, bcrypt hash storage, JWT 15-min access + 7-day refresh, trusted-device 30-day httpOnly cookie. Reject `isAdmin=true` unless email ends `@globalconnect.com.my`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix api test -- auth.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add api/src/auth.js api/src/app.js api/test/auth.test.js
git commit -m "feat: invite email-code auth with trusted device"
```

### Task 4: Server inventory with ownership + audit

**Files:**
- Create: `api/src/servers.js`
- Test: `api/test/servers.test.js`

**Interfaces:**
- Consumes: `requireAuth` from Task 3.
- Produces: `GET /servers` (own tenant only), `GET /servers/:id` (404 if other tenant), `GET /admin/servers`; every read/write writes `audit` row.

- [ ] **Step 1: Write the failing test**

```js
test("tenant B cannot see tenant A server", async () => {
  const res = await api.get(`/servers/${serverOfTenantA}`, tokenOfTenantB);
  expect(res.status).toBe(404);
  expect(await auditCount("server.access-denied")).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix api test -- servers.test.js`
Expected: FAIL

- [ ] **Step 3: Implement `listServers(tenantId)`, `getServer(tenantId,id)` in `api/src/servers.js`**

All queries filter `tenant_id`; cross-tenant returns 404 + audit `server.access-denied`. Response hides `provider`/`host_id` from non-admin.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix api test -- servers.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add api/src/servers.js api/test/servers.test.js
git commit -m "feat: tenant-isolated server inventory with audit"
```
