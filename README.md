# HyperV Manager Portal

One portal where your clients see and manage only their own servers —
restart, power on/off, and remote in from the browser (SSH for Linux,
RDP for Windows). Whether a server lives on your Hyper-V hosts or on
Azure is invisible to them. Destructive actions stay admin-only.

## How the pieces fit

- `web/` — Angular portal clients log into (invite-only, email-code login).
- `api/` — TypeScript REST API: auth, tenant isolation, power jobs, audit.
- `agent/` — small Windows service on each Hyper-V host. Polls Azure Web
  PubSub for power commands and runs allowlisted Hyper-V PowerShell only.
- `api` ↔ `agent` talk through managed **Azure Web PubSub** (one hub, one
  group per host). No broker to host yourself, no inbound ports on hosts.
- `db` — MySQL 8 (Docker volume). `guacd` — in-browser SSH/RDP sessions.
- Everything except the Windows agents runs in Docker Compose on one VPS.

```
client browser -> VPS (web + api + MySQL + guacd) <--> Azure Web PubSub <--> Hyper-V host agent
```

## Where each command runs

Most confusion comes from running a command in the wrong place. Rule:

| Step                        | Run it...                                  |
| --------------------------- | ------------------------------------------ |
| `scripts\Setup-Env.ps1`     | On your own Windows PC, in PowerShell      |
| `docker compose ...`, `curl`| On the VPS over SSH                        |
| Agent install               | On each Hyper-V host, in PowerShell as Admin |
| `az ...` checks             | Anywhere with Azure CLI logged in          |

## Quickstart (15 minutes + Azure)

**1. On your Windows PC — create the config (5 min, PowerShell):**

```powershell
git clone https://github.com/entrapnet2/cloud-management.git hyperv-manager; cd hyperv-manager
powershell -ExecutionPolicy Bypass -File scripts\Setup-Env.ps1
```

It prompts for every value, tells you where each one comes from, and
auto-generates internal secrets (MySQL passwords, JWT key, host secrets).
Only mailbox and Azure names need typing.

**2. On the VPS — start the stack (3 min, SSH):**

```bash
cd hyperv-manager
docker compose up -d --build && docker compose ps
curl http://127.0.0.1:3000/admin/health -H "authorization: Bearer x"
# Expect 401: the API is up, you just have no token yet.
```

Put a reverse proxy with TLS in front (ports 80/443 → loopback 8080/3000).

**3. First admin login — connect Azure (5 min, browser):**

Open the portal, log in as your `@globalconnect.com.my` admin, and fill
in the required Azure fields (subscription, tenant, app credentials,
resource group, service name). The portal validates the subscription,
creates the Web PubSub hub if missing, points the event webhook at
itself, and reports what it fixed. Until this passes, power controls
stay disabled (viewing still works).

**4. On each Hyper-V host — install the agent (2 min per host, Admin PowerShell):**

```powershell
# on the host: run the installer with this host's id + secret (from your .env HOST_SECRETS)
powershell -ExecutionPolicy Bypass -File .\Install-Agent.ps1 -HostId host-1 -HostSecret <that-hosts-secret> -NegotiateUrl https://<portal>/negotiate
# installs to C:\hyperv-agent and registers a SYSTEM task that starts at boot
```

Verify in the portal: the host's VMs appear, and a test restart on a
spare VM completes with live logs.

Full detail for every step: [`docs/setup-guide.md`](docs/setup-guide.md).

## Docs

| File | What it covers |
| ---- | -------------- |
| `docs/setup-guide.md` | Full setup: VPS, Azure, first login, hosts, verify |
| `docs/webpubsub-host-install.md` | Agent install on a Hyper-V host, step by step |
| `docs/webpubsub-migration.md` | Cutover note (NATS was removed before go-live) |
| `docs/security-tls.md` | TLS/proxy expectations and what is never exposed |
| `docs/superpowers/specs/2026-12-05-vm-portal-design.md` | The approved design this repo implements |

## Operating notes

- Clients can power up / shut down / restart / connect to their own VMs
  only. Delete, reinstall, and provisioning are admin-only with a second
  verification step, and everything is audited.
- Free-tier Web PubSub (20 connections, 20k messages/day) fits v1;
  `GET /admin/health` reports usage against the caps. Standard is the
  documented upgrade path.
- Never commit `.env`. Rotate the sample secrets if they were ever pasted
  anywhere — the old provisioning script era is over.
