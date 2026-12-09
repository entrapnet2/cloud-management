# Offline provisioning: customer pool + image source (design)

Date: 2026-12-09. Status: approved direction (Proposal C, phased) —
owner approval of this document still required before planning.

## Intent and why

Provisioning a customer VM from the loopback page is manual today: Client
is free text (a typo reads as a different customer and trips the
duplicate check), and the OS disk must be hand-staged as a local `.vhdx`
path before the run starts. Two upgrades: pick the customer from the
existing pool or create a new one (a new customer is a new switch, which
is a new pool of IPs), and pick the OS image by download URL instead of
only by local path. VHD/VHDX images attach directly; ISOs finish setup
with a scripted (unattended) install, Ubuntu-style.

## Approved direction: phased (Proposal C)

Phase 1 ships the daily relief: customer dropdown, new-switch flow, URL
catalog with checksums, cached downloads, VHD direct attach. ISO files
download and attach as DVD, then park for a manual finish. Phase 2 adds
scripted installs: Ubuntu cloud-init first (simplest), Windows
`autounattend.xml` second after proving the template against the real
ISOs. The risky half gets built against evidence, not guesses.

## Phase 1 goals

1. Customer dropdown on the Empty VM and AD+RDS forms: existing customers
   plus "New customer".
2. One customer owns one switch and one pool, derived from live
   inventory (client prefixes in VM names, switch names) — no separate
   customer list to maintain.
3. Picking a customer narrows the switch dropdown and the IP hint
   (`suggest-range`) to that customer's pool.
4. "New customer" reveals new-switch fields (switch name, gateway,
   starting pool, default /24); creating the switch creates the pool.
5. OS source choice on the Empty VM form only (AD+RDS stays local-path):
   local path (as today), preset URL from a catalog, or custom URL with
   an optional checksum.
6. The download is a fetch stage before the run starts: lands once in a
   local `images\` folder, checksum verified when provided, progress in
   the run log. It holds no update lock; the run itself locks as today.
7. VHD/VHDX attach directly with the existing attach step. Image kind is
   decided by file extension in Phase 1 (catalog `kind` reserved).
8. Cache keyed by URL; re-verified on every reuse; checksum mismatch
   re-downloads instead of failing.
9. Inventory down: the Customer field falls back to free text (provisioning
   stays available; the outage contract is unchanged).
10. Admin password stays a form field traveling in memory only, as today.
11. Lenient extension routing in Phase 1: anything that is not an `.iso`
    attaches as a disk (unknown extensions included); strict kind routing
    waits for Phase 2.

## Phase 2 goals (not this build)

- Scripted unattended installs: Ubuntu cloud-init (nocloud seed from
  form fields) first, Windows `autounattend.xml` second.
- Catalog `kind` label drives kind routing; revisit extension routing.

## Non-goals

- No customer database: the host's switches and VMs are the pool.
- No download resume in v1: a complete cached file is reused, anything
  else downloads fresh.

## Anti-goals (failure even if it technically works)

- Secrets (admin password) persisted to state, logs, or audit.
- Breaking the update lock (409 while an update runs), the
  inventory-outage 503-vs-400 contract, or the run resume/parked model.
- A custom image URL that silently skips verification with no log line.

## Constraints

- Loopback-only page; all work runs as PowerShell on the host.
- Images are multi-GB: generous timeouts, streamed run-log progress,
  and disk space beside the exe for the cache.
- Catalog URLs are public download sites; no URL credentials in v1.

## Decided (theirs)

- Pool from live inventory; new customer = new switch = new IP pool.
- VHD/VHDX mounts directly; ISO gets scripted setup, not attach-and-walk-away.
- Presets plus a custom-URL field.
- Phased: Phase 1 without scripted ISO, Phase 2 Ubuntu then Windows.

## Left to the builder (my calls — check while reading)

- Catalog file: JSON next to the exe (`os-images.json`: name, url,
  sha256). Operator-editable, no code change for a new entry.
- Cache file named from URL hash plus the original file name.
- Exact rules for parsing client prefixes out of composed
  `client - server - ip` VM names, and how near-duplicate spellings
  (`EVCO2` vs `EVCO 2`) are surfaced.
- Custom URL without a checksum: allowed, with a logged warning line.
- New-customer subnet default (/24) confirmed against the clientnet
  pool rules.
