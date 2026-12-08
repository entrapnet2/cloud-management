# Local Ops Page Design (standalone agent web UI)

Date: 2026-12-08. Status: draft — needs owner approval before planning.

## Intent and why

The operator sometimes stands in front of a host (or a host-only
network) where the portal is unreachable, and still needs the three
things they use the portal for: see what happened to a server, restart
it, or create a new VM. Today the agent exe serves a setup page and the
offline provisioning forms, but there is no way to see VM status or run
power actions without the portal. This design adds a loopback-only
"local ops" page to the agent so one host can be fully looked after from
a browser on that host, with no portal, no API, and no network.

## Goals

- **Status:** one page shows every VM on this host — name, power state,
  uptime — plus recent activity (what was done to which VM lately).
- **Power:** restart a stuck VM, start one that is off, shut one down
  cleanly from the same page, with a confirm step on the destructive
  ones and live feedback while the action runs.
- **Create:** the existing `/provision` forms stay where they are; the
  ops page links to them and they link back.
- **Offline:** everything works with no portal config and no network.
  Power runs here on this host through the same allowlisted path the
  service loop uses.
- **Same safety as the portal path:** validation before any PowerShell
  runs, no raw commands, secrets never in logs or saved state.

## Non-goals

- In-browser remote console (SSH/RDP). That needs the server-side
  session pieces; connection details are not shown either — out of
  scope until asked for.
- Login, multiple users, tenant separation. The operator is the host
  admin and the page listens on loopback only.
- Multiple hosts. One page, one host, same as today.
- Delete / reinstall / reprovision VMs. Destructive provisioning stays
  out; power and create are the asked-for set.
- Graphs, metrics history, alerting.

## Anti-goals (failure even if it works)

- Reachable beyond loopback (binding anything but 127.0.0.1).
- Any path that runs PowerShell not built by the existing allowlisted
  builders, or any user text interpolated unvalidated.
- Secrets, or VM guest passwords, landing in logs, saved state, or the
  audit spool.

## Constraints

- Node built-ins only (the exe is a Node 22 SEA bundle; no new deps).
- Reuse `validatePower` / `buildPowerScript` / `spawnPower` for power;
  reuse `loadAudit` / `appendAudit` for activity; reuse the
  sanitize-before-save rule for anything persisted.
- Confirm is the second verification for restart / shutdown / turnoff;
  poweron posts directly (mirrors the portal's `needsConfirm` rule).
- Invalid VM names / actions are rejected with 400 before any PowerShell
  spawns (mirrors the `/provision` contract).
- Form posts are urlencoded (like `/provision/*`); success answers are
  JSON (`202 { id }`), errors are plain-text with status codes.
- Power and listing execute through the `runPs(script)` seam (the same
  seam the provisioning UI injects), so tests fake one function. The
  list query is a new fixed, interpolation-free builder living in the ops
  module — no user text enters it, which keeps the "no unvalidated
  interpolation" anti-goal intact.
- The confirm step is client-side (modal), mirroring the portal exactly:
  the server validates action + name, never a confirm token. On loopback
  any local process can POST anyway, so a server-side token would be
  theater, not security.
- Tests stay hermetic: fake `runPs`, loopback HTTP, temp dirs — the same
  pattern as `provision-ui.test.js`. Nothing in the suite spawns
  powershell.exe or touches the network.

## The shape (decided)

- New page `GET /ops`: server-rendered HTML in the existing page style.
  Sections: VM status table, per-VM power buttons, recent activity list,
  link to `/provision`. Every VM from `Get-VM` is shown; rows whose
  names fail even the spaced allowlist render without power buttons.
- `POST /ops/power` takes `{ vmName, action }`, validates, and returns
  `202 { id }` immediately; the action runs async with an in-memory log.
  `GET /ops/power-status?id=` polls it. Same async shape as provision
  runs; power is quick so no resume-across-restart is needed.
- `GET /ops/vms` returns the live list as JSON for page refresh.
- Status fields: name + state always; uptime and memory where Hyper-V
  reports them, skipped gracefully where it does not.
- Activity = last ~50 local audit spool entries (power + provisioning),
  newest first. Spool entries already carry idempotency keys; power
  entries record `power.done` / `power.failed` the same way provision
  runs record `provision.done`.
- All four power actions (restart, shutdown, poweron, turnoff): the
  standalone operator is the host admin, so the portal's admin gate does
  not apply — the confirm step is the gate instead.
- Serving: same persistent loopback server as `/provision`. The ops API
  exposes the same `handle(req, res) -> bool` shape and `agent.js` startup
  composes both handles (`provision || ops`), so no existing server code
  changes. The note file keeps its name and gains a second line with the
  `/ops` URL.
- Activity: one spool entry when a power action starts (`power.start`,
  key `${id}:start`) plus one terminal entry (`power.done` / `power.failed`,
  key `${id}:done` / `${id}:failed`), target = VM name — the same
  start+terminal shape provision runs use.
- List failure: a failed `Get-VM` renders an error banner on the page
  (JSON side: `500 { error }`); zero VMs renders an empty-state row, not
  an error. Missing optional fields (uptime, memory) are omitted.

## Left to the builder

- Exact HTML/CSS (follow the two existing pages' inline-style pattern).
- Exact `Get-VM` projection and text parsing.
- Page refresh mechanics (meta refresh vs fetch poll).
- The in-memory power-job record shape and the status JSON field names.
- Whether `turnoff` gets a typed confirm (name entry) or the same modal
  confirm as restart/shutdown.
