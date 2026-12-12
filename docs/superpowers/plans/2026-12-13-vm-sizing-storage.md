# VM Sizing, Dynamic Memory, Guest Online/Activated, Library Storage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Empty-VM provisioning sizes vCPU from RAM (E-series), uses dynamic memory by default, brings the guest online/activated on host time, and relocates finished VMs to `[drive]:\[client]\[server]`.

**Architecture:** Extend `agent/src/provision.js` builders (vCPU, memory, host-net, guest-net, guest-activate, move-storage steps) with secrets traveling only in child env; plumb new answers through `agent/src/provision-ui.js` (form, secrets, resume, sanitize) with drive/presets from env; document new fields in `agent/src/openapi.js`.

**Tech Stack:** Node 22 built-ins, fixed-text PowerShell via `q()` single-quoting, `node:test` hermetic fakes, loopback-only HTTP.

**Spec:** docs/superpowers/specs/2026-12-13-vm-sizing-storage-design.md

## Global Constraints

- Node built-ins only in agent runtime (Node 22 SEA bundle; no new npm deps).
- No unvalidated input reaches `powershell.exe`: names/paths/URLs ride single-quoted after existing validators (`VM_NAME_RE_SPACED`, `validateName`-style strict checks).
- Secrets (`adminPassword`, `productKey`) travel only in the triggering request and child-process env, never into saved state, logs, or audit entries (`sanitizeAnswers` strips both).
- Legacy single-name provision path stays frozen: `adminPassword`/guest networking require the client naming flow (`ip`), else 400.
- ISO + `adminPassword` is 400.
- Never delete or mutate shared image bytes: private copies live under `<imageDir>/private/`; a non-empty library target fails loudly instead of overwriting.
- The agent never fetches an answer file: it generates `unattend.xml` itself. No URL, no default file anywhere.
- TDD with watched RED/GREEN per task; full `npm test` green before each commit.

## Review Focus

- A `drive` like `C:` with a trailing colon or `..` reaching `C:\Windows` — expect 400 before any spawn, never a move outside the library drive (pinned in Task 5).
- A `client` of `..` or `a\b` or `CON` in the folder path — expect 400 pre-spawn naming the field (pinned in Task 5).
- A `productKey` with quotes/separators reaching PowerShell — expect 400 before any spawn, never interpolated (pinned in Task 4).
- A host zone id with `;` or newline reaching `Set-TimeZone` — expect 400 pre-spawn (pinned in Task 3).
- A guest that never answers or never reaches Licensed — expect park with the exact reason in the run log, never silent success (pinned in Tasks 3–4).

---

### Task 1: vCPU derivation and dynamic/static memory step

**Files:**
- Modify: `agent/src/provision.js` (new `E_MEMORY_GB`, `deriveVcpu`, `buildMemoryStep`; extend `vmCreateScript`/`buildNewVmStep`; wire into empty branch)
- Test: `agent/test/provision.test.js`

**Interfaces:**
- Consumes: `validateMemory`, `q()` (existing).
- Produces: `deriveVcpu(memoryBytes: number) -> number` (E sizes GB `[16,32,64,128,256,512]`, first size ≥ request wins, vCPU = size/8); `vmCreateScript({name, memoryBytes, switchName, vcpu})` appends `-ProcessorCount <vcpu>`; `buildMemoryStep({vmName, memory, dynamic=true, allowSpaces}) -> step` named `memory` (dynamic: `Set-VMMemory -DynamicMemoryEnabled $true -MinimumBytes 4GB -StartupBytes clamp(max/4,4GB,max) -MaximumBytes max`; static/absent flag: no step).

- [ ] **Step 1: Write the failing tests**

```js
// E-series table + free-form mapping + New-VM + memory step presence
test("vcpu follows the smallest E-series size fitting the RAM", () => {
  const { deriveVcpu } = require("../src/provision");
  const G = 1024 ** 3;
  assert.equal(deriveVcpu(4 * G), 2);
  assert.equal(deriveVcpu(8 * G), 2);
  assert.equal(deriveVcpu(16 * G), 2);
  assert.equal(deriveVcpu(20 * G), 4);
  assert.equal(deriveVcpu(32 * G), 4);
  assert.equal(deriveVcpu(64 * G), 8);
});
// + New-VM carries -ProcessorCount 4 for 32GB; empty+adminPassword steps
// include "memory" after "new-vm"; dynamic off omits it; 4GB clamps to 4/4/4.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/provision.test.js` from `agent/`
Expected: FAIL with "deriveVcpu is not a function"

- [ ] **Step 3: Implement `deriveVcpu`, extend `vmCreateScript`/`buildNewVmStep`, add `buildMemoryStep`, wire into the empty branch (client flow only; ad-rds untouched)**

`buildNewVmStep` derives vCPU itself from `memory` so call sites are unchanged. `buildMemoryStep` validates `dynamic` as a truthy flag (`isNewSwitchFlag`-style); non-numeric memory still throws via `validateMemory`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/provision.test.js` from `agent/`
Expected: PASS; then full `npm test` from `agent/` PASS

- [ ] **Step 5: Commit**

```bash
git add agent/src/provision.js agent/test/provision.test.js
git commit -m "feat(agent): E-series vCPU and dynamic memory step"
```

### Task 2: Form, API, and config plumbing

**Files:**
- Modify: `agent/src/provision-ui.js` (empty-form fields, secrets/resume/sanitize for `productKey`, `libraryDrive`/`memoryPresets` options)
- Modify: `agent/src/setup-ui.js` (drive input + save)
- Modify: `agent/src/agent.js` (read `VM_DISK_DRIVE` default `F`, `VM_MEMORY_PRESETS` default `4,8,16,32,64,128`, pass as options)
- Modify: `agent/src/openapi.js` (document `dynamicMemory`, `productKey` on `POST /provision/start`)
- Test: `agent/test/provision-ui.test.js`, `agent/test/openapi.test.js`, `agent/test/setup-ui.test.js`

**Interfaces:**
- Consumes: `deriveVcpu` not needed here; `sanitizeAnswers` (extend to strip `productKey`).
- Produces: empty form renders `dynamicMemory` checkbox (checked), `productKey` input (value = Datacenter GVLK default), memory input with preset datalist; `run.secrets` may carry `productKey` alongside `adminPassword`, restored on resume exactly like `adminPassword`; `createProvisionApi({..., libraryDrive, memoryPresets})`.

- [ ] **Step 1: Write the failing tests**

```js
// form HTML contains the new fields; sanitize strips productKey;
// resume re-supplies it; openapi documents both fields.
test("empty form offers dynamic memory and a prefilled product key", () => {
  // renderProvisionPage HTML includes name="dynamicMemory" checked,
  // name="productKey" with the GVLK value, memory datalist presets.
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/provision-ui.test.js test/openapi.test.js test/setup-ui.test.js` from `agent/`
Expected: FAIL (fields absent)

- [ ] **Step 3: Implement fields, secrets/resume/sanitize parity with `adminPassword`, env options, setup-ui input, openapi entries**

`sanitizeAnswers` strips `adminPassword` and `productKey`; resume/start handlers copy the `form.adminPassword` pattern for `form.productKey`. `productKey` format check: groups of 5 alphanumerics (`/^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/i`), 400 otherwise, before any spawn.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/provision-ui.test.js test/openapi.test.js test/setup-ui.test.js` from `agent/`
Expected: PASS; then full `npm test` from `agent/` PASS

- [ ] **Step 5: Commit**

```bash
git add agent/src/provision-ui.js agent/src/setup-ui.js agent/src/agent.js agent/src/openapi.js agent/test/provision-ui.test.js agent/test/openapi.test.js agent/test/setup-ui.test.js
git commit -m "feat(agent): form, API, and config for memory/key/drive"
```

### Task 3: Host address ensure plus gateway/DNS/browse/timezone in guest-net

**Files:**
- Modify: `agent/src/provision.js` (`gatewayFor`, `buildHostNetStep`, extended `guestNetScript`/`buildGuestNetStep`)
- Test: `agent/test/provision.test.js`

**Interfaces:**
- Consumes: `waitForGuestReady` readiness loop (extract from current inline loop: `waitForGuestReady({runPs, password, name, user, onLog, timeoutMs, intervalMs})`), `secretEnv(password)` (unchanged here).
- Produces: `gatewayFor(ip: string) -> string` (`172.31.16.9` → `172.31.16.1`, validated IPv4, 400 otherwise); step `host-net` (check: host `.1` on `vEthernet (<switch>)`; run: idempotent `New-NetIPAddress`); `guestNetScript({vm, ip, gateway, dns, timeZone, user})` sets gateway + DNS `8.8.8.8`, proves browse via `Invoke-WebRequest https://www.microsoft.com -TimeoutSec 20`, sets `Set-TimeZone -Id '<tz>'` (host zone read in-step via `(Get-TimeZone).Id`, strict id check: non-empty, no quotes/separators/newlines, 400 pre-spawn otherwise), keeps ICMP rule + hostname log.

- [ ] **Step 1: Write the failing tests**

```js
// gateway derivation; host-net idempotency; guest script contents;
// TZ/hostile-id rejection with no spawn.
test("host-net ensures the .1 gateway idempotently", async () => {
  // present .1 -> check true, no New- call; absent .1 -> New-NetIPAddress with the gateway; hostile switch -> 400, zero spawns.
});
test("guest-net sets gateway, DNS, timezone and proves browsing", () => {
  // script contains gateway, 8.8.8.8, Set-TimeZone, Invoke-WebRequest microsoft.com; hostile tz id throws before any spawn.
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/provision.test.js` from `agent/`
Expected: FAIL (no such builders)

- [ ] **Step 3: Implement `gatewayFor`, `buildHostNetStep`, extend `guestNetScript`/`buildGuestNetStep`, extract `waitForGuestReady`, wire `host-net` into the empty branch after `start`**

Plan step order becomes `[..., start, host-net, guest-net, ...]` whenever `adminPassword` is present (client flow). `buildGuestNetStep({vmName, ip, gateway, timeZone, ...})` takes explicit gateway (computed once in the plan) so script and host-net agree.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/provision.test.js` from `agent/`
Expected: PASS; then full `npm test` from `agent/` PASS (existing step-list assertions updated to the new order)

- [ ] **Step 5: Commit**

```bash
git add agent/src/provision.js agent/test/provision.test.js
git commit -m "feat(agent): host gateway ensure plus guest internet and timezone"
```

### Task 4: Windows activation as a guest-activate step

**Files:**
- Modify: `agent/src/provision.js` (`secretEnv` key plumbing, `buildGuestActivateStep`, wire after `guest-net`)
- Test: `agent/test/provision.test.js`

**Interfaces:**
- Consumes: `waitForGuestReady`, `secretEnv(password, productKey?)` (adds `HYPERV_PRODUCT_KEY` when provided), plan `productKey` (default Datacenter GVLK `YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67`, validated as 5×5 groups).
- Produces: step `guest-activate` (`needsPassword: true`): skips set-edition when guest edition is already ServerDatacenter (parsed from `dism /online /Get-CurrentEdition`), else `/ipk` → set-edition → host-side `Restart-VM` → readiness wait → `/ato` → Licensed check via `SoftwareLicensingProduct` (`LicenseStatus` trim `1`, else park naming the state); logs `activation: Licensed`.

- [ ] **Step 1: Write the failing tests**

```js
// edition skip; full convert path with reboot between; Licensed gate.
test("guest-activate skips set-edition when already Datacenter", async () => {
  // Get-CurrentEdition reports ServerDatacenter -> no dism set-edition call, still /ipk + /ato + Licensed log.
});
test("guest-activate converts, reboots, and parks unless Licensed", async () => {
  // Standard edition -> set-edition, Restart-VM before /ato; LicenseStatus 0 parks naming the state; key never interpolated (env only).
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/provision.test.js` from `agent/`
Expected: FAIL (no such step)

- [ ] **Step 3: Implement `secretEnv` key param, `buildGuestActivateStep`, `runProvision` productKey secrets plumbing (`secrets: {adminPassword, productKey}` → step ctx), wire after `guest-net` in the empty branch**

`runProvision` fails fast when a guest step needs the key and none is present (mirror the `adminPassword` check; plan always supplies the default). Reboot via host-side `Restart-VM -Force` (deterministic; guest-initiated reboot would break the session mid-script).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/provision.test.js` from `agent/`
Expected: PASS; then full `npm test` from `agent/` PASS

- [ ] **Step 5: Commit**

```bash
git add agent/src/provision.js agent/test/provision.test.js
git commit -m "feat(agent): guest Windows activation step with Licensed gate"
```

### Task 5: Library storage move with safety checks

**Files:**
- Modify: `agent/src/provision.js` (`validateDriveLetter`, `validatePathSegment`, vm-named `privateVhdName`, `buildMoveStorageStep`, wire last in empty branch)
- Test: `agent/test/provision.test.js`

**Interfaces:**
- Consumes: `libraryDrive` (single letter, from Task 2 options; missing/unusable → loud fail), plan `client`/`server` (strict single segments).
- Produces: `validateDriveLetter(v)`: `/^[A-Za-z]$/` else 400; `validatePathSegment(v)`: non-empty, no `\/:*?"<>|`/control, no `..`, not reserved (`CON PRN AUX NUL COM1-9 LPT1-9`), no trailing dot/space, else 400 naming the field; `privateVhdName(vmName)` → sanitized `<vm-name>.vhdx` (illegal chars → `_`); step `move-storage`: check passes only when the VM config location already equals the target; run fails loudly on non-empty target, `Move-VMStorage -DestinationStoragePath`, then re-verifies via `Get-VM` state + `Test-Connection` to the guest IP.

- [ ] **Step 1: Write the failing tests**

```js
// validation rejections; vm-named private disk; move order and re-verify.
test("library move rejects hostile drive and path segments pre-spawn", () => {
  // drive "C:" / ".." / "a\\b" / "CON" each throw naming the field with zero runPs calls.
});
test("move-storage refuses a non-empty target and re-verifies after moving", async () => {
  // non-empty target parks naming the folder; empty target runs Move-VMStorage then Get-VM + Test-Connection; private attach uses <vm-name>.vhdx.
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/provision.test.js` from `agent/`
Expected: FAIL (no such validators/step)

- [ ] **Step 3: Implement validators, vm-named private disk, `buildMoveStorageStep`, wire last in the empty branch (after `guest-activate`)**

Existing `privateVhdName(sourceBase, vmName)` callers/tests updated to the vm-name form (resume determinism preserved: same VM name → same private path). Final empty+password order: `[switch, new-vm, memory?, fetch-image, unattend, attach-vhd, start, host-net, guest-net, guest-activate, move-storage]`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test test/provision.test.js` from `agent/`
Expected: PASS; then full `npm test` from `agent/` PASS

- [ ] **Step 5: Commit**

```bash
git add agent/src/provision.js agent/test/provision.test.js
git commit -m "feat(agent): library storage move with safety checks"
```
