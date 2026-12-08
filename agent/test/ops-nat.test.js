"use strict";

// NAT data core: NetNat static-mapping reader, adapters reader, guest-IP
// predicate, forward matcher. Hermetic: no runPs execution here, only fixed
// script text and pure parsing/matching.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { buildNetNatScript, parseNetNat, buildAddNetNatScript, buildAdaptersScript, guestIpFor, matchNetNat } = require("../src/ops");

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
