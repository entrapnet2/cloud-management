# Web PubSub host install (per-host manual step)

> Prefer the released exe: every push builds `agent.exe` on GitHub
> Actions and attaches a versioned zip (e.g. `hyperv-agent-1.2.zip`) to the
> [`continuous` pre-release](../../releases) — plus a versioned pre-release
> per build. Download the zip, extract `agent.exe` (plus
> `Test-AgentSelfCheck.ps1`, the host self-check) on the host to
> `C:\hyperv-agent\agent.exe`, and either set the three environment
> variables below or just run it: with no config and an interactive console
> it opens a loopback-only setup page where you fill the three values in
> once (it saves them next to the exe, then starts). No config plus no
> console (service, CI) still fails fast naming what is missing. Keep
> reading for the from-source service install instead.

The API never hands its Web PubSub access key to hosts. Each host gets a
**host secret** (a bearer credential for `POST /negotiate` only) and trades
it for short-lived (6h TTL), group-scoped (`hyperv.{hostId}`) connection
URLs that it renews itself at 5h. One secret per host: a leak or rotation
affects that host alone.

## 1. Mint a secret (on the API server / operator workstation)

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
# -> e.g. 9f2c... (64 hex chars). Record which host it belongs to.
```

Secrets are lowercase hex from this command, pasted verbatim on both
sides (the API compares exact strings, timing-safe). The CSV form of
`HOST_SECRETS` splits on the first `:` per pair, so a secret containing
`:` must use the JSON form — hex output never contains one.

## 2. Store it server-side (API)

Add the pair to the API environment as `HOST_SECRETS` (JSON object or
`hostId:secret,...` CSV), then restart the API:

```bash
# JSON form
HOST_SECRETS='{"host-1":"9f2c...","host-2":"ab41..."}'
# ...plus the Azure Web PubSub wiring (Task 4 setup owns these values):
WEBPUBSUB_CONNECTION_STRING='Endpoint=https://<ns>.webpubsub.azure.com;AccessKey=<key>;Version=1.0;'
WEBPUBSUB_HUB='<hub>'
```

## 3. Install it on the Windows host (the agent machine)

Preferred: run the installer script in an elevated PowerShell on the host.
It copies the agent to `C:\hyperv-agent`, writes a locked-down wrapper
with the three values below, and registers a SYSTEM task that starts at
boot and restarts on failure:

```powershell
Copy-Item \\fileserver\share\hyperv-manager\scripts\Install-Agent.ps1 .
# -HostId defaults to this machine's computer name; override only if the portal knows it by another name
powershell -ExecutionPolicy Bypass -File .\Install-Agent.ps1 -HostSecret <from-step-1> -NegotiateUrl https://<portal>/negotiate
```

(Any way of getting `scripts/Install-Agent.ps1` plus the `agent/` folder
onto the host works: `git clone https://github.com/entrapnet2/cloud-management.git`
if git is installed there, otherwise a file share or USB stick.) To remove it later, re-run with `-Uninstall.

The agent needs exactly three values (the script takes them as
parameters and never stores them anywhere else):

| Variable       | Value                                                        |
|----------------|----------------------------------------------------------------|
| `HOST_SECRET`  | the secret minted in step 1 (optional for now — offline until set) |
| `NEGOTIATE_URL`| `https://<api>/negotiate` (optional for now — offline until set)   |
| `HYPERV_HOST_ID` | defaults to the Windows computer name; override only if the portal knows this host by another name |

```powershell
# Service install (run the script; manual alternative below)
powershell -ExecutionPolicy Bypass -File .\Install-Agent.ps1 -HostSecret <from-step-1> -NegotiateUrl https://<portal>/negotiate
```

Getting back to the setup page later: the setup page doubles as on-demand
settings. The first run opens it in your browser and waits for the first
save; afterwards it starts quietly in the background on every boot while
config is still incomplete — no browser popup, no waiting — at the URL
saved in `setup.url` next to `.env` (check the agent's startup log for
the address, or follow the "Agent setup" link at the top of the local
ops page). Change anything there at any time; the agent picks up saved
values as it runs. If the page was closed, just run `agent.exe --setup`
(or restart the exe while still unconfigured) and it opens again — an
explicit `HOST_SECRET` is never required to reach it.

Manual alternative (e.g. you prefer NSSM or Task Scheduler by hand):
set the three environment variables on the service and run
`node C:\hyperv-agent\src\agent.js` at startup as SYSTEM
(`HYPERV_HOST_ID` may be omitted — the computer name is used).

## Exe vs service, and the offline provisioning page

Both install shapes run the same entry point (`agent/src/agent.js`).
The released `agent.exe` is that entry bundled as a Node 22
single-executable (SEA); the service install runs it from source with a
system Node. Either way, while the agent runs it also serves a
loopback-only **offline provisioning page** (create switch / empty VM /
full AD + RDS pair, with live logs and resume across restarts) at the URL
saved in `provision.url` next to `.env` — no portal connection needed,
secrets are never stored. The page listens on fixed port 8889
(override with `--ops-port <n>` or the `OPS_PORT` environment variable;
on a clash it falls back to an ephemeral port and the note file carries
the real address). Every endpoint on this server is machine-readable at
`GET /openapi.json` (OpenAPI 3.x, served by the agent itself, no auth —
loopback bind only). `/docs` serves the offline try-it page (same loopback
bind, no auth), with a link from `/ops` and `/provision`.
The same server also serves a loopback-only
**local ops page** (`/ops`, second line of `provision.url`): VM status
with per-VM power buttons and recent activity, backed by the same
allowlisted Hyper-V cmdlets. Each VM name links to a per-VM detail view
(`/ops/vm?name=...`) showing the outside→inside network chain with each
hop labeled by its source: the recorded public endpoint, the host
`Get-NetNatStaticMapping` forwarding into the guest, and the Hyper-V guest
address. The public endpoint is recorded on the detail page (blank port
defaults to 3389, blank IP clears the record) and kept in
`nat-map.json` next to `.env` (guest addresses are re-read live, with a
60-second cache so repeat visits stay fast — a brand-new address can
take up to a minute to appear); the `/ops` table also lists unmapped
forwards — forwarding-table rows pointing at an address no current VM
has, usually a deleted VM's leftover. The detail page's "Add host
forward" form creates a new static mapping (`/ops/vm/nat`): external
port (required), internal port (default 3389) and protocol (TCP/UDP)
with the guest IP resolved from Hyper-V and the host NAT taken from
`Get-NetNat` (exactly one required); duplicates are refused, every
creation is audited, and opening the port asks for confirmation first.
Starting, stopping, and restarting VMs from a
browser stays in the portal: power commands flow portal → Web PubSub →
agent, and the agent executes only allowlisted Hyper-V cmdlets.

### Client networking (naming, switches, grouping)

VM names follow `client - server - ip` (e.g. `EVCO 2 - RDP - 172.31.4.9`):
the create forms take client, server, and IP as three separate fields plus
a switch dropdown (the host's existing switches plus a "new switch"
option) and join them with ` - `. One client = one switch = one
third-number group under `172.31.x.x` (all of EVCO's machines are
`172.31.4.*`); the IP field carries a suggestion hint with the next free
group (highest third number in use + 1) from `/ops/suggest-range`. A new
VM's IP must sit in the chosen switch's group and must not duplicate any
existing VM address — a foreign or duplicate address is rejected with
400 before any PowerShell runs, naming the expected group. The `/ops`
server list groups by client in first-appearance order (names that do not
follow the convention land under "Other", never hidden); each row shows
the server type and IP, with the name linking to the per-VM detail view.

To build the exe yourself (Windows host or build VM with Node.js 22+):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\Build-AgentExe.ps1 -Version 1.7
# -> dist\hyperv-agent-1.7.zip (agent.exe beside it)
```

(`npm run build:exe` from `agent/` does the same with `-Version dev`.)
Every push to `webpubsub-migration`/`master` already builds and publishes
the same artifact to the `continuous` pre-release, so a local build is
only needed for air-gapped hosts.

## 4. Verify

- `agent.exe --version` prints the build version (e.g. `hyperv-agent 1.5`) and exits 0 — quickest proof the exe is good.
- Agent log shows `hyperv agent: host host-1, group hyperv.host-1 (webpubsub)`.
- On every start the agent prints its version and checks GitHub for a newer release (`up to date`, `update available: vX -> vY` with the release link, or a quiet offline note). To upgrade, download the newer `hyperv-agent-<version>.zip` from the [`continuous` pre-release](../../releases) and replace the exe (keep the old one as backup until the new one reports in).
- `POST /servers/:id/power` for a VM on `host-1` dispatches; the agent
  executes it and step events flow back (same allowlisted PowerShell path —
  execution semantics are unchanged).
- Renewal is automatic: at 5h the agent renegotiates on the healthy socket;
  if Azure kills the connection (token expiry → close 4401), the next
  60s poll renegotiates and resumes the same group with no operator action.
- History is kept in `logs\agent-YYYY-MM-DD.log` next to the agent (one
  file per day, last 7 days; older files are deleted at startup and at
  each midnight rollover). Every PowerShell command the agent spawns is
  traced there as a `powershell ps1> ...` line (scripts only — secrets
  travel in the child-process environment and are never logged), and each
  completion line (`powershell ps1 done ...`) carries the same `psN` id so
  overlapping spawns pair up.

## Updates

The loopback-only **local ops page** (`/ops`, second line of
`provision.url`) has an **Updates** section. It shows the running version
against the latest `hyperv-agent-<version>.zip` on the
[`continuous` pre-release](../../releases) (checked at boot, re-checked
hourly, `offline` when GitHub is unreachable), plus the outcome of the
last upgrade.

- **Check now** re-checks GitHub on demand (same as the hourly re-check).
- When an update is available, **Update** asks for confirm first. On
  confirm the agent downloads the versioned zip, verifies its SHA256
  against the release's `SHA256SUMS.txt` and boot-checks the candidate
  (`agent.exe --version` must print exactly the new version) — any
  failure aborts with the old binary untouched.
- Up to date but want to prove the updater works anyway? The same
  section offers **Reinstall**, which runs the exact same pipeline on
  the current version instead of a newer one: same download, same
  verification, same restart handshake, same rollback on failure.
- On success the agent records a `pending` marker, swaps the verified
  candidate into place itself (previous binary kept as one `.bak`
  generation), and reboots differently per context. From an
  interactive console it spawns the successor visibly and exits only
  after the new instance boots and claims the pending marker as `ok`
  — a missing claim within the timeout rolls everything back and the
  old agent keeps running, so a dead successor can never strand the
  host. The successor inherits the console context, so on an
  unprovisioned host it keeps idling on the setup page instead of
  exiting with `missing required config`. As a scheduled task it still uses the detached updater with
  its proof-of-life transcript gate for the same guarantee. Power and
  provisioning requests refuse with `409 update in progress` while an
  update runs, and an update refuses with `409` while a power or
  provisioning job is running.
- The result lands in `upgrade-result.json` next to `.env`
  (`restart`: `ok`, `restartFailed`, or `failed`) — shown in the Updates
  section and logged once at the next boot (`last upgrade X -> Y`).
  `restartFailed` means the swap succeeded but the task restart did not:
  start the scheduled task manually. Whatever happens, the detached
  updater narrates every step to `upgrade.log` next to the exe —
  waiting, swap, verify-boot, restart attempts with their exit codes —
  so a silent update is always diagnosable after the fact. If the new
  version lands but no window appears, check that log first: an
  interactive console gets a direct relaunch, a scheduled task gets
  `schtasks /run`.

Custom task names: `Install-Agent.ps1 -TaskName <name>` writes
`$env:AGENT_TASK_NAME` into the wrapper, and the updater restarts that
task name (default `HyperVAgent`). If you installed by hand, set
`AGENT_TASK_NAME` alongside the other three variables so an update
restarts the right task.

## Rotation / revocation

Change the secret in `HOST_SECRETS` (API restart) **and** on the host. The
host's next renew fails until its copy is updated; other hosts are
unaffected. To revoke without replacement, delete the host's entry: the
host then gets `403 invalid credentials` (unknown hosts and wrong
secrets share one 403 shape, so hosts are not enumerable) and stays
offline until re-provisioned.
