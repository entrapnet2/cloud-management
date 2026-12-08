"use strict";

// NAT data core: portproxy/adapters readers, guest-IP predicate, forward
// matcher. Hermetic: no runPs execution here, only fixed script text and
// pure parsing/matching.

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { buildPortproxyScript, parsePortproxy, buildAdaptersScript, guestIpFor, matchForwards } = require("../src/ops");

test("parsePortproxy skips headers, separators, and non-four-column rows in any language", () => {
  const rows = parsePortproxy("Horen  IPv4-Adresse            Verbinden mit IPv4-Adresse\nAdresse         Port        Adresse         Port\n--------------- ----------  --------------- ----------\n0.0.0.0         83389       172.31.4.2      3389\n::              3389        172.31.4.2      3389\n*               3389        172.31.4.2      3389\n");
  assert.deepEqual(rows, [{ listenAddr: "0.0.0.0", listenPort: 83389, connectAddr: "172.31.4.2", connectPort: 3389 }]);
});
test("guestIpFor skips v6, link-local, loopback, and APIPA, first usable wins", () => {
  assert.equal(guestIpFor(["fe80::1", "169.254.5.5", "127.0.0.1", "172.31.4.2", "172.31.9.9"]), "172.31.4.2");
  assert.equal(guestIpFor(["fe80::1"]), undefined);
});
test("matchForwards joins on connect address, leftovers go unmapped", () => {
  const { byVm, unmapped } = matchForwards([{ name: "EVCO 2" }], { "EVCO 2": "172.31.4.2" }, [
    { listenAddr: "0.0.0.0", listenPort: 83389, connectAddr: "172.31.4.2", connectPort: 3389 },
    { listenAddr: "0.0.0.0", listenPort: 83390, connectAddr: "172.31.99.9", connectPort: 3389 },
  ]);
  assert.deepEqual(byVm.get("EVCO 2").length, 1);
  assert.deepEqual(unmapped.length, 1);
});
test("portproxy and adapters scripts are fixed text with no interpolation", () => {
  assert.equal(buildPortproxyScript(), "netsh interface portproxy show all");
  assert.equal(buildAdaptersScript(), "Get-VMNetworkAdapter -All | Select-Object VMName,IPAddresses | ConvertTo-Json -Compress");
});
