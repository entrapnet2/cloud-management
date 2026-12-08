# Azure LB Mapping Check (standalone, managed identity)

Date: 2026-12-08. Status: draft — needs owner approval before planning.

## Intent and why

The detail page shows the host half of each VM's path
(`hostPort → guestIP`) from the host's own NAT table, and the public
half is typed in by hand from the Azure portal. That hand step is slow
and drifts. This design lets the operator point the agent at the Azure
load balancer once and resolve every VM's public endpoint
automatically: which public IP and port maps to this host and port,
joined against the host's own forwards to reach each guest.

## Confirmed direction (owner-approved)

- The host VM uses its system-assigned managed identity. There is no
  token to paste and nothing stored: at check time the agent asks the
  Azure Instance Metadata Service (link-local `169.254.169.254`) for a
  `management.azure.com` access token, keeps it in memory only, and
  refreshes it when it nears expiry (or once on a 401, then retries
  once). A 401/403 after refresh means "identity missing or no Reader
  role" — the UI says exactly that, with the fix (enable the system
  identity on the host VM, grant it Reader on the load balancer).
- A host without the identity (non-Azure box, or identity off) gets a
  clear 503, never a hang: IMDS has a short timeout because
  link-local either answers immediately or the host is not on Azure.

## Goals

- A "Check Azure load balancer" action on `/ops`: the operator enters
  subscription ID, resource group, and load balancer name (remembered
  from last time — these are identifiers, not secrets), clicks once,
  and gets a mapping table: `publicIP:publicPort → hostPort →
  guestIP (VM name)` for every rule whose backend is this host.
- One more click ("Save all as recorded endpoints") fills every
  resolved VM's recorded public endpoint at once, reusing the exact
  `nat.recorded` audit entries the manual flow writes.
- Host identity comes from the host itself (`os.networkInterfaces()`):
  only rules whose backend NIC carries one of this host's own
  addresses are shown, so a shared load balancer never leaks another
  host's mappings into the view.
- Joining to VMs reuses the existing chain: an LB rule's backend port
  meets a host forward's external port, whose internal address meets
  the guest IP. Unmatched rows (rule with no local forward, forward
  with no rule) are listed separately, not silently dropped.

## Non-goals

- Reading anything but load-balancer NAT topology (no VM, NIC, or
  resource editing through Azure).
- OAuth/token-exchange flows or pasted bearer tokens: the agent mints
  its own token from IMDS and sends it as-is as the Bearer token. If
  Azure ever needs anything else, that's a new design, not a fallback.
- Touching the Azure side of the mappings (read-only; three GETs).
- Portal integration: standalone page only.

## Anti-goals (failure even if it works)

- A token appearing anywhere but the `Authorization` header and
  process memory: the IMDS-issued token is never accepted from the
  browser, never logged, never written to disk, and never echoed in
  error messages (no form field for credentials of any kind, ever).
- Unvalidated identifiers reaching a URL: subscription, group, and LB
  names are validated (non-empty, no slashes) and URL-encoded before
  use; the API version string is fixed in code.

## Constraints

- Node built-ins only; `globalThis.fetch` with a 10s abort timeout,
  mirroring `update-check.js`; fixed API version `2023-09-01`.
- Three read-only Azure calls max per check: the load balancer
  itself, the resource group's public IP address list, and its NIC
  list. No per-rule follow-ups: backend NIC identity comes from the
  rule's backend ID matched against the listed NICs' IDs and private
  addresses. Plus one IMDS token call (cached in memory, refreshed
  near expiry).
- Identity unavailable, unreachable Azure, or unknown LB → plain-word
  errors naming the fix (enable the system identity, grant Reader,
  check the names); never a traceback. The token itself is never
  named, logged, or echoed.
- Tests stay hermetic: canned IMDS token JSON, LB/NIC/public-IP
  fixtures through a fake `fetchImpl`, temp dirs, loopback HTTP. No
  live Azure in the suite.
- Token handling is covered by explicit tests: the suite asserts an
  IMDS-issued token value never appears in responses, logs, saved
  files, or the audit spool.

## The shape (decided)

- New `agent/src/azure-lb.js`: `createAzureLb({ fetchImpl, nowMs } =
  {})` returning `{ check(subscriptionId, resourceGroup, lbName,
  forwards) }`; pure `matchLbMappings({ lb, pips, nics, localIps,
  forwards })`; and `getArmToken({ fetchImpl, nowMs, cache })` with
  `createTokenCache()`. IMDS shape (pinned): `GET
  http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F`
  with header `Metadata: true`, its own 3000ms abort (link-local
  answers at once or the box is not on Azure; ARM calls keep
  10000ms). `expires_on` is string epoch seconds (fall back to
  `expires_in` seconds-from-now); cache only when the parsed
  lifetime exceeds 120s (else no caching), refresh when within 60s
  of expiry, so a cached token always has usable life left. Cache
  lives in the `createAzureLb` closure (fresh per construction —
  hermetic tests never share); concurrent checks may double-fetch
  IMDS, which is benign (idempotent GET, no side effects), so there
  is no lock. One force-refresh max per whole check, shared across
  all GETs including `nextLink` pages: `getToken({ force })` skips
  the cache; only a 401 triggers it (a 403 fails fast — refresh
  cannot fix permissions). Status taxonomy: IMDS fail/400/bad JSON
  → 503 identity-unavailable copy; ARM 401 after the one refresh →
  503 token-rejected copy; ARM 403 → 503 grant-Reader copy; LB GET
  404 → 404 not-found copy; ARM 5xx/network → 502; empty/odd
  identifiers → 400. All `{ error }` JSON, plain words. Matching:
  backend NIC by ID prefix and private address, joining host ports
  to the passed-in NAT forwards, public IPs resolved from the RG
  list; frontend without public IPv4, NIC with several configs
  (match on any), and pending PIPs without an address all resolve
  explicitly, never by guessing.
- `createOpsApi` gains `POST /ops/azure-lb/check` (runs the lookup
  with the IMDS-minted token, returns the table as JSON, writes one
  `azure.lb.checked` audit entry with the LB name as target) and
  `POST /ops/azure-lb/apply` (writes every resolved row through the
  existing `saveNatMap` + `nat.recorded` path, then re-renders).
  Both take `{ subscriptionId, resourceGroup, lbName }` from the form;
  no credential ever comes from the request body.
- LB identifiers (not the token) persist in `lb.json` via
  `saveLbConfig`/`loadLbConfig` in `agent/src/local-state.js`,
  pre-filling the form; same owner-only file pattern as the other
  local state.
- The `/ops` page gains an "Azure load balancer" section under the
  unmapped-forwards list: the three-field form, Check button, results
  table with per-row VM links, and the Save-all button behind the
  standard confirm modal.

## Settled review findings (all decided; see handoff for the one open question)

1. Rule collections: inbound NAT rules only. Load-balancer *pool* rules are out of scope (the per-VM public-IP setup is NAT rules by shape); a pool-based forward simply never appears as a row. Protocol comes from the rule; TCP/UDP only, others skipped.
2. Resolved by owner: host VM system-assigned managed identity (no stored token). The agent mints its own Bearer token from IMDS per the flow below; user-assigned identities are out of scope unless asked for later.
3. Pagination: follow `nextLink` on the three list calls (the "three GETs" cap means no *per-rule* follow-ups, not no pages). References outside the fetched sets (cross-RG) render as unmatched rows with the reason stated, never an error.
4. Local-IP filter mirrors the guest-IP predicate exactly (dotted-decimal, skip loopback / link-local / APIPA / IPv6). Final safety is the Azure-side match itself: a local address no NIC claims matches nothing.
5. ID compare is exact full-resource-ID, case-insensitive, trailing-slash trimmed. Frontend with no public IPv4 → unmatched with reason; NIC with several configs matches on any; pending PIP without an address → unmatched with reason.
6. Wiring: no token travels through `createOpsApi` at all — it
receives an `azure` service object built once in `agent.js` via
`createAzureLb({})` (defaults: global fetch, `Date.now`), exposing
`check(...)`. Tests build their own instance with fake fetch. One
force-refresh max per check, shared across pages; 403 fails fast.
The section is always present (no disabled state — nothing is
missing at boot); identity problems surface per-check with the
enable-and-grant copy.
7. Multi-row same VM: first row wins for auto-fill; extras shown but not saved (the store holds one endpoint per VM — changing that is a separate design). Audit: one `azure.lb.checked` per check plus per-VM `nat.recorded` for saved rows only.

## Left to the builder

- Exact copy for the section, the missing-token notice, and the
  error wordings.
- Polling mechanics for the check (one-shot POST + inline table
  replace is expected to be fast enough; no job tracking).
- `nat-map.json` merge rule on apply when a VM already has a
  hand-entered endpoint (suggested default: Azure result wins and
  the audit says so; the manual form can always re-enter).
