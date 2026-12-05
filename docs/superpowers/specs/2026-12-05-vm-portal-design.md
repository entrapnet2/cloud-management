# VM Portal Design — 2026-12-05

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
- Hyper-V control path: Angular -> REST API -> NATS -> Windows host agent -> Hyper-V PowerShell (allowlist only).
- Azure control path: Angular -> REST API -> Azure SDK directly (same buttons, same model).
- Provisioning as resumable jobs with per-step events, live logs, retry from last good step.
- Secure from day 1 (see Constraints).
- Low cost: single small server, Docker Compose, open-source components.
- Scope for v1: ~50 Hyper-V VMs on Windows Server 2025 hosts plus existing Azure VMs. Tenants are companies (multi-user); one company can mix Hyper-V and Azure VMs.
- Deployment (decided from review): single internet VPS holds Docker Compose (web/api/nats/mysql/guacamole). NATS is publicly reachable with auth so Hyper-V hosts dial out to it; clients reach web/API/Guacamole on the VPS. TLS on all public endpoints.
- Provisioning inputs auto-assigned per client like the old script (subnet pool, gateway/.2/.3 pattern generalized, per-client domain, versioned VHD/unattend artifacts, Azure RG/NSG template). Builder implements a small IPAM pool + artifact store rather than hardcoded values.
- Users: admin invites all users (v1, my call); tenant = company. Client-side invites are out of scope for v1.
- Hyper-V hosts: Windows Server 2025, allowed to run agent Windows service with outbound NATS access.
- Both Windows (RDP) and Linux (SSH) VMs are in scope for connect (per your SSH/RDP requirement); provisioning automation v1 targets the Windows AD+RDS pattern, Linux onboard is import-only.

## Non-goals (v1)

- No client self-provisioning / self-delete / reinstall / snapshot management.
- No extra automation consumers on the bus beyond portal + host agents (keep minimal).
- No multi-region, no HA/failover for portal itself.
- No billing/metering, no public signup (invite-only).
- No native mobile apps.

## Anti-goals (failure even if it works)

- Client sees Hyper-V vs Azure distinction, host names, or another tenant's VM.
- Client triggers unrecoverable action (delete, disk wipe, reimage) or raw host command.
- Secrets in code, logs, or frontend; unauthenticated NATS subject reachable.
- Silent long job with no progress or no resume.
- Admin action without audit record.

## Constraints

- Stack (decided): Angular frontend, TypeScript REST API, real NATS (Docker), MySQL (user choice for cost), Apache Guacamole gateway for in-browser SSH/RDP, Docker Compose for everything except Hyper-V agents.
- Hyper-V agents run as Windows services on each Hyper-V host (cannot be Dockerized), subscribe to host-specific NATS subjects.
- Auth: JWT (short-lived access) for API; login = email invite + email code each login unless trusted-device cookie set (user requirement: "password sent via email every login unless saved on computer"). Passwords only as fallback if needed; prefer OTP-only.
- Admin accounts restricted to `@globalconnect.com.my` emails (enforced at invite + login).
- Destructive/admin actions require second verification (re-auth / fresh OTP / confirm phrase) + explicit confirmation UI.
- API validates tenant ownership on every call; agents accept only allowlisted commands with validated args; NATS publicly reachable for host dial-out but authenticated + TLS, never anonymous.
- Audit every power action, login, invite, provisioning step, destructive attempt.
- Secrets via env/vault, never in repo; rotate all secrets currently in old PS script.
- Single-server deployment to start; all state in MySQL; NATS streaming of job events persisted via API to DB.

## How it works (decided parts)

### Components

1. `web` (Angular, Docker): login via email code, VM list, detail with status, Connect (Guacamole iframe/canvas), power buttons with confirm modals, activity/job view with live logs. No provider labels.
2. `api` (TypeScript REST, Docker): owns tenants, users, servers, jobs. Endpoints: auth (request-code/verify-code, refresh, trusted-device), servers (list mine / admin list, power actions), jobs (get, logs, retry), admin (invite, assign server to tenant, placement config). Publishes to NATS, subscribes to results; calls Azure SDK for Azure servers.
3. `nats` (official NATS image, Docker, auth enabled, single instance v1).
4. `db` (MySQL 8, Docker volume).
5. `guacamole` (guacd + web, Docker) fronted by API-issued short-lived tokens, per-tenant connection mapping; no direct Guacamole exposure.
6. `hyperv-agent` (Windows service, one per host, not Docker): NATS subscriber, executes allowlisted Hyper-V ops via PowerShell (Get-VM, Start/Stop/Restart-VM graceful + TurnOff only admin with second verification, status), reports step events. Provisioning steps mirror old script but split into idempotent steps with checks (switch exists, VM exists, VHD exists, IP set, domain joined) instead of sleeps.

### NATS subjects (decided pattern, details to builder)

- `hyperv.{hostId}.power` (request), `hyperv.{hostId}.events` (progress), `hyperv.{hostId}.status`.
- `jobs.{jobId}.steps` for provisioning progress consumed by API for websocket/SSE to web.
- All messages carry JWT-derived tenant + actor, jobId, idempotency key.

### Provisioning job (from old script)

Steps become: create switch if missing -> create AD VM + attach existing/sysprepped VHD (no inline download in request path) -> set guest IP via integration service -> start -> wait-healthypoll (not fixed sleep) -> rename/join domain -> RDS VM similarly -> install roles -> NAT/NSG for Azure-bridged cases -> assign to tenant -> notify. Each step logs, checkpoints in MySQL, retryable. VHD downloads/unattend staging are pre-baked or separate admin prep jobs, not inline per client.

### Client vs admin capabilities

- Client: list own, power up/shutdown/restart own, connect own, view own jobs/logs.
- Admin (`@globalconnect.com.my` only): invite clients, assign/move servers to tenants, set placement (hyperv host vs azure RG), run provisioning, retry jobs, destructive with second verification, view all audit.

## What's left to builder (explicitly not decided)

- Exact TS framework (NestJS vs Express/Fastify) — builder call, recommend NestJS for guards/modules but not mandated.
- DB schema details, NATS auth scheme (NKeys vs user/pass), JWT lifetimes, trusted-device cookie duration.
- Guacamole auth wiring (token exchange vs header forward) and RDP/SSH credential vaulting (per-VM service accounts vs per-user AD accounts).
- Email delivery provider (use existing SMTP) and OTP format/expiry.
- Health-check polling intervals replacing sleeps, job timeout values.
- Azure SDK identity (managed identity vs service principal in vault).
- Backup/restore for MySQL, log retention.

## Open risks

- In-browser RDP at scale via Guacamole needs sizing (50 VMs, concurrent sessions low but unknown).
- Old script's VHD download URLs and unattend.xml hosting must be replaced with versioned internal artifacts.
- AD/RDS per-client pattern (two VMs per client) vs single-VM abstraction needs admin UX decision during planning.
