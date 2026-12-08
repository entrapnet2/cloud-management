"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { buildVmListScript, listVms } = require("../src/ops");

function fakeRunPs(stdout, code = 0, stderr = "") {
  return async () => ({ code, stdout, stderr });
}

test("listVms parses the Get-VM JSON array, filters hostile names", async () => {
  const vms = await listVms(fakeRunPs(`[{"Name":"web-01","State":"Running","Uptime":"1.02:00:00"},{"Name":"x\\"; evil","State":"Off"}]`));
  assert.deepEqual(vms, [{ name: "web-01", state: "Running", uptime: "1.02:00:00" }]);
});
test("listVms on Get-VM failure throws with stderr", async () => {
  await assert.rejects(listVms(fakeRunPs("", 1, "no hyper-v")), /no hyper-v/);
});
test("listVms empty output is an empty list, not an error", async () => {
  assert.deepEqual(await listVms(fakeRunPs("")), []);
});
test("list script is fixed text with no interpolation", () => {
  assert.ok(buildVmListScript().includes("Get-VM"));
  assert.equal(/\$|\$\{|\+/.test(buildVmListScript().replace("Get-VM", "")), false);
});
