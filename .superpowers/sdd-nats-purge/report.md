# NATS total-removal report (2026-12-07, branch `webpubsub-migration`)

Web PubSub is the only transport. The memory transport stays (hermetic
tests depend on it). All `TRANSPORT` env handling is deleted.

## What changed per file

### API (`api/src/`)

- `transport.js`: deleted `createNatsTransport` and `powerSubject`;
  `createTransport` kinds are `memory` / `webpubsub`, unknown throws.
  Header rewritten (no NATS history). `requireHostId` stays.
- `power.js`: dropped the `nats` param; `createPower` now throws
  `createPower requires transport` when `transport` is missing (explicit
  default, no silent fallback). Header/dispatch/retry/audit comments
  reworded to transport/group language (contract: group
  `hyperv.{hostId}` + payload shape). Removed the `powerSubject`
  import/re-export (nothing consumed it). `dispatch: tx.kind`.
- `provision.js`: dropped the `nats` param; `createProvision` throws
  `createProvision requires transport` when missing. Step-event comment
  reworded (transport outage skips notifications, never steps).
- `app.js`: removed `nats` from `createApp` params, all
  `createNatsTransport`/TRANSPORT paths, and the `TRANSPORT_ENV`
  constant. New `defaultTransport(env)`: real Web PubSub transport when
  `WEBPUBSUB_CONNECTION_STRING` is set, else memory; a set-but-
  incomplete config (e.g. missing hub) still throws at boot
  (fail-fast kept). `buildUsage` comment no longer mentions a NATS
  fallback. power/provision wiring passes `transport:
  effectiveTransport` only.
- `index.js`: entrypoint comment updated (no TRANSPORT values).
- `webpubsub.js`, `setup.js`, `connect.js`, `servers.js`, `auth.js`:
  no NATS mentions existed; behavior untouched.
- `negotiate.js`: comment-only — install step no longer tells the
  operator to set `TRANSPORT=webpubsub` (agent ignores it now).

### Agent (`agent/`)

- `agent/src/agent.js`: deleted `powerSubject`, `createAgent` (NATS
  subscribe), the `publish(nats,…)` helper, and `transportName` +
  all `TRANSPORT` selection/boot branches. `main` is WebSocket-only
  (negotiate → poll → renew). `handlePowerMessage(msg, { send,
  spawnFn })` where `send(subject, payload)` is a plain async function;
  the WebSocket `upstream` drops the Buffer round-trip and passes
  `send` directly. Header comments rewritten.
- `agent/test/agent.test.js`: `fakeNats` → `fakeSend` (`send`
  recorder); envelope/numeric-jobId/progress tests assert on
  `sender.sent`; deleted both `createAgent` subscriber tests and the
  `transportName` test (replaced with an `agentGroupFor` assertion).

### API tests (`api/test/`)

- `transport.test.js`: deleted NATS-adapter tests; memory
  `sentFor`/`publishedFor` tests kept; added webpubsub-fake tests
  (hostId validation, `createTransport` memory+webpubsub kinds,
  unknown-kind throw, `hyperv.*.events` → group send / `jobs.*.steps`
  → API fan-out / unknown subject rejects). HTTP integration
  (power + provision via memory transport) unchanged; renamed test
  to "power dispatch uses the injected transport".
- `transport-selection.test.js`: rewritten — connection-config →
  webpubsub, no config → memory, connection-string-without-hub →
  fail-fast, plus the unchanged service-client/usage/health tests.
  All `TRANSPORT` cases deleted (save/restore, `clearWebPubSubEnv`
  narrowed to `WEBPUBSUB_*`).
- `power.test.js`: deleted `makeNats`/published-subject helpers,
  `TRANSPORT=nats` opt-in, env save/restore. Injects
  `createMemoryTransport()` with a `down`-flag wrapper for the
  queued-retry path. Assertions moved to `sentFor`/`sends`;
  tests renamed ("no dispatch", "transport down queues job…").
  All assertions (idempotency, 503 queued-retry, 409, tenant gating,
  step-up 2FA) unchanged in behavior.
- `provision.test.js`: same treatment — `createMemoryTransport()`
  injected, `TRANSPORT=nats` deleted; event-shape test asserts on
  `transport.published`, renamed "step events conform to the power
  contract shape".
- `webpubsub.test.js`: one comment reworded ("No nats passed" →
  injected-transport wording). negotiate/setup/connect/servers/auth/
  schema tests: no NATS mentions existed, untouched.

### Config, docs, misc

- `.env.example`: NATS history block deleted; one-line comments for
  `HOST_SECRETS`, `WEBPUBSUB_*`, Azure setup vars. No `TRANSPORT`.
- `.gitignore`: `nats/nats.conf` line deleted.
- `web/Dockerfile`, `web/public/index.html`: "nats" dropped from the
  stack-shape comment / status line (compose lists web/api/mysql/
  guacd; status lists API, MySQL, guacd).
- `infra/test_compose.py`: no-nats assertions kept; rationale comment
  trimmed to one line.
- `docs/webpubsub-migration.md`: replaced with a 29-line
  cutover-complete note (never went live; single all-at-once cutover,
  no batches/fallback/soak; host rollout checklist; hook-secret
  rotation). Zero NATS mentions.
- `docs/webpubsub-host-install.md`: `TRANSPORT` row + `$env:TRANSPORT`
  removed (three values now); NATS-agent comparison reworded.
  WebSocket-only.
- `docs/superpowers/specs/2026-12-05-vm-portal-design.md`: kept the
  2026-12-06 amendment line, added 2026-12-07 (NATS never went live,
  removed entirely); phased-cutover decision replaced with the final
  single-transport state.
- `docs/setup-guide.md` (new): prerequisites (subscription,
  pre-created RG, least-privilege role, VPS+Docker), compose deploy,
  first-admin bootstrap + email-code login, setup required fields,
  health-check verify/auto-fix list, per-host install (secret,
  negotiate, group + round-trip verify), `GET /admin/health`
  confirmation, degraded mode, Free caps (20 conns / 20k msgs/day)
  and the Standard upgrade path. Concrete commands, no placeholders.

## Test results (commands run on host, no MySQL)

- `npm --prefix agent test` → 16 tests, 16 pass, 0 fail.
- `npm --prefix web test` → 20 tests, 20 pass, 0 fail.
- `npm --prefix api test` → 119 tests: 107 pass, 4 fail, 8 skipped.
  All 4 failures are the pre-existing `schema.test.js`
  `connect ECONNREFUSED 127.0.0.1:3306` (no MySQL on host); the 8
  skips are the MySQL-gated auth/connect suites. Verified via
  `npm --prefix api test -- schema.test.js` (4× ECONNREFUSED).
- `docker compose config` → clean (only unset-env warnings for a
  missing `.env`; no nats/TRANSPORT in rendered config).
- `infra/test_compose.py` not executed (no Python on host); change is
  comment-only and compose config validates.

## Zero-NATS grep evidence

`grep -rin "nats" api/src agent/src api/test agent/test web/src
web/test infra docker-compose.yml .env.example docs/setup-guide.md
docs/security-tls.md docs/webpubsub-host-install.md` returns only:

- `infra/test_compose.py:7: def test_compose_has_no_nats():`
- `infra/test_compose.py:10: assert "nats" not in doc["services"]`

i.e. the required no-nats assertions themselves. `docs/superpowers/`
retains historical plan records per the brief (untouched).
