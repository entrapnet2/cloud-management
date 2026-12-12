# Agent API for self-check plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every action the self-check needs runs inside the agent loopback API, so the script becomes a pure HTTP client plus report writer.

**Architecture:** Extend `mode=empty` provisioning with agent-generated unattend (private copy + offline Panther inject, credentials from `adminUser`/`adminPassword` answers) and plan-integrated guest networking; add five small `ops.js` endpoints (vm status with heartbeat/IPs, host→guest ping, VM delete with private-disk cleanup, switch delete with attached-VM refusal, host vNIC address set/clear); document all of them in `openapi.js` (the route-coverage test enforces this); rewrite the script to drive only these.

**Tech Stack:** Node 22 built-ins + fixed-text PowerShell (single-quoted interpolation of allowlisted values only — the existing `q()` pattern), `node:test` hermetic fakes, loopback-only HTTP.

**Spec:** user direction in chat (no separate design doc): "the test script job is to test, all the action must happen inside the api that use by agents". Prior art: `agent/src/provision.js` ad-rds guest steps (`guestIpScript`, `secretEnv`, `needsPassword`), `agent/src/ops.js` sync endpoints (`/ops/vm/nat`, `/ops/vm/public-ip`), `agent/src/os-images.js` `cachePathFor`.

## Global Constraints

- Node built-ins only in agent runtime (the exe is a Node 22 SEA bundle; no new npm deps).
- No unvalidated input reaches `powershell.exe`: names/paths/URLs ride single-quoted after the existing validators (`VM_NAME_RE_SPACED`, `validateName`-style strict checks, `validateImageUrl` for http(s) URLs with no quotes/separators).
- Secrets (`adminPassword`) travel only in the triggering request and child-process env, never into saved state, logs, or audit entries (`sanitizeAnswers` already strips it; audit records only idempotency/action/target).
- Legacy single-name provision path stays frozen: `adminPassword`/guest networking require the client naming flow (`ip`), else 400.
- ISO + `adminPassword` is 400 (ISO parks for manual setup by design).
- Never delete or mutate shared image bytes: private copies live under `<imageDir>/private/`; delete removes a disk only under that prefix.
- The agent never fetches an answer file: it generates `unattend.xml` itself from `adminUser`/`adminPassword` answers (oobeSystem OOBE-skip + Administrator password, `PlainText:true`), so the file always matches the credentials the guest steps use. No URL, no default file anywhere.
- TDD with watched RED/GREEN per task; full `npm test` green before each commit.

## Review Focus

- A `vmName` with spaces/quotes reaching PowerShell — expect 400 before any spawn, never interpolation (pinned by hostile-name tests in each endpoint task).
- `deleteDisk: true` on a VM attached to the shared cache — expect refusal with `diskKept` + reason, never deletion (pinned in Task 5).
- `POST /ops/switches/delete` for a switch with VMs attached — expect 400 naming the VMs (pinned in Task 5).
- Resume of an unattend run in a fresh process — expect the same deterministic private path and idempotent overwrite (pinned in Task 1).
- A second `agent.exe` starting while one runs — expect immediate refusal naming the holder pid (already implemented in `singleton.js`; new endpoints change nothing here, no task needed).

---

### Task 1: Unattended image prep in `mode=empty` (agent-generated unattend + private copy)

**Files:**
- Modify: `agent/src/os-images.js` (export `cacheFileName`, `urlBasename`)
- Modify: `agent/src/provision.js` (~lines 240-320 `buildImageSteps`, ~lines 386-442 `buildProvisionPlan` empty branch incl. legacy)
- Test: `agent/test/provision.test.js`, `agent/test/os-images.test.js`

**Interfaces:**
- Consumes: `fetchImage`, `cachePathFor` (existing).
- Produces: `escapeXml(s: string) -> string` (`&<>"'` escaped); `buildUnattendXml({adminUser: string, adminPassword: string}) -> string` (fixed oobeSystem document mirroring the proven answer-file shape: `International-Core` en-US + `Shell-Setup` `AdministratorPassword` `PlainText:true` + `HideEULAPage`); `buildUnattendSteps({ vmName: string, sourcePath: string, unattendXml: string, privatePath: string, allowSpaces: boolean }) -> steps[]` (node-fs copy source→private, then one fixed `Mount-VHD → Panther → write `$env:UNATTEND_XML` → Dismount-VHD in try/finally` runPs script — secrets travel only in child env, never interpolated); `privateVhdName(sourceBase: string, vmName: string) -> "<cacheBase>-<sha8hex(vmName)>.vhdx"`; plan puts attach on the private path; `answers.adminUser` defaults to `administrator` when `answers.adminPassword` is present.

- [ ] **Step 1: Write failing tests** in `agent/test/provision.test.js`: scoped empty+url+adminPassword yields steps `[switch, new-vm, fetch-image, unattend, attach-vhd]` with attach path under `images/private/`; legacy vhdPath+adminPassword yields `[switch, new-vm, unattend, attach-vhd]`; ISO+adminPassword throws `/unattend/i` before any PowerShell; `adminUser` defaults to `administrator` when `adminPassword` is given without it; `escapeXml` unit cases (`&<>"'`); `buildUnattendXml` contains the password only XML-escaped and `PlainText>true`; `os-images.test.js`: `cacheFileName`/`urlBasename` unit cases (basics + sanitization).
- [ ] **Step 2: Run them** (`cd agent && node --test test/provision.test.js test/os-images.test.js`): expect FAIL (no such exports/steps).
- [ ] **Step 3: Implement** exports + plan wiring. Private dir is `<planDestDir>/private` (created as needed). Copy overwrites (idempotent resume). The mount script reads the answer XML from `$env:UNATTEND_XML` (passed via child env like the guest password, never interpolated); the XML itself is built in Node with `escapeXml`.
- [ ] **Step 4: Run tests**: expect PASS, full suite green.
- [ ] **Step 5: Commit** (`git add agent/src/provision.js agent/src/os-images.js agent/test/provision.test.js agent/test/os-images.test.js`, message `feat: unattended image prep with private VHDX copy in empty provision`).

### Task 2: Plan-integrated guest networking for `mode=empty` (`ip` + `adminPassword`)

**Files:**
- Modify: `agent/src/provision.js` (empty branch only, scoped path; new `guestNetScript({vm, ip, user})` builder + start step when active)
- Test: `agent/test/provision.test.js`

**Interfaces:**
- Consumes: `buildImageSteps` output, `secretEnv`, `q()` (existing).
- Produces: steps `..., attach-*, start, guest-net` iff `answers.adminPassword` non-empty (else unchanged step list); `guest-net` is `needsPassword: true`, runs one fixed `Invoke-Command -VMName` script (set static IP idempotently, ensure `HyperVAgent-ICMPv4` allow rule, print hostname), logs `guest hostname: <name>` via `onLog`.

- [ ] **Step 1: Write failing tests**: scoped empty+adminPassword yields `[..., attach-vhd, start, guest-net]` and `guest-net` step is `needsPassword`; run via `runProvision` with `secrets: {adminPassword}` and fake runPs asserts the fixed script contains no interpolated secrets and the log has `guest hostname:`; run without secrets throws `/adminPassword/i` before any guest PowerShell; legacy+adminPassword throws `/client/i` before any PowerShell.
- [ ] **Step 2: Run test file**: expect FAIL.
- [ ] **Step 3: Implement** builder + branch wiring (scoped path only; ad-rds untouched; user arg single-quoted via `q()`, password only via `secretEnv`).
- [ ] **Step 4: Run tests**: expect PASS, full suite green.
- [ ] **Step 5: Commit** (`feat: plan-integrated guest networking for empty VMs`).

### Task 3: Read endpoints `GET /ops/vm/status` and `POST /ops/vm/ping`

**Files:**
- Modify: `agent/src/ops.js` (new `buildHeartbeatScript`, handlers; reuse `cachedRun` adapters path like `/ops/suggest-range`, live heartbeat query)
- Test: `agent/test/ops-ui.test.js` (existing `withOpsServer` harness)

**Interfaces:**
- Consumes: `listVms`, `listAdapterSwitches`, `cachedRun`, `VM_NAME_RE_SPACED` (existing).
- Produces: `GET /ops/vm/status?name=` → 200 `{name, state, heartbeat: string|null, ips: string[], actionable}`, 400 invalid name, 404 unknown VM; `POST /ops/vm/ping {vmName, count?}` → 200 `{ok:true, ip, replies:true, count}`, 400 (unknown VM / no usable guest IPv4 / bad count 1-10), 500 on spawn failure. Ping uses fixed `Test-Connection -ComputerName '<ipv4>' -Count <n> -Quiet`, first non-APIPA/non-loopback IPv4.

- [ ] **Step 1: Write failing tests**: status returns heartbeat+ips for a known VM (fakes: listVms row, adapter JSON, heartbeat stdout `OK`); 404 for unknown; 400 for hostile name with no spawn; ping returns `{ok, ip, replies}` parsing `True`/`False` stdout; ping 400 when the VM has no usable IP; ping rejects count 99.
- [ ] **Step 2: Run file**: expect FAIL.
- [ ] **Step 3: Implement** handlers in existing style (text 400/404 like `/ops/power`, JSON 500s).
- [ ] **Step 4: Run tests**: expect PASS, full suite green.
- [ ] **Step 5: Commit** (`feat: vm status and ping endpoints for loopback checks`).

### Task 4: Destructive endpoints `POST /ops/vm/delete`, `POST /ops/switches/delete`, `POST /ops/switches/host-address`

**Files:**
- Modify: `agent/src/ops.js` (`createOpsApi` gains optional `imageDir`, default `path.join(stateDir, "images")`; new handlers + small validators)
- Test: `agent/test/ops-ui.test.js`

**Interfaces:**
- Consumes: `listVms`, `listAdapterSwitches`, `listSwitches`, audit helpers (existing `safeAudit` pattern).
- Produces: `POST /ops/vm/delete {vmName, deleteDisk?}` → 200 `{ok:true, diskRemoved? , diskKept?}` (TurnOff if needed + Remove-VM; disk removed only under `<imageDir>/private/`, else kept with reason); unknown VM 404; hostile name 400 pre-spawn. `POST /ops/switches/delete {switchName}` → 200 `{ok:true}`; 400 unknown switch or attached VMs (names them); strict name check (non-empty, no quotes/separators/parens/newlines). `POST /ops/switches/host-address {switchName, ip} | {switchName, clear:true}` → 200 `{ok:true, interfaceAlias, ip? , existed?|cleared?}`; idempotent set; clear removes IPv4s on that vNIC. Audit start+done entries for all three.

- [ ] **Step 1: Write failing tests**: delete unknown VM 404 with no spawn; delete removes VM and only a private-prefix disk (shared cache path kept with reason); switch delete refuses attached switch naming VMs; switch delete removes an empty one; host-address set is idempotent (second call reports existed); clear removes; hostile switch name 400 pre-spawn.
- [ ] **Step 2: Run file**: expect FAIL.
- [ ] **Step 3: Implement** handlers (fixed scripts, single-quoted validated names; `Remove-VMSwitch`/`Remove-NetIPAddress -Confirm:$false`).
- [ ] **Step 4: Run tests**: expect PASS, full suite green.
- [ ] **Step 5: Commit** (`feat: loopback delete and host-address endpoints`).

### Task 5: OpenAPI coverage for the new endpoints

**Files:**
- Modify: `agent/src/openapi.js`, `agent/test/openapi.test.js` (only if new assertions needed)
- Test: existing `agent/test/openapi.test.js` route-coverage test

**Interfaces:**
- Consumes: endpoint contracts from Tasks 1-4 (paths, methods, status codes, `adminPassword` never-logged note).
- Produces: `openApiDocument.paths` entries for `/ops/vm/status`, `/ops/vm/ping`, `/ops/vm/delete`, `/ops/switches/delete`, `/ops/switches/host-address`, plus `adminUser`/`adminPassword` request fields on `POST /provision/start`.

- [ ] **Step 1: Run openapi tests**: expect FAIL on `undocumented routes` (new `url.pathname` literals).
- [ ] **Step 2: Document** the five endpoints + two provision fields with exact codes from Tasks 3-4.
- [ ] **Step 3: Run tests**: expect PASS, full suite green.
- [ ] **Step 4: Commit** with Task 4 (`docs: openapi for delete/host-address/status/ping`) — fold into Task 4's commit.

### Task 6: Self-check script becomes a pure API client

**Files:**
- Modify: `scripts/Test-AgentSelfCheck.ps1`
- Test: `agent/test/selfcheck-script.test.js`

**Interfaces:**
- Consumes: endpoints from Tasks 3-4 + existing provision/power/suggest-range/status.
- Produces: script flow prereqs → agent locate → switch (reuse-or-create) → suggest IP → leftover guard via `GET /ops/vm/status` (404 = absent) → provision `{osSource:custom, ip, adminUser, adminPassword}` → poll → assert run log has `guest hostname:` → status loop for heartbeat → `host-address` set `.1` → `vm/ping` → cleanup `vm/delete {deleteDisk:true}` + `switches/delete` (only if created) + `host-address clear`. No Hyper-V/network cmdlets anywhere (reads included); `-GuestPassword` required (fail fast); report unchanged in shape.

- [ ] **Step 1: Write failing tests**: extend the no-direct-cmdlet test to forbid `Get-VM*`, `Mount/Dismount-VHD`, `New-VHD`, `New-NetIPAddress`, `New-NetFirewallRule`, `Set-Partition`, `Stop-VM`, `Remove-VM*`, `Test-Connection`, `Invoke-Command` in code lines; require new paths (`/ops/vm/status`, `/ops/vm/ping`, `/ops/vm/delete`, `/ops/switches/delete`, `/ops/switches/host-address`, `adminUser`, `deleteDisk`); require the guest-password fail-fast message; require `-GuestUser`/`-GuestPassword` passed as `adminUser`/`adminPassword` answers; require no `UnattendXmlUrl` param (no URL mechanism at all).
- [ ] **Step 2: Run test file**: expect FAIL.
- [ ] **Step 3: Rewrite** the script to the flow above (keep param-engine-free defaults, ScriptDir fallback, proxy bypass, URL/ID logging).
- [ ] **Step 4: Run tests**: expect PASS, full suite green.
- [ ] **Step 5: Commit** (`feat: self-check drives the agent API end to end`).

## Non-goals

- HTML form inputs for the new provision fields (API-first; form unchanged).
- Portal API changes (separate service, Bearer JWT, untouched).
- DHCP/server work on the test switch (static IPs via the new endpoints instead).
- Unattended domain join or product-key handling beyond passing the file through.
