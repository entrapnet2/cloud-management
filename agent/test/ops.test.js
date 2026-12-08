"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { buildVmListScript, listVms } = require("../src/ops");

function fakeRunPs(stdout, code = 0, stderr = "") {
  return async () => ({ code, stdout, stderr });
}

test("listVms keeps every VM, flagging names outside the power allowlist", async () => {
  const vms = await listVms(
    fakeRunPs(`[{"Name":"EVCO 2","State":"Running","Uptime":"1.02:00:00"},{"Name":"x\\"; evil","State":"Off"},{"Name":"WEB","State":"Off"}]`)
  );
  assert.deepEqual(vms, [
    { name: "EVCO 2", state: "Running", uptime: "1.02:00:00", actionable: true },
    { name: "x\"; evil", state: "Off", actionable: false },
    { name: "WEB", state: "Off", actionable: true },
  ]);
});
test("listVms skips rows with no usable name", async () => {
  const vms = await listVms(fakeRunPs(`[{"State":"Running"},{"Name":null,"State":"Off"},{"Name":"ok-01","State":"Running"}]`));
  assert.deepEqual(vms, [{ name: "ok-01", state: "Running", actionable: true }]);
});
test("listVms on Get-VM failure throws with stderr", async () => {
  await assert.rejects(listVms(fakeRunPs("", 1, "no hyper-v")), /no hyper-v/);
});
test("listVms empty output is an empty list, not an error", async () => {
  assert.deepEqual(await listVms(fakeRunPs("")), []);
});
test("listVms maps integer VMState values to names", async () => {
  const vms = await listVms(
    fakeRunPs(`[{"Name":"a-01","State":2},{"Name":"b-01","State":3},{"Name":"c-01","State":6}]`)
  );
  assert.deepEqual(
    vms.map((v) => v.state),
    ["Running", "Off", "Paused"]
  );
});
test("listVms passes unknown integer states through as State(n)", async () => {
  const vms = await listVms(fakeRunPs(`[{"Name":"a-01","State":999}]`));
  assert.deepEqual(vms, [{ name: "a-01", state: "State(999)", actionable: true }]);
});
test("listVms normalizes uptime shapes", async () => {
  const vms = await listVms(
    fakeRunPs(
      `[{"Name":"s-01","State":"Running","Uptime":"1.02:00:00"},` +
        `{"Name":"n-01","State":"Running","Uptime":90},` +
        `{"Name":"o-01","State":"Running","Uptime":{"Value":"1.02:00:00"}},` +
        `{"Name":"o-02","State":"Running","Uptime":{"Ticks":123}},` +
        `{"Name":"b-01","State":"Running","Uptime":true}]`
    )
  );
  assert.deepEqual(vms, [
    { name: "s-01", state: "Running", uptime: "1.02:00:00", actionable: true },
    { name: "n-01", state: "Running", uptime: "90", actionable: true },
    { name: "o-01", state: "Running", uptime: "1.02:00:00", actionable: true },
    { name: "o-02", state: "Running", actionable: true },
    { name: "b-01", state: "Running", actionable: true },
  ]);
});
test("list script is fixed text with no interpolation", () => {
  assert.ok(buildVmListScript().includes("Get-VM"));
  assert.equal(/\$|\$\{|\+/.test(buildVmListScript().replace("Get-VM", "")), false);
});
