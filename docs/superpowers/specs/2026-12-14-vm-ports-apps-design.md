# VM Port Watchlist, Encrypted Admin Password, and URL App Install — Design

Date: 2026-12-14. Source: operator conversation (post-provisioning workflow).

## Intent and why

After a VM is provisioned, the operator's job is not done: they open the
VM's ops page to check service ports are healthy, they need the guest
admin password again (resume flows, app installs), and they install
applications from a download URL with a silent installer. Today the VM
page shows NAT forwards but no port health, the admin password is
deliberately never stored anywhere (resume demands retyping), and there
is no way to run anything in the guest after provisioning finishes.

## Goals

1. Per-VM port watchlist in a JSON file, managed from the VM page
   (`/ops/vm?name=...`): add/remove ports, live health per port via the
   existing `POST /ops/vm/port` probe, auto-checked on page load.
2. Encrypted admin credential store: one global username + password
   pair (operator decision 2026-12-14 — the install user is choosable,
   not fixed to Administrator), set/changed/cleared from the UI, never
   rendered back, decryptable by the agent later.
3. Post-init app install on a VM page: operator supplies an installer URL
   plus silent arguments; the agent downloads it in the guest and runs it
   silently with the stored admin credential, asynchronously with a live
   log.

## Non-goals

- RDP in the browser (health probe only, no interactive logon).
- File upload for installers (URL only).
- Scheduled, recurring, or multi-VM batch installs.
- Resuming parked runs without retyping (the stored password feeds app
  install only).
- Rotating the actual Windows admin password on the guest (change/clear
  here only replace the stored copy).
- Self-check script changes (the script stays a pure HTTP client; the
  RDP handshake probe it already uses is untouched).
- Quotas, retention, or history for install jobs.

## Anti-goals (failure even if it technically works)

- A stored password readable from the file with the naked eye, or echoed
  into any log, audit entry, saved state, or error message.
- A full installer URL (which may carry SAS tokens) written to any log —
  logs carry the basename only.
- An install that silently no-ops: download failure, non-zero exit, or
  missing credential parks/fails loudly with the reason.
- Breaking the existing never-stored guarantee by accident: the one
  exception (this store) is explicit, documented, and visible in the UI.

## Constraints (carry over from the agent project)

- Loopback only, no auth on the API (bind is the access control).
- Secrets travel only via request/env, never saved state/logs/audit —
  except the explicit encrypted store below (the single exception).
- PowerShell scripts stay single-quoted, ASCII-only, validated before any
  spawn; hostile VM names/ports/URLs fail 400 before any spawn.
- TDD with RED-first tests; hermetic unit tests (no pwsh on CI); full
  suite green before merge; commit and push per repo workflow.
- New loopback routes are documented in `openapi.js` (route-coverage test
  enforces this).

## Design

### 1. Watchlist + password file

One JSON file next to the agent state (my call): `guest-ops.json`:

```json
{
  "ports": { "<vm name>": [3389, 80] },
  "adminCredential": { "user": "administrator", "enc": "<DPAPI blob>", "updatedAt": "<iso>" } | null
}
```

- Ports are plaintext (not secret). Per-VM arrays, integers 1-65535,
  deduped, capped at 20 per VM (my call — bounds the page and the file).
- Unknown VM names are accepted in the file but only rendered for VMs
  that exist (stale entries never error the page).

### 2. Port health UI (VM page)

- New "Port health" section on `/ops/vm`: the saved list, each row with
  live status (open/closed + RDP badge when the handshake answers),
  a per-row re-check, a check-all, an add form (port number), and a
  remove button per row.
- On page load the section auto-probes every saved port (parallel
  `fetch` calls to the existing endpoint) — this is the "see if healthy
  when I click the VM" ask.
- Save/remove go through two small endpoints: `POST /ops/vm/ports`
  (form-encoded like every other ops POST: `vmName` plus repeated `ports`
  keys; full replace, validated) and the same endpoint with no `ports`
  keys to clear. VM name validated with the existing spaced-name pattern;
  ports validated as integers. Unknown names are accepted (a watchlist
  may precede its VM) but only rendered for VMs that exist; the probe and
  install endpoints 404 unknown VMs like ping does, and install 400s when
  the VM is not Running (start it first — no auto-start).

### 3. Encrypted password store

- Windows DPAPI, **user scope** (PowerShell `ConvertFrom-SecureString`
  default): the OS holds the key, no key file to manage, survives
  reboots, unreadable to other users and to the naked eye.
- Encrypt: plaintext travels in child-process env only
  (`$env:APP_PASSWORD` → `ConvertTo-SecureString -AsPlainText -Force` →
  `ConvertFrom-SecureString`), blob stored. Decrypt: blob in env,
  SecureString round-trip, plaintext returned on stdout into agent
  memory only, then used via the established secret-env pattern.
- Decrypt failure (service account changed, corrupt blob) is treated as
  **unset**, never an error: the UI shows "not set" and protected
  actions 400 with "no stored admin password".
- Agent factory takes injectable `protectFn`/`unprotectFn` (default: the
  runPs DPAPI scripts) so unit tests cover everything except the DPAPI
  call itself with a labeled test-only reversible transform.
- Honest limits (shown in the UI help text, not buried): this stops
  naked-eye and backup scraping, not code running as the agent's own
  user or local admins.

### 4. Password UI (ops index page)

- Small card on `/ops`: status line (`Set for <user>, updated <time>` /
  `Not set`), a change form (username input prefilled `administrator`,
  same hostile-character rules as the provisioning admin user, plus the
  password input), and a clear button. Neither value is ever rendered
  back. Routes (form-encoded): `POST /ops/guest-password/set { user,
  password }`, `POST /ops/guest-password/clear {}`; status arrives via
  the `/ops` render opts. Set/clear append audit entries
  (`guest-password.set`, `guest-password.clear`) naming the user but
  never the password.

### 5. App install (VM page)

- New "Install application" section: installer URL + arguments inputs and
  an Install button. Defaults (my call): args empty with placeholder
  examples (`/quiet /norestart` for MSI); URL `http(s)` only, validated
  with the existing image-URL validator; basename derived server-side
  with the existing URL-basename helper (validated segment, no
  traversal).
- Flow (async job reusing the existing ops async-job registry, shape,
  and caps; no new mutual exclusion with power/update jobs — installs
  never 409 against them, concurrent installs get separate ids):
  `POST /ops/vm/app-install` (form-encoded: `vmName`, `url`, optional
  `args`) → `202 { id }`;
  `GET /ops/vm/app-install/status?id=` → `{ status, log, done }`,
  polled inline like the run page. Steps: resolve stored credential
  (400 if unset; the pair is global — one credential for every VM's
  installs) → guest downloads URL to `$env:TEMP\<basename>`
  (`Invoke-WebRequest`) → `.msi` via `msiexec /i <file> <args>`,
  anything else via `Start-Process -FilePath <file> -ArgumentList
  <args> -Wait` → log basename + exit code. Exit `3010` counts as
  success-with-reboot; any other non-zero exit or download failure
  fails the job loudly with the tail.
- Basename hostile matrix (checked pre-spawn, 400): non-empty after
  trim, at most 100 chars, `^[A-Za-z0-9][A-Za-z0-9._-]*$` (no
  separators, no `..`, no leading dot). Args travel to the guest via
  child-process env so they are literal data, never script text:
  capped at 2048 chars, NUL rejected, otherwise unvalidated.
- URL and args travel to the guest via child-process env (established
  pattern — ops `runPs` gains the optional env passthrough mirroring
  provision's runner), never interpolated into script text.
- Guest internet access is assumed ( guests already use 8.8.8.8 DNS via
  the host gateway); offline guests fail loudly at download, which is
  correct behavior, not a silent skip.

## Decision log (operator answers + calls to check while reading)

- Credential is a global username + password pair, user choosable
  (operator answer 2026-12-14 — not Administrator-fixed).
- Unreadable blob (service account change, corrupt file) degrades to
  unset; operator re-enters (operator answer 2026-12-14).
- One file (`guest-ops.json`), 20-port cap per VM — my calls.
- Args default empty with MSI examples in the placeholder — my call.
- Install job timeout 30 minutes — my call.

## Test strategy

- Unit (hermetic): file read/write round-trip + corrupt-file degrades;
  port validation matrix; URL/args validation; DPAPI round-trip with
  injected fakes; decrypt-failure → unset; blob never contains the
  password; log lines carry basename only.
- Endpoint (loopback, mocked runPs): ports save/replace/clear + hostile
  names rejected pre-spawn; app-install 202 + status transitions;
  missing credential 400; unknown VM 404.
- Page (string contract, established pattern): VM page contains the
  ports section + install form; ops index contains the password card;
  scripts poll the right endpoints and stop polling on errors.
- Full `npm test` green; no self-check script changes needed.
