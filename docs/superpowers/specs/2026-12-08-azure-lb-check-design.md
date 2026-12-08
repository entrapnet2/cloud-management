# Azure LB Mapping Check (standalone, token-based)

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

- The credential is a long-lived token. It lives beside the agent in
  `.env` as `AZURE_LB_TOKEN`, exactly like `HOST_SECRET` — file
  permissions already restrict that file, and the token is never
  accepted from the browser, never logged, and never stored
  anywhere else.
- The token is used directly as a Bearer token against Azure Resource
  Manager. A 401/403 answers "token rejected or expired — refresh
  `AZURE_LB_TOKEN`"; nothing is retried, nothing is cached.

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
- OAuth/token-exchange flows: the configured value is sent as-is as
  the Bearer token. If Azure ever needs an exchange, that's a new
  design, not a fallback.
- Touching the Azure side of the mappings (read-only; three GETs).
- Portal integration: standalone page only.

## Anti-goals (failure even if it works)

- The token appearing anywhere but the `Authorization` header and the
  `.env` file: not in logs, state files, the audit spool, error
  messages, or the browser (no form field for it, ever).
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
  addresses.
- Missing `AZURE_LB_TOKEN` → the section explains how to set it and
  disables the button (never a traceback); unreachable Azure / bad
  token / unknown LB → plain-word errors naming what to fix.
- Tests stay hermetic: canned LB/NIC/public-IP JSON through a fake
  `fetchImpl`, temp dirs, loopback HTTP. No live Azure in the suite.
- Token handling is covered by explicit tests: the suite asserts the
  token value never appears in responses, logs, saved files, or the
  audit spool.

## The shape (decided)

- New `agent/src/azure-lb.js` (pure + thin fetch): `buildLbUrl(...)`,
  `listLbMappings({ fetchImpl, subscriptionId, resourceGroup,
  lbName, token, localIps }) -> { rows: [{ publicIp, publicPort,
  hostPort, guestIp, vmName? }], unmatchedRules: [...],
  unmatchedForwards: [...] }`, matching backend NIC by ID prefix and
  private address, joining host ports to the host's own NAT forwards
  (passed in, not re-read), resolving public IPs from the RG list.
- `createOpsApi` gains `POST /ops/azure-lb/check` (runs the lookup
  with the env token, returns the table as JSON, writes one
  `azure.lb.checked` audit entry with the LB name as target) and
  `POST /ops/azure-lb/apply` (writes every resolved row through the
  existing `saveNatMap` + `nat.recorded` path, then re-renders).
  Both take `{ subscriptionId, resourceGroup, lbName }` from the form
  and the token from `agent.js` wiring (`process.env.AZURE_LB_TOKEN`),
  never from the request body.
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
2. Resolved by owner answer — see handoff.
3. Pagination: follow `nextLink` on the three list calls (the "three GETs" cap means no *per-rule* follow-ups, not no pages). References outside the fetched sets (cross-RG) render as unmatched rows with the reason stated, never an error.
4. Local-IP filter mirrors the guest-IP predicate exactly (dotted-decimal, skip loopback / link-local / APIPA / IPv6). Final safety is the Azure-side match itself: a local address no NIC claims matches nothing.
5. ID compare is exact full-resource-ID, case-insensitive, trailing-slash trimmed. Frontend with no public IPv4 → unmatched with reason; NIC with several configs matches on any; pending PIP without an address → unmatched with reason.
6. Wiring: new `createOpsApi` constructor param `azureToken` (fake-injectable in tests; `agent.js` passes `process.env.AZURE_LB_TOKEN`). Missing token → 503 with setup copy on both POSTs, and the section notes `.env` changes need an agent restart.
7. Multi-row same VM: first row wins for auto-fill; extras shown but not saved (the store holds one endpoint per VM — changing that is a separate design). Audit: one `azure.lb.checked` per check plus per-VM `nat.recorded` for saved rows only.

## Left to the builder

- Exact copy for the section, the missing-token notice, and the
  error wordings.
- Polling mechanics for the check (one-shot POST + inline table
  replace is expected to be fast enough; no job tracking).
- `nat-map.json` merge rule on apply when a VM already has a
  hand-entered endpoint (suggested default: Azure result wins and
  the audit says so; the manual form can always re-enter).
