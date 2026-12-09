# Offline provisioning: customer pool + image source (design)

Date: 2026-12-09. Status: draft — needs owner approval before planning.

## Intent and why

Provisioning a customer VM from the loopback page is manual today: Client
is free text (a typo reads as a different customer and trips the
duplicate check), and the OS disk must be hand-staged as a local `.vhdx`
path before the run starts. Two upgrades: pick the customer from the
existing pool or create a new one (a new customer is a new switch, which
is a new pool of IPs), and pick the OS image by download URL instead of
only by local path. VHD/VHDX images attach directly; ISOs finish setup
with a scripted (unattended) install, Ubuntu-style.

## Goals

1. Customer dropdown on the Empty VM and AD+RDS forms: existing customers
   plus "New customer".
2. The existing pool is derived from live inventory (client prefixes in
   VM names, switch names) — no separate customer list to maintain.
3. Picking a customer narrows the switch dropdown and the IP hint
   (`suggest-range`) to that customer's pool.
4. "New customer" reveals new-switch fields (switch name, gateway,
   starting pool); creating the switch creates the pool.
5. OS source choice on the Empty VM form: local path (as today), preset
   URL from a catalog, or custom URL with an optional checksum.
6. URL downloads land once in a local images folder and are reused by
   later runs; checksum verified when provided; progress visible in the
   run log.
7. VHD/VHDX: attach directly with the existing attach step.
8. ISO: scripted unattended install — Windows via a generated
   `autounattend.xml`, Ubuntu via a cloud-init (nocloud) seed built from
   the form (hostname, user, network). A failed install parks the run for
   a manual finish, like other failed steps today.

## Non-goals

- No customer database: the host's switches and VMs are the pool.
- v1 unattended installs use a fixed template fed by form fields (no
  answer-file upload).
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

## Left to the builder (my calls — check while reading)

- Catalog file: JSON next to the exe (`os-images.json`: name, url,
  sha256, kind). Operator-editable, no code change for a new entry.
- Cache dir beside the exe (`images\`); file named from URL hash plus
  the original file name.
- Exact rules for parsing client prefixes out of composed
  `client - server - ip` VM names, and how near-duplicate spellings
  (`EVCO2` vs `EVCO 2`) are surfaced.
- Custom URL without a checksum: allowed, with a logged warning line.
- Unattended template contents, install wait/timeout shape, and the ISO
  attach-as-DVD step text.
