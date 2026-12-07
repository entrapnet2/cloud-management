# VM Portal Design — 2026-12-05 (amended 2026-12-06, 2026-12-07: Web PubSub only)

> Amendment 2026-12-06: self-hosted NATS is removed. All portal-to-host messaging goes through managed Azure Web PubSub (one hub, one group per Hyper-V host). Rationale: simplify operations — no public messaging port on the VPS, no broker to run, patch, or secure. First setup includes an Azure health check with auto-fix.
>
> Amendment 2026-12-07: NATS never went live and is removed entirely — no adapter, no fallback, no phased cutover. Web PubSub is the single transport; cutover was one all-at-once change.

## Intent and why

Replace a manual 30-minute PowerShell provisioning script (AD VM + RDS VM per client, internal vSwitch, static IPs, domain join, RDS roles, Azure NSG + NAT mapping) with a secure self-serve portal.

Today problems:
- Blind run with `sleep 300/600`, no live progress, no resume — any failure forces restart from scratch.
- Hardcoded admin passwords, service principal secret, tenant ID in script.
- Clients get username/password + IP by hand, no portal, no isolation enforcement.
- No audit trail, destructive commented-out block (`Remove-VM -force`, `Remove-Item -Recurse`) sits in same file.

New system lets clients see only their own servers, restart/power operations and in-browser SSH (Linux) / RDP (Windows), while hiding whether the backend is Hyper-V or Azure. Admins keep placement control, provisioning, and all destructive actions.

## Goals

- Client portal (Angular): invite-by-email, list own VMs only (one Server row = one VM), power up / shutdown / restart, connect in-browser.
- Backend abstraction: one neutral `Server` model per VM (name, plan like Standard-4GB, status, provider hidden). One client company can own a mix of Hyper-V and Azure VMs side by side.
- Hyper-V control path: Angular -> REST API -> Azure Web PubSub (host group message) -> Windows host agent -> Hyper-V PowerShell (allowlist only). Agent replies arrive via Web PubSub Event Handler webhook on the API.
- Azure control path: Angular -> REST API -> Azure SDK directly (same buttons, same model).
- Provisioning as resumable jobs with per-step events, live logs, retry from last good step.
- Secure from day 1 (see Constraints).
- Low cost: single small server, Docker Compose, open-source components.
- Scope for v1: ~50 Hyper-V VMs on Windows Server 2025 hosts plus existing Azure VMs. Tenants are companies (multi-user); one company can mix Hyper-V and Azure VMs.
- Deployment (decided from review, amended 2026-12-06): single internet VPS holds Docker Compose (web/api/mysql/guacamole) — no messaging broker on the VPS. Hyper-V hosts open outbound HTTPS/WebSocket to Azure Web PubSub; clients reach web/API/Guacamole on the VPS. TLS on all public endpoints.
- Provisioning inputs auto-assigned per client like the old script (subnet pool, gateway/.2/.3 pattern generalized, per-client domain, versioned VHD/unattend artifacts, Azure RG/NSG template). Builder implements a small IPAM pool + artifact store rather than hardcoded values.
- Users: admin invites all users (v1, my call); tenant = company. Client-side invites are out of scope for v1.
- Hyper-V hosts: Windows Server 2025, allowed to run agent Windows service with outbound HTTPS access to Azure.
- Both Windows (RDP) and Linux (SSH) VMs are in scope for connect (per your SSH/RDP requirement); provisioning automation v1 targets the Windows AD+RDS pattern, Linux onboard is import-only.

## Non-goals (v1)

- No client self-provisioning / self-delete / reinstall / snapshot management.
- No extra automation consumers on the message path beyond portal + host agents (keep minimal).
- No multi-region, no HA/failover for portal itself.
- No billing/metering, no public signup (invite-only).
- No native mobile apps.

## Anti-goals (failure even if it works)

- Client sees Hyper-V vs Azure distinction, host names, or another tenant's VM.
- Client triggers unrecoverable action (delete, disk wipe, reimage) or raw host command.
- Secrets in code, logs, or frontend; anonymous or unauthenticated access to the messaging path.
- Silent long job with no progress or no resume.
- Admin action without audit record.

## Constraints

- Stack (decided): Angular frontend, TypeScript REST API, Azure Web PubSub (managed, no Docker), MySQL (user choice for cost), Apache Guacamole gateway for in-browser SSH/RDP, Docker Compose for everything except Hyper-V agents.
- Hyper-V agents run as Windows services on each Hyper-V host (cannot be Dockerized), connect outbound via WebSocket to their host group on the Web PubSub hub.
- First setup (decided 2026-12-06): the first admin login presents required Azure credential fields (subscription ID, tenant ID, client secret or connection string). Setup validates the subscription, checks the Web PubSub resource exists and is configured (hub, per-host groups, Event Handler webhook pointing at the API), runs a health check, and auto-fixes what it can (create missing hub, set/correct the Event Handler URL), reporting what it changed. Setup blocks portal use until the messaging path is healthy.
- Auth: JWT (short-lived access) for API; login = email invite + email code each login unless trusted-device cookie set (user requirement: "password sent via email every login unless saved on computer"). Passwords only as fallback if needed; prefer OTP-only.
- Admin accounts restricted to `@globalconnect.com.my` emails (enforced at invite + login).
- Destructive/admin actions require second verification (re-auth / fresh OTP / confirm phrase) + explicit confirmation UI.
- API validates tenant ownership on every call; agents accept only allowlisted commands with validated args; Web PubSub access keys live in vault/env and are never exposed to clients; agent connections are authenticated per host group.
- Audit every power action, login, invite, provisioning step, destructive attempt.
- Secrets via env/vault, never in repo; rotate all secrets currently in old PS script.
- Single-server deployment to start; all state in MySQL; agent step events arrive via the Event Handler webhook and are persisted by the API to DB.

## How it works (decided parts)

### Components

1. `web` (Angular, Docker): login via email code, VM list, detail with status, Connect (Guacamole iframe/canvas), power buttons with confirm modals, activity/job view with live logs. No provider labels.
2. `api` (TypeScript REST, Docker): owns tenants, users, servers, jobs. Endpoints: auth (request-code/verify-code, refresh, trusted-device), servers (list mine / admin list, power actions), jobs (get, logs, retry), admin (invite, assign server to tenant, placement config, first-setup Azure health check). Sends to host groups via Web PubSub SDK; receives agent events via Event Handler webhook; calls Azure SDK for Azure servers.
3. `db` (MySQL 8, Docker volume).
4. `guacamole` (guacd + web, Docker) fronted by API-issued short-lived tokens, per-tenant connection mapping; no direct Guacamole exposure.
5. `hyperv-agent` (Windows service, one per host, not Docker): WebSocket client on its host group, executes allowlisted Hyper-V ops via PowerShell (Get-VM, Start/Stop/Restart-VM graceful + TurnOff only admin with second verification, status), reports step events. Provisioning steps mirror old script but split into idempotent steps with checks (switch exists, VM exists, VHD exists, IP set, domain joined) instead of sleeps.

### Web PubSub hub and groups (decided pattern, details to builder)

- One hub (e.g. `hyperv`), one group per host: `hyperv.{hostId}` for power requests and step events.
- `jobs.{jobId}` progress is fanned out by the API (from webhook events) for websocket/SSE to web — the API remains the only writer to job state.
- All messages carry JWT-derived tenant + actor, jobId, idempotency key.
- Delivery semantics (settled from existing design): no transport-level reply is relied on. A command to an offline host leaves its job `queued`; retry re-dispatches; per-action idempotency keys make redelivery safe. The API is the only writer to job state.
- Webhook wiring (my call): first setup asks for the API's public URL as a required field and registers it as the Event Handler URL; setup generates a shared webhook secret, stores it in vault/env, and Azure signs each delivery with it.
- Tier (my call): start on the Free tier (20 concurrent connections, 20k messages/day — connections scale with host count, only a handful for v1). Setup health check reports usage against these caps; upgrade to Standard (~$49/month per unit) is the documented path when usage grows. Builder validates the math against current Azure pricing before locking it in.

### Provisioning job (from old script)

Steps become: create switch if missing -> create AD VM + attach existing/sysprepped VHD (no inline download in request path) -> set guest IP via integration service -> start -> wait-healthypoll (not fixed sleep) -> rename/join domain -> RDS VM similarly -> install roles -> NAT/NSG for Azure-bridged cases -> assign to tenant -> notify. Each step logs, checkpoints in MySQL, retryable. VHD downloads/unattend staging are pre-baked or separate admin prep jobs, not inline per client.

### First setup and health check (decided 2026-12-06)

On first admin login the portal requires Azure credentials (subscription ID, tenant ID, client secret or connection string) before anything else works. Setup then: verifies the subscription is reachable, checks the Web PubSub resource exists with the expected hub, verifies the Event Handler webhook points at this API instance, and sends a test round-trip. Anything fixable is fixed automatically — missing hub is created, wrong webhook URL is corrected — and every fix is reported and audited. Anything not fixable (bad credentials, missing permissions, quota blocks) stops setup with a plain-language error. A lightweight health endpoint re-runs the read-only checks on demand afterwards.

Decisions (accepted 2026-12-06):
- Degraded mode, not hard block: if the messaging path is unhealthy, clients can still view their servers but power and provisioning controls are disabled behind a banner; admins get the health page. "Healthy" means subscription reachable, hub present, Event Handler URL correct and signed, and one test round-trip succeeding.
- Single transport: Web PubSub only. The system never went live on any other transport, so cutover was a single all-at-once change — no batches, no mixed fleet, no fallback, no soak period, and no transport adapter code remains.
- Agent rollout is manual per host over RDP (assumes five or fewer hosts — revisit if the fleet is bigger).
- Azure side: one pre-created resource group per environment; the setup identity carries a least-privilege role scoped to it (create hub, set event handler, read health).
- Agent auth: short-lived per-host tokens minted by an API negotiate endpoint; the agent proves host identity and renews. No long-lived keys on hosts.

### Client vs admin capabilities

- Client: list own, power up/shutdown/restart own, connect own, view own jobs/logs.
- Admin (`@globalconnect.com.my` only): invite clients, assign/move servers to tenants, set placement (hyperv host vs azure RG), run provisioning, retry jobs, destructive with second verification, view all audit.

## What's left to builder (explicitly not decided)

- Exact TS framework (NestJS vs Express/Fastify) — builder call, recommend NestJS for guards/modules but not mandated.
- DB schema details, Web PubSub hub/group naming and local-dev story (my call: keep messaging behind a transport interface so tests run against an in-memory fake; local dev uses a dev-tier Web PubSub resource), JWT lifetimes, trusted-device cookie duration.
- Guacamole auth wiring (token exchange vs header forward) and RDP/SSH credential vaulting (per-VM service accounts vs per-user AD accounts).
- Email delivery provider (use existing SMTP) and OTP format/expiry.
- Health-check polling intervals replacing sleeps, job timeout values.
- Azure SDK identity (managed identity vs service principal in vault).
- Backup/restore for MySQL, log retention.

## Open risks

- Web PubSub Free tier caps (20 connections, 20k messages/day) must be validated against heartbeat plus job traffic before v1 ships; Standard is the fallback.
- In-browser RDP at scale via Guacamole needs sizing (50 VMs, concurrent sessions low but unknown).
- Old script's VHD download URLs and unattend.xml hosting must be replaced with versioned internal artifacts.
- AD/RDS per-client pattern (two VMs per client) vs single-VM abstraction needs admin UX decision during planning.
