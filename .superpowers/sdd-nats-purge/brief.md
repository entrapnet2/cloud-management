# NATS total-removal brief (one-shot task)

Context: the system never went live, so the phased cutover is dead — remove NATS completely. Branch: `webpubsub-migration` (work from /workspace/hyperv-manager). Web PubSub is the only transport. Keep the memory transport (hermetic tests depend on it).

## API (`api/src/`)

1. `transport.js`: delete `createNatsTransport`, `powerSubject`, and the `nats` kind in `createTransport` (kinds: `memory`, `webpubsub`; unknown throws). Rewrite the header comment (no NATS history). `requireHostId` stays.
2. `power.js`: drop the `nats` param from `createPower`; default transport must be explicit — `transport` is required (throw a clear error if missing instead of silently defaulting). Update the header comments (no NATS subject contract language; the contract is now group `hyperv.{hostId}` + payload shape). Keep `dispatch: tx.kind` label.
3. `provision.js`: same — drop `nats` param, require explicit `transport`.
4. `app.js`: remove `nats` from `createApp` params and all `createNatsTransport`/TRANSPORT=nats paths. `defaultTransport()`: return the real Web PubSub transport when `WEBPUBSUB_CONNECTION_STRING` is set, else memory (dev/test). Unknown `TRANSPORT` values: TRANSPORT env is deleted entirely — remove all TRANSPORT handling. Fail fast at boot only when the Web PubSub path is selected but unconfigured (keep that behavior).
5. `webpubsub.js`, `negotiate.js`, `setup.js`, `connect.js`, `servers.js`, `auth.js`: comment-only cleanup — remove NATS mentions, keep behavior identical.

## Agent (`agent/`)

6. `agent/src/agent.js`: delete the entire NATS path — `powerSubject`, `createAgent` (nats subscribe), the `publish(nats,...)` helper, `transportName()`, `TRANSPORT` selection and the NATS boot branch. The WebSocket agent becomes the only agent. Change `handlePowerMessage(msg, { nats, spawnFn })` to `handlePowerMessage(msg, { send, spawnFn })` where `send(subject, payload)` is a plain async function; update the WebSocket `upstream` to pass `send` directly (drop the Buffer round-trip). Update header comments.
7. `agent/test/agent.test.js` (+ any other agent test): update to the `send` signature; delete NATS-subscriber tests; keep all allowlist/execution tests green.

## API tests (`api/test/`)

8. `transport.test.js`: delete NATS-adapter tests; keep memory + webpubsub-fake tests, `sentFor`/`publishedFor` semantics unchanged.
9. `transport-selection.test.js`: rewrite — webpubsub-when-configured, memory fallback, unknown/absent handling per new `defaultTransport`; delete all `TRANSPORT=nats` cases.
10. `power.test.js`, `provision.test.js`: delete `makeNats`, `TRANSPORT=nats` opt-in, and `nats` fakes; inject `createMemoryTransport()` instead. Test names mentioning NATS get renamed (e.g. "no publish" asserts on the memory transport). All assertions (idempotency, 503 queued-retry, 409 mismatch, tenant gating) must pass unchanged.
11. `webpubsub.test.js`, `negotiate.test.js`, `setup.test.js`, `connect.test.js`, `servers.test.js`, `auth.test.js`, `schema.test.js`: comment/rename-only cleanup where they mention NATS; no behavior change.

## Config, docs, misc

12. `.env.example`: delete the NATS history comment block; keep HOST_SECRETS + WEBPUBSUB_* + Azure setup vars with one-line comments.
13. `.gitignore`: delete the `nats/nats.conf` line (dir is gone).
14. `web/Dockerfile` + `web/public/index.html`: fix the two NATS mentions (compose lists web/api/mysql/guacd; status line drops NATS).
15. `infra/test_compose.py`: keep the no-nats assertions, trim comments to one line.
16. `docs/webpubsub-migration.md`: replace with a short cutover-complete note (NATS never went live; single all-at-once cutover, no batches, no fallback, no soak-follow-ups) — or delete it and fold the host rollout checklist into the setup guide. Your call; keep it under 40 lines either way.
17. `docs/webpubsub-host-install.md`: remove NATS fallback/TRANSPORT language; WebSocket-only.
18. `docs/superpowers/specs/2026-12-05-vm-portal-design.md` (amendment note + any "phased cutover/fallback/rollback/NATS adapter" language): single transport, no fallback, no soak. Keep the amendment history line, update the decisions to final state.
19. NEW `docs/setup-guide.md`: prerequisites (Azure subscription, pre-created RG, least-privilege role, VPS with Docker); deploy (compose up); first admin login (required fields); what the health check verifies and auto-fixes; host install (per-host secret, negotiate, verify group + round-trip); how to confirm healthy (GET /admin/health); degraded mode explained; Free-tier caps (20 conns, 20k msgs/day) and Standard upgrade path. Concrete commands and URLs, no placeholders.

## Verification (run all, all must pass)

- `npm --prefix agent test` → green
- `npm --prefix web test` → green
- `npm --prefix api test` on host → only the 4 pre-existing schema ECONNREFUSED failures allowed
- `docker compose config` clean
- `grep -rin "nats" api/src agent/src api/test agent/test web/src web/test infra docker-compose.yml .env.example docs/setup-guide.md docs/security-tls.md docs/webpubsub-host-install.md` → no hits except the word "migrate"/historical plan docs under docs/superpowers (leave those as records)

## Report format

Write full report to /workspace/hyperv-manager/.superpowers/sdd-nats-purge/report.md: what changed per file, test results with commands, grep evidence for zero NATS refs. Then reply with ONLY: Status, commit SHA+subject, one-line test summary, report path.
Do NOT dispatch subagents. Commit the work when green.
