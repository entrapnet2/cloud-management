# Setup guide: from empty VPS to healthy portal

This guide takes a fresh VPS and Azure subscription to a working portal
with at least one host agent reporting. Every command below runs as
written except the secret values and IDs, which you copy from your own
Azure portal and from the mint commands in the steps.

## 1. Prerequisites

- An Azure subscription (ID + tenant ID from Microsoft Entra ID ->
  Overview) and a **pre-created resource group**, e.g.
  `vm-portal-prod` in `eastus`.
- A least-privilege app registration for setup: create one in Entra ID,
  add a client secret, and grant it a custom role (or `Contributor`)
  **scoped to `vm-portal-prod` only**. Setup needs, inside that group
  and nothing else: create the Web PubSub service, set its Event
  Handler, read health.
- A VPS (Ubuntu 24.04, 2 vCPU / 4 GB is enough for v1) with Docker
  Engine + the compose plugin, ports 80/443 reachable, and a DNS name
  pointing at it — this guide uses `https://portal.globalconnect.com.my`.
- A reverse proxy on the VPS terminating TLS and forwarding `/` to
  `127.0.0.1:8080` (web) and `/api/*` (or your API prefix) to
  `127.0.0.1:3000` (api). The compose files publish loopback only.

## 2. Deploy the stack

```bash
git clone https://github.com/entrapnet2/cloud-management.git hyperv-manager && cd hyperv-manager
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:3000/admin/health -H "authorization: Bearer x"
# Expect 401 (the API is up; you just have no token yet).
```

Fill in `.env` with the prompting script (run it in PowerShell on your
machine — each value explains where to find it, secrets are never echoed,
and internal secrets like MySQL passwords, the JWT key, and host secrets
are auto-generated when empty). Re-running keeps existing values:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\Setup-Env.ps1
```

Prefer editing by hand instead? Copy `.env.example` to `.env` and fill
in: MYSQL_*, JWT_SECRET (32+ random hex chars), SMTP_*,
HOST_SECRETS (step 5), WEBPUBSUB_* (step 4 fills most of these).
After either path, restart the stack so the API picks it up:
`docker compose up -d --build`.

The API is unconfigured at this point: power and provisioning answer
503 until setup succeeds (degraded mode, step 4).

## 3. Bootstrap the first admin and log in

Admins must use `@globalconnect.com.my` mail. The very first admin is
created server-side (never over HTTP):

```bash
docker compose exec api node -e "
const { createAuth } = require('./src/auth');
const { createPool, createMysqlStore } = require('./src/db/mysql-store');
(async () => {
  const pool = createPool();
  const auth = createAuth({ store: createMysqlStore(pool) });
  const admin = await auth.invite(
    { email: 'admin@globalconnect.com.my', isAdmin: true, tenantId: 1 },
    { userId: null });
  console.log('invited', admin.email);
  await pool.end();
})();
"
```

Log in with the email-code flow (no passwords in v1):

```bash
# 1. Request a code (arrives by SMTP).
curl -X POST https://portal.globalconnect.com.my/auth/request-code \
  -H 'content-type: application/json' \
  -d '{"email":"admin@globalconnect.com.my"}'
# 2. Redeem it (code from the mailbox; add "trustDevice":true on a
#    managed laptop to skip the code next time via the trusted cookie).
curl -X POST https://portal.globalconnect.com.my/auth/verify-code \
  -H 'content-type: application/json' \
  -d '{"email":"admin@globalconnect.com.my","code":"123456"}'
# -> {"accessToken":"...","refreshToken":"..."}
export ADMIN_TOKEN=<accessToken from above>
```

Further admins and clients are invited by this admin over HTTP
(`POST /admin/invites`); clients can be any email, admins must be
`@globalconnect.com.my`.

## 4. First setup: connect Azure (required fields)

As the admin, post all four fields — every one is required:

```bash
curl -X POST https://portal.globalconnect.com.my/admin/setup \
  -H "authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "subscriptionId": "00000000-0000-0000-0000-000000000000",
    "tenantId": "00000000-0000-0000-0000-000000000000",
    "clientSecret": "the Entra app client secret from step 1",
    "apiPublicUrl": "https://portal.globalconnect.com.my"
  }'
```

What setup verifies, in order: the subscription is reachable with the
given credentials; the Web PubSub service exists in the pre-created
resource group; the hub exists; the Event Handler URL on the hub
points at `{apiPublicUrl}/hooks/webpubsub?secret=<hookSecret>`; a
signed round-trip delivery succeeds.

What setup auto-fixes and reports in the `fixed` array: a missing hub
is created (`hub-created`); a wrong or missing Event Handler URL is
corrected; a fresh hook secret is minted and stored. Anything it cannot
fix (bad credentials, missing permissions, quota blocks) fails with
400 and a plain-language error, and the instance stays degraded.

## 5. Install a host agent (repeat per host)

On the API server or your workstation, mint one secret per host:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Add each pair server-side and restart the API:

```bash
# In .env (JSON form; CSV host:secret form also works):
HOST_SECRETS='{"host-1":"<hex from above>"}'
docker compose restart api
```

On the Windows host (`host-1`), set three values — Credential
Manager preferred, else an `agent.env` file readable only by the
service account — and start the agent:

```powershell
$env:HOST_SECRET = "<same hex>"
$env:NEGOTIATE_URL = "https://portal.globalconnect.com.my/negotiate"
$env:HYPERV_HOST_ID = "host-1"
node C:\hyperv-agent\src\agent.js
```

Verify the group join and the round-trip:

```bash
# From the operator machine: negotiate must mint a group-scoped URL.
curl -X POST https://portal.globalconnect.com.my/negotiate \
  -H 'content-type: application/json' \
  -d '{"hostId":"host-1","hostSecret":"<same hex>"}'
# -> {"url":"wss://...","group":"hyperv.host-1","expiresInSec":21600}
```

The agent log must show
`hyperv agent: host host-1, group hyperv.host-1 (webpubsub)`.
Then dispatch a real power job for one VM on `host-1`
(`POST /servers/:id/power` with an `idempotencyKey`) and confirm
`GET /jobs/:id/logs` shows the step — that proves the full loop:
API -> host group -> agent -> PowerShell -> Event Handler -> API.
A `403 invalid credentials` from `/negotiate` means the host secret is
wrong; a `503` means Azure or config is down — fix before proceeding.

## 6. Confirm healthy

```bash
curl https://portal.globalconnect.com.my/admin/health \
  -H "authorization: Bearer $ADMIN_TOKEN"
```

Healthy means `configured: true, healthy: true, degraded: false`,
plus a `usage` block with the Free-tier caps:

```json
{"configured":true,"healthy":true,"degraded":false,
 "usage":{"tier":"Free","sku":"Free","transport":"webpubsub",
 "connections":1,"connectionsCap":20,"messagesSent":42,
 "messagesCapPerDay":20000,
 "upgradeNote":"Free tier caps: 20 concurrent connections, 20,000 messages/day. ..."}}
```

Non-admin callers get the same shape minus the repair detail in
`lastError` (Azure names never leak to clients).

## 7. Degraded mode

While setup is unconfigured or unhealthy, viewing stays available
(`GET /servers`, `GET /jobs/:id`, health) but dispatch paths answer
503 with `{ error, message, degraded: true }` and a `<scope>.degraded`
audit row: power, provision, and job retry are blocked. Admins see the
health page with the failing check; fix the cause and re-run
`POST /admin/setup`.

## 8. Free-tier caps and the Standard upgrade path

The Free tier allows 20 concurrent connections and 20,000 messages
per day. Connections scale with host count (each online host holds
about 1 WebSocket; v1 is a handful of hosts). `messagesSent` on the
health response counts group sends plus API-side fan-out since boot.

Upgrade when connections approach 20 or daily messages approach
20,000: change the Web PubSub service to the Standard tier in the
Azure portal, set `WEBPUBSUB_SKU=Standard_S1` in `.env`, and re-run
`POST /admin/setup` to verify. On Standard, monitor connection and
message counts in the Azure portal and raise the unit count as usage
grows.
