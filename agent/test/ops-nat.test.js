"use strict";

// NAT data core: NetNat static-mapping reader, adapters reader, guest-IP
// predicate, forward matcher. Hermetic: no runPs execution here, only fixed
// script text and pure parsing/matching.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { buildNetNatScript, parseNetNat, buildAddNetNatScript, buildRemoveNetNatScript, buildAdaptersScript, buildVmAdaptersScript, guestIpFor, matchNetNat, cachedRun } = require("../src/ops");

test("cachedRun serves repeats from cache and refetches after TTL", async () => {
  let calls = 0;
  const runPs = async () => { calls++; return { code: 0, stdout: "ok", stderr: "" }; };
  const cache = new Map();
  const a = await cachedRun(runPs, cache, "Get-X", 60000, 1000);
  const b = await cachedRun(runPs, cache, "Get-X", 60000, 2000);
  assert.equal(calls, 1, "second call within TTL does not spawn");
  assert.equal(a, b, "same object returned from cache");
  await cachedRun(runPs, cache, "Get-X", 60000, 1000 + 60001);
  assert.equal(calls, 2, "expired entry refetches");
});

test("cachedRun never caches failures and keys by script", async () => {
  let calls = 0;
  const runPs = async () => { calls++; return { code: 1, stdout: "", stderr: "boom" }; };
  const cache = new Map();
  // Failures pass through exactly like the raw seam (no throw), but are
  // never stored: the next identical call spawns again.
  assert.equal((await cachedRun(runPs, cache, "Get-X", 60000, 1000)).code, 1);
  assert.equal((await cachedRun(runPs, cache, "Get-X", 60000, 2000)).code, 1);
  assert.equal(calls, 2, "failed runs are not cached");
  let other = 0;
  await cachedRun(async () => { other++; return { code: 0, stdout: "", stderr: "" }; }, cache, "Get-Y", 60000, 3000);
  assert.equal(other, 1, "different script is a different cache entry");
});

test("parseNetNat reads static mappings and skips malformed rows", () => {
  const rows = parseNetNat(
    `[{"ExternalIPAddress":"0.0.0.0","ExternalPort":83389,"InternalIPAddress":"172.31.4.2","InternalPort":3389,"Protocol":"TCP"},` +
      `{"ExternalIPAddress":"::","ExternalPort":83389,"InternalIPAddress":"172.31.4.2","InternalPort":3389},` +
      `{"ExternalIPAddress":"0.0.0.0","ExternalPort":"x","InternalIPAddress":"172.31.4.2","InternalPort":3389}]`
  );
  assert.deepEqual(rows, [
    { externalAddr: "0.0.0.0", externalPort: 83389, internalAddr: "172.31.4.2", internalPort: 3389, protocol: "TCP" },
  ]);
});
test("parseNetNat handles a single object and empty output", () => {
  assert.deepEqual(
    parseNetNat(`{"ExternalIPAddress":"172.16.0.4","ExternalPort":83389,"InternalIPAddress":"172.31.4.2","InternalPort":3389,"Protocol":"TCP"}`),
    [{ externalAddr: "172.16.0.4", externalPort: 83389, internalAddr: "172.31.4.2", internalPort: 3389, protocol: "TCP" }]
  );
  assert.deepEqual(parseNetNat(""), []);
});

test("buildAddNetNatScript validates everything before interpolating", () => {
  const s = buildAddNetNatScript({ natName: "HostNAT", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 8002, internalAddr: "172.31.1.6", internalPort: 3389 });
  assert.ok(s.includes("Add-NetNatStaticMapping"), "cmdlet present");
  assert.ok(s.includes("'172.31.1.6'") && s.includes("'0.0.0.0'"), "addresses single-quoted");
  assert.ok(s.includes("8002") && s.includes("3389"), "ports present");
  assert.throws(() => buildAddNetNatScript({ natName: "HostNAT", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 0, internalAddr: "172.31.1.6", internalPort: 3389 }), /port/i);
  assert.throws(() => buildAddNetNatScript({ natName: "HostNAT", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 8002, internalAddr: "not-an-ip", internalPort: 3389 }), /ip/i);
  assert.throws(() => buildAddNetNatScript({ natName: "HostNAT", protocol: "GRE", externalAddr: "0.0.0.0", externalPort: 8002, internalAddr: "172.31.1.6", internalPort: 3389 }), /protocol/i);
  assert.throws(() => buildAddNetNatScript({ natName: "a; evil", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 8002, internalAddr: "172.31.1.6", internalPort: 3389 }), /natName/i);
});
test("buildRemoveNetNatScript removes via Get filter pipeline, not -Protocol", () => {
  const s = buildRemoveNetNatScript({ natName: "HostNAT", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 8002 });
  assert.ok(s.includes("Get-NetNatStaticMapping"), "selects the mapping first");
  assert.ok(s.includes("Where-Object"), "filters on the external tuple");
  assert.ok(s.includes("Remove-NetNatStaticMapping"), "removes the piped match");
  assert.ok(!/-Protocol/.test(s.split("|").pop()), "Remove takes no -Protocol parameter");
  assert.ok(s.includes("'0.0.0.0'") && s.includes("8002"), "targets the mapped address:port");
  assert.ok(s.includes("'TCP'") && s.includes("6"), "matches string or numeric TCP");
  const u = buildRemoveNetNatScript({ natName: "HostNAT", protocol: "UDP", externalAddr: "0.0.0.0", externalPort: 53 });
  assert.ok(u.includes("'UDP'") && u.includes("17"), "matches string or numeric UDP");
  assert.throws(() => buildRemoveNetNatScript({ natName: "a; evil", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 8002 }), /natName/i);
  assert.throws(() => buildRemoveNetNatScript({ natName: "HostNAT", protocol: "GRE", externalAddr: "0.0.0.0", externalPort: 8002 }), /protocol/i);
  assert.throws(() => buildRemoveNetNatScript({ natName: "HostNAT", protocol: "TCP", externalAddr: "not-an-ip", externalPort: 8002 }), /ip/i);
  assert.throws(() => buildRemoveNetNatScript({ natName: "HostNAT", protocol: "TCP", externalAddr: "0.0.0.0", externalPort: 0 }), /port/i);
});
test("cachedRun dedups concurrent identical spawns", async () => {
  let calls = 0;
  const runPs = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 20));
    return { code: 0, stdout: "ok", stderr: "" };
  };
  const cache = new Map();
  const [a, b] = await Promise.all([cachedRun(runPs, cache, "Get-X"), cachedRun(runPs, cache, "Get-X")]);
  assert.equal(calls, 1, "concurrent identical requests share one spawn");
  assert.equal(a.stdout, "ok");
  assert.equal(b.stdout, "ok");
  const c = await cachedRun(runPs, cache, "Get-X", 60000, Date.now());
  assert.equal(calls, 1, "completed success stays cached");
  assert.equal(c.stdout, "ok");
});
test("buildVmAdaptersScript scopes the scan to one VM", () => {
  const s = buildVmAdaptersScript("EVCO 2");
  assert.ok(s.includes("Get-VMNetworkAdapter -VMName 'EVCO 2'"), "targets the VM by single-quoted name");
  assert.ok(s.includes("Select-Object VMName,IPAddresses"), "same projection as the host-wide scan");
  assert.throws(() => buildVmAdaptersScript('x"; evil'), /vmName/i, "hostile names rejected before interpolation");
  assert.throws(() => buildVmAdaptersScript(""), /vmName/i, "empty names rejected");
});
test("parseNetNat canonicalizes numeric and cased protocols", () => {
  const rows = parseNetNat(
    `[` +
      `{"ExternalIPAddress":"0.0.0.0","ExternalPort":8002,"InternalIPAddress":"172.31.4.2","InternalPort":8002,"Protocol":17},` +
      `{"ExternalIPAddress":"0.0.0.0","ExternalPort":8003,"InternalIPAddress":"172.31.4.2","InternalPort":8003,"Protocol":6},` +
      `{"ExternalIPAddress":"0.0.0.0","ExternalPort":8004,"InternalIPAddress":"172.31.4.2","InternalPort":8004,"Protocol":"Udp"},` +
      `{"ExternalIPAddress":"0.0.0.0","ExternalPort":8005,"InternalIPAddress":"172.31.4.2","InternalPort":8005,"Protocol":"GRE"},` +
      `{"ExternalIPAddress":"0.0.0.0","ExternalPort":8006,"InternalIPAddress":"172.31.4.2","InternalPort":8006}]`
  );
  assert.deepEqual(
    rows.map((r) => [r.externalPort, r.protocol]),
    [[8002, "UDP"], [8003, "TCP"], [8004, "UDP"], [8005, undefined], [8006, undefined]],
    "17/Udp normalize to UDP, 6 to TCP, junk and missing drop to the TCP default"
  );
});
test("guestIpFor skips v6, link-local, loopback, and APIPA, first usable wins", () => {
  assert.equal(guestIpFor(["fe80::1", "169.254.5.5", "127.0.0.1", "172.31.4.2", "172.31.9.9"]), "172.31.4.2");
  assert.equal(guestIpFor(["fe80::1"]), undefined);
});
test("matchNetNat joins on internal address, leftovers go unmapped", () => {
  const { byVm, unmapped } = matchNetNat([{ name: "EVCO 2" }], { "EVCO 2": "172.31.4.2" }, [
    { externalAddr: "0.0.0.0", externalPort: 83389, internalAddr: "172.31.4.2", internalPort: 3389, protocol: "TCP" },
    { externalAddr: "0.0.0.0", externalPort: 83390, internalAddr: "172.31.99.9", internalPort: 3389, protocol: "TCP" },
  ]);
  assert.deepEqual(byVm.get("EVCO 2").length, 1);
  assert.deepEqual(unmapped.length, 1);
});
test("netnat and adapters scripts are fixed text with no interpolation", () => {
  assert.equal(
    buildNetNatScript(),
    "@(foreach ($n in (Get-NetNat)) { Get-NetNatStaticMapping -NatName $n.Name }) | Select-Object ExternalIPAddress,ExternalPort,InternalIPAddress,InternalPort,Protocol | ConvertTo-Json -Compress"
  );
  assert.equal(buildAdaptersScript(), "Get-VMNetworkAdapter -All | Select-Object VMName,IPAddresses | ConvertTo-Json -Compress");
});

// --- Client-networking inventory (Task 2) ----------------------------------

const {
  buildSwitchListScript,
  parseSwitchList,
  listSwitches,
  buildAdapterSwitchScript,
  parseAdapterSwitches,
  listAdapterSwitches,
} = require("../src/ops");

function fakeRunPs(stdout) {
  return async () => ({ code: 0, stdout, stderr: "" });
}

test("switch list script is fixed text with no interpolation", () => {
  assert.equal(buildSwitchListScript(), "Get-VMSwitch | Select-Object Name,SwitchType | ConvertTo-Json -Compress");
});

test("adapter switch script is fixed text separate from the NAT adapter query", () => {
  assert.equal(
    buildAdapterSwitchScript(),
    "Get-VMNetworkAdapter -All | Select-Object VMName,SwitchName,IPAddresses | ConvertTo-Json -Compress"
  );
  assert.notEqual(buildAdapterSwitchScript(), buildAdaptersScript());
});

test("switch list parses names, skips header rows", async () => {
  const switches = await listSwitches(fakeRunPs(`[{"Name":"vSwitch-EVCO","SwitchType":"Internal"},{"Name":"Name","SwitchType":"SwitchType"}]`));
  assert.deepEqual(switches, ["vSwitch-EVCO"]);
});

test("switch list parses a single object and empty output", async () => {
  assert.deepEqual(await listSwitches(fakeRunPs(`{"Name":"vSwitch-EVCO","SwitchType":"Internal"}`)), ["vSwitch-EVCO"]);
  assert.deepEqual(await listSwitches(fakeRunPs(``)), []);
  assert.deepEqual(parseSwitchList(`[]`), []);
});

test("adapter switch map keeps VMName, SwitchName, and valid IPs", async () => {
  const map = await listAdapterSwitches(fakeRunPs(`[{"VMName":"EVCO 2","SwitchName":"vSwitch-EVCO","IPAddresses":["172.31.4.2","fe80::1"]}]`));
  assert.deepEqual(map, [{ vmName: "EVCO 2", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }]);
});

test("adapter switch map drops rows without a VM name", async () => {
  const map = await listAdapterSwitches(
    fakeRunPs(`[{"VMName":"","SwitchName":"vSwitch-EVCO","IPAddresses":["172.31.4.2"]},{"SwitchName":"vSwitch-EVCO","IPAddresses":["172.31.5.2"]}]`)
  );
  assert.deepEqual(map, []);
  assert.deepEqual(parseAdapterSwitches(`[]`), []);
});

test("suggestExternalPort scans from 3333 skipping taken ports", () => {
  const { suggestExternalPort } = require("../src/ops");
  assert.equal(suggestExternalPort([8002, 8003], [8002, 8003]), 3333, "high mapped ports do not move the start");
  assert.equal(suggestExternalPort([3333], [3333, 3334], []), 3335, "taken floor ports are skipped");
  assert.equal(suggestExternalPort([], [], []), 3333, "empty table starts at the floor");
  assert.equal(suggestExternalPort([65535], [65535]), 3333, "high ports never block the floor scan");
  assert.equal(suggestExternalPort(["x", 0, 70000, 8002], [8002]), 3333, "junk entries ignored");
});

test("azure nsg helpers pick priority and match ports", () => {
  const { azureNextPriority, azureRuleCoversPort } = require("../src/ops");
  assert.equal(azureNextPriority([{ priority: 100 }, { priority: 1010 }]), 1020);
  assert.equal(azureNextPriority([]), 1000, "empty NSG starts at 1000");
  assert.equal(azureNextPriority([{ priority: 4096 }]), null, "exhausted range yields no priority");
  const tcp3389 = { direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "3389", destinationPortRanges: [] };
  assert.ok(azureRuleCoversPort(tcp3389, 3389, "TCP"));
  assert.ok(!azureRuleCoversPort(tcp3389, 3390, "TCP"), "other port not covered");
  assert.ok(!azureRuleCoversPort({ ...tcp3389, access: "Deny" }, 3389, "TCP"), "deny never satisfies");
  assert.ok(!azureRuleCoversPort({ ...tcp3389, direction: "Outbound" }, 3389, "TCP"), "outbound never satisfies");
  assert.ok(azureRuleCoversPort({ ...tcp3389, protocol: "*" }, 3389, "TCP"), "wildcard protocol covers");
  assert.ok(azureRuleCoversPort({ ...tcp3389, destinationPortRange: "3380-3390" }, 3389, "TCP"), "range covers");
  assert.ok(azureRuleCoversPort({ ...tcp3389, destinationPortRange: "*", destinationPortRanges: ["22", "3389"] }, 3389, "TCP"), "list covers");
});

test("azure agent rule names are per-VM AA pairs", () => {
  const { azureAgentRuleName } = require("../src/ops");
  assert.equal(azureAgentRuleName("EVCO 2", "TCP"), "AA-EVCO-2-TCP");
  assert.equal(azureAgentRuleName("EVCO 2", "UDP"), "AA-EVCO-2-UDP");
  assert.equal(azureAgentRuleName("kemikon.com - monitor - 172.31.16.2", "TCP"), "AA-kemikon.com-monitor-172.31.16.2-TCP");
  assert.equal(azureAgentRuleName('x"; evil', "TCP"), "AA-x-evil-TCP", "hostile names sanitize to safe rule names");
  assert.ok(azureAgentRuleName("x".repeat(200), "TCP").length <= 80, "rule name capped at 80 chars");
  assert.throws(() => azureAgentRuleName("EVCO 2", "GRE"), /protocol/i);
});

test("azure union ports collect every mapped port per protocol", () => {
  const { azureUnionPorts } = require("../src/ops");
  assert.deepEqual(azureUnionPorts([
    { externalAddr: "0.0.0.0", externalPort: 8002, internalAddr: "172.31.4.2", internalPort: 3389, protocol: "TCP" },
    { externalAddr: "0.0.0.0", externalPort: "not-a-port", internalAddr: "x", internalPort: 1, protocol: "TCP" },
    { externalAddr: "0.0.0.0", externalPort: 70000, internalAddr: "x", internalPort: 1, protocol: "UDP" },
    { externalAddr: "0.0.0.0", externalPort: 8003, internalAddr: "x", internalPort: 1, protocol: "udp" },
  ]), { TCP: [8002], UDP: [8003] });
  assert.deepEqual(azureUnionPorts([]), { TCP: [], UDP: [] });
});

test("suggested port scans upward from 3333", () => {
  const { suggestExternalPort } = require("../src/ops");
  assert.equal(suggestExternalPort([], [], []), 3333, "empty table starts at the floor");
  assert.equal(suggestExternalPort([18389], [18389, 18390], [18391, 18392]), 3333, "high mapped ports do not move the start");
  assert.equal(suggestExternalPort([3333], [3333], [3334]), 3335, "taken floor ports are skipped");
  assert.equal(suggestExternalPort([], [], ["x", 0, 70000]), 3333, "junk used entries ignored");
  assert.equal(suggestExternalPort([8002], [8002], []), 3333, "old house-sequence start is gone");
  const full = Array.from({ length: 65535 - 3333 + 1 }, (_, i) => 3333 + i);
  assert.equal(suggestExternalPort(full, [], []), null, "full range yields no suggestion");
});

test("host listener list parses array, scalar and garbage", () => {
  const { parseHostListeners, buildHostListenerScript } = require("../src/ops");
  assert.deepEqual(parseHostListeners("[18389, 18390]"), [18389, 18390]);
  assert.deepEqual(parseHostListeners("18389"), [18389], "one-element ConvertTo-Json scalar");
  assert.deepEqual(parseHostListeners(""), []);
  assert.deepEqual(parseHostListeners("ok"), []);
  assert.deepEqual(parseHostListeners('["x", 0, 70000, 18389, 18389]'), [18389], "junk and dupes dropped");
  const script = buildHostListenerScript();
  assert.ok(/^[\x00-\x7F]*$/.test(script), "listener script stays ASCII-only");
  assert.ok(!/"/.test(script), "listener script stays single-quoted");
});

test("port NSG state separates managed, pre-existing and uncovered", () => {
  const { azureAgentRuleName, azurePortNsgState } = require("../src/ops");
  const pair = azureAgentRuleName("EVCO 2", "TCP");
  const managed = { name: pair, priority: 1000, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "", destinationPortRanges: ["8002"] };
  const foreign = { name: "pbm-my", priority: 110, direction: "Inbound", access: "Allow", protocol: "Tcp", destinationPortRange: "8003", destinationPortRanges: [] };
  const deny = { name: "Deny-All", priority: 4096, direction: "Inbound", access: "Deny", protocol: "*", destinationPortRange: "*", destinationPortRanges: [] };
  let st = azurePortNsgState([managed, foreign], 8002, "TCP", pair);
  assert.deepEqual(st, { proto: "TCP", rule: pair, managedExists: true, coveredBy: pair, allowedBy: null });
  st = azurePortNsgState([managed, foreign], 8003, "tcp", pair);
  assert.equal(st.coveredBy, null, "other-case protocol still resolves");
  assert.equal(st.allowedBy, "pbm-my", "pre-existing cover named for display");
  assert.equal(st.rule, pair, "future managed name previewed");
  st = azurePortNsgState([foreign], 8002, "TCP", pair);
  assert.equal(st.managedExists, false, "absent managed rule reported");
  assert.equal(st.coveredBy, null);
  st = azurePortNsgState([deny], 8003, "TCP", pair);
  assert.equal(st.allowedBy, null, "deny rules never count as prior mapping");
  st = azurePortNsgState([], 8002, "UDP", azureAgentRuleName("EVCO 2", "UDP"));
  assert.deepEqual(st, { proto: "UDP", rule: "AA-EVCO-2-UDP", managedExists: false, coveredBy: null, allowedBy: null });
});

test("bulk port boxes parse comma lists strictly", () => {
  const { parsePortCsv } = require("../src/ops");
  assert.deepEqual(parsePortCsv("3389, 80,443"), [3389, 80, 443]);
  assert.deepEqual(parsePortCsv(" 80 ,, 80 "), [80], "blanks collapse, dupes drop");
  assert.throws(() => parsePortCsv(""), /no ports/i);
  assert.throws(() => parsePortCsv("abc"), /invalid port/i);
  assert.throws(() => parsePortCsv("0"), /1-65535/);
  assert.throws(() => parsePortCsv("70000"), /1-65535/);
  assert.throws(() => parsePortCsv("80.5"), /invalid port/i);
  assert.throws(() => parsePortCsv(new Array(51).fill("80").join(",")), /max 50/i);
});

test("load balancer show documents parse defensively", () => {
  const { parseLbShow } = require("../src/ops");
  const doc = {
    frontendIPConfigurations: [{ name: "fe-1", properties: { publicIPAddress: { id: "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/pip-1" } } }],
    inboundNatRules: [
      { name: "r1", properties: { frontendIPConfiguration: { id: "/x/frontendIPConfigurations/fe-1" }, protocol: "Tcp", frontendPort: 8713, backendPort: 58746, backendIPConfiguration: { id: "/x/networkInterfaces/hyperv-2/ipConfigurations/ipconfig1" } } },
      { name: "r2", properties: { protocol: "All", frontendPortRangeStart: 8000, backendPort: 8000 } },
      { name: "", properties: {} },
    ],
  };
  const parsed = parseLbShow(doc);
  assert.deepEqual(parsed.frontends, [{ name: "fe-1", ipId: "/subscriptions/x/resourceGroups/rg/providers/Microsoft.Network/publicIPAddresses/pip-1" }]);
  assert.deepEqual(parsed.pools, [], "no pools in this doc");
  assert.equal(parsed.rules.length, 2, "unnamed rule dropped");
  assert.deepEqual(parsed.rules[0], { name: "r1", frontend: "fe-1", frontendPort: 8713, backendPort: 58746, protocol: "TCP", target: "/x/networkInterfaces/hyperv-2/ipConfigurations/ipconfig1", pool: "" });
  assert.equal(parsed.rules[1].protocol, "All", "All protocol kept for matching");
  assert.deepEqual(parseLbShow(null), { frontends: [], pools: [], rules: [] });
  assert.deepEqual(parseLbShow({ inboundNatRules: "junk" }), { frontends: [], pools: [], rules: [] });
});

test("load balancer zeroed single ports fall back to ranges", () => {
  const { parseLbShow } = require("../src/ops");
  const parsed = parseLbShow({
    inboundNatRules: [
      { name: "r1", properties: { frontendIPConfiguration: { id: "/x/fe" }, protocol: "Tcp", frontendPort: 0, backendPort: 0, frontendPortRangeStart: 8015, frontendPortRangeEnd: 8015, backendPortRangeStart: 8015, backendPortRangeEnd: 8015 } },
    ],
  });
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].frontendPort, 8015, "zero single port falls through to the range start");
  assert.equal(parsed.rules[0].backendPort, 8015);
});

test("load balancer rule names are per-VM, proto and frontend port", () => {
  const { azureLbRuleName, parseLbIdParts, parseNicIdParts } = require("../src/ops");
  assert.equal(azureLbRuleName("EVCO 2", "TCP", 8015), "AA-EVCO-2-TCP-8015");
  assert.equal(azureLbRuleName("kemikon.com - monitor", "udp", 443), "AA-kemikon.com-monitor-UDP-443");
  assert.throws(() => azureLbRuleName("EVCO 2", "GRE", 80), /protocol/i);
  assert.throws(() => azureLbRuleName("EVCO 2", "TCP", 0), /frontend port/i);
  assert.throws(() => azureLbRuleName("EVCO 2", "TCP", 65535), /frontend port/i);
  assert.deepEqual(parseLbIdParts("/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/loadBalancers/hyperv-lb"), { rg: "rg", name: "hyperv-lb" });
  assert.equal(parseLbIdParts("/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/other/x"), null, "non-LB ids rejected");
  assert.equal(parseLbIdParts("hyperv-lb"), null, "bare names rejected");
  assert.deepEqual(parseNicIdParts("/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/networkInterfaces/nic-1"), { rg: "rg", name: "nic-1" });
  assert.equal(parseNicIdParts("nic-1"), null, "bare names rejected");
});
