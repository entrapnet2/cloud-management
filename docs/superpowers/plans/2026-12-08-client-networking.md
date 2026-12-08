# Client Networking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The local pages work the way the operator does — one switch, one address group, and one name shape per client — with the list grouped by client and cross-client mistakes rejected before any PowerShell runs.

**Architecture:** New pure module `agent/src/clientnet.js` (name parsing/grouping, octet math, suggestion, cross-client validation over an inventory snapshot); fixed-text `Get-VMSwitch` and per-adapter switch queries feed it through the existing `runPs` seam; the provisioning UI gains a switch dropdown, three-part name fields, and server-side enforcement; `/ops` renders groups.

**Tech Stack:** Node 22 built-ins only; node:test hermetic fakes (canned `Get-VMSwitch`/adapter JSON, temp dirs, loopback HTTP).

**Spec:** `docs/superpowers/specs/2026-12-08-client-networking-design.md`

## Global Constraints

- Node built-ins only (the exe is a Node 22 SEA bundle; no new deps).
- Reuse `validateIpv4` for addresses; names still pass the spaced allowlist before any spawn (the composed `client - server - ip` must validate as a whole).
- Fixed query text with zero interpolation; validation failures are 400 with no PowerShell spawned.
- Form posts urlencoded, success JSON, errors plain-text with status codes — mirrors `/provision`.
- Tests stay hermetic: canned switch/adapter JSON, temp dirs, loopback HTTP.

## Review Focus

- A VM name with no ` - ` separators is grouped, never hidden — pinned by Task 1's fallback-group test.
- A duplicate IP across any two VMs is rejected 400 with both names named — pinned by Task 3's duplicate-IP test.
- An IP from another client's group on the wrong switch is rejected 400 naming the expected group — pinned by Task 3's cross-client test.
- A switch deleted between form load and submit is rejected 400 (unknown switch), never provisioned — pinned by Task 3's stale-switch test (handler re-queries inventory on POST).
- A fully used pool (all third numbers 1–254 taken) yields a `pool exhausted` error, not a bogus suggestion — pinned by Task 2's exhausted-pool test.

---

### Task 1: Client-networking core (pure)

**Files:**
- Create: `agent/src/clientnet.js`
- Test: create `agent/test/clientnet.test.js`

**Interfaces:**
- Consumes: `validateIpv4` from `agent/src/provision.js` (address shape only).
- Produces: `parseVmName(name) -> { client, server, ip } | null` (split on `" - "`; trailing IPv4 part → `ip`; first part → `client`; middle parts joined → `server` or null; empty/blank → null), `groupVms(rows) -> [{ key, label, servers: [{ name, server, ip, state, actionable }] }]` (`rows = [{ name, state, actionable, guestIp }]`; group key = third octet of `guestIp ?? ip`, else the shared `"Other"` group; `label` = longest common leading text of member client parts, trimmed, else first member's; server shown as `server ?? name`), `thirdOctet(ip) -> number | null` (dotted-decimal `172.31.N.*` only, else null), `usedOctets(ips) -> Set<number>`, `suggestNextOctet(ips) -> number | null` (max+1 within 1–254, else null), `validateClientNetwork({ client, server, ip, switchName, isNewSwitch, inventory }) -> { vmName }` (throws `Error("...")` naming the problem; `inventory = { switches: string[], vms: [{ name, switchName, ips: string[] }] }`) for Tasks 2–3.

- [ ] **Step 1: Write the failing test**

```js
test("parseVmName splits client - server - ip, tolerates short names", () => {
  assert.deepEqual(parseVmName("merit - RDS - 172.31.7.3"), { client: "merit", server: "RDS", ip: "172.31.7.3" });
  assert.deepEqual(parseVmName("EVCO 2 - 172.31.4.2"), { client: "EVCO 2", server: null, ip: "172.31.4.2" });
  assert.equal(parseVmName("WEB"), null);
});
test("groupVms groups by address octet with client labels, never hides", () => {
  const groups = groupVms([
    { name: "ttp.my AD - 172.31.12.2", state: "Running", actionable: false, guestIp: "172.31.12.2" },
    { name: "ttp.my RDP - 172.31.12.3", state: "Running", actionable: false, guestIp: "172.31.12.3" },
    { name: "EVCO 2 - 172.31.4.2", state: "Running", actionable: true, guestIp: "172.31.4.2" },
    { name: "WEB", state: "Off", actionable: true, guestIp: null },
  ]);
  assert.deepEqual(groups.map((g) => g.label), ["ttp.my", "EVCO 2", "Other"]);
  assert.equal(groups[0].servers.length, 2);
  assert.equal(groups[0].servers[0].server, "AD");
});
test("suggestNextOctet offers max+1, null when exhausted", () => {
  assert.equal(suggestNextOctet(["172.31.1.11", "172.31.15.2"]), 16);
  assert.equal(suggestNextOctet(Array.from({ length: 254 }, (_, i) => `172.31.${i + 1}.2`)), null);
});
test("validateClientNetwork rejects duplicates and cross-client addresses", () => {
  const inventory = { switches: ["vSwitch-EVCO", "vSwitch-TTP"], vms: [{ name: "a", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }] };
  assert.throws(() => validateClientNetwork({ client: "EVCO", server: "x", ip: "172.31.4.2", switchName: "vSwitch-EVCO", isNewSwitch: false, inventory }), /duplicate/i);
  assert.throws(() => validateClientNetwork({ client: "TTP", server: "x", ip: "172.31.4.9", switchName: "vSwitch-TTP", isNewSwitch: false, inventory: { switches: ["vSwitch-TTP"], vms: [{ name: "b", switchName: "vSwitch-TTP", ips: ["172.31.12.2"] }] } }), /172\.31\.12/);
});
test("composed names pass the spaced allowlist", () => {
  const { vmName } = validateClientNetwork({ client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "vSwitch-EVCO", isNewSwitch: false, inventory: { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }] } });
  assert.equal(vmName, "EVCO 2 - RDP - 172.31.4.9");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- clientnet.test.js`
Expected: FAIL with function not defined.

- [ ] **Step 3: Implement the six functions in `agent/src/clientnet.js`**

Validation order: IP shape → switch known (unless new) → duplicate IP anywhere → group match (IP's third octet is one of the octets observed on that switch; empty switch skips) → compose `client - server - ip` → spaced-allowlist check on the composed name. New switch: IP must be `172.31.*`, unused.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/src/clientnet.js agent/test/clientnet.test.js
git commit -m "feat: client networking core (parse, group, validate, suggest)"
```

### Task 2: Inventory queries, switch dropdown, range suggestion

**Files:**
- Modify: `agent/src/ops.js` (append `buildSwitchListScript`, `parseSwitchList`, `buildAdapterSwitchScript`, `parseAdapterSwitches`, `GET /ops/switches`, `GET /ops/suggest-range?switch=`)
- Test: append to `agent/test/ops-nat.test.js` (new parsers) and `agent/test/ops-ui.test.js` (new endpoints)

**Interfaces:**
- Consumes: Task 1's pure functions.
- Produces: live `switches: string[]` + `adapters: [{ vmName, switchName, ips }]` shapes and the two JSON endpoints for Task 3's create-time enforcement.

- [ ] **Step 1: Write the failing test**

```js
test("switch list parses names, skips header rows", async () => {
  const switches = await listSwitches(fakeRunPs(`[{"Name":"vSwitch-EVCO","SwitchType":"Internal"},{"Name":"Name","SwitchType":"SwitchType"}]`));
  assert.deepEqual(switches, ["vSwitch-EVCO"]);
});
test("adapter switch map keeps VMName, SwitchName, and valid IPs", async () => {
  const map = await listAdapterSwitches(fakeRunPs(`[{"VMName":"EVCO 2","SwitchName":"vSwitch-EVCO","IPAddresses":["172.31.4.2","fe80::1"]}]`));
  assert.deepEqual(map, [{ vmName: "EVCO 2", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }]);
});
test("suggest-range returns next free octet for a switch", async (t) => {
  const res = await getPath(port, "/ops/suggest-range?switch=vSwitch-EVCO");
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { switch: "vSwitch-EVCO", octet: 16, base: "172.31.16" });
});
test("exhausted pool yields pool-exhausted, not a bogus suggestion", async (t) => {
  const { port } = await withOpsServer(t, { fullPool: true });
  const res = await getPath(port, "/ops/suggest-range?switch=fresh");
  assert.equal(res.status, 409);
  assert.match(JSON.parse(res.body).error, /exhausted/i);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- ops-nat.test.js`
Expected: FAIL with function not defined.

- [ ] **Step 3: Implement the two fixed queries, two parsers, and two endpoints in `agent/src/ops.js`**

Queries: `Get-VMSwitch | Select-Object Name,SwitchType | ConvertTo-Json -Compress` and `Get-VMNetworkAdapter -All | Select-Object VMName,SwitchName,IPAddresses | ConvertTo-Json -Compress` (separate from the NAT adapter query so its pinned contract is untouched). `/ops/suggest-range` takes optional `?switch=`; octet suggestion scans all guest IPs pool-wide (a fresh switch still draws from the shared `172.31` pool); exhausted (1–254 all taken) → 409. Test helper: `withOpsServer` gains a `fullPool` seed flag whose fake adapters cover all octets 1–254.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/src/ops.js agent/test/ops-nat.test.js agent/test/ops-ui.test.js
git commit -m "feat: switch inventory and range suggestion endpoints"
```

### Task 3: Create-time enforcement (naming, picker, validation)

**Files:**
- Modify: `agent/src/provision.js` (`buildProvisionPlan(mode, answers, inventory)` — inventory optional; when present and mode carries client fields, validate via Task 1 and use the composed name)
- Modify: `agent/src/provision-ui.js` (three-part name fields + switch dropdown + suggestion hint in the empty/ad-rds forms; re-query inventory on POST; 400 before any PowerShell)
- Test: append to `agent/test/provision.test.js` (plan-level validation) and `agent/test/provision-ui.test.js` (endpoint behavior)

**Interfaces:**
- Consumes: Task 1 validators; Task 2 live inventory shapes.
- Produces: enforced convention on every created VM.

- [ ] **Step 1: Write the failing test**

```js
test("empty plan composes the name and enforces the group", () => {
  const plan = buildProvisionPlan("empty", { client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "vSwitch-EVCO" }, { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }] });
  assert.equal(plan.params.vmName, "EVCO 2 - RDP - 172.31.4.9");
  assert.throws(() => buildProvisionPlan("empty", { client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "vSwitch-EVCO" }, { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.9"] }] }), /duplicate/i);
  assert.throws(() => buildProvisionPlan("empty", { client: "X", server: "Y", ip: "172.31.4.9", switchName: "vSwitch-TTP" }, { switches: ["vSwitch-TTP"], vms: [{ name: "y", switchName: "vSwitch-TTP", ips: ["172.31.12.2"] }] }), /172\.31\.12/);
});
test("stale switch submits 400 with no PowerShell", async (t) => {
  const res = await postForm(port, "/provision/start", { mode: "empty", client: "C", server: "S", ip: "172.31.9.9", switchName: "gone-switch" });
  assert.equal(res.status, 400);
  assert.equal(calls.filter((c) => /New-VM/.test(c.script)).length, 0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- provision.test.js`
Expected: FAIL (no inventory param / three-part fields).

- [ ] **Step 3: Implement inventory-aware plan building + form fields + POST re-query in `agent/src/provision.js` + `agent/src/provision-ui.js`**

Empty + ad-rds modes accept `{ client, server, ip, switchName, isNewSwitch?, newSwitchName? }`; legacy single-name fields keep working when no inventory is passed (existing tests pin that path — do not break it). The POST handler rebuilds inventory live via Task 2's queries, validates, and only then builds + runs. Suggestion hint renders under the IP field from `/ops/suggest-range`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/src/provision.js agent/src/provision-ui.js agent/test/provision.test.js agent/test/provision-ui.test.js
git commit -m "feat: enforce client networking on VM create"
```

### Task 4: Grouped list + docs

**Files:**
- Modify: `agent/src/ops.js` (`renderOpsPage` groups via Task 1; name cells link to existing detail view)
- Modify: `docs/webpubsub-host-install.md` (client networking section: convention, picker, isolation rule, suggestion)
- Test: append to `agent/test/ops-ui.test.js`

**Interfaces:**
- Consumes: Task 1's `groupVms`; Task 2's live list (unchanged shape + `actionable`).
- Produces: grouped `/ops` table.

- [ ] **Step 1: Write the failing test**

```js
test("ops table groups by client with server type and IP", async (t) => {
  const res = await getPath(port, "/ops");
  assert.equal(res.status, 200);
  assert.ok(res.body.includes("EVCO 2"), "client group header shown");
  assert.ok(res.body.indexOf("EVCO 2") < res.body.indexOf("172.31.4.2"), "group precedes its servers");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix agent test -- ops-ui.test.js`
Expected: FAIL (flat table, no group headers).

- [ ] **Step 3: Implement grouped rendering + docs section**

One section per client (first-appearance order), rows keep power buttons / unsupported-name notes / detail links; "Other" group last if present.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix agent test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add agent/src/ops.js agent/test/ops-ui.test.js docs/webpubsub-host-install.md
git commit -m "feat: grouped client view on local ops page"
```
