# Client Networking Design (grouped list, naming rule, switch picker, isolation, suggestions)

Date: 2026-12-08. Status: confirmed with the owner in conversation; approved for planning and building.

## Intent and why

The operator thinks in clients, not VMs: each client owns a switch, an
address group, and a set of servers. The local pages should work the
same way — group the list by client, build names from parts, offer only
that client's switch, refuse an address that belongs to another client,
and suggest the next free group for a new client.

## Confirmed rules (owner-approved)

- VM names are `client - server - ip` (e.g. `EVCO 2 - 172.31.4.2`).
  Create forms take three separate fields and join them with ` - `.
  The splitter is the bare hyphen: parsing splits on `-`, so
  `akt-rds - 172.31.5.3` reads as client `akt`, server `rds`. A
  two-part name ending in a known server role splits off the role
  (`ntpm.com.my AD` → client `ntpm.com.my`, server `AD`); anything
  else stays whole (`EVCO 2`, `Verity Partners`). Parts must not
  contain `-` themselves (rejected with a clear message) so names
  round-trip exactly.
- One client = one switch = one third-number group under
  `172.31.x.x` (e.g. all of EVCO's machines are `172.31.4.*`).
  A new client gets the next free third number after the highest one
  in use (1–15 taken → suggest 16).
- The `/ops` server list groups by client name (the key is the parsed
  client, never the address — the legacy `172.31.1.x` group is shared
  by several old clients and must not merge them); each row shows
  server type (the middle name part: `AD`, `RDS`, `APP`, …) and IP.
  Names that do not follow the convention land together in an
  "Other" group, never hidden.
- Create forms offer a dropdown of the host's existing switches plus a
  "new switch" option. A new VM's IP must sit in the chosen switch's
  group, must not duplicate any existing VM address, and a foreign IP
  on another client's switch is rejected with the expected group
  named. A brand-new switch takes any unused `172.31.x.x` address.
- Provisioned VMs appear in the grouped list automatically (the list
  is live).

## Non-goals

- Renaming existing VMs; touching the Azure load-balancer side.
- Enforcing anything on the portal path (standalone pages only).
- Gateway/DNS auto-assignment (forms keep their current fields).

## Anti-goals

- Hiding a VM because its name does not parse.
- Running any PowerShell not built by the existing fixed builders;
  interpolating user text into a script.
- A duplicate or cross-client address ever reaching `New-VM`.
