# Per-VM NAT Chain Design (local ops detail view)

Date: 2026-12-08. Status: draft — needs owner approval before planning.

## Intent and why

Reaching a VM from outside is a two-hop chain the operator currently
holds in their head (or in the setup notes): load balancer
`publicIP:3389` → host port → `172.31.x.x:3389`. When something can't
connect, the first question is always "which port maps to which VM".
This design adds a per-VM detail view to the local ops page that answers
it: click any VM and see the full outside→inside path, with each hop
labeled by where it was read from.

## The chain (confirmed with the owner)

- Each VM has its own public IP on the Azure load balancer, always port
  3389. The load balancer hands it to a per-VM random port on the
  Hyper-V host (e.g. 83389), and the host forwards that port to the
  VM's `172.31.x.x` address on port 3389.
- The middle port is chosen at setup time and is not derivable — it must
  be read from the host. The public IP is assigned by hand on the load
  balancer — it must be recorded once per VM.

## Goals

- Clicking a VM name on `/ops` opens `GET /ops/vm?name=` with status,
  power buttons (same as the table row), and a NAT section showing the
  full chain: `publicIP:publicPort → hostListen:hostPort →
  guestIP:guestPort`, each hop labeled with its source
  (recorded / host forwarding table / Hyper-V).
- Host hop is fully automatic: the page runs the fixed command
  `Get-NetNat | Get-NetNatStaticMapping` (projected to
  `ExternalIPAddress,ExternalPort,InternalIPAddress,InternalPort,Protocol`)
  and parses each static-mapping JSON row. A mapping belongs to a VM
  when its internal address equals the VM's guest IP.
- Guest IP is fully automatic: one fixed query,
  `Get-VMNetworkAdapter -All | Select-Object VMName,IPAddresses |
  ConvertTo-Json -Compress`; the first IPv4 address per VM wins
  (link-local `fe80::` and IPv6 skipped); a VM with no address shows
  "address unknown" instead of breaking the page.
- Public endpoint is recorded once per VM on the detail view itself
  (`POST /ops/vm/public-ip`, urlencoded `{ vmName, publicIp,
  publicPort }`, `publicPort` defaulting to 3389) and persisted in a
  local `nat-map.json` beside the other state files (same owner-only
  permissions). Until recorded, the detail view shows the host half of
  the chain plus a prompt to enter the public IP.
- New forwards are created from the detail view (`POST /ops/vm/nat`,
  `{ vmName, externalPort, internalPort = 3389, protocol = TCP|UDP }`):
  the guest IP always comes from Hyper-V, the NAT name from the
  host's own `Get-NetNat` (exactly one required), duplicates are
  refused 409, and every field is validated before any PowerShell
  runs. Creation is audited (`nat.created`).
- Matching: a host-forwarding row belongs to a VM when its internal
  address equals the VM's guest IP. Primary-row rank: (1) the row
  whose guest (internal) port equals the stored public port; else (2)
  the first row for that guest IP in NAT-table order; else none
  ("no host forwarding found"). The headline chain is the primary
  row's; every row for the VM is listed beneath it regardless.
- Existence and branch order: the `Get-VM` list is the source of
  truth. `?name=` absent from it → 404. A listed VM with no adapter
  address renders with "address unknown" — never 404 (powered-off VMs
  have no adapter entry). Order: validate → `Get-VM` list → adapters
  (best-effort) → forwards (best-effort) → map record.
- Failure isolation: the VM table never hides because of a NAT-table
  or adapter failure — those sections render their own inline error
  and the rest of the page stands. Only a `Get-VM` failure triggers
  the page-level banner (existing behavior). The three queries run in
  parallel, not sequence.
- Guest-IP filter (shared by the detail matcher and the unmapped
  computation): dotted-decimal IPv4 only; skip link-local (`fe80:`),
  loopback (`127.`), and APIPA (`169.254.`); first remaining address
  wins. A VM with none shows "address unknown".
- Write semantics for `POST /ops/vm/public-ip`: last write wins
  (create and edit are the same form); a blank `publicIp` deletes the
  record (audit `nat.cleared`); recording for a name not in the
  `Get-VM` list → 404. Corrections and clears each write an audit
  entry (`nat.recorded` / `nat.cleared`, target = VM name).
- Forward rows with no matching VM are listed in a small "unmapped
  forwards" section at the bottom of `/ops` (a forward pointing at an
  address no VM currently has usually means a deleted VM's leftover).

## Non-goals

- Creating, editing, or deleting port-forwarding rules from the page
  (display only; changing forwards stays a host-admin shell task).
- Reading the Azure load balancer (the standalone agent has no Azure
  login; the recorded public endpoint is the source of truth).
- Anything beyond one primary path per VM plus the raw forward rows.
- SSH port assumptions: guest/public ports come from the forward row
  and the stored record, never hardcoded — an SSH VM records port 22
  the same way.

## Anti-goals (failure even if it works)

- Reachable beyond loopback; any page or endpoint not bound to
  127.0.0.1.
- Any PowerShell not built by the existing fixed builders, or any user
  text interpolated into a command. The `?name=` value is validated
  with the spaced allowlist before use and only ever selects rows —
  never enters a script.
- Secrets in logs or saved state (the map holds IPs and ports only).

## Constraints

- Node built-ins only; reuse `validateIpv4` for the public IP,
  `appendAudit`/`loadAudit` for an activity entry when a public
  endpoint is recorded (`nat.recorded`, target = VM name).
- Form posts urlencoded, success JSON, errors plain-text with status
  codes — mirrors `/provision` and `/ops/power`.
- `?name=` failing validation → 400 before any PowerShell; unknown VM
  renders an inline not-found (the shell streams first, so the 404
  status was retired in favor of an in-page message);
  `Get-NetNatStaticMapping`/`Get-VMNetworkAdapter` failing → the same
  error-banner treatment as a failed `Get-VM` list.
- Tests stay hermetic: fake `runPs` returning canned static-mapping
  and adapter JSON, temp dirs, loopback HTTP. Nothing spawns
  powershell.exe or touches the network.

## The shape (decided)

- Detail route joins the existing composed handler (`provision || ops
  || ops-detail` — same `handle(req,res) -> bool` shape, chained in
  `agent.js` startup with no server-code changes).
- New `saveNatMap`/`loadNatMap` in `agent/src/local-state.js` over
  `nat-map.json` (`{ [vmName]: { publicIp, publicPort } }`),
  owner-only file permissions like the spool and cache. Keyed by VM
  name; a renamed VM needs its public endpoint re-entered.
- Public-port validation: integer 1–65535, default 3389 when omitted
  or blank.
- The `/ops` table's name cells become links to the detail view; the
  detail view reuses the table's power-button markup and confirm
  modal unchanged.

## Left to the builder

- Exact HTML/CSS for the detail view and the unmapped-forwards section.
- Refresh mechanics (reuse the table page's pattern; both pages
  stream a loading shell first, then the data).
- Detail unknown-VM and list-failure paths render inline (200) since
  the shell streams before the queries resolve; only invalid input
  keeps a raw 400.
