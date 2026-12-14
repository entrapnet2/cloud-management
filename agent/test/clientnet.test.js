"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  parseVmName,
  groupVms,
  thirdOctet,
  usedOctets,
  suggestNextOctet,
  validateClientNetwork,
  listCustomers,
} = require("../src/clientnet");

test("parseVmName splits on bare dashes: client, vm name, ip", () => {
  assert.deepEqual(parseVmName("akt-rds - 172.31.5.3"), { client: "akt", server: "rds", ip: "172.31.5.3" });
  assert.deepEqual(parseVmName("merit - RDS - 172.31.7.3"), { client: "merit", server: "RDS", ip: "172.31.7.3" });
  assert.deepEqual(parseVmName("EVCO 2 - 172.31.4.2"), { client: "EVCO 2", server: null, ip: "172.31.4.2" });
  assert.deepEqual(parseVmName("ntpm.com.my AD - 172.31.14.2"), { client: "ntpm.com.my", server: "AD", ip: "172.31.14.2" });
  assert.deepEqual(parseVmName("ttp.my firmdev - 172.31.12.4"), { client: "ttp.my", server: "firmdev", ip: "172.31.12.4" });
  assert.deepEqual(parseVmName("Verity Partners - 172.31.1.6"), { client: "Verity Partners", server: null, ip: "172.31.1.6" });
  assert.deepEqual(parseVmName("actmax 172.31.1.14"), { client: "actmax", server: null, ip: "172.31.1.14" });
  assert.equal(parseVmName("WEB"), null);
  assert.equal(parseVmName(""), null);
});
test("composed client/server names must not contain dashes", () => {
  const inv = { switches: ["s"], vms: [] };
  assert.throws(
    () => validateClientNetwork({ client: "a-b", server: "RDP", ip: "172.31.9.9", switchName: "s", isNewSwitch: false, inventory: inv }),
    /must not contain "-"/i
  );
  assert.throws(
    () => validateClientNetwork({ client: "C", server: "x-y", ip: "172.31.9.9", switchName: "s", isNewSwitch: false, inventory: inv }),
    /must not contain "-"/i
  );
});
test("groupVms groups by client name, never by shared octet", () => {
  // Regression: the legacy 172.31.1.x range is shared by several clients.
  // Grouping by octet merged them all under the first VM's client ("actmax").
  const groups = groupVms([
    { name: "actmax 172.31.1.14", state: "Running", actionable: false, guestIp: "172.31.1.14" },
    { name: "kenny 172.31.1.11", state: "Running", actionable: false, guestIp: "172.31.1.11" },
    { name: "Verity Partners - CCH - 172.31.1.6", state: "Running", actionable: true, guestIp: "172.31.1.6" },
    { name: "Monitor", state: "Running", actionable: true, guestIp: "172.31.1.9" },
  ]);
  assert.deepEqual(groups.map((g) => g.label), ["actmax", "kenny", "Verity Partners", "Other"]);
  const vp = groups.find((g) => g.label === "Verity Partners");
  assert.equal(vp.servers.length, 1);
  assert.equal(vp.servers[0].server, "CCH");
});
test("groupVms keeps multi-VM clients together with server roles", () => {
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

test("validateClientNetwork rejects unknown switches, new switch takes unused 172.31.x", () => {
  const inventory = { switches: ["vSwitch-EVCO"], vms: [] };
  assert.throws(
    () => validateClientNetwork({ client: "C", server: "S", ip: "172.31.9.9", switchName: "gone-switch", isNewSwitch: false, inventory }),
    /unknown switch/i
  );
  const fresh = { switches: [], vms: [] };
  assert.deepEqual(
    validateClientNetwork({ client: "NewCo", server: "AD", ip: "172.31.20.2", switchName: "vSwitch-NewCo", isNewSwitch: true, inventory: fresh }),
    { vmName: "NewCo - AD - 172.31.20.2" }
  );
  assert.throws(
    () => validateClientNetwork({ client: "NewCo", server: "AD", ip: "10.0.0.5", switchName: "vSwitch-NewCo", isNewSwitch: true, inventory: fresh }),
    /172\.31/
  );
});

test("groupVms keeps every row, Other group last with null ip", () => {
  const groups = groupVms([
    { name: "WEB", state: "Off", actionable: true, guestIp: null },
    { name: "EVCO 2 - 172.31.4.2", state: "Running", actionable: true, guestIp: "172.31.4.2" },
  ]);
  assert.deepEqual(groups.map((g) => g.label), ["EVCO 2", "Other"]);
  assert.equal(groups[1].key, "Other");
  assert.deepEqual(groups[1].servers, [
    { name: "WEB", server: "WEB", ip: null, state: "Off", actionable: true },
  ]);
});

test("thirdOctet only admits 172.31.N.*", () => {
  assert.equal(thirdOctet("172.31.4.2"), 4);
  assert.equal(thirdOctet("10.0.4.2"), null);
  assert.equal(thirdOctet("172.31.999.1"), null);
  assert.equal(thirdOctet("not-an-ip"), null);
  assert.deepEqual([...usedOctets(["172.31.4.2", "10.0.0.1", "bogus"])], [4]);
});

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

test("listCustomers dedupes and sorts switches, skips unparseable VMs", () => {
  const inv = {
    switches: ["b-switch", "a-switch"],
    vms: [
      { name: "Acme - RDP - 172.31.9.9", switchName: "b-switch", ips: [] },
      { name: "Acme - RDS - 172.31.9.10", switchName: "a-switch", ips: [] },
      { name: "Acme - AD - 172.31.9.11", switchName: "b-switch", ips: [] },
      { name: "Monitor", switchName: "a-switch", ips: [] },
    ],
  };
  assert.deepEqual(listCustomers(inv), [{ name: "Acme", switches: ["a-switch", "b-switch"], vmCount: 3 }]);
});

test("listCustomers returns [] for empty inventory", () => {
  assert.deepEqual(listCustomers({ switches: [], vms: [] }), []);
  assert.deepEqual(listCustomers({}), []);
  assert.deepEqual(listCustomers(null), []);
  assert.deepEqual(listCustomers(undefined), []);
});

test("suggestSwitchIp lists a switch's used IPs and offers max+1", () => {
  const { suggestSwitchIp } = require("../src/clientnet");
  assert.deepEqual(suggestSwitchIp([]), { used: [], group: null, suggested: null });
  assert.deepEqual(suggestSwitchIp(["172.31.16.2"]), { used: ["172.31.16.2"], group: 16, suggested: "172.31.16.3" });
  assert.deepEqual(suggestSwitchIp(["172.31.16.9", "172.31.16.2", "172.31.16.2"]), {
    used: ["172.31.16.2", "172.31.16.9"],
    group: 16,
    suggested: "172.31.16.10",
  });
  // .1 is the gateway, never a suggestion: only-.1 observed still offers .2.
  assert.deepEqual(suggestSwitchIp(["172.31.16.1"]).suggested, "172.31.16.2");
  // Foreign ranges and junk never count; a full group offers nothing.
  assert.deepEqual(suggestSwitchIp(["10.0.0.5", "nope"]).suggested, null);
  assert.deepEqual(suggestSwitchIp(["10.0.0.5", "nope"]).group, null);
  const full = Array.from({ length: 253 }, (_, i) => `172.31.16.${i + 2}`);
  assert.equal(suggestSwitchIp(full).suggested, null, "group full at .254");
});

test("validateClientNetwork rolls to a new group only when the switch is full", () => {
  // 253 VMs hold every usable address in 172.31.9.x: the pool-wide next
  // group is the only room left, so it must validate instead of 400ing.
  const { validateClientNetwork } = require("../src/clientnet");
  const full = Array.from({ length: 253 }, (_, i) => ({
    name: `vm-${i} - 172.31.9.${i + 2}`,
    switchName: "s",
    ips: [`172.31.9.${i + 2}`],
  }));
  const inventory = { switches: ["s"], vms: full };
  const { vmName } = validateClientNetwork({
    client: "C",
    server: "S",
    ip: "172.31.10.2",
    switchName: "s",
    isNewSwitch: false,
    inventory,
  });
  assert.equal(vmName, "C - S - 172.31.10.2");
  // ...but a group that is not the pool next is still rejected.
  assert.throws(
    () =>
      validateClientNetwork({ client: "C", server: "S", ip: "172.31.11.2", switchName: "s", isNewSwitch: false, inventory }),
    /172\.31\.9/
  );
  // A switch with room keeps the old guard: new groups stay rejected.
  const roomy = { switches: ["s"], vms: [{ name: "a", switchName: "s", ips: ["172.31.9.2"] }] };
  assert.throws(
    () =>
      validateClientNetwork({ client: "C", server: "S", ip: "172.31.10.2", switchName: "s", isNewSwitch: false, inventory: roomy }),
    /172\.31\.9/
  );
});

test("empty switch accepts the host-inferred first address", () => {
  // The endpoint offers groupBase.2 for a switch with no addressed VMs;
  // validation must agree (no observed groups means no group guard).
  const { validateClientNetwork } = require("../src/clientnet");
  const inventory = { switches: ["vSwitch-kemikon"], vms: [] };
  const { vmName } = validateClientNetwork({
    client: "kemikon.com",
    server: "monitor",
    ip: "172.31.16.2",
    switchName: "vSwitch-kemikon",
    isNewSwitch: false,
    inventory,
  });
  assert.equal(vmName, "kemikon.com - monitor - 172.31.16.2");
});

test("rollover skips groups already on the host", () => {
  // Switch group 9.x is full and 16.x lives on a host vNIC: the rollover
  // must be 17.x (pool-wide next over guests AND host), not guest-only 10.x.
  const { validateClientNetwork } = require("../src/clientnet");
  const full = Array.from({ length: 253 }, (_, i) => ({
    name: `vm-${i}`,
    switchName: "s",
    ips: [`172.31.9.${i + 2}`],
  }));
  const inventory = { switches: ["s"], vms: full, hostOctets: [16] };
  const { vmName } = validateClientNetwork({
    client: "C",
    server: "S",
    ip: "172.31.17.2",
    switchName: "s",
    isNewSwitch: false,
    inventory,
  });
  assert.equal(vmName, "C - S - 172.31.17.2");
  assert.throws(
    () =>
      validateClientNetwork({ client: "C", server: "S", ip: "172.31.10.2", switchName: "s", isNewSwitch: false, inventory }),
    /172\.31\.9/
  );
});
