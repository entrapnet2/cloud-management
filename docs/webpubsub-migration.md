# Web PubSub cutover runbook (all-at-once flag flip)

Azure Web PubSub is the only transport. The NATS service is gone from
`docker-compose.yml`, no `NATS_*` remains in the API environment, and the
cutover is a single global flag flip — **per-host batches and mixed fleets
are not possible**: there is one shared transport selection, so the first
host to flip and the last host to flip see the same control plane. Every
host moves together, in one change window.

## Preconditions

- `POST /admin/setup` is healthy (`GET /admin/health`: `configured`,
  `healthy`, not `degraded`).
- `HOST_SECRETS` has one secret per host (JSON or `host:secret` CSV);
  each host's secret is installed next to its agent (`HOST_SECRET`).
- The API serves `wss`-capable HTTPS at `apiPublicUrl` (the Event Handler
  URL `…/hooks/webpubsub?secret=…` is already set on the hub by setup,
  verified signed by the setup round trip).

## Cutover (one window, all hosts)

1. **Verify group join on a canary host.** On one host, set
   `NEGOTIATE_URL=https://<api>/negotiate` and confirm
   `POST /negotiate` mints a URL for group `hyperv.{hostId}`
   (see `docs/webpubsub-host-install.md`). A `403 invalid credentials`
   means the host secret is wrong; a `503` means Azure/config is down —
   do not proceed on either.
2. **Test round-trip on the canary.** With that host's agent on
   `TRANSPORT=webpubsub`, dispatch a no-op power job for one VM on the
   canary host and confirm the step event lands via the Event Handler
   (`GET /jobs/:id/logs` shows the step).
3. **Flip `TRANSPORT=webpubsub` on every host at once**
   (`$env:TRANSPORT = "webpubsub"`, restart each agent service). There is
   no mixed fleet: the API-side NATS adapter (`createNatsTransport`) is
   retained in code only as an unwired rollback path, not as a live
   fallback for unflipped hosts.
4. **Watch `GET /admin/health`.** `usage` reports this process's
   `messagesSent` plus the Free-tier caps (`connectionsCap: 20`,
   `messagesCapPerDay: 20000`) and a Standard upgrade note. If either
   approaches its cap, upgrade the Web PubSub service to Standard
   (`WEBPUBSUB_SKU=Standard_S1`) and re-run `POST /admin/setup`.

## Rollback

The cutover is one flag, so rollback is one flag plus compose history:
set `TRANSPORT=nats` back on the hosts and re-add the `nats` service to
`docker-compose.yml` from git history (`git log -- docker-compose.yml`) —
no code change needed. The API-side `createNatsTransport` adapter is
still in the tree for exactly this path.

## Webhook secret: rotation and redaction

The Event Handler URL carries the hook secret as a `?secret=` query
param, and the API also accepts it via the `x-webpubsub-secret` header.
Azure-side authenticated headers are not available: the installed
`@azure/arm-webpubsub` SDK (v1.2.0) models Event Handler auth as
`UpstreamAuthSettings` with type `None`/`ManagedIdentity` only — no
custom header auth — so the signed query param stays the primary
credential and the header stays an accepted fallback for deliveries
that strip the query string.

- **Rotation:** re-run `POST /admin/setup`. Every setup mints a fresh
  hook secret, registers the re-signed handler URL, and verifies it with
  the signed round-trip check before committing. The old secret stops
  verifying as soon as the new setup commits.
- **Redaction:** the secret is never echoed in setup responses, never
  written to audit rows, and never logged (verification failures log
  only the check name). Do not paste handler URLs into tickets or chat;
  re-run setup if one leaks.

## Post-cutover follow-up (NOT this task)

Only after a clean soak on `TRANSPORT=webpubsub` everywhere:

- Delete the NATS adapter (`createNatsTransport`) in `api/src/transport.js`
  and the `nats` pass-through options in `api/src/power.js` /
  `api/src/provision.js`.
- Narrow the agent's accepted `TRANSPORT` values to `webpubsub` only
  (remove the `nats` rollback value in `agent/src/agent.js`).
