# Web PubSub migration runbook (Task 5: batch cutover)

The NATS service is gone from `docker-compose.yml`; Azure Web PubSub is the
only transport. Hosts cut over in verified batches with the NATS adapter in
`api/src/transport.js` kept as a config fallback until the soak completes.

## Preconditions

- `POST /admin/setup` is healthy (`GET /admin/health`: `configured`,
  `healthy`, not `degraded`).
- `HOST_SECRETS` has one secret per host (JSON or `host:secret` CSV);
  each host's secret is installed next to its agent (`HOST_SECRET`).
- The API serves `wss`-capable HTTPS at `apiPublicUrl` (the Event Handler
  URL `…/hooks/webpubsub?secret=…` is already set on the hub by setup).

## Per-host batch order

Migrate in small batches (first batch: 1 canary host, then halves).

For each host in the batch:

1. **Verify group join.** On the host, set `NEGOTIATE_URL=https://<api>/negotiate`
   and confirm `POST /negotiate` mints a URL for group `hyperv.{hostId}`
   (see `docs/webpubsub-host-install.md`). A `403 invalid credentials`
   means the host secret is wrong; a `503` means Azure/config is down —
   do not proceed on either.
2. **Test round-trip.** With the agent on `TRANSPORT=webpubsub`, dispatch a
   no-op power job for one VM on that host and confirm the step event lands
   via the Event Handler (`GET /jobs/:id/logs` shows the step).
3. **Flip `TRANSPORT=webpubsub`** on the host (`$env:TRANSPORT = "webpubsub"`,
   restart the agent service). Keep `TRANSPORT=nats` on all not-yet-migrated
   hosts — the API-side NATS adapter (`createNatsTransport`) is still the
   fallback for them until the soak completes.
4. **Watch `GET /admin/health`.** `usage` reports this process's
   `messagesSent` plus the Free-tier caps (`connectionsCap: 20`,
   `messagesCapPerDay: 20000`) and a Standard upgrade note. If either
   approaches its cap, upgrade the Web PubSub service to Standard
   (`WEBPUBSUB_SKU=Standard_S1`) and re-run `POST /admin/setup` before the
   next batch.

## Soak period

After the last host flips, soak **7 days** on `TRANSPORT=webpubsub`
everywhere with the NATS adapter code still present but unwired (no `nats`
service in compose, no `NATS_*` in the API environment). If a host must roll
back mid-soak, set it back to `TRANSPORT=nats` and re-add the compose
`nats` service from git history (`git log -- docker-compose.yml`) —
no code change needed.

## Delete the fallback (post-soak follow-up, NOT this task)

Only after a clean soak:

- Delete the NATS adapter (`createNatsTransport`) in `api/src/transport.js`
  and the `nats` pass-through options in `api/src/power.js` /
  `api/src/provision.js`.
- Remove the `NATS_*` entries from `.env.example`.
- Update `docs/security-tls.md` (it still documents the old NATS 4222/8222
  ports) and the agent `TRANSPORT` default in `agent/src/agent.js`.
- Delete this fallback section once done.
