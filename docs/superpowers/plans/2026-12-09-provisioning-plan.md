# Provisioning Customer Pool + Image Source Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Phase 1 of the approved provisioning design: customer dropdown from inventory plus URL image sources with cached, verified downloads.

**Architecture:** Derive the customer pool from live inventory with a pure helper in `clientnet.js`; render the dropdown in `provision-ui.js` reusing the existing switch-dropdown pattern; add a small `os-images.js` module (catalog load, fetch-to-cache, verify) consumed as a plan step in `provision.js`. No new state files, no contract changes to runs, audit, or the update lock.

**Tech Stack:** Node 22 CommonJS, PowerShell via injected `runPs`, `node:test` + `node:assert/strict`, hermetic tests only (loopback servers and canned bytes, never the internet).

**Spec:** `docs/superpowers/specs/2026-12-09-provisioning-design.md`

## Global Constraints

- Secrets (admin password) never reach saved state, logs, or audit entries.
- The update lock refuses provision work with 409 while an update runs; downloads never hold it.
- Inventory outage is 503, bad input is 400; an empty snapshot must never masquerade as "unknown switch".
- Tests are hermetic: canned release JSON, in-memory zips, fake `runPs`/fetch, temp dirs, loopback only.
- Every behavior change ships with a failing-first test; full suite green before each commit (`npm --prefix agent test`).

## Review Focus

- Custom image URL with no checksum downloads anyway but logs a visible warning line — pinned by `test-image-step-warns-without-checksum` in Task 4.
- Corrupt or hand-edited `os-images.json` never breaks the page: catalog load failure logs and falls back to local-path-only — pinned by `test-broken-catalog-falls-back-to-local-path` in Task 3.
- An ISO posted where the Phase 1 flow expects a directly attachable image parks the run with a message naming manual setup, never a mid-run PowerShell error — pinned by `test-iso-source-parks-for-manual-setup` in Task 4.
- Near-duplicate customer spellings (`EVCO2` vs `EVCO 2`) surface as separate entries spelled exactly as stored, never silently merged — pinned by `test-duplicate-spellings-stay-verbatim` in Task 1.
- A cached image whose bytes no longer match its checksum re-downloads instead of attaching — pinned by `test-stale-cache-re-downloads` in Task 3.

---

### Task 1: Customer pool helper

**Files:**
- Modify: `agent/src/clientnet.js`
- Test: `agent/test/clientnet.test.js`

**Interfaces:**
- Consumes: `parseVmName(name)` (existing, same file), inventory shape `{ switches: string[], vms: [{ name, switchName, ips }] }`.
- Produces: `listCustomers(inventory) -> [{ name: string, switches: string[], vmCount: number }]` sorted by name; used by Task 2.

- [ ] **Step 1: Write the failing test**

```js
test("listCustomers derives one entry per client with its switches", () => {
  const inv = {
    switches: ["ntpm-switch", "evco-switch"],
    vms: [
      { name: "EVCO 2 - RDP - 172.31.4.9", switchName: "evco-switch", ips: [] },
      { name: "EVCO 2 - RDS - 172.31.4.10", switchName: "evco-switch", ips: [] },
    ],
  };
  assert.deepEqual(listCustomers(inv), [{ name: "EVCO 2", switches: ["evco-switch"], vmCount: 2 }]);
});
```

```js
test("duplicate spellings stay verbatim", () => {
  const inv = {
    switches: [],
    vms: [
      { name: "EVCO2 - RDP - 172.31.4.9", switchName: "s", ips: [] },
      { name: "EVCO 2 - RDP - 172.31.4.9", switchName: "s", ips: [] },
    ],
  };
  assert.deepEqual(listCustomers(inv).map((c) => c.name), ["EVCO 2", "EVCO2"]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- clientnet.test.js`
Expected: FAIL with "listCustomers is not defined"

- [ ] **Step 3: Implement `listCustomers(inventory)` in `agent/src/clientnet.js` and export it**

Group `inventory.vms` by `parseVmName(v.name).client`, collect each client's switch names, count VMs, sort by name. Unparseable VM names are skipped. Empty inventory returns `[]`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix agent test -- clientnet.test.js`
Expected: PASS, full file green

- [ ] **Step 5: Commit**

```bash
git add agent/src/clientnet.js agent/test/clientnet.test.js
git commit -m "feat: listCustomers derives the customer pool from inventory"
```

### Task 2: Customer dropdown and new-customer flow

**Files:**
- Modify: `agent/src/provision-ui.js`, `agent/src/provision.js`
- Test: `agent/test/provision-ui.test.js`, `agent/test/provision.test.js`

**Interfaces:**
- Consumes: `listCustomers(inventory)` from Task 1; `resolveClientSwitch`, `validateClientNetwork`, `requiresInventory` (existing, `provision.js`); `GET /ops/suggest-range` (existing, unchanged).
- Produces: form posts carry `customerMode: "existing" | "new"`, `customer` (existing name) or the current `switchName`/`newSwitchName` + pool fields for new; `buildProvisionPlan` behavior for existing customers unchanged from today's client path.

- [ ] **Step 1: Write the failing render test**

```js
test("empty form lists customers with a new-customer option", async (t) => {
  const html = renderProvisionPage([], { switches: ["evco-switch"], customers: [{ name: "EVCO 2", switches: ["evco-switch"], vmCount: 1 }] });
  assert.ok(html.includes('name="customer"'), "customer select rendered");
  assert.ok(html.includes("EVCO 2"), "existing customer listed");
  assert.ok(html.includes("__new__"), "new-customer option present");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- provision-ui.test.js`
Expected: FAIL (no `customer` field rendered)

- [ ] **Step 3: Implement the customer field in `agent/src/provision-ui.js`**

Add a `customer` field kind: a `<select name="customer">` with one option per customer plus `__new__` ("New customer…"); selecting it reveals the existing new-switch inputs. The `GET /provision` handler passes `customers: listCustomers({ switches, vms })` built from the same inventory queries it already runs; when the switch list query fails, render the current free-text Client input unchanged (fallback, no 503 on the page itself).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix agent test -- provision-ui.test.js`
Expected: PASS

- [ ] **Step 5: Write the failing plan test for new-customer switch creation**

```js
test("new customer with a new switch validates against a fresh pool", () => {
  const plan = buildProvisionPlan("empty", { customerMode: "new", client: "NewCo", server: "RDP", ip: "172.31.40.9", switchName: "__new__", newSwitchName: "newco-switch", memory: "4GB" }, { switches: [], vms: [] });
  assert.equal(plan.params.switchName, "newco-switch");
  assert.ok(plan.steps.some((s) => s.name === "new-vm"));
});
```

- [ ] **Step 6: Run test to verify it fails**

Run: `npm --prefix agent test -- provision.test.js`
Expected: FAIL (new-customer fields rejected or misrouted)

- [ ] **Step 7: Implement new-customer mapping in `buildProvisionPlan` (`agent/src/provision.js`)**

Map `customerMode: "new"` with an empty `customer` onto the existing new-switch path (`switchName: "__new__"` + `newSwitchName`, `resolveClientSwitch`, `validateClientNetwork` with `isNewSwitch`); an existing `customer` value maps onto `client`. No new validation rules.

- [ ] **Step 8: Run tests to verify they pass**

Run: `npm --prefix agent test -- provision-ui.test.js` then `npm --prefix agent test -- provision.test.js`
Expected: PASS both files

- [ ] **Step 9: Commit**

```bash
git add agent/src/provision-ui.js agent/src/provision.js agent/test/provision-ui.test.js agent/test/provision.test.js
git commit -m "feat: customer dropdown with new-customer switch flow"
```

### Task 3: Image catalog, download, and verified cache

**Files:**
- Create: `agent/src/os-images.js`
- Test: `agent/test/os-images.test.js`

**Interfaces:**
- Consumes: nothing from earlier tasks (standalone). `fetchImpl` injectable (defaults to `globalThis.fetch`); `runPs` not needed (plain HTTPS download).
- Produces: `loadCatalog(catalogPath) -> [{ name, url, sha256, kind }]` (broken file returns `[]`); `fetchImage({ url, sha256, destDir, fetchImpl, onLog }) -> { path, cached: boolean }`; used by Task 4.

- [ ] **Step 1: Write the failing tests**

```js
test("fetchImage downloads, verifies, and reuses the cache", async () => {
  const bytes = Buffer.from("fake-vhdx-bytes");
  const sha = sha256hex(bytes);
  const server = await startLoopbackBytes({ "/img/base.vhdx": bytes });
  const opts = { url: `${server.url}/img/base.vhdx`, sha256: sha, destDir: tmpDir(), fetchImpl: fetch, onLog: () => {} };
  const first = await fetchImage(opts);
  assert.equal(first.cached, false);
  const second = await fetchImage(opts);
  assert.equal(second.cached, true, "second run reuses the file");
  assert.equal(second.path, first.path);
  await server.close();
});
```

```js
test("stale cache re-downloads", async () => { /* corrupt the cached file, expect cached: false and fresh bytes */ });
test("broken catalog falls back to local path", () => { /* garbage os-images.json -> loadCatalog returns [] */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix agent test -- os-images.test.js`
Expected: FAIL with "Cannot find module '../src/os-images'" (file does not exist yet)

- [ ] **Step 3: Implement `agent/src/os-images.js`**

`loadCatalog(path)`: parse JSON, keep entries with string `name`/`url` and optional `sha256`/`kind`; any failure returns `[]`. `fetchImage`: cache file named from URL hash plus the URL's basename under `destDir`; if present, stream-hash and compare with `sha256` when given — match returns `{ path, cached: true }`, mismatch deletes and re-downloads; download streams `fetchImpl` bytes to a `.part` file then renames; hash mismatch of fresh bytes throws naming the URL. Log destination, byte count, and cache hits via `onLog`; log a warning line when no checksum was provided.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test -- os-images.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add agent/src/os-images.js agent/test/os-images.test.js
git commit -m "feat: image catalog with verified download cache"
```

### Task 4: Image source in the Empty VM plan

**Files:**
- Modify: `agent/src/provision.js`, `agent/src/provision-ui.js`
- Test: `agent/test/provision.test.js`, `agent/test/provision-ui.test.js`

**Interfaces:**
- Consumes: `loadCatalog`, `fetchImage` from Task 3; `buildAttachVhdStep` (existing); run-step shape `{ name, check, run }` with `{ runPs }` plus secrets in memory only.
- Produces: Empty VM plans accept `osSource: "local" | "url"`, `vhdUrl`, `vhdSha256`; ISO sources park with a manual-setup message (Phase 2 automates them).

- [ ] **Step 1: Write the failing plan tests**

```js
test("url image source adds a fetch step before attach", () => {
  const plan = buildProvisionPlan("empty", { client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "evco-switch", memory: "4GB", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx", vhdSha256: "0".repeat(64) }, { switches: ["evco-switch"], vms: [] });
  assert.equal(plan.steps[0].name, "fetch-image");
  assert.ok(plan.steps.some((s) => s.name === "attach-vhd"));
});
test("image step warns without checksum", () => { /* osSource url without vhdSha256 still plans, warning asserted on execute log */ });
test("iso source parks for manual setup", () => { /* .iso url plans an attach-dvd step and a parked manual-setup note, no unattended attempt */ });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix agent test -- provision.test.js`
Expected: FAIL (unknown `osSource` rejected or ignored)

- [ ] **Step 3: Implement the image source in `agent/src/provision.js`**

`osSource: "local"` (or absent) keeps today's `vhdPath` behavior byte-for-byte. `osSource: "url"` requires `vhdUrl`, optional `vhdSha256`, and prepends a `fetch-image` step calling `fetchImage` with the run's `onLog`; the attach step uses the fetched path. Kind is decided by file extension in Phase 1: `.vhd`/`.vhdx` attach as disk; `.iso` attaches as DVD and the plan carries a manual-setup note that parks the run after attach (no unattended attempt in Phase 1).

- [ ] **Step 4: Add the source choice to the Empty VM form in `agent/src/provision-ui.js`**

Source radio (local path input as today | preset select from `loadCatalog` | custom URL + checksum inputs). Preset list failures render local-path-only, never an error page.

- [ ] **Step 5: Run tests to verify they pass**

Run: `npm --prefix agent test -- provision.test.js` then `npm --prefix agent test -- provision-ui.test.js`
Expected: PASS both files

- [ ] **Step 6: Commit**

```bash
git add agent/src/provision.js agent/src/provision-ui.js agent/test/provision.test.js agent/test/provision-ui.test.js
git commit -m "feat: url image sources with fetch-then-attach in empty-vm runs"
```

### Task 5: End-to-end provision run with customer scope and cached image

**Files:**
- Modify: `agent/test/provision-ui.test.js`
- Test: `agent/test/provision-ui.test.js`

**Interfaces:**
- Consumes: Tasks 1–4 (dropdown, fetch stage, plan wiring); existing `withOpsServer`-style harness or the provision run harness in `provision-ui.test.js`.
- Produces: a green end-to-end proving scoping + caching; nothing new for later tasks (last task).

- [ ] **Step 1: Write the failing end-to-end test**

```js
test("scoped customer run attaches a cached image and finishes done", async (t) => {
  // seed inventory with EVCO 2 on evco-switch; post empty-mode with customer=EVCO 2, osSource=url (loopback bytes server); poll status to done; assert second identical run reports the fetch step cached and the same bytes attached.
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- provision-ui.test.js`
Expected: FAIL (no scoped run path yet)

- [ ] **Step 3: Implement the smallest wiring to pass**

Only glue: pass `customers` into the page render, thread `osSource`/`vhdUrl`/`vhdSha256` from the posted form through `buildProvisionPlan` (already shaped by Tasks 2 and 4). No new production modules.

- [ ] **Step 4: Run the full suite to verify everything passes**

Run: `npm --prefix agent test`
Expected: PASS, all files green

- [ ] **Step 5: Commit**

```bash
git add agent/test/provision-ui.test.js agent/src/provision-ui.js agent/src/provision.js
git commit -m "test: end-to-end scoped customer run with cached image"
```

## Self-Review

1. Spec coverage: customer dropdown + narrowing (Tasks 1–2, 5); new-switch pool creation (Task 2, reuses `resolveClientSwitch` + `validateClientNetwork`); source choice local/preset/custom (Task 4); cached verified download (Task 3); VHD attach (Task 4, existing step); ISO parks (Task 4); checksum-optional-with-warning (Tasks 3–4); no customer DB (no task — nothing to build); Phase 2 untouched (no task — correct).
2. Step scan: each test step names exact assertions; each code step names exact signatures and files; verification steps name the command and expected output.
3. Type consistency: `listCustomers` shape flows Task 1 → Task 2 render; `fetchImage` options shape flows Task 3 → Task 4 step; `osSource`/`vhdUrl`/`vhdSha256` answer keys identical in Tasks 4–5; step names `fetch-image`, `attach-vhd`, `new-vm` used consistently.
4. Review Focus: five lines above, each with its pinning test in the owning task.
5. Proportion: plan sketches interfaces and tests without writing bodies; code appears only where the signature cannot carry it (test assertions).
