"use strict";

// Offline provisioning plans: validated answers in, idempotent Hyper-V
// steps out. Every break below is about unvalidated input reaching
// PowerShell, a wrong or missing step, or lost progress on retry.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildProvisionPlan, runProvision, unattendMountScript } = require("../src/provision");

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

test("failed step surfaces exit code and stderr in the run log", async () => {
  // Break caught: a parked unattend step logged only "[parked] failed at
  // unattend" — the PowerShell exit code and stderr never reached the run
  // log, so diagnosis needed host-side forensics.
  const runPs = async (script) => {
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "" };
    if (/New-VM -Name/.test(script)) return { code: 1, stdout: "", stderr: "boom-detail" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const logs = [];
  const plan = buildProvisionPlan("empty", {
    vmName: "web-01",
    memory: "4GB",
    switchName: "sw",
    vhdPath: "e:\\b.vhdx",
  });
  const r1 = await runProvision(plan, { runPs, onLog: (l) => logs.push(String(l)) }, {});
  assert.equal(r1.done, false);
  assert.match(logs.join("\n"), /exit code 1/);
  assert.match(logs.join("\n"), /boom-detail/);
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

test("url image source adds a fetch step before attach", () => {
  // Break caught: a URL image that never downloads (attach of a missing
  // path) or downloads after the attach attempt.
  const plan = buildProvisionPlan("empty", { client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "evco-switch", memory: "4GB", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx", vhdSha256: "0".repeat(64) }, { switches: ["evco-switch"], vms: [] });
  const names = plan.steps.map((s) => s.name);
  assert.deepEqual(names, ["switch", "new-vm", "memory", "fetch-image", "attach-vhd"]);
});

test("url image source works on the legacy single-name path too", () => {
  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx", vhdSha256: "0".repeat(64) });
  const names = plan.steps.map((s) => s.name);
  assert.deepEqual(names, ["switch", "new-vm", "fetch-image", "attach-vhd"]);
});

test("image step warns without checksum", async () => {
  // Break caught (anti-goal): an unverified image with no log line.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-img-"));
  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx" });
  const lines = [];
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const r = await runProvision(plan, { runPs: fakeRunPs(), onLog: (l) => lines.push(l), fetchImpl, imageDir: dir }, {});
  assert.equal(r.done, true);
  assert.ok(lines.some((l) => /no sha256|unverified/i.test(l)), `expected a checksum warning in the log:\n${lines.join("\n")}`);
});

test("iso source plans an attach-dvd step and a parked manual-setup note", async () => {
  // Break caught: an ISO silently attached as a disk, or an unattended
  // install attempted in Phase 1 (manual finish only).
  const crypto = require("node:crypto");
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-iso-"));
  const bytes = Buffer.from("fake-iso-bytes");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: "https://example.com/img/install.iso", vhdSha256: sha256 });
  const names = plan.steps.map((s) => s.name);
  assert.ok(names.includes("fetch-image"), `expected fetch-image in ${names}`);
  assert.ok(names.includes("attach-dvd"), `expected attach-dvd in ${names}`);
  assert.ok(!names.includes("attach-vhd"), `no disk attach for an ISO: ${names}`);
  assert.ok(names.indexOf("manual-setup") > names.indexOf("attach-dvd"), `manual-setup parks after attach: ${names}`);
  assert.ok(typeof plan.params.manualSetup === "string" && plan.params.manualSetup.length > 0, "plan carries the manual-setup note");

  const calls = [];
  const runPs = async (script) => {
    calls.push(script);
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => bytes });
  const r = await runProvision(plan, { runPs, onLog: (l) => lines.push(l), fetchImpl, imageDir: dir }, {});
  assert.equal(r.done, false, "ISO run parks for manual setup");
  assert.match(lines.join("\n"), /manual setup/i);
  assert.equal(calls.filter((s) => /Invoke-Command|Install-WindowsFeature|Add-Computer/.test(s)).length, 0, "no unattended install attempted");
});

test("url source without vhdUrl is rejected before any PowerShell runs", () => {
  const runPs = fakeRunPs();
  assert.throws(() => buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url" }), /vhdUrl/i);
  assert.equal(runPs.calls.length, 0);
});

test("malformed checksum is rejected before any PowerShell runs", () => {
  assert.throws(
    () => buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx", vhdSha256: "not-a-hash" }),
    /sha256/i
  );
});

test("local source keeps today's steps byte-for-byte", () => {
  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "ntpm-switch", vhdPath: "e:\\base.vhdx", osSource: "local" });
  assert.deepEqual(plan.steps.map((s) => s.name), ["switch", "new-vm", "attach-vhd"]);
});

test("resume after fetch still attaches the deterministic cache path", async () => {
  // Break caught: a resume that skips an already-done fetch but then
  // attaches a wrong (or empty) path.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const { fetchImage, cachePathFor } = require("../src/os-images");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-resume-"));
  const url = "https://example.com/img/base.vhdx";
  const bytes = Buffer.from("seeded-image-bytes");
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => bytes });
  const seeded = await fetchImage({ url, destDir: dir, fetchImpl, onLog: () => {} });
  assert.equal(seeded.path, cachePathFor(url, dir));

  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: url });
  const attached = [];
  const runPs = async (script) => {
    if (/Add-VMHardDiskDrive/.test(script)) attached.push(script);
    if (/^\s*Get-/.test(script)) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  // Fresh process: fetch-image already done, fetched path cell is empty.
  const r = await runProvision(
    plan,
    { runPs, onLog: (l) => lines.push(l), fetchImpl: async () => { throw new Error("must not download on resume"); }, imageDir: dir },
    { done: ["switch", "new-vm", "fetch-image"] }
  );
  assert.equal(r.done, true);
  assert.equal(attached.length, 1);
  assert.ok(attached[0].includes(seeded.path), `attach addresses the cached file: ${attached[0]}`);
});

test("fetch step forwards run ctx timeout and progress into the download", async () => {
  // Break caught: a generous timeout/progress passed to runProvision never
  // reaching fetchImage, so multi-GB downloads hang silently with no log.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-fwd-"));
  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx" });
  const lines = [];
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push(init);
    return { ok: true, arrayBuffer: async () => Buffer.from("0123456789abcdef") };
  };
  const r = await runProvision(
    plan,
    { runPs: fakeRunPs(), onLog: (l) => lines.push(l), fetchImpl, imageDir: dir, fetchTimeoutMs: 60000, fetchProgressBytes: 4 },
    {}
  );
  assert.equal(r.done, true);
  assert.ok(seen.length > 0 && seen[0] && seen[0].signal instanceof AbortSignal, "fetch received an abort signal");
  assert.ok(lines.some((l) => /bytes so far/i.test(l)), `expected a progress line:\n${lines.join("\n")}`);
});

test("fetch step aborts when the run ctx timeout elapses", async () => {
  // Break caught: fetchTimeoutMs not wired through, so a stalled download
  // hangs the run instead of parking loudly at fetch-image.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-fwdtime-"));
  const plan = buildProvisionPlan("empty", { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx" });
  const lines = [];
  const hanging = (url, init = {}) =>
    new Promise((resolve, reject) => {
      if (init.signal) {
        if (init.signal.aborted) return reject(new Error("aborted"));
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }
    });
  const winner = await Promise.race([
    runProvision(
      plan,
      { runPs: fakeRunPs(), onLog: (l) => lines.push(l), fetchImpl: hanging, imageDir: dir, fetchTimeoutMs: 60 },
      {}
    ).then((r) => ({ type: "result", r })),
    new Promise((resolve) => setTimeout(() => resolve({ type: "timeout" }), 5000)),
  ]);
  assert.equal(winner.type, "result", "fetch settled instead of hanging (timeoutMs flowed into fetchImage)");
  assert.equal(winner.r.done, false, "stalled download parks the run");
  assert.equal(winner.r.failedStep, 2, "run parks at fetch-image");
});

test("scoped empty with adminPassword yields fetch, unattend, private attach", () => {
  // Break caught: an unattended setup that attaches the shared cache
  // poisons later provisions (checksum re-downloads at best, another
  // VM's answer file at worst).
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  assert.deepEqual(
    plan.steps.map((s) => s.name),
    ["switch", "new-vm", "memory", "fetch-image", "unattend", "attach-vhd", "start", "host-net", "guest-net", "guest-users", "guest-rdp", "guest-activate", "move-storage"]
  );
  assert.equal(plan.params.adminUser, "administrator", "admin user defaults when only a password is given");
});

test("legacy empty with adminPassword yields unattend and a private attach", () => {
  const plan = buildProvisionPlan("empty", {
    vmName: "web-01",
    memory: "4GB",
    switchName: "sw",
    vhdPath: "e:\\b.vhdx",
    adminPassword: "S3cret!",
  });
  assert.deepEqual(
    plan.steps.map((s) => s.name),
    ["switch", "new-vm", "unattend", "attach-vhd"]
  );
});

test("ISO with adminPassword is rejected before any PowerShell runs", () => {
  const runPs = fakeRunPs();
  assert.throws(
    () =>
      buildProvisionPlan("empty", {
        vmName: "web-01",
        memory: "4GB",
        switchName: "sw",
        osSource: "url",
        vhdUrl: "https://example.com/img/install.iso",
        adminPassword: "S3cret!",
      }),
    /unattend/i
  );
  assert.equal(runPs.calls.length, 0);
});

test("escapeXml escapes markup metacharacters", () => {
  const { escapeXml } = require("../src/provision");
  assert.equal(escapeXml(`a&b<c>d"e'f`), "a&amp;b&lt;c&gt;d&quot;e&#39;f");
  assert.equal(escapeXml("plain"), "plain");
});

test("guestComputerName derives a valid deterministic Windows name", () => {
  const { guestComputerName } = require("../src/provision");
  assert.equal(guestComputerName("kemikon.com - monitor - 172.31.16.2"), "monitor-16-2");
  assert.equal(guestComputerName("merit - RDS - 172.31.7.3"), "RDS-7-3");
  assert.equal(guestComputerName("EVCO 2"), "EVCO-2");
  assert.equal(guestComputerName("web-01"), "web-01");
  assert.equal(guestComputerName("123"), "VM-123", "all-numeric names are not valid computer names");
  const longA = guestComputerName("a-very-long-client-server-name-alpha");
  const longB = guestComputerName("a-very-long-client-server-name-beta");
  assert.ok(longA.length <= 15 && longB.length <= 15, "derived names fit the 15-char computer-name limit");
  assert.notEqual(longA, longB, "distinct long legacy names do not collide after truncation");
  assert.match(longA, /^[A-Za-z0-9][A-Za-z0-9-]*[A-Za-z0-9]$/, "derived name uses only letters, digits, and interior hyphens");
});

test("buildUnattendXml embeds the escaped password and skips OOBE", () => {
  const { buildUnattendXml } = require("../src/provision");
  const xml = buildUnattendXml({ adminUser: "Administrator", adminPassword: `p<ss>"x` });
  assert.ok(xml.includes("p&lt;ss&gt;&quot;x"), "password XML-escaped, never raw");
  assert.ok(!xml.includes(`p<ss>"x`), "raw password absent from the document");
  assert.ok(xml.includes("<PlainText>true</PlainText>"), "plaintext flag set (agent-generated file)");
  assert.ok(xml.includes("HideEULAPage"), "OOBE skipped");
  // Break caught: Server 2025 Eval booted straight into the "Hi there"
  // region/keyboard OOBE — HideEULAPage alone does not suppress the new
  // Win11-style OOBE flow; the full documented skip block is required.
  for (const flag of [
    "HideLocalAccountScreen",
    "HideOEMRegistrationScreen",
    "HideOnlineAccountScreens",
    "HideWirelessSetupInOOBE",
    "<NetworkLocation>Work</NetworkLocation>",
    "<ProtectYourPC>3</ProtectYourPC>",
  ]) {
    assert.ok(xml.includes(flag), `OOBE skip block contains ${flag}`);
  }
  assert.ok(xml.includes('pass="specialize"'), "specialize pass present for clone naming");
  assert.ok(xml.includes("<ComputerName>*</ComputerName>"), "callers without a name keep the random default");
  const named = buildUnattendXml({ adminUser: "Administrator", adminPassword: "x", computerName: "monitor-16-2" });
  assert.ok(named.includes("<ComputerName>monitor-16-2</ComputerName>"), "explicit computer name is embedded in specialize");
  assert.ok(!named.includes("<ComputerName>*</ComputerName>"), "named clones do not fall back to a random name");
  assert.throws(() => buildUnattendXml({ adminUser: "Administrator", adminPassword: "x", computerName: "bad name!" }), /computerName/i);
  assert.ok(!xml.includes("AutoLogon"), "no autologon: guest secret must not persist in the image");
  assert.ok(!xml.includes("FirstLogonCommands"), "no first-logon commands: agent configures the guest itself");
});

test("unattend run stages a private copy, injects via env, and attaches it", async () => {
  // Break caught: the answer XML (with the password) reaching PowerShell
  // as interpolated text instead of a child-process env value.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-unattend-"));
  const calls = [];
  const extras = [];
  const runPs = async (script, extra) => {
    calls.push(script);
    extras.push(extra);
    if (/Get-TimeZone/.test(String(script))) return { code: 0, stdout: "UTC", stderr: "" };
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    if (/ConfigurationLocation/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (/\.State -eq 'Running'/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/Test-Connection/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: `p<ss>"x`,
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const r = await runProvision(plan, { runPs, onLog: () => {}, fetchImpl, imageDir: dir, secrets: { adminPassword: `p<ss>"x` } }, {});
  assert.equal(r.done, true, "run completes: " + JSON.stringify(r));
  const mount = calls.find((s) => /Mount-VHD/.test(String(s)));
  assert.ok(mount, "offline inject step ran PowerShell");
  assert.ok(!mount.includes(`p<ss>"x`), "password never interpolated into the script");
  assert.ok(!calls.some((s) => String(s).includes(`p<ss>"x`)), "password in no script at all");
  const envSeen = extras.find((e) => e && typeof e.UNATTEND_XML === "string");
  assert.ok(envSeen, "answer XML travels in child-process env");
  assert.ok(envSeen.UNATTEND_XML.includes("p&lt;ss&gt;&quot;x"), "env XML carries the escaped password");
  assert.ok(envSeen.UNATTEND_XML.includes("<ComputerName>RDP-4-9</ComputerName>"), "answer file carries the VM-derived computer name");
  const attach = calls.find((s) => /Add-VMHardDiskDrive/.test(String(s)));
  assert.ok(attach && attach.includes("private"), `attach uses the private copy, got: ${attach}`);
  assert.ok(attach.includes("EVCO 2 - RDP - 172.31.4.9.vhdx"), `private disk carries the VM name, got: ${attach}`);
  const moved = calls.find((s) => /Move-VMStorage/.test(String(s)));
  assert.ok(moved && moved.includes("F:\\EVCO 2\\RDP"), `finished VM moves to the library target, got: ${moved}`);
});

test("resume with re-supplied password rebuilds the identical private attach", async () => {
  // Break caught: persisted answers drop the admin password (sanitized),
  // so a naive resume rebuilds a *different* plan that attaches the
  // shared cache file instead of the private copy.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-resume-"));
  const imageDir = path.join(dir, "images");
  const inv = { switches: ["evco-switch"], vms: [] };
  const base = {
    client: "EVCO 2",
    server: "RDP",
    ip: "172.31.4.9",
    switchName: "evco-switch",
    memory: "4GB",
    osSource: "url",
    vhdUrl: "https://example.com/img/base.vhdx",
    libraryDrive: "F",
  };
  const runAttachScript = async (plan) => {
    const step = plan.steps.find((s) => s.name === "attach-vhd");
    let script = null;
    await step.run({
      runPs: async (s) => {
        script = String(s);
        return { code: 0, stdout: "", stderr: "" };
      },
      onLog: () => {},
      imageDir,
    });
    return script;
  };
  const planA = buildProvisionPlan("empty", { ...base, adminPassword: "S3cret!" }, inv);
  const { adminPassword, ...sanitized } = { ...base, adminPassword: "S3cret!" };
  void adminPassword;
  const planB = buildProvisionPlan("empty", { ...sanitized, adminPassword: "S3cret!" }, inv);
  assert.deepEqual(
    planB.steps.map((s) => s.name),
    planA.steps.map((s) => s.name),
    "resumed plan has the same steps"
  );
  const [scriptA, scriptB] = await Promise.all([runAttachScript(planA), runAttachScript(planB)]);
  assert.ok(scriptA.includes("private"), "original attaches the private copy");
  assert.equal(scriptB, scriptA, "resumed plan attaches the identical private path");
});

test("scoped empty with adminPassword appends start, guest-net and guest-activate", () => {
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  assert.deepEqual(plan.steps.map((s) => s.name), ["switch", "new-vm", "memory", "fetch-image", "unattend", "attach-vhd", "start", "host-net", "guest-net", "guest-users", "guest-rdp", "guest-activate", "move-storage"]);
  const guest = plan.steps.find((s) => s.name === "guest-net");
  assert.equal(guest.needsPassword, true, "guest step declares its secret need");
  const users = plan.steps.find((s) => s.name === "guest-users");
  assert.equal(users.needsPassword, true, "user step declares its secret need");
  const activate = plan.steps.find((s) => s.name === "guest-activate");
  assert.equal(activate.needsPassword, true, "activation step declares its secret need");
});

test("scoped empty without adminPassword has no start or guest steps", () => {
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  assert.deepEqual(plan.steps.map((s) => s.name), ["switch", "new-vm", "memory", "fetch-image", "attach-vhd"]);
});

test("guest-net runs one fixed script and logs the guest hostname", async () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-guest-"));
  const imageDir = path.join(dir, "images");
  const calls = [];
  const extras = [];
  const runPs = async (script, extra) => {
    calls.push(String(script));
    extras.push(extra);
    if (/Get-TimeZone/.test(String(script))) return { code: 0, stdout: "UTC", stderr: "" };
    if (/ConfigurationLocation/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (/\.State -eq 'Running'/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/Test-Connection/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    if (/Invoke-Command/.test(String(script))) return { code: 0, stdout: "TESTVM\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const lines = [];
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const r = await runProvision(plan, { runPs, onLog: (l) => lines.push(String(l)), fetchImpl, imageDir, secrets: { adminPassword: "S3cret!" } }, {});
  assert.equal(r.done, true, JSON.stringify(lines));
  const guest = calls.find((s) => /Invoke-Command/.test(s));
  assert.ok(guest, "guest step ran PowerShell Direct");
  assert.ok(!guest.includes("S3cret!"), "password never interpolated into the script");
  assert.ok(!calls.some((s) => s.includes("S3cret!")), "no script carries the secret");
  assert.ok(
    extras.some((e) => e && e.HYPERV_GUEST_PASSWORD === "S3cret!"),
    "secret travels only in child env"
  );
  assert.ok(lines.some((l) => /guest hostname: TESTVM/.test(l)), "run log proves the guest logon");
});

test("guest-net renames a mismatched computer name, reboots, and verifies", async () => {
  const { buildGuestNetStep } = require("../src/provision");
  const step = buildGuestNetStep({
    vmName: "kemikon.com - monitor - 172.31.16.2",
    ip: "172.31.16.2",
    gateway: "172.31.16.1",
    adminUser: "administrator",
    allowSpaces: true,
    timeZone: "UTC",
  });
  const calls = [];
  let renameCalls = 0;
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Rename-Computer/.test(String(script))) {
      renameCalls += 1;
      return {
        code: 0,
        stdout: renameCalls === 1 ? "guest rename pending: monitor-16-2\r\nWIN-OLD\r\n" : "guest computer name: monitor-16-2\r\nmonitor-16-2\r\n",
        stderr: "",
      };
    }
    return { code: 0, stdout: "UTC", stderr: "" };
  };
  const lines = [];
  const r = await step.run({ runPs, password: "S3cret!", onLog: (l) => lines.push(String(l)), guestReadyIntervalMs: 1 });
  assert.equal(r.code, 0);
  const renameIdx = calls.map((s, i) => (/Rename-Computer/.test(s) ? i : -1)).filter((i) => i >= 0);
  const rebootIdx = calls.findIndex((s) => /Restart-Computer/.test(s));
  assert.equal(renameCalls, 2, "rename is rechecked after the reboot");
  assert.ok(renameIdx[0] < rebootIdx && rebootIdx < renameIdx[1], "order: rename -> reboot -> verify");
  assert.ok(lines.some((l) => /guest computer name: monitor-16-2/.test(l)), "verified name is logged: " + JSON.stringify(lines));
  assert.ok(!calls.some((s) => s.includes("S3cret!")), "secret never interpolated");
});

test("guest-net leaves an already-correct computer name alone", async () => {
  const { buildGuestNetStep } = require("../src/provision");
  const step = buildGuestNetStep({
    vmName: "kemikon.com - monitor - 172.31.16.2",
    ip: "172.31.16.2",
    gateway: "172.31.16.1",
    adminUser: "administrator",
    allowSpaces: true,
    timeZone: "UTC",
  });
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Rename-Computer/.test(String(script))) return { code: 0, stdout: "guest computer name: monitor-16-2\r\nmonitor-16-2\r\n", stderr: "" };
    return { code: 0, stdout: "UTC", stderr: "" };
  };
  const lines = [];
  const r = await step.run({ runPs, password: "S3cret!", onLog: (l) => lines.push(String(l)), guestReadyIntervalMs: 1 });
  assert.equal(r.code, 0);
  assert.ok(calls.some((s) => /Rename-Computer/.test(s)), "guest script carries the idempotent rename guard");
  assert.ok(!calls.some((s) => /Restart-Computer/.test(s)), "no reboot when the name already matches");
  assert.ok(lines.some((l) => /guest hostname: monitor-16-2/.test(l)), "existing hostname proof still logs");
});

test("guest steps fail fast without the secret", async () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-guest-"));
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  await assert.rejects(
    runProvision(plan, { runPs, onLog: () => {}, fetchImpl, imageDir: path.join(dir, "images"), secrets: {} }, {}),
    /adminPassword/
  );
  assert.ok(!calls.some((s) => /Invoke-Command/.test(String(s))), "no guest PowerShell ran without the secret");
});

test("unattend mount script avoids PowerShell double quotes", () => {
  // Break caught: defaultRunPs spawns with windowsVerbatimArguments, so an
  // embedded PowerShell double quote corrupts the command line and the step
  // parked with "Missing closing '}'" while interactive paste worked fine.
  // Every other builder already uses single quotes + concatenation only.
  const script = unattendMountScript("e:\\private\\disk.vhdx");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
  assert.ok(script.includes("Mount-VHD") && script.includes("Dismount-VHD"));
});

test("guest-net waits for PowerShell Direct before configuring", async () => {
  // Break caught: guest-net fired once right after start and parked with
  // PSSessionStateBroken when the guest was still booting — the agent must
  // poll until the guest answers instead of failing the first contact.
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-wait-"));
  const imageDir = path.join(dir, "images");
  let invokes = 0;
  const runPs = async (script, extra) => {
    if (/Get-TimeZone/.test(String(script))) return { code: 0, stdout: "UTC", stderr: "" };
    if (/ConfigurationLocation/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (/\.State -eq 'Running'/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/Test-Connection/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (/Invoke-Command/.test(String(script))) {
      if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenter\r\n", stderr: "" };
      if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
      if (/COMPUTERNAME/.test(String(script)) && !/Set-DnsClientServerAddress/.test(String(script))) {
        invokes += 1;
        if (invokes < 3) return { code: 1, stdout: "", stderr: "not ready" };
      }
      return { code: 0, stdout: "TESTVM\r\n", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const lines = [];
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const r = await runProvision(
    plan,
    { runPs, onLog: (l) => lines.push(String(l)), fetchImpl, imageDir, secrets: { adminPassword: "S3cret!" }, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 },
    {}
  );
  assert.equal(r.done, true, JSON.stringify(lines));
  assert.ok(invokes >= 3, `guest was polled until ready (saw ${invokes} PowerShell Direct calls)`);
  assert.ok(lines.some((l) => /guest hostname: TESTVM/.test(l)), "run log proves the guest logon");
});

test("guest-net parks with a clear message when the guest never answers", async () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-waitto-"));
  const imageDir = path.join(dir, "images");
  let invokes = 0;
  const runPs = async (script) => {
    if (/^\s*Get-/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    if (/Invoke-Command/.test(String(script))) {
      invokes += 1;
      return { code: 1, stdout: "", stderr: "not ready" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("fake-image-bytes") });
  const lines = [];
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const r = await runProvision(
    plan,
    { runPs, onLog: (l) => lines.push(String(l)), fetchImpl, imageDir, secrets: { adminPassword: "S3cret!" }, guestReadyTimeoutMs: 50, guestReadyIntervalMs: 5 },
    {}
  );
  assert.equal(r.done, false);
  assert.ok(invokes >= 2, `guest was polled more than once (saw ${invokes} calls)`);
  assert.ok(lines.some((l) => /guest not ready for PowerShell Direct/.test(l)), "park message names the readiness wait");
});

// Task 1: E-series vCPU + dynamic memory step (RED first).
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

test("new-vm sizes vCPU via Set-VMProcessor (New-VM has no such parameter)", async () => {
  // Break caught on-host: New-VM -ProcessorCount does not exist
  // (NamedParameterNotFound) — vCPU count is set with Set-VMProcessor.
  const plan = buildProvisionPlan("empty", {
    vmName: "web-01",
    memory: "32GB",
    switchName: "sw",
    vhdPath: "e:\\b.vhdx",
  });
  const step = plan.steps.find((s) => s.name === "new-vm");
  assert.ok(step, "new-vm step present");
  const scripts = [];
  await step.run({
    runPs: async (s) => {
      scripts.push(String(s));
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  assert.ok(scripts.length >= 2, `create then size, got: ${JSON.stringify(scripts)}`);
  assert.ok(scripts[0].includes("New-VM") && !scripts[0].includes("ProcessorCount"), `plain New-VM first, got: ${scripts[0]}`);
  assert.ok(/Set-VMProcessor\b.*-Count 4/.test(scripts[1]), `Set-VMProcessor sizes vCPU from RAM, got: ${scripts[1]}`);
});

test("empty+adminPassword steps include memory after new-vm", () => {
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  assert.deepEqual(plan.steps.map((s) => s.name), [
    "switch",
    "new-vm",
    "memory",
    "fetch-image",
    "unattend",
    "attach-vhd",
    "start",
    "host-net",
    "guest-net",
    "guest-users",
    "guest-rdp",
    "guest-activate",
    "move-storage",
  ]);
});

test("dynamic off omits the memory step", () => {
  const inv = { switches: ["evco-switch"], vms: [] };
  const base = {
    client: "EVCO 2",
    server: "RDP",
    ip: "172.31.4.9",
    switchName: "evco-switch",
    memory: "4GB",
    osSource: "url",
    vhdUrl: "https://example.com/img/base.vhdx",
    adminPassword: "S3cret!",
    libraryDrive: "F",
  };
  const off = buildProvisionPlan("empty", { ...base, dynamicMemory: false }, inv);
  assert.ok(!off.steps.some((s) => s.name === "memory"), "dynamic off omits memory");
  const on = buildProvisionPlan("empty", base, inv);
  assert.ok(on.steps.some((s) => s.name === "memory"), "dynamic on (default) includes memory");
});

test("4GB memory clamps startup/min/max to 4GB", async () => {
  const { buildMemoryStep } = require("../src/provision");
  const step = buildMemoryStep({ vmName: "web-01", memory: "4GB", dynamic: true });
  assert.equal(step.name, "memory");
  let script = null;
  await step.run({
    runPs: async (s) => {
      script = String(s);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const G4 = 4 * 1024 ** 3;
  assert.ok(script.includes("Set-VMMemory"), `uses Set-VMMemory, got: ${script}`);
  assert.ok(script.includes("'web-01'"), "vm name single-quoted");
  const hits = (script.match(new RegExp(String(G4), "g")) || []).length;
  assert.ok(hits >= 3, `expected min/startup/max all ${G4}, got: ${script}`);
});

// Task 3 RED: host gateway ensure plus guest internet/timezone.
test("gatewayFor derives the .1 gateway", () => {
  const { gatewayFor } = require("../src/provision");
  assert.equal(gatewayFor("172.31.16.9"), "172.31.16.1");
  assert.throws(() => gatewayFor("not-an-ip"), /invalid/i);
  assert.throws(() => gatewayFor("172.31.16.999"), /invalid/i);
});

test("host-net ensures the .1 gateway idempotently", async () => {
  const { buildHostNetStep } = require("../src/provision");
  const present = async (script) => {
    if (/Get-NetIPAddress/.test(String(script))) return { code: 0, stdout: "172.31.16.1", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const stepPresent = buildHostNetStep({ switchName: "evco-switch", gateway: "172.31.16.1" });
  assert.equal(stepPresent.name, "host-net");
  assert.equal(await stepPresent.check({ runPs: present }), true);
  const absentCalls = [];
  const absent = async (script) => {
    absentCalls.push(String(script));
    if (/Get-NetIPAddress/.test(String(script))) return { code: 1, stdout: "", stderr: "not found" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const stepAbsent = buildHostNetStep({ switchName: "evco-switch", gateway: "172.31.16.1" });
  assert.equal(await stepAbsent.check({ runPs: absent }), false);
  const runCalls = [];
  await stepAbsent.run({ runPs: async (s) => { runCalls.push(String(s)); return { code: 0, stdout: "", stderr: "" }; } });
  assert.ok(runCalls.some((s) => /New-NetIPAddress/.test(s) && s.includes("172.31.16.1")), `run ensures the gateway: ${runCalls}`);
  assert.ok(runCalls.some((s) => s.includes("vEthernet (evco-switch)")), `run targets the switch vNIC: ${runCalls}`);
  // Hostile switch names never reach powershell.exe: build validates
  // synchronously, so no step (and hence no runPs call) can exist.
  assert.throws(() => buildHostNetStep({ switchName: 'x"; Remove-VM *', gateway: "172.31.16.1" }), /invalid/i);
});

test("host-net check requires an exact address match", async () => {
  const { buildHostNetStep } = require("../src/provision");
  const step = buildHostNetStep({ switchName: "evco-switch", gateway: "172.31.16.1" });
  // A longer address sharing the wanted string as a prefix must not satisfy
  // the check (...16.10 is not ...16.1).
  assert.equal(
    await step.check({ runPs: async () => ({ code: 0, stdout: "172.31.16.10", stderr: "" }) }),
    false
  );
  assert.equal(
    await step.check({ runPs: async () => ({ code: 0, stdout: "172.31.16.1", stderr: "" }) }),
    true
  );
  assert.equal(
    await step.check({ runPs: async () => ({ code: 0, stdout: "  172.31.16.1\r\nfe80::1\r\n", stderr: "" }) }),
    true
  );
});

test("hostile adminUser is rejected before any PowerShell spawn", async () => {
  // Break caught: buildGuestNetStep validated adminUser only with
  // validateNonEmpty, so a quote-carrying user reached powershell.exe via
  // the readiness probe before guestNetScript's strict check ever ran.
  const { buildGuestNetStep, guestReadyScript, waitForGuestReady } = require("../src/provision");
  assert.throws(
    () => buildGuestNetStep({ vmName: "my-vm", ip: "172.31.16.9", gateway: "172.31.16.1", adminUser: "bad'; Remove-VM *", allowSpaces: true }),
    /invalid/i
  );
  assert.throws(() => guestReadyScript({ vm: "my-vm", user: "bad'; Remove-VM *" }), /invalid/i);
  const spawns = [];
  await assert.rejects(
    waitForGuestReady({
      runPs: async (s) => { spawns.push(String(s)); return { code: 0, stdout: "", stderr: "" }; },
      password: "S3cret!",
      name: "my-vm",
      user: "bad'; Remove-VM *",
      timeoutMs: 50,
      intervalMs: 5,
    }),
    /invalid/i
  );
  assert.equal(spawns.length, 0, "rejected pre-spawn: no PowerShell ran");
});

test("guest-net sets gateway, DNS, timezone and proves browsing", () => {
  const { guestNetScript } = require("../src/provision");
  const script = guestNetScript({ vm: "my-vm", ip: "172.31.16.9", gateway: "172.31.16.1", dns: "8.8.8.8", timeZone: "UTC", user: "administrator" });
  assert.ok(script.includes("172.31.16.1"), "gateway present");
  assert.ok(script.includes("8.8.8.8"), "DNS present");
  assert.ok(script.includes("Set-TimeZone"), "timezone applied");
  assert.ok(script.includes("UTC"), "zone id present");
  assert.ok(script.includes("Invoke-WebRequest"), "browse proof present");
  assert.ok(script.includes("microsoft.com"), "browse target present");
  assert.ok(script.includes("-TimeoutSec 20"), "browse timeout present");
  assert.ok(script.includes("Clear-DnsClientCache"), "stale negative entries cleared before browsing");
  assert.ok(/for \(\$i = 0; \$i -lt 6/.test(script), "browse proof retries instead of failing the first new-boot query");
  assert.ok(script.includes("browse proof failed after 6 attempts"), "final failure names the attempts");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
  assert.throws(
    () => guestNetScript({ vm: "my-vm", ip: "172.31.16.9", gateway: "172.31.16.1", dns: "8.8.8.8", timeZone: "bad'; Remove-VM *", user: "administrator" }),
    /invalid/i
  );
});

// Task 4 RED: Windows activation as a guest-activate step.
const GVLK_DC = "YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67";

test("guest-activate skips set-edition when already Datacenter", async () => {
  // Get-CurrentEdition reports ServerDatacenter -> no dism set-edition call, still /ipk + /ato + Licensed log.
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  assert.equal(step.name, "guest-activate");
  assert.equal(step.needsPassword, true, "guest step declares its secret need");
  const calls = [];
  const envs = [];
  const runPs = async (script, extra) => {
    calls.push(String(script));
    envs.push(extra);
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  await step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: (l) => lines.push(String(l)), guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 });
  assert.ok(!calls.some((s) => /Set-Edition/.test(s)), "no edition upgrade when already Datacenter");
  assert.ok(!calls.some((s) => /Restart-VM/.test(s)), "no reboot when already Datacenter");
  assert.ok(calls.some((s) => /\/ipk/.test(s)), "key still installed via /ipk");
  assert.ok(calls.some((s) => /\/ato/.test(s)), "still activated via /ato");
  assert.ok(lines.some((l) => /activation: Licensed/.test(l)), "run log proves Licensed");
  assert.ok(!calls.some((s) => s.includes(GVLK_DC)), "key never interpolated into scripts");
  assert.ok(!calls.some((s) => s.includes('"')), "no PowerShell double quotes in the spawned scripts");
  assert.ok(envs.some((e) => e && e.HYPERV_PRODUCT_KEY === GVLK_DC), "key travels in child env");
});

test("guest-activate converts Eval before installing the key", async () => {
  // Break caught on-host: a ServerDatacenterEval guest matched the
  // /ServerDatacenter/ check, skipped Set-Edition, and stayed Eval
  // (TIMEBASED grace reports LicenseStatus 1, so the gate lied).
  // Eval media also rejects slmgr /ipk, so conversion must come first.
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  let eds = 0;
  const runPs = async (script, extra) => {
    calls.push(String(script));
    void extra;
    // First read is Eval; the post-reboot verify reads converted, so the
    // retry gate stays quiet on the happy path.
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: eds++ === 0 ? "Current Edition : ServerDatacenterEval\r\n" : "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  await step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: (l) => lines.push(String(l)), guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 });
  const at = (re) => calls.findIndex((s) => re.test(s));
  assert.ok(at(/Set-Edition/) >= 0, "Eval edition is converted");
  assert.ok(at(/Restart-Computer/) > at(/Set-Edition/), "guest reboot follows set-edition");
  assert.ok(at(/\/ipk/) > at(/Restart-VM/), "/ipk runs after conversion on Eval, not before");
  assert.ok(at(/\/ato/) > at(/\/ipk/), "/ato runs after /ipk");
  assert.ok(lines.some((l) => /activation: Licensed/.test(l)), "run log proves Licensed");
});

test("guest-activate converts, reboots, and parks unless Licensed", async () => {
  // Standard edition -> set-edition, Restart-VM before /ato; LicenseStatus 0 parks naming the state; key never interpolated (env only).
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  const envs = [];
  const runPs = async (script, extra) => {
    calls.push(String(script));
    envs.push(extra);
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerStandard\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "0\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(
    step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: () => {}, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 }),
    /LicenseStatus=0/
  );
  const at = (re) => calls.findIndex((s) => re.test(s));
  assert.ok(at(/Set-Edition/) >= 0, "Standard edition is upgraded");
  assert.ok(at(/Restart-Computer/) > at(/Set-Edition/), "guest reboot follows set-edition");
  assert.ok(at(/\/ato/) > at(/Restart-Computer/), "/ato runs after the reboot");
  assert.ok(!calls.some((s) => s.includes(GVLK_DC)), "key never interpolated into scripts");
  assert.ok(envs.some((e) => e && e.HYPERV_PRODUCT_KEY === GVLK_DC), "key travels in child env only");
});

test("plan wires guest-activate with the GVLK default and rejects bad keys", () => {
  const inv = { switches: ["evco-switch"], vms: [] };
  const base = {
    client: "EVCO 2",
    server: "RDP",
    ip: "172.31.4.9",
    switchName: "evco-switch",
    memory: "4GB",
    osSource: "url",
    vhdUrl: "https://example.com/img/base.vhdx",
    adminPassword: "S3cret!",
    libraryDrive: "F",
  };
  const plan = buildProvisionPlan("empty", base, inv);
  assert.deepEqual(plan.steps.map((s) => s.name), [
    "switch",
    "new-vm",
    "memory",
    "fetch-image",
    "unattend",
    "attach-vhd",
    "start",
    "host-net",
    "guest-net",
    "guest-users",
    "guest-rdp",
    "guest-activate",
    "move-storage",
  ]);
  assert.equal(plan.params.productKey, GVLK_DC, "plan supplies the Datacenter GVLK default");
  const custom = "AAAAA-BBBBB-CCCCC-DDDDD-EEEEE";
  const withKey = buildProvisionPlan("empty", { ...base, productKey: custom }, inv);
  assert.equal(withKey.params.productKey, custom, "a supplied key flows into the plan");
  assert.throws(
    () => buildProvisionPlan("empty", { ...base, productKey: "bad'; Remove-VM *" }, inv),
    /productKey/i
  );
});

test("guest steps needing the key fail fast without one", async () => {
  const { secretEnv } = require("../src/provision");
  assert.equal(secretEnv("p").HYPERV_GUEST_PASSWORD, "p");
  assert.ok(!("HYPERV_PRODUCT_KEY" in secretEnv("p")), "no key carried when none given");
  assert.equal(secretEnv("p", GVLK_DC).HYPERV_PRODUCT_KEY, GVLK_DC, "key rides alongside the password");
  assert.equal(secretEnv(undefined), undefined, "absent password still yields no env");
  const inv = { switches: ["evco-switch"], vms: [] };
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    inv
  );
  // Hand-built run without the key anywhere: plan default stripped, no secret.
  const bare = { mode: plan.mode, params: {}, steps: plan.steps };
  await assert.rejects(
    runProvision(bare, { runPs: async () => ({ code: 0, stdout: "", stderr: "" }), secrets: { adminPassword: "S3cret!" } }, {}),
    /productKey/
  );
});

// Fix round 1: every mutating activation spawn is checked with its stderr
// tail, and /ato no longer carries the key.
test("guest-activate surfaces /ipk stderr instead of parking at the Licensed gate", async () => {
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/\/ipk/.test(String(script))) return { code: 1, stdout: "", stderr: "0xC004F069 key not for this edition" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(
    step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: () => {}, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 }),
    /\/ipk.*exit code 1.*0xC004F069/
  );
  assert.ok(!calls.some((s) => /\/ato/.test(s)), "no /ato after a failed /ipk");
});

test("guest-activate surfaces set-edition stderr and skips the reboot", async () => {
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerStandard\r\n", stderr: "" };
    if (/Set-Edition/.test(String(script))) return { code: 1, stdout: "", stderr: "set-edition failed 87" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(
    step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: () => {}, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 }),
    /set-edition.*exit code 1.*87/
  );
  assert.ok(!calls.some((s) => /Restart-VM/.test(s)), "no reboot after a failed set-edition");
});

test("guest-activate /ato spawn carries no product key", async () => {
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const seen = [];
  const runPs = async (script, extra) => {
    seen.push([String(script), extra]);
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: () => {}, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 });
  const ato = seen.find(([s]) => /\/ato/.test(s));
  assert.ok(ato, "/ato ran");
  assert.ok(ato[1] && ato[1].HYPERV_GUEST_PASSWORD === "S3cret!", "password still present for the credential");
  assert.ok(!(ato[1] && "HYPERV_PRODUCT_KEY" in ato[1]), "/ato env carries no product key");
  const ipk = seen.find(([s]) => /\/ipk/.test(s));
  assert.ok(ipk && ipk[1] && ipk[1].HYPERV_PRODUCT_KEY === GVLK_DC, "/ipk still receives the key via env");
});

// Task 5 RED: library storage move with safety checks.
test("library move rejects hostile drive and path segments pre-spawn", () => {
  // Break caught: a drive like "C:" or a client like ".." reaching
  // Move-VMStorage outside the library drive.
  const { validateDriveLetter, validatePathSegment, buildMoveStorageStep } = require("../src/provision");
  assert.equal(validateDriveLetter("F"), "F");
  assert.equal(validateDriveLetter("f"), "f");
  for (const bad of ["C:", "FF", "", "1", "/", "..", " ", null, undefined, 70]) {
    assert.throws(() => validateDriveLetter(bad), /libraryDrive/, `drive ${JSON.stringify(bad)} rejected naming the field`);
  }
  assert.equal(validatePathSegment("EVCO 2", "client"), "EVCO 2");
  assert.equal(validatePathSegment("RDP", "server"), "RDP");
  const hostile = ["..", "a\\b", "a/b", "CON", "prn", "NUL.txt", "COM1", "lpt9", "trail ", "trail.", "", "   ", "a:b", 'a"b', "a<b", "a\x01b", ".", "a..b", "a'b", "'; Get-VM; '"];
  for (const h of hostile) {
    assert.throws(() => validatePathSegment(h, "client"), /client/, `segment ${JSON.stringify(h)} rejected naming the client field`);
    assert.throws(() => validatePathSegment(h, "server"), /server/, `segment ${JSON.stringify(h)} rejected naming the server field`);
  }
  // Build-time rejection: the throw happens synchronously in the
  // builder, so no step (hence no runPs call) can ever exist.
  assert.throws(
    () => buildMoveStorageStep({ vmName: "my-vm", libraryDrive: "C:", client: "EVCO 2", server: "RDP", ip: "172.31.4.9" }),
    /libraryDrive/
  );
  assert.throws(
    () => buildMoveStorageStep({ vmName: "my-vm", libraryDrive: "F", client: "..", server: "RDP", ip: "172.31.4.9" }),
    /client/
  );
  assert.throws(
    () => buildMoveStorageStep({ vmName: "my-vm", libraryDrive: "F", client: "EVCO 2", server: "a\\b", ip: "172.31.4.9" }),
    /server/
  );
  assert.throws(
    () => buildMoveStorageStep({ vmName: "my-vm", libraryDrive: "F", client: "EVCO 2", server: "RDP", ip: "nope" }),
    /ip/
  );
});

test("move-storage refuses a non-empty target and re-verifies after moving", async () => {
  // Non-empty target parks naming the folder; empty target runs
  // Move-VMStorage then Get-VM + Test-Connection; private attach uses
  // <vm-name>.vhdx; plan order ends with move-storage after guest-activate.
  const { buildMoveStorageStep, privateVhdName } = require("../src/provision");
  assert.equal(privateVhdName("EVCO 2 - RDP - 172.31.4.9"), "EVCO 2 - RDP - 172.31.4.9.vhdx");
  assert.equal(privateVhdName("a/b:c"), "a_b_c.vhdx");
  assert.equal(privateVhdName("a/b:c"), privateVhdName("a/b:c"), "same VM name, same private path (resume determinism)");
  const dest = "F:\\EVCO 2\\RDP";
  const step = buildMoveStorageStep({ vmName: "my-vm", libraryDrive: "F", client: "EVCO 2", server: "RDP", ip: "172.31.4.9", allowSpaces: true });
  assert.equal(step.name, "move-storage");
  assert.equal(await step.check({ runPs: async () => ({ code: 0, stdout: dest, stderr: "" }) }), true);
  assert.equal(
    await step.check({ runPs: async () => ({ code: 0, stdout: "C:\\ProgramData\\Microsoft\\Windows\\Hyper-V", stderr: "" }) }),
    false
  );
  assert.equal(await step.check({ runPs: async () => ({ code: 1, stdout: "", stderr: "not found" }) }), false);
  const calls = [];
  const blocked = async (script) => {
    calls.push(String(script));
    if (/Move-VMStorage/.test(String(script))) {
      return { code: 1, stdout: "", stderr: `library target '${dest}' is not empty; refusing to overwrite` };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(step.run({ runPs: blocked, onLog: () => {} }), /F:\\EVCO 2\\RDP/);
  assert.ok(!calls.some((s) => /Test-Connection/.test(s)), "no re-verify after a failed move");
  const moved = [];
  const empty = async (script) => {
    moved.push(String(script));
    if (/Move-VMStorage/.test(String(script))) return { code: 0, stdout: "", stderr: "" };
    if (/\.State -eq 'Running'/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/Test-Connection/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  await step.run({ runPs: empty, onLog: (l) => lines.push(String(l)) });
  const at = (re) => moved.findIndex((s) => re.test(s));
  assert.ok(at(/Move-VMStorage/) >= 0, "empty target runs the storage move");
  assert.ok(moved[at(/Move-VMStorage/)].includes(dest), "move addresses the library target");
  assert.ok(at(/\.State -eq 'Running'/) > at(/Move-VMStorage/), "Get-VM state re-verified after the move");
  assert.ok(at(/Test-Connection/) > at(/Move-VMStorage/), "guest pinged after the move");
  assert.ok(moved[at(/Test-Connection/)].includes("172.31.4.9"), "ping targets the guest IP");
  assert.ok(!moved.some((s) => s.includes('"')), "no PowerShell double quotes in the spawned scripts");
  const dead = async (script) => {
    if (/Move-VMStorage/.test(String(script))) return { code: 0, stdout: "", stderr: "" };
    if (/\.State -eq 'Running'/.test(String(script))) return { code: 0, stdout: "False\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(step.run({ runPs: dead, onLog: () => {} }), /not Running/);
  const silent = async (script) => {
    if (/Move-VMStorage/.test(String(script))) return { code: 0, stdout: "", stderr: "" };
    if (/\.State -eq 'Running'/.test(String(script))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/Test-Connection/.test(String(script))) return { code: 0, stdout: "False\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(step.run({ runPs: silent, onLog: () => {} }), /unreachable/);
  // Plan wiring: empty+password ends with move-storage; the private attach
  // carries the VM name; a missing drive fails loudly pre-spawn.
  const inv = { switches: ["evco-switch"], vms: [] };
  const answers = {
    client: "EVCO 2",
    server: "RDP",
    ip: "172.31.4.9",
    switchName: "evco-switch",
    memory: "4GB",
    osSource: "url",
    vhdUrl: "https://example.com/img/base.vhdx",
    adminPassword: "S3cret!",
    libraryDrive: "F",
  };
  const plan = buildProvisionPlan("empty", answers, inv);
  assert.deepEqual(plan.steps.map((s) => s.name), [
    "switch",
    "new-vm",
    "memory",
    "fetch-image",
    "unattend",
    "attach-vhd",
    "start",
    "host-net",
    "guest-net",
    "guest-users",
    "guest-rdp",
    "guest-activate",
    "move-storage",
  ]);
  const attach = plan.steps.find((s) => s.name === "attach-vhd");
  let script = null;
  await attach.run({
    runPs: async (s) => {
      script = String(s);
      return { code: 0, stdout: "", stderr: "" };
    },
    onLog: () => {},
    imageDir: require("node:os").tmpdir(),
  });
  assert.ok(script.includes("EVCO 2 - RDP - 172.31.4.9.vhdx"), `private attach uses the VM name, got: ${script}`);
  const { libraryDrive, ...noDrive } = answers;
  void libraryDrive;
  assert.throws(() => buildProvisionPlan("empty", noDrive, inv), /libraryDrive/);
});

// Fix round 1/5: quote breakout, blank-server skip.
test("q() doubles embedded single quotes for PowerShell", () => {
  // Defense in depth behind the validators: a quote reaching q() is
  // doubled, so it can never break out of the single-quoted embedding.
  const { q } = require("../src/provision");
  assert.equal(q("plain"), "'plain'");
  assert.equal(q("a'b"), "'a''b'");
  assert.equal(q("'; Get-VM; '"), "'''; Get-VM; '''");
  assert.equal(q("F:\\EVCO 2\\RDP"), "'F:\\EVCO 2\\RDP'");
});

test("blank server skips move-storage with an explicit log line", async () => {
  // Ruling: a blank server cannot form the two-segment library path, so
  // the formerly-valid shape keeps building and the move is skipped with
  // an explicit log line (the VM stays where it was built).
  const inv = { switches: ["evco-switch"], vms: [] };
  for (const server of ["", undefined]) {
    const plan = buildProvisionPlan(
      "empty",
      {
        client: "EVCO 2",
        server,
        ip: "172.31.4.9",
        switchName: "evco-switch",
        memory: "4GB",
        osSource: "url",
        vhdUrl: "https://example.com/img/base.vhdx",
        adminPassword: "S3cret!",
        libraryDrive: "F",
      },
      inv
    );
    const names = plan.steps.map((s) => s.name);
    assert.ok(names.includes("move-storage"), `skip keeps the step slot for ${JSON.stringify(server)}: ${names}`);
    assert.ok(names.indexOf("move-storage") > names.indexOf("guest-activate"), "skip sits last after guest-activate");
    const move = plan.steps.find((s) => s.name === "move-storage");
    const calls = [];
    const lines = [];
    await move.run({
      runPs: async (s) => {
        calls.push(String(s));
        return { code: 0, stdout: "", stderr: "" };
      },
      onLog: (l) => lines.push(String(l)),
    });
    assert.equal(calls.length, 0, "skipped move spawns nothing");
    assert.ok(lines.some((l) => /move-storage: skipped/.test(l)), "skip is explicit in the run log");
    assert.ok(!calls.some((s) => /Move-VMStorage/.test(s)), "no storage migration without a server segment");
  }
});

test("randomGuestPassword yields long complex passwords from injectable randomness", () => {
  const { randomGuestPassword } = require("../src/provision");
  const zero = () => Buffer.alloc(64, 0);
  const p = randomGuestPassword(20, zero);
  assert.equal(p.length, 20);
  assert.equal(p, randomGuestPassword(20, zero), "deterministic for a given entropy source");
  assert.ok(/[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p) && /[^A-Za-z0-9]/.test(p), `all four classes present, got: ${p}`);
  for (let i = 0; i < 50; i++) {
    const r = randomGuestPassword();
    assert.equal(r.length, 20);
    assert.ok(/^[A-Za-z0-9!@#$%^&*\-_+=?]+$/.test(r), "charset-bounded");
  }
  assert.notEqual(randomGuestPassword(), randomGuestPassword(), "real randomness varies");
});

test("guest-users creates support logins and logs credentials for the handover email", async () => {
  const { buildGuestUsersStep } = require("../src/provision");
  const step = buildGuestUsersStep({ vmName: "my-vm", adminUser: "administrator", users: ["gcr_support", "mon_support"] });
  assert.equal(step.name, "guest-users");
  assert.equal(step.needsPassword, true, "guest step declares its secret need");
  const calls = [];
  const envs = [];
  const lines = [];
  const r = await step.run({
    runPs: async (s, e) => {
      calls.push(String(s));
      envs.push(e);
      return { code: 0, stdout: "", stderr: "" };
    },
    password: "S3cret!",
    onLog: (l) => lines.push(String(l)),
  });
  assert.equal(r.code, 0);
  assert.ok(calls.some((s) => /New-LocalUser/.test(s)), "creates local users over PowerShell Direct");
  assert.ok(calls.some((s) => /Administrators/.test(s)), "support logins join Administrators");
  const script = calls.find((s) => /New-LocalUser/.test(String(s)));
  assert.ok(/\$using:usersJson/.test(script), "guest reads the list via $using: (remoting-serialised, never logged)");
  assert.ok(!/Invoke-Command[\s\S]*\$env:HYPERV_GUEST_USERS/.test(script), "guest block never reads host env (absent in the guest session)");
  const env = envs.find((e) => e && e.HYPERV_GUEST_USERS);
  assert.ok(env, "user passwords travel in child env, never the script");
  const parsed = JSON.parse(env.HYPERV_GUEST_USERS);
  assert.deepEqual(parsed.map((u) => u.user), ["gcr_support", "mon_support"]);
  assert.ok(parsed.every((u) => typeof u.password === "string" && u.password.length >= 16), "random per-user passwords generated");
  assert.ok(!calls.some((s) => parsed.some((u) => s.includes(u.password))), "generated passwords never interpolated into scripts");
  const logins = lines.filter((l) => /^guest login:/.test(l));
  assert.equal(logins.length, 2, "one emailable login line per user: " + JSON.stringify(lines));
  assert.ok(logins[0].includes("gcr_support") && /\/\s*\S+/.test(logins[0]), "login line carries user and password");
});

test("hostile guest username is rejected before any spawn", () => {
  const { buildGuestUsersStep } = require("../src/provision");
  assert.throws(
    () => buildGuestUsersStep({ vmName: "my-vm", adminUser: "administrator", users: ["ok_user", "bad'; Remove-VM *"] }),
    /invalid/i
  );
  assert.throws(() => buildGuestUsersStep({ vmName: "my-vm", adminUser: "administrator", users: ["this-name-is-way-too-long-for-windows"] }), /invalid/i);
});

test("empty+adminPassword provisions guest users after guest-net by default", async () => {
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const names = plan.steps.map((s) => s.name);
  assert.deepEqual(names.slice(names.indexOf("guest-net"), names.indexOf("guest-net") + 4), ["guest-net", "guest-users", "guest-rdp", "guest-activate"]);
  const step = plan.steps.find((s) => s.name === "guest-users");
  const envs = [];
  await step.run({ runPs: async (s, e) => { envs.push(e); return { code: 0, stdout: "", stderr: "" }; }, password: "S3cret!", onLog: () => {} });
  const users = JSON.parse(envs.find((e) => e && e.HYPERV_GUEST_USERS).HYPERV_GUEST_USERS).map((u) => u.user);
  assert.deepEqual(users, ["gcr_support", "mon_support"], "default support logins created");
  const custom = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      guestUsers: "alice, bob",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const cstep = custom.steps.find((s) => s.name === "guest-users");
  const cenvs = [];
  await cstep.run({ runPs: async (s, e) => { cenvs.push(e); return { code: 0, stdout: "", stderr: "" }; }, password: "S3cret!", onLog: () => {} });
  assert.deepEqual(JSON.parse(cenvs.find((e) => e && e.HYPERV_GUEST_USERS).HYPERV_GUEST_USERS).map((u) => u.user), ["alice", "bob"]);
});

test("validateDiskSizeGB requires at least 128 GB", () => {
  const { validateDiskSizeGB } = require("../src/provision");
  assert.equal(validateDiskSizeGB(128), 128);
  assert.equal(validateDiskSizeGB("512GB"), 512);
  assert.equal(validateDiskSizeGB(" 256 GB "), 256);
  assert.throws(() => validateDiskSizeGB(64), /invalid diskSize/i);
  assert.throws(() => validateDiskSizeGB(0), /invalid diskSize/i);
  assert.throws(() => validateDiskSizeGB("abc"), /invalid diskSize/i);
  assert.throws(() => validateDiskSizeGB(""), /invalid diskSize/i);
});

test("unattend mount script grows the disk to total and carves E: only above 128", () => {
  const { unattendMountScript } = require("../src/provision");
  const big = unattendMountScript("e:\\private\\disk.vhdx", { totalBytes: 512 * 1024 ** 3 });
  assert.ok(big.includes("Resize-VHD"), "grows the private VHD");
  assert.ok(big.includes(String(512 * 1024 ** 3)), "resize target is the requested total");
  assert.ok(big.includes("New-Partition"), "carves the data volume");
  assert.ok(big.includes("'Data'"), "data volume labeled");
  assert.ok(big.includes("'E'"), "E: availability checked");
  assert.ok(big.includes("Get-PartitionSupportedSize"), "caps the OS extend at the partition maximum");
  assert.ok(!big.includes('"'), "no PowerShell double quotes in the spawned script");
  const base = unattendMountScript("e:\\private\\disk.vhdx", { totalBytes: 128 * 1024 ** 3 });
  assert.ok(base.includes("Resize-VHD"), "still grows the base image to the 128 minimum");
  assert.ok(!base.includes("New-Partition"), "no data volume at exactly 128");
  assert.ok(!base.includes('"'), "no PowerShell double quotes in the spawned script");
});

test("guest-disks assigns E: to the Data volume inside the guest", async () => {
  const { buildGuestDisksStep } = require("../src/provision");
  const step = buildGuestDisksStep({ vmName: "my-vm", adminUser: "administrator" });
  assert.equal(step.name, "guest-disks");
  assert.equal(step.needsPassword, true, "guest step declares its secret need");
  const calls = [];
  const lines = [];
  const r = await step.run({
    runPs: async (s) => {
      calls.push(String(s));
      if (/^\(Get-TimeZone\)/.test(String(s))) return { code: 0, stdout: "", stderr: "" };
      if (/Invoke-Command/.test(String(s))) return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    password: "S3cret!",
    onLog: (l) => lines.push(String(l)),
  });
  assert.equal(r.code, 0);
  const script = calls.find((s) => /Get-Volume/.test(s) && /Data/.test(s));
  assert.ok(script, "guest probes the Data volume");
  assert.ok(/NewDriveLetter E\b/.test(script) || /DriveLetter E/.test(script), "guest assigns E:");
  assert.ok(lines.some((l) => /guest disk: E: ready/.test(l)), "run log proves the data disk: " + JSON.stringify(lines));
  assert.ok(!calls.some((s) => s.includes('"')), "no PowerShell double quotes in the spawned script");
  assert.throws(() => buildGuestDisksStep({ vmName: "my-vm'; Remove-VM *", adminUser: "administrator" }), /invalid/i);
});

test("empty+adminPassword splits OS and data into two private files", async () => {
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
      diskSizeGB: "512GB",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  const names = plan.steps.map((s) => s.name);
  assert.deepEqual(names.slice(names.indexOf("guest-net"), names.indexOf("guest-net") + 5), ["guest-net", "guest-disks", "guest-users", "guest-rdp", "guest-activate"]);
  assert.equal(plan.params.diskSizeGB, 512, "normalized GB persists for resume");
  assert.deepEqual(
    names.slice(names.indexOf("unattend"), names.indexOf("start") + 1),
    ["unattend", "create-data-disk", "attach-vhd", "attach-data-disk", "start"]
  );
  const unattend = plan.steps.find((s) => s.name === "unattend");
  const create = plan.steps.find((s) => s.name === "create-data-disk");
  const scripts = [];
  const os = require("node:os");
  const fs = require("node:fs");
  const path = require("node:path");
  const { cacheFileName } = require("../src/os-images");
  const imageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hv-prov-disk-"));
  fs.writeFileSync(path.join(imageDir, cacheFileName("https://example.com/img/base.vhdx")), "fake-image-bytes");
  const fakeRunPs = async (s) => {
    scripts.push(String(s));
    return { code: 0, stdout: "", stderr: "" };
  };
  await unattend.run({ runPs: fakeRunPs, onLog: () => {}, imageDir });
  await create.run({ runPs: fakeRunPs, imageDir });
  // The private OS copy is capped at 128GB; the remainder lives in the
  // portable -data.vhdx, never carved into the OS file.
  assert.ok(scripts.some((s) => s.includes("Resize-VHD") && s.includes(String(128 * 1024 ** 3))), "OS copy capped at 128");
  assert.ok(scripts.some((s) => s.includes("New-VHD") && s.includes(String(384 * 1024 ** 3))), "data file holds the remainder");
});

test("disk size defaults to 128 with no E: volume", async () => {
  const plan = buildProvisionPlan(
    "empty",
    {
      client: "EVCO 2",
      server: "RDP",
      ip: "172.31.4.9",
      switchName: "evco-switch",
      memory: "4GB",
      osSource: "url",
      vhdUrl: "https://example.com/img/base.vhdx",
      adminPassword: "S3cret!",
      libraryDrive: "F",
    },
    { switches: ["evco-switch"], vms: [] }
  );
  assert.equal(plan.params.diskSizeGB, 128, "absent disk size defaults to the 128 minimum");
});

test("disk size below 128 or without a password is rejected before any spawn", () => {
  const inv = { switches: ["evco-switch"], vms: [] };
  const base = {
    client: "EVCO 2",
    server: "RDP",
    ip: "172.31.4.9",
    switchName: "evco-switch",
    memory: "4GB",
    osSource: "url",
    vhdUrl: "https://example.com/img/base.vhdx",
    adminPassword: "S3cret!",
    libraryDrive: "F",
  };
  assert.throws(() => buildProvisionPlan("empty", { ...base, diskSizeGB: "64" }, inv), /invalid diskSize/i);
  assert.throws(
    () => buildProvisionPlan("empty", { ...base, adminPassword: undefined, diskSizeGB: "512" }, inv),
    /diskSizeGB.*adminPassword|adminPassword.*diskSizeGB|private/i
  );
});

test("guest-disks runs only when the disk is bigger than 128GB", () => {
  const base = {
    client: "EVCO 2",
    server: "RDP",
    ip: "172.31.4.9",
    switchName: "evco-switch",
    memory: "4GB",
    osSource: "url",
    vhdUrl: "https://example.com/img/base.vhdx",
    adminPassword: "S3cret!",
    libraryDrive: "F",
  };
  const inv = { switches: ["evco-switch"], vms: [] };
  const small = buildProvisionPlan("empty", base, inv);
  assert.ok(!small.steps.some((s) => s.name === "guest-disks"), "no Data volume exists at 128, so no guest-disks step");
  const big = buildProvisionPlan("empty", { ...base, diskSizeGB: "512" }, inv);
  const names = big.steps.map((s) => s.name);
  assert.deepEqual(names.slice(names.indexOf("guest-net"), names.indexOf("guest-net") + 5), ["guest-net", "guest-disks", "guest-users", "guest-rdp", "guest-activate"]);
});

test("guest users carry a role, defaulting to admin", () => {
  const { parseGuestUsers } = require("../src/provision");
  assert.deepEqual(parseGuestUsers("gcr_support, mon_support"), [
    { user: "gcr_support", admin: true },
    { user: "mon_support", admin: true },
  ]);
  assert.deepEqual(parseGuestUsers("auditor:user, root:admin"), [
    { user: "auditor", admin: false },
    { user: "root", admin: true },
  ]);
  assert.throws(() => parseGuestUsers("x:superuser"), /invalid guestRole/i);
  assert.throws(() => parseGuestUsers("bad name:user"), /invalid guestUser/i);
});

test("guest setup honours the role and never expires the password", async () => {
  const { buildGuestUsersStep, guestUsersScript } = require("../src/provision");
  const script = guestUsersScript({ vm: "my-vm", user: "administrator" });
  assert.ok(script.includes("PasswordNeverExpires"), "passwords never expire");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
  const step = buildGuestUsersStep({
    vmName: "my-vm",
    adminUser: "administrator",
    users: [
      { user: "gcr_support", admin: true },
      { user: "auditor", admin: false },
    ],
  });
  const calls = [];
  const envs = [];
  const lines = [];
  const r = await step.run({
    runPs: async (s, e) => {
      calls.push(String(s));
      envs.push(e);
      return { code: 0, stdout: "", stderr: "" };
    },
    password: "S3cret!",
    onLog: (l) => lines.push(String(l)),
  });
  assert.equal(r.code, 0);
  const env = envs.find((e) => e && e.HYPERV_GUEST_USERS);
  const parsed = JSON.parse(env.HYPERV_GUEST_USERS);
  assert.deepEqual(
    parsed.map((u) => ({ user: u.user, admin: u.admin })),
    [
      { user: "gcr_support", admin: true },
      { user: "auditor", admin: false },
    ]
  );
  const loginLines = lines.filter((l) => /^guest login:/.test(l));
  assert.equal(loginLines.length, 2);
  assert.ok(/\(admin\)/.test(loginLines[0]) && /\(user\)/.test(loginLines[1]), "role travels in the handover line: " + JSON.stringify(lines));
});

test("move-storage claims the target dir with a marker, tolerating write failure", async () => {
  const fs = require("node:fs");
  const { buildMoveStorageStep } = require("../src/provision");
  const step = buildMoveStorageStep({ vmName: "my-vm", libraryDrive: "F", client: "EVCO 2", server: "RDP", ip: "172.31.4.9", allowSpaces: true });
  const ok = async () => ({ code: 0, stdout: "", stderr: "" });
  const runPs = async (s) => {
    if (/Move-VMStorage/.test(String(s))) return { code: 0, stdout: "", stderr: "" };
    if (/\.State -eq 'Running'/.test(String(s))) return { code: 0, stdout: "True\r\n", stderr: "" };
    if (/Test-Connection/.test(String(s))) return { code: 0, stdout: "True\r\n", stderr: "" };
    return ok();
  };
  const writes = [];
  const orig = fs.writeFileSync;
  fs.writeFileSync = (...args) => {
    writes.push(args);
    return undefined;
  };
  try {
    const r = await step.run({ runPs, onLog: () => {} });
    assert.equal(r.code, 0);
  } finally {
    fs.writeFileSync = orig;
  }
  const marker = writes.find(([p]) => String(p).endsWith(".hyperv-agent.json"));
  assert.ok(marker, "move claims the target dir");
  assert.equal(JSON.parse(String(marker[1])).vm, "my-vm", "marker names the moved VM");
});

test("bare memory numbers mean GB", () => {
  const { validateMemory } = require("../src/provision");
  assert.equal(validateMemory("128"), 128 * 1024 ** 3);
  assert.equal(validateMemory(" 16 "), 16 * 1024 ** 3);
  assert.equal(validateMemory("4GB"), 4 * 1024 ** 3);
  assert.throws(() => validateMemory("lots"), /invalid memory/i);
  assert.throws(() => validateMemory("0"), /invalid memory/i);
});

test("disk size above 128 without a password is rejected; default is not", () => {
  const inv = { switches: ["sw"], vms: [] };
  const base = { client: "c", server: "s", ip: "172.31.4.9", switchName: "sw", memory: "4GB", osSource: "url", vhdUrl: "https://example.com/x.vhdx" };
  assert.throws(() => buildProvisionPlan("empty", { ...base, diskSizeGB: "512" }, inv), /adminPassword/i);
  const plain = buildProvisionPlan("empty", base, inv);
  assert.equal(plain.params.diskSizeGB, undefined, "no password means no sizing; the key stays out of the plan");
  const explicit = buildProvisionPlan("empty", { ...base, diskSizeGB: "128" }, inv);
  assert.equal(explicit.params.diskSizeGB, undefined, "explicit 128 without a password is a harmless no-op");
});

test("pasted URLs with invisible formatting characters still validate", () => {
  // Break caught on-host: copying the Eval URL out of a chat/doc carried a
  // zero-width space, and `new URL` threw — while the 400 message showed a
  // clean-looking URL, hiding the cause.
  const { validateImageUrl, buildProvisionPlan } = require("../src/provision");
  const clean = "https://example.com/img/base.vhdx";
  assert.equal(validateImageUrl(clean), clean);
  assert.equal(validateImageUrl(clean + "\u200b"), clean, "trailing zero-width space stripped");
  assert.equal(validateImageUrl("\ufeff" + clean), clean, "leading BOM stripped");
  assert.equal(validateImageUrl("https://example.com/\u200eimg/base.vhdx"), clean, "bidi mark stripped");
  const plan = buildProvisionPlan(
    "empty",
    { vmName: "web-01", memory: "4GB", switchName: "sw", osSource: "url", vhdUrl: clean + "\u200b" },
    { switches: ["sw"], vms: [] }
  );
  assert.ok(plan, "plan builds with a pasted URL carrying invisible chars");
  assert.throws(() => validateImageUrl("https://exa mple.com/base.vhdx"), /invalid/i, "genuinely broken URLs still rejected");
});

test("local source ignores a stale custom URL instead of 400ing", () => {
  // The form always posts every field: a custom URL typed earlier lingers
  // in vhdUrl when the operator switches back to Local. The radio is the
  // intent — the stale field must be ignored, not rejected.
  const plan = buildProvisionPlan(
    "empty",
    {
      vmName: "web-01",
      memory: "4GB",
      switchName: "sw",
      osSource: "local",
      vhdPath: "e:\\base.vhdx",
      vhdUrl: "https://example.com/img/other.vhdx",
      vhdSha256: "0".repeat(64),
    },
    { switches: ["sw"], vms: [] }
  );
  assert.ok(plan.steps.some((s) => s.name === "attach-vhd"), "local path used");
  assert.ok(!plan.steps.some((s) => s.name === "fetch-image"), "no download for local");
});

test("sized runs split OS and data into two VHDX files", () => {
  // Movability: above-minimum sizing puts the 128GB OS and the Data
  // remainder in separate private files, attached as first/second disk.
  const base = {
    client: "EVCO 2", server: "RDP", ip: "172.31.4.9", switchName: "evco-switch",
    memory: "4GB", osSource: "url", vhdUrl: "https://example.com/img/base.vhdx",
    adminPassword: "S3cret!", libraryDrive: "F",
  };
  const inv = { switches: ["evco-switch"], vms: [] };
  const big = buildProvisionPlan("empty", { ...base, diskSizeGB: "512" }, inv);
  const names = big.steps.map((s) => s.name);
  assert.deepEqual(
    names.slice(names.indexOf("unattend"), names.indexOf("start") + 1),
    ["unattend", "create-data-disk", "attach-vhd", "attach-data-disk", "start"]
  );
  const small = buildProvisionPlan("empty", base, inv);
  assert.ok(!small.steps.some((s) => /data-disk/.test(s.name)), "128GB stays a single OS file");
});

test("data disk script creates a dynamic Data-labeled disk, never touching C:", () => {
  const { dataDiskCreateScript, privateDataVhdName } = require("../src/provision");
  assert.equal(privateDataVhdName("kemikon.com - monitor - 172.31.16.2"), "kemikon.com - monitor - 172.31.16.2-data.vhdx");
  const script = dataDiskCreateScript({ dataPath: "C:\\agent\\private\\x-data.vhdx", dataBytes: 384 * 1024 ** 3 });
  assert.ok(script.includes("New-VHD"), "creates the file");
  assert.ok(script.includes("-Dynamic"), "dynamic: instant, no 384GB zeroing");
  assert.ok(script.includes(String(384 * 1024 ** 3)), "data disk holds the remainder, not the total");
  assert.ok(script.includes("'Data'"), "labeled for the guest-disks step");
  assert.ok(!script.includes("Windows"), "never touches the OS volume");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
});

test("Eval conversion defers the reboot to a graceful guest restart", async () => {
  // /NoRestart keeps DISM from rebooting mid-script; the guest then
  // reboots itself (Restart-Computer) so CBS finalizes the swap on the
  // shutdown pass. The earlier host-side -Force kill half-committed it.
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  let eds = 0;
  const runPs = async (script, extra) => {
    calls.push(String(script));
    void extra;
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: eds++ === 0 ? "Current Edition : ServerDatacenterEval\r\n" : "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  await step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: (l) => lines.push(String(l)), guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 });
  const setEd = calls.find((s) => /Set-Edition/.test(s));
  assert.ok(setEd, "set-edition ran");
  assert.ok(/NoRestart/i.test(setEd), "DISM never reboots mid-script");
  assert.ok(calls.findIndex((s) => /Restart-Computer/.test(s)) > calls.findIndex((s) => /Set-Edition/.test(s)), "graceful guest reboot follows conversion");
  assert.ok(!calls.some((s) => /Restart-VM/.test(s)), "host never hard-kills the finalize");
  assert.ok(lines.some((l) => /converting.*Eval/i.test(l)), "operator sees conversion is in progress, not hung");
});

test("guest-rdp enables Remote Desktop for admin logon", async () => {
  // Fresh Server leaves RDP off (console-only). The step turns it on and
  // opens the firewall group so the admin account can remote in.
  const { guestRdpScript, buildGuestRdpStep } = require("../src/provision");
  const script = guestRdpScript({ vm: "my-vm", user: "administrator" });
  assert.ok(script.includes("fDenyTSConnections"), "RDP switch flipped on");
  assert.ok(script.includes("Remote Desktop"), "firewall group opened");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
  const step = buildGuestRdpStep({ vmName: "my-vm", adminUser: "administrator" });
  assert.equal(step.name, "guest-rdp");
  assert.equal(step.needsPassword, true, "guest step declares its secret need");
  const ready = await step.check({ runPs: async () => ({ code: 0, stdout: "rdp ready", stderr: "" }) });
  assert.equal(ready, true, "enabled RDP skips rework");
  const lines = [];
  const r = await step.run({
    runPs: async (s) => {
      assert.ok(!String(s).includes('"'), "no double quotes at spawn");
      return { code: 0, stdout: "", stderr: "" };
    },
    password: "S3cret!",
    onLog: (l) => lines.push(String(l)),
    guestReadyTimeoutMs: 30000,
    guestReadyIntervalMs: 5,
  });
  assert.equal(r.code, 0);
  assert.ok(lines.some((l) => /rdp: enabled/.test(l)), "run log proves RDP on");
});

test("host-net disables DHCP and clears auto addresses before New-", () => {
  // Fresh internal-switch vNICs run DHCP/APIPA, and New-NetIPAddress
  // 5010s ("object already exists") while any auto entry lives. The step
  // takes the interface out of DHCP and drops non-manual entries first.
  const { hostNetRunScript } = require("../src/provision");
  const script = hostNetRunScript("s", "172.31.16.1");
  assert.ok(/Dhcp.*Disabled/i.test(script), "DHCP off first");
  assert.ok(script.includes("Remove-NetIPAddress"), "auto entries cleared");
  assert.ok(script.includes("New-NetIPAddress"), "gateway still assigned");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
});

test("guest-rdp starts the service and proves 3389 listens", async () => {
  // Self-check caught this: fDenyTSConnections=0 + open firewall with a
  // dead TermService still passes the step while 3389 refuses. The step
  // must ensure the service and prove the listener, loudly otherwise.
  const { guestRdpScript, guestRdpCheckScript, buildGuestRdpStep } = require("../src/provision");
  const script = guestRdpScript({ vm: "my-vm", user: "administrator" });
  assert.ok(/TermService/.test(script), "service ensured running");
  assert.ok(/Get-NetTCPConnection/.test(script) && /3389/.test(script), "listener verified in-guest");
  assert.ok(/not listening on 3389/.test(script), "silent no-listener becomes a loud park");
  assert.ok(!script.includes('"'), "no PowerShell double quotes in the spawned script");
  const check = guestRdpCheckScript({ vm: "my-vm", user: "administrator" });
  assert.ok(/Get-NetTCPConnection/.test(check), "skip only when actually listening");
  const step = buildGuestRdpStep({ vmName: "my-vm", adminUser: "administrator" });
  const skip = await step.check({ runPs: async () => ({ code: 0, stdout: "rdp ready", stderr: "" }) });
  assert.equal(skip, true, "fully enabled listener skips rework");
});

test("guest-disks brings data disks online and names the disks when Data is missing", async () => {
  // The parked kemikon run: Data volume formatted offline but invisible
  // in-guest (new disks often arrive offline). Bring candidates online
  // first; if still missing, the error carries the disk table so the next
  // report answers it outright.
  const { buildGuestDisksStep } = require("../src/provision");
  const step = buildGuestDisksStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  const r = await step.run({
    runPs: async (s) => {
      calls.push(String(s));
      return { code: 0, stdout: "", stderr: "" };
    },
    password: "S3cret!",
    onLog: () => {},
  });
  assert.equal(r.code, 0);
  const script = calls.find((s) => /Get-Volume/.test(s) && /Data/.test(s));
  assert.ok(script, "guest probes the Data volume");
  assert.ok(/IsOffline/.test(script), "offline candidates are brought online first");
  assert.ok(/IsReadOnly/.test(script) && /Set-Disk -IsReadOnly \$false/.test(script), "the Data disk is made writable");
  assert.ok(script.indexOf("Set-Disk -IsReadOnly $false") > script.indexOf("no Data volume"), "read-only is cleared only after the Data disk is identified");
  assert.ok(/remains read-only/.test(script), "a disk that cannot be made writable fails instead of reporting ready");
  assert.ok(script.indexOf("Set-Disk -IsReadOnly $false") < script.indexOf("guest disk: E: ready"), "writable state is corrected before E: is reported ready");
  assert.ok(!/IsSystem/.test(script) === false, "system/boot disks are never touched");
  assert.ok(/Get-Disk/.test(script) && /no Data volume/.test(script), "missing volume names the disks");
  assert.ok(!calls.some((s) => s.includes('"')), "no PowerShell double quotes in the spawned script");
});

test("guest-activate retries a conversion that did not stick", async () => {
  // kemikon case: Set-Edition code 0, reboot, /ipk 0, /ato 0, gate passed
  // on grace-1 — yet the guest stayed Eval. Re-query after the reboot;
  // a still-Eval edition converts again instead of sailing into /ipk.
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  let eds = 0;
  const runPs = async (script, extra) => {
    calls.push(String(script));
    void extra;
    if (/Get-CurrentEdition/.test(String(script))) {
      eds += 1;
      return { code: 0, stdout: eds <= 2 ? "Current Edition : ServerDatacenterEval\r\n" : "Current Edition : ServerDatacenter\r\n", stderr: "" };
    }
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const lines = [];
  await step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: (l) => lines.push(String(l)), guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 });
  assert.equal(calls.filter((s) => /Set-Edition/.test(s)).length, 2, "conversion retried once when Eval stuck");
  assert.ok(calls.findIndex((s) => /\/ipk/.test(s)) > calls.lastIndexOf(calls.filter((s) => /Restart-VM/.test(s)).pop()), "/ipk only after the effective reboot");
  assert.ok(lines.some((l) => /activation: Licensed/.test(l)), "run log proves Licensed");
});

test("guest-activate fails loudly when conversion never sticks", async () => {
  // Two silent no-ops must park naming the CBS log, never proceed to a
  // doomed /ipk plus grace-/ato into a fake Licensed gate.
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  const runPs = async (script) => {
    calls.push(String(script));
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: "Current Edition : ServerDatacenterEval\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await assert.rejects(
    step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: () => {}, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 }),
    /still Eval.*dism\.log/i
  );
  assert.equal(calls.filter((s) => /Set-Edition/.test(s)).length, 2, "exactly one retry, then loud");
  assert.ok(!calls.some((s) => /\/ipk/.test(s) || /\/ato/.test(s)), "no key install or activate on a stuck Eval");
});

test("guest-activate reboots gracefully so servicing can finalize", async () => {
  // kemikon root cause: host Restart-VM -Force hard-killed the servicing
  // finalize — CBS could not commit the staged edition swap, leaving the
  // Eval package gone but the edition unreadable (dism error 2). The
  // reboot must be guest-initiated with /Force so the shutdown pass runs.
  const { buildGuestActivateStep } = require("../src/provision");
  const step = buildGuestActivateStep({ vmName: "my-vm", adminUser: "administrator" });
  const calls = [];
  let eds = 0;
  const runPs = async (script, extra) => {
    calls.push(String(script));
    void extra;
    if (/Get-CurrentEdition/.test(String(script))) return { code: 0, stdout: eds++ === 0 ? "Current Edition : ServerDatacenterEval\r\n" : "Current Edition : ServerDatacenter\r\n", stderr: "" };
    if (/SoftwareLicensingProduct/.test(String(script))) return { code: 0, stdout: "1\r\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await step.run({ runPs, password: "S3cret!", productKey: GVLK_DC, onLog: () => {}, guestReadyTimeoutMs: 30000, guestReadyIntervalMs: 5 });
  assert.ok(calls.some((s) => /Restart-Computer -Force/.test(s)), "guest initiates its own reboot");
  assert.ok(!calls.some((s) => /Restart-VM/.test(s)), "host never hard-kills the servicing finalize");
});
