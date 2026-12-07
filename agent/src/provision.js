"use strict";

// Offline provisioning plans: validated answers in, idempotent Hyper-V
// steps out. All values are validated before any PowerShell runs, and
// interpolated only inside single quotes (names additionally match the
// shared VM_NAME_RE, which excludes quotes and statement separators).
// Secrets (passwords) travel inside scripts but are never logged.

const { spawn } = require("node:child_process");
const { VM_NAME_RE } = require("./allowlist");
const { defineSteps, runSteps } = require("./steps");

function fail(what, value) {
  throw new Error(`invalid ${what}: ${JSON.stringify(value)}`);
}

function validateName(value, what = "vmName") {
  if (typeof value !== "string" || !VM_NAME_RE.test(value)) fail(what, value);
  return value;
}

function validateMemory(value) {
  const m = typeof value === "string" && value.match(/^\s*(\d+)\s*(MB|GB)\s*$/i);
  if (!m) fail("memory", value);
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n <= 0) fail("memory", value);
  return n * (m[2].toUpperCase() === "GB" ? 1024 ** 3 : 1024 ** 2);
}

function validatePath(value, what = "vhdPath") {
  if (typeof value !== "string" || value.trim() === "" || /[";\r\n]/.test(value)) fail(what, value);
  return value;
}

function validateIpv4(value, what = "ip") {
  if (typeof value !== "string") fail(what, value);
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 255)) fail(what, value);
  return value;
}

function validateDomain(value) {
  if (
    typeof value !== "string" ||
    !/^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/.test(value)
  ) {
    fail("domain", value);
  }
  return value;
}

function validateNonEmpty(value, what) {
  if (typeof value !== "string" || value.trim() === "") fail(what, value);
  return value;
}

function q(s) {
  return `'${s}'`;
}

function credBlock(user) {
  return `$sec = ConvertTo-SecureString $env:HYPERV_GUEST_PASSWORD -AsPlainText -Force; $cred = New-Object System.Management.Automation.PSCredential(${user}, $sec)`;
}

// --- pure script builders (no execution) ---------------------------------

function switchCheckScript(name) {
  return `Get-VMSwitch -Name ${q(name)} -ErrorAction Stop`;
}

function switchCreateScript(name) {
  return `New-VMSwitch -Name ${q(name)} -SwitchType Internal`;
}

function vmCheckScript(name) {
  return `Get-VM -Name ${q(name)} -ErrorAction Stop`;
}

function vmCreateScript({ name, memoryBytes, switchName }) {
  return `New-VM -Name ${q(name)} -MemoryStartupBytes ${memoryBytes} -SwitchName ${q(switchName)} -Generation 2 -NoVHD`;
}

function diskCheckScript(vm) {
  return `Get-VMHardDiskDrive -VMName ${q(vm)} -ErrorAction Stop | Select-Object -ExpandProperty Path`;
}

function attachVhdScript(vm, vhdPath) {
  return `Add-VMHardDiskDrive -VMName ${q(vm)} -Path ${q(vhdPath)}`;
}

function vmRunningCheckScript(name) {
  return `(Get-VM -Name ${q(name)} -ErrorAction Stop).State -eq 'Running'`;
}

function guestIpScript({ vm, ip, gateway, dns, user }) {
  return [
    credBlock(user),
    `Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  $a = Get-NetAdapter | Select-Object -First 1;`,
    `  New-NetIPAddress -InterfaceIndex $a.ifIndex -IPAddress ${q(ip)} -PrefixLength 24 -DefaultGateway ${q(gateway)} -ErrorAction SilentlyContinue;`,
    `  Set-DnsClientServerAddress -InterfaceIndex $a.ifIndex -ServerAddresses ${q(dns)};`,
    `}`,
  ].join("\n");
}

function joinDomainScript({ vm, domain, user }) {
  return [
    credBlock(user),
    `Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  Add-Computer -DomainName ${q(domain)} -Credential $using:cred -Restart -Force;`,
    `}`,
  ].join("\n");
}

function installRdsScript({ vm, user }) {
  return [
    credBlock(user),
    `Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  Install-WindowsFeature -Name RDS-RD-Server,RDS-Licensing -IncludeAllSubFeature;`,
    `}`,
  ].join("\n");
}

// --- plan builders ----------------------------------------------------------

function buildSwitchStep(switchName) {
  const name = validateName(switchName, "switchName");
  return {
    name: "switch",
    check: async ({ runPs }) => {
      const r = await runPs(switchCheckScript(name));
      return r.code === 0;
    },
    run: async ({ runPs }) => runPs(switchCreateScript(name)),
  };
}

function buildNewVmStep({ vmName, memory, switchName }) {
  const name = validateName(vmName);
  const memoryBytes = validateMemory(memory);
  const sw = validateName(switchName, "switchName");
  return {
    name: "new-vm",
    check: async ({ runPs }) => {
      const r = await runPs(vmCheckScript(name));
      return r.code === 0;
    },
    run: async ({ runPs }) => runPs(vmCreateScript({ name, memoryBytes, switchName: sw })),
  };
}

function buildAttachVhdStep({ vmName, vhdPath }) {
  const name = validateName(vmName);
  const vhd = validatePath(vhdPath);
  return {
    name: "attach-vhd",
    check: async ({ runPs }) => {
      const r = await runPs(diskCheckScript(name));
      return r.code === 0 && String(r.stdout || "").includes(vhd);
    },
    run: async ({ runPs }) => runPs(attachVhdScript(name, vhd)),
  };
}

function buildProvisionPlan(mode, answers = {}) {
  if (mode === "switch") {
    const switchName = validateName(answers.switchName, "switchName");
    return { mode, params: { switchName }, steps: defineSteps([buildSwitchStep(switchName)]) };
  }
  if (mode === "empty") {
    const switchName = validateName(answers.switchName, "switchName");
    return {
      mode,
      params: { ...answers },
      steps: defineSteps([
        buildSwitchStep(switchName),
        buildNewVmStep({ vmName: answers.vmName, memory: answers.memory, switchName }),
        buildAttachVhdStep({ vmName: answers.vmName, vhdPath: answers.vhdPath }),
      ]),
    };
  }
  if (mode === "ad-rds") {
    const switchName = validateName(answers.switchName, "switchName");
    const domain = validateDomain(answers.domain);
    const adVm = validateName(answers.adVm || "AD");
    const rdsVm = validateName(answers.rdsVm || "RDS");
    const adIp = validateIpv4(answers.adIp, "adIp");
    const rdsIp = validateIpv4(answers.rdsIp, "rdsIp");
    const gateway = validateIpv4(answers.gateway, "gateway");
    const dns = answers.dns === undefined ? gateway : validateIpv4(answers.dns, "dns");
    const adminUser = validateNonEmpty(answers.adminUser || "administrator", "adminUser");
    const adminPassword = validateNonEmpty(answers.adminPassword, "adminPassword");
    const adMemory = validateMemory(answers.adMemory || "4GB");
    const rdsMemory = validateMemory(answers.rdsMemory || "16GB");
    const adVhd = answers.adVhd === undefined ? null : validatePath(answers.adVhd, "adVhd");
    const rdsVhd = answers.rdsVhd === undefined ? null : validatePath(answers.rdsVhd, "rdsVhd");
    const steps = [buildSwitchStep(switchName)];
    const guestBase = { user: adminUser };
    for (const [vm, memoryBytes, vhd, ip, isDc] of [
      [adVm, adMemory, adVhd, adIp, true],
      [rdsVm, rdsMemory, rdsVhd, rdsIp, false],
    ]) {
      const guest = { needsPassword: true };
      void guest;
      steps.push({
        name: isDc ? "ad-vm" : "rds-vm",
        check: async ({ runPs }) => (await runPs(vmCheckScript(vm))).code === 0,
        run: async ({ runPs }) => runPs(vmCreateScript({ name: vm, memoryBytes, switchName })),
      });
      if (vhd !== null) {
        steps.push({
          name: isDc ? "ad-disk" : "rds-disk",
          check: async ({ runPs }) => {
            const r = await runPs(diskCheckScript(vm));
            return r.code === 0 && String(r.stdout || "").includes(vhd);
          },
          run: async ({ runPs }) => runPs(attachVhdScript(vm, vhd)),
        });
      }
      steps.push({
        name: isDc ? "ad-start" : "rds-start",
        check: async ({ runPs }) => {
          const r = await runPs(vmRunningCheckScript(vm));
          return r.code === 0;
        },
        run: async ({ runPs }) => runPs(`Start-VM -Name ${q(vm)}`),
      });
      steps.push({
        name: isDc ? "ad-ip" : "rds-ip",
        needsPassword: true,
        check: async () => false,
        run: async ({ runPs, password }) =>
          runPs(guestIpScript({ vm, ip, gateway, dns, ...guestBase }), secretEnv(password)),
      });
      if (isDc) {
        steps.push({
          name: "ad-domain",
          needsPassword: true,
          check: async () => false,
          run: async ({ runPs, password }) =>
            runPs(joinDomainScript({ vm, domain, ...guestBase }), secretEnv(password)),
        });
      } else {
        steps.push({
          name: "rds-roles",
          needsPassword: true,
          check: async () => false,
          run: async ({ runPs, password }) =>
            runPs(installRdsScript({ vm, ...guestBase }), secretEnv(password)),
        });
      }
    }
    return { mode, params: { domain, switchName, adVm, rdsVm }, steps: defineSteps(steps) };
  }
  throw new Error(`invalid mode: ${mode}`);
}

// Executes a plan through the shared runner with per-step log lines.
// Secrets travel only via child-process env (never in scripts, logs, or
// saved state): guest steps receive them through the run context.
function secretEnv(password) {
  if (password === undefined) return undefined;
  return { HYPERV_GUEST_PASSWORD: String(password) };
}

async function runProvision(plan, { runPs = defaultRunPs, onLog = () => {}, secrets = {} } = {}, state = {}) {
  const log = (line) => onLog(String(line));
  if (plan.steps.some((s) => s.needsPassword) && !secrets.adminPassword) {
    throw new Error("missing adminPassword for guest steps (not stored, provide it to run)");
  }
  const wrapped = plan.steps.map((s) => ({
    name: s.name,
    check: async () => {
      const ok = await s.check({ runPs });
      log(ok ? `[skip] ${s.name} already done` : `[run] ${s.name}`);
      return ok;
    },
    run: async () => {
      const r = await s.run({ runPs, password: secrets.adminPassword });
      if (r && typeof r.code === "number" && r.code !== 0) {
        throw new Error(`step ${s.name} failed with exit code ${r.code}`);
      }
      log(`[ok] ${s.name}`);
    },
  }));
  const result = await require("./steps").runSteps(defineSteps(wrapped), state);
  if (!result.done) log(`[parked] failed at ${plan.steps[result.failedStep].name}`);
  return result;
}

function defaultRunPs(script, extraEnv) {
  const { spawn } = require("node:child_process");
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        windowsVerbatimArguments: true,
        env: extraEnv ? { ...process.env, ...extraEnv } : undefined,
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

module.exports = {
  buildProvisionPlan,
  runProvision,
  defaultRunPs,
  validateName,
  validateMemory,
  validatePath,
  validateIpv4,
  validateDomain,
};
