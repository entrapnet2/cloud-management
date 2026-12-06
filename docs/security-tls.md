# TLS story (v1)

All public endpoints terminate TLS on the VPS reverse proxy
(single-server deployment: one internet VPS holds Docker Compose with
`web`/`api`/`mysql`/`guacamole`; Hyper-V hosts dial out to it).

## What is public and why

- **Outbound-only host transport (HTTPS/WSS to Azure Web PubSub).**
  Hyper-V hosts run the agent as a Windows service with outbound-only
  network access: they open outbound HTTPS to this VPS
  (`POST /negotiate`, `POST /hooks/webpubsub` transits the Event
  Handler path) and outbound WSS to Azure Web PubSub for group
  messaging. No inbound host port exists on either side — the VPS
  accepts no connections from hosts, and Azure delivers group messages
  down each host's already-open outbound socket. There is nothing to
  publish for hosts: no 4222, no custom port, no credential-bearing
  listener. Host credentials (per-host `HOST_SECRET` for negotiate,
  the shared hook secret for the Event Handler) travel only over TLS.
- **HTTPS 443 (reverse proxy, Let's Encrypt or equivalent).** Forwards to
  loopback-bound `web` (8080) and `api` (3000). This is the only way
  clients reach the portal: JWTs travel as bearer tokens, OTP codes and
  connect tokens travel in POST bodies — all require TLS. It is also
  the only inbound port on the VPS: Azure's Event Handler deliveries
  arrive here (validated against the hook secret) alongside browsers.
- **Everything else is loopback-only or unpublished:**
  - `api` 3000 → `127.0.0.1:3000` (compose publish). The proxy forwards
    here; never publish the API directly.
  - `web` 80 → `127.0.0.1:8080`. Same proxy story.
  - `db` 3306 → `127.0.0.1:3306` for local dev only. On the VPS remove
    the publish entirely (the api reaches db over the compose network)
    or keep loopback for admin tunnels. Never publish 3306 publicly.
  - `guacd` 4822 → not published at all (`expose` only). guacd speaks
    its own daemon protocol; browsers never dial it directly. The API
    issues short-lived connect tokens and the Guacamole client redeems
    them via `POST /guacamole/tunnel`; the tunnel layer dials guacd over
    the compose network.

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

Mutual TLS between compose services is explicitly deferred: the proxy
story above is the v1 bar, and `docker compose config` must show no
publicly-published debug or database ports.
