"use strict";

// Offline provisioning plans: validated answers in, idempotent Hyper-V
// steps out. Every break below is about unvalidated input reaching
// PowerShell, a wrong or missing step, or lost progress on retry.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildProvisionPlan, runProvision } = require("../src/provision");

// Fake at the process boundary: records scripts, returns canned results.
// Get-* queries report absence by default (so steps run); mutations succeed.
// Tests override per-case behavior below.
function fakeRunPs({ present = () => false, calls = [] } = {}) {
  const runPs = async (script) => {
    calls.push(script);
    if (/^\s*Get-/.test(script)) {
      return present(script) ? { code: 0, stdout: "present", stderr: "" } : { code: 1, stdout: "", stderr: "not found" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  runPs.calls = calls;
  return runPs;
}

test("empty mode builds exactly switch, new-vm, attach-vhd", () => {
  // Break caught: a wrong or missing step means the portal-free flow
  // silently does the wrong provisioning work.
  const plan = buildProvisionPlan("empty", {
    vmName: "web-01",
    memory: "4GB",
    switchName: "ntpm-switch",
    vhdPath: "e:\\base.vhdx",
  });
  assert.deepEqual(plan.steps.map((s) => s.name), ["switch", "new-vm", "attach-vhd"]);
});

test("hostile vm name is rejected before any PowerShell runs", async () => {
  // Break caught: injection reaching the shell.
  const runPs = fakeRunPs();
  assert.throws(
    () =>
      buildProvisionPlan("empty", {
        vmName: 'x"; Remove-VM *',
        memory: "4GB",
        switchName: "s",
        vhdPath: "e:\\b.vhdx",
      }),
    /invalid/i
  );
  assert.equal(runPs.calls.length, 0);
});

test("invalid memory size is rejected before any PowerShell runs", () => {
  const runPs = fakeRunPs();
  assert.throws(
    () =>
      buildProvisionPlan("empty", {
        vmName: "web-01",
        memory: "lots",
        switchName: "s",
        vhdPath: "e:\\b.vhdx",
      }),
    /invalid/i
  );
  assert.equal(runPs.calls.length, 0);
});

test("switch-only mode builds exactly the switch step", () => {
  const plan = buildProvisionPlan("switch", { switchName: "ntpm-switch" });
  assert.deepEqual(plan.steps.map((s) => s.name), ["switch"]);
});

test("ad-rds mode includes domain join and RDS role steps", () => {
  const plan = buildProvisionPlan("ad-rds", {
    domain: "client.local",
    switchName: "ntpm-switch",
    adVm: "ad",
    rdsVm: "rds",
    adIp: "172.31.14.2",
    rdsIp: "172.31.14.3",
    gateway: "172.31.14.1",
    adminPassword: "S3cret!",
  });
  const names = plan.steps.map((s) => s.name);
  assert.ok(names.includes("switch"));
  assert.ok(names.includes("ad-domain"));
  assert.ok(names.includes("rds-roles"));
  assert.ok(names.indexOf("ad-vm") < names.indexOf("ad-domain"));
});

test("running the empty plan executes steps in order with log lines", async () => {
  const runPs = fakeRunPs();
  const lines = [];
  const plan = buildProvisionPlan("empty", {
    vmName: "web-01",
    memory: "4GB",
    switchName: "ntpm-switch",
    vhdPath: "e:\\base.vhdx",
  });
  const r = await runProvision(plan, { runPs, onLog: (l) => lines.push(l) }, {});
  assert.equal(r.done, true);
  assert.ok(lines.length >= plan.steps.length * 2);
  assert.match(lines[0], /switch/);
  const newVmCall = runPs.calls.find((s) => s.includes("New-VM -Name"));
  assert.ok(newVmCall.includes("'web-01'"));
});

test("failed step parks with state; resume skips done steps", async () => {
  let failOnce = true;
  const calls = [];
  const runPs = async (script) => {
    calls.push(script);
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "" };
    if (failOnce && /New-VM -Name/.test(script)) {
      failOnce = false;
      return { code: 1, stdout: "", stderr: "boom" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const plan = buildProvisionPlan("empty", {
    vmName: "web-01",
    memory: "4GB",
    switchName: "sw",
    vhdPath: "e:\\b.vhdx",
  });
  const r1 = await runProvision(plan, { runPs, onLog: () => {} }, {});
  assert.equal(r1.done, false);
  const r2 = await runProvision(plan, { runPs, onLog: () => {} }, r1.state);
  assert.equal(r2.done, true);
});

test("secret travels only via child env, never in scripts or logs", async () => {
  // Break caught: a leaked guest password in logs, state, or command text.
  const seen = [];
  const runPs = async (script, extraEnv) => {
    seen.push([script, extraEnv]);
    return { code: 0, stdout: "", stderr: "" };
  };
  const logs = [];
  const plan = buildProvisionPlan("ad-rds", {
    domain: "client.local",
    switchName: "sw",
    adVm: "ad",
    rdsVm: "rds",
    adIp: "10.0.0.2",
    rdsIp: "10.0.0.3",
    gateway: "10.0.0.1",
    adminUser: "administrator",
    adminPassword: "S3cret!",
  });
  const r = await runProvision(plan, { runPs, onLog: (l) => logs.push(l), secrets: { adminPassword: "S3cret!" } }, {});
  assert.equal(r.done, true);
  assert.ok(seen.length > 0);
  for (const [script] of seen) assert.ok(!String(script).includes("S3cret!"));
  assert.ok(!logs.join("\n").includes("S3cret!"));
  const withEnv = seen.filter(([, e]) => e && e.HYPERV_GUEST_PASSWORD === "S3cret!");
  assert.ok(withEnv.length > 0);
});

test("missing password for guest steps fails fast with a clear error", async () => {
  const plan = buildProvisionPlan("ad-rds", {
    domain: "client.local",
    switchName: "sw",
    adVm: "ad",
    rdsVm: "rds",
    adIp: "10.0.0.2",
    rdsIp: "10.0.0.3",
    gateway: "10.0.0.1",
    adminUser: "administrator",
    adminPassword: "S3cret!",
  });
  await assert.rejects(runProvision(plan, { runPs: async () => ({ code: 0, stdout: "", stderr: "" }) }, {}), /adminPassword/);
});

test("switch already present is skipped via check, never recreated", async () => {
  const calls = [];
  const runPs = async (script) => {
    calls.push(script);
    if (/Get-VMSwitch/.test(script)) return { code: 0, stdout: "present", stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  const plan = buildProvisionPlan("switch", { switchName: "ntpm-switch" });
  const r = await runProvision(plan, { runPs, onLog: () => {} }, {});
  assert.equal(r.done, true);
  assert.equal(calls.filter((s) => /New-VMSwitch/.test(s)).length, 0);
});

test("empty plan composes the name and enforces the group", () => {
  const plan = buildProvisionPlan("empty", { client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "vSwitch-EVCO" }, { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }] });
  assert.equal(plan.params.vmName, "EVCO 2 - RDP - 172.31.4.9");
  assert.throws(() => buildProvisionPlan("empty", { client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "vSwitch-EVCO" }, { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.9"] }] }), /duplicate/i);
  assert.throws(() => buildProvisionPlan("empty", { client: "X", server: "Y", ip: "172.31.4.9", switchName: "vSwitch-TTP" }, { switches: ["vSwitch-TTP"], vms: [{ name: "y", switchName: "vSwitch-TTP", ips: ["172.31.12.2"] }] }), /172\.31\.12/);
});

test("ad-rds rejects adIp equal to rdsIp", () => {
  assert.throws(() => buildProvisionPlan("ad-rds", {
    domain: "c.local", client: "EVCO 2", adIp: "172.31.4.2", rdsIp: "172.31.4.2",
    switchName: "vSwitch-EVCO", gateway: "172.31.4.1", adminPassword: "S3cret!",
  }, { switches: ["vSwitch-EVCO"], vms: [] }), /duplicate/i);
});

test("existing switch + isNewSwitch flag still enforces group-match", () => {
  const inventory = { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }] };
  assert.throws(
    () => buildProvisionPlan("empty", { client: "C", server: "S", ip: "172.31.9.9", switchName: "vSwitch-EVCO", isNewSwitch: "on" }, inventory),
    /172\.31\.4/
  );
});

test("genuinely new switch name still skips group-match", () => {
  const inventory = { switches: ["vSwitch-EVCO"], vms: [{ name: "x", switchName: "vSwitch-EVCO", ips: ["172.31.4.2"] }] };
  const plan = buildProvisionPlan(
    "empty",
    { client: "C", server: "S", ip: "172.31.9.9", switchName: "vSwitch-NEW", isNewSwitch: "on" },
    inventory
  );
  assert.equal(plan.params.switchName, "vSwitch-NEW");
});

test("new switch name with a space is rejected with a clear message", () => {
  const inventory = { switches: ["vSwitch-EVCO"], vms: [] };
  assert.throws(
    () => buildProvisionPlan("empty", { client: "C", server: "S", ip: "172.31.20.2", switchName: "__new__", newSwitchName: "my switch" }, inventory),
    /space/i
  );
});

test("new customer with a new switch validates against a fresh pool", () => {
  const plan = buildProvisionPlan("empty", { customerMode: "new", client: "NewCo", server: "RDP", ip: "172.31.40.9", switchName: "__new__", newSwitchName: "newco-switch", memory: "4GB" }, { switches: [], vms: [] });
  assert.equal(plan.params.switchName, "newco-switch");
  assert.ok(plan.steps.some((s) => s.name === "new-vm"));
});

test("existing customer maps onto client without a client field", () => {
  const inventory = { switches: ["evco-switch"], vms: [] };
  const plan = buildProvisionPlan("empty", { customer: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "evco-switch" }, inventory);
  assert.equal(plan.params.vmName, "EVCO 2 - RDP - 172.31.4.9");
  assert.ok(plan.steps.some((s) => s.name === "new-vm"));
});
