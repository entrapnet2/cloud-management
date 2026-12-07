# Web PubSub cutover: complete

Cutover is done. Web PubSub is the only transport — one hub, one group
per Hyper-V host (`hyperv.{hostId}`). The system never went live on any
other transport, so there was a single all-at-once cutover: no batches,
no mixed fleet, no fallback, no soak follow-ups.

## Host rollout checklist

- `POST /admin/setup` is healthy (`GET /admin/health`: `configured`,
  `healthy`, not `degraded`).
- `HOST_SECRETS` has one secret per host; each host's secret is
  installed next to its agent (`HOST_SECRET`).
- The API serves `wss`-capable HTTPS at `apiPublicUrl` (the Event
  Handler URL `…/hooks/webpubsub?secret=…` is set on the hub by setup).
- On one host, confirm `POST /negotiate` mints a URL for group
  `hyperv.{hostId}` (see `docs/webpubsub-host-install.md`).
- Dispatch a power job for one VM on that host and confirm the step
  event lands (`GET /jobs/:id/logs` shows the step).
- Install the agent on every remaining host (same steps), then watch
  `GET /admin/health` while dispatching across hosts.

## Webhook secret: rotation and redaction

The Event Handler URL carries the hook secret as a `?secret=` query
param, and the API also accepts it via the `x-webpubsub-secret` header.
Re-run `POST /admin/setup` to rotate (the old secret stops verifying
as soon as the new setup commits). The secret is never echoed, logged,
or written to audit rows — never paste handler URLs into tickets.
