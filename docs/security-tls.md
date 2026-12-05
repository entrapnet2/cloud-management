# TLS story (v1)

All public endpoints terminate TLS on the VPS reverse proxy
(single-server deployment: one internet VPS holds Docker Compose with
`web`/`api`/`nats`/`mysql`/`guacamole`; Hyper-V hosts dial out to it).

## What is public and why

- **NATS 4222 (public, authenticated + TLS-terminating proxy in front).**
  Hyper-V hosts run the agent as a Windows service with outbound-only
  network access: they dial out to this VPS, so 4222 must be reachable
  from those hosts. It is the only port that must accept non-loopback
  traffic. Credentials come from `.env` via `infra/render-nats-conf.sh`
  (never committed); the proxy in front terminates TLS so credentials
  and job payloads are never plaintext on the wire.
- **HTTPS 443 (reverse proxy, Let's Encrypt or equivalent).** Forwards to
  loopback-bound `web` (8080) and `api` (3000). This is the only way
  clients reach the portal: JWTs travel as bearer tokens, OTP codes and
  connect tokens travel in POST bodies — all require TLS.
- **Everything else is loopback-only or unpublished:**
  - `api` 3000 → `127.0.0.1:3000` (compose publish). The proxy forwards
    here; never publish the API directly.
  - `web` 80 → `127.0.0.1:8080`. Same proxy story.
  - `db` 3306 → `127.0.0.1:3306` for local dev only. On the VPS remove
    the publish entirely (the api reaches db over the compose network) or
    keep loopback for admin tunnels. Never publish 3306 publicly.
  - `guacd` 4822 → not published at all (`expose` only). guacd speaks
    its own daemon protocol; browsers never dial it directly. The API
    issues short-lived connect tokens and the Guacamole client redeems
    them via `POST /guacamole/tunnel`; the tunnel layer dials guacd over
    the compose network.
  - NATS monitoring 8222 → `127.0.0.1:8222` for local dev; do not publish
    it on the VPS.

## Debug ports

No debug/pprof ports are published. Anything added later (profilers,
admin consoles) must be loopback-bound in compose and absent on the VPS
unless fronted by the same TLS proxy with auth.

## Certificates and rotation

- Terminate with the VPS reverse proxy (nginx/caddy/traefik, operator's
  call) with automated renewal (e.g. Let's Encrypt). The compose files
  intentionally contain no certificate material.
- Rotate every secret currently in the old PowerShell script (admin
  passwords, service principal secret, tenant id) before first deploy —
  none of them may appear in the repo, `.env`, or logs.
- MySQL links: stock MySQL 8 uses `caching_sha2_password`, which needs an
  RSA public-key fetch on plaintext links. Compose sets
  `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL` only for local/dev networks; keep it
  off wherever TLS is available (see `api/src/db/migrate.js`).

## Non-goals

Mutual TLS between compose services and NATS-native TLS (instead of a
terminating proxy) are explicitly deferred: the proxy story above is the
v1 bar, and `docker compose config` must show no publicly-published
debug or database ports.
