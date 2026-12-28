"use strict";

// Offline provisioning plans: validated answers in, idempotent Hyper-V
// steps out. All values are validated before any PowerShell runs, and
// interpolated only inside single quotes (names additionally match the
// shared VM_NAME_RE, which excludes quotes and statement separators).
// Secrets (passwords) travel inside scripts but are never logged.

const { spawn } = require("node:child_process");
const path = require("node:path");
const crypto = require("node:crypto");
const { VM_NAME_RE, VM_NAME_RE_SPACED } = require("./allowlist");
const { defineSteps, runSteps } = require("./steps");

// Last-resort image cache dir for direct buildProvisionPlan use. The loopback
// UI always pins answers.imageDir (and the run imageDir) to the state dir's
// `images\` folder, so plan and run agree; this default only fires when
// neither was given, and the fetch step then fails with a clear error
// before anything attaches.
// Never fires on the loopback path — only on direct buildProvisionPlan use outside the handler.
const DEFAULT_IMAGE_DIR = path.join(__dirname, "..", "images");

function fail(what, value) {
  throw new Error(`invalid ${what}: ${JSON.stringify(value)}`);
}

function validateName(value, what = "vmName") {
  if (typeof value !== "string" || !VM_NAME_RE.test(value)) fail(what, value);
  return value;
}

function validateSpacedName(value, what = "vmName") {
  if (typeof value !== "string" || !VM_NAME_RE_SPACED.test(value)) fail(what, value);
  return value;
}

function validateMemory(value) {
  const m = typeof value === "string" && value.match(/^\s*(\d+)\s*(GB|MB)?\s*$/i);
  if (!m) fail("memory", value);
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n <= 0) fail("memory", value);
  const unit = (m[2] || "GB").toUpperCase();
  return n * (unit === "GB" ? 1024 ** 3 : 1024 ** 2);
}

// Azure E-series sizes (GB) for vCPU derivation: 8 GiB RAM per vCPU
// (E2s 2/16GB, E4s 4/32GB, E8s 8/64GB...). First size fitting the request
// wins; vCPU = size/8. Requests above the table pin to the top entry.
const E_MEMORY_GB = [16, 32, 64, 128, 256, 512];

function deriveVcpu(memoryBytes) {
  const GB = 1024 ** 3;
  const reqGB = Number(memoryBytes) / GB;
  for (const size of E_MEMORY_GB) {
    if (reqGB <= size) return size / 8;
  }
  return E_MEMORY_GB[E_MEMORY_GB.length - 1] / 8;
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

function validateTimeZoneId(value, what = "timeZone") {
  if (typeof value !== "string" || value.trim() === "") fail(what, value);
  if (/["';\r\n`]/.test(value)) fail(what, value);
  return value;
}

// Host gateway for a guest /24: the .1 of the guest IP's subnet
// (172.31.16.9 -> 172.31.16.1). Validated IPv4 in, 400 otherwise.
function gatewayFor(ip) {
  const addr = validateIpv4(ip, "ip");
  const parts = addr.split(".");
  parts[3] = "1";
  return parts.join(".");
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

function normalizeOsSource(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "local";
  const t = String(value).trim().toLowerCase();
  if (t === "local" || t === "url") return t;
  fail("osSource", value);
}

function validateImageUrl(value, what = "vhdUrl") {
  if (typeof value !== "string") fail(what, value);
  // Pasted URLs often carry invisible formatting (zero-width spaces, bidi
  // marks, BOM) that breaks URL parsing while looking clean - strip the
  // Unicode format characters that can never legitimately appear in a URL.
  const cleaned = value
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF\u00A0\u180E]/g, "")
    .trim();
  if (cleaned === "" || /[";\r\n]/.test(cleaned)) fail(what, value);
  let u;
  try {
    u = new URL(cleaned);
  } catch {
    fail(what, value);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") fail(what, value);
  return cleaned;
}

function validateSha256(value, what = "vhdSha256") {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const t = String(value).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(t)) fail(what, value);
  return t.toLowerCase();
}

// Windows product key: Datacenter GVLK default, validated as 5 groups of
// 5 alphanumerics. Mirrors provision-ui.js (the form/API layer validates
// requests; the plan layer re-validates so direct buildProvisionPlan use
// also 400s before any spawn). Blank means "use the GVLK default".
const DEFAULT_PRODUCT_KEY = "YQB4H-NKHHJ-Q6K4R-4VMY6-VCH67";
const PRODUCT_KEY_RE = /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/i;

function validateProductKey(value, what = "productKey") {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const t = String(value).trim();
  if (!PRODUCT_KEY_RE.test(t)) fail(what, value);
  return t;
}

// Guest support logins: created by default on every password-armed VM
// (overridable via a comma-separated answers.guestUsers). Usernames ride
// single-quoted into PowerShell like every other name; the 20-char cap
// matches the Windows local-account limit.
const DEFAULT_GUEST_USERS = ["gcr_support", "mon_support"];

// Private-disk sizing: the OS volume is always grown to OS_DISK_GB;
// anything above that becomes a Data volume that the guest later mounts
// as E:. Below OS_DISK_GB is rejected before any spawn; without an
// admin password there is no private copy to resize, so a requested size
// there is rejected too (the shared cache is never mutated).
const OS_DISK_GB = 128;
const OS_DISK_BYTES = 128 * 1024 ** 3;

function validateDiskSizeGB(value, what = "diskSizeGB") {
  let n;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string") {
    const m = value.trim().match(/^(\d+)\s*(GB)?$/i);
    if (!m) fail(what, value);
    n = Number(m[1]);
  } else {
    fail(what, value);
  }
  if (!Number.isSafeInteger(n) || n < OS_DISK_GB) fail(what, value);
  return n;
}
function validateGuestUser(value, what = "guestUser") {
  if (typeof value !== "string") fail(what, value);
  const t = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/.test(t)) fail(what, value);
  return t;
}

function parseGuestUsers(value) {
  const list = Array.isArray(value) ? value : String(value == null ? "" : value).split(",");
  const out = [];
  for (const v of list) {
    const t = String(v == null ? "" : v).trim();
    if (t === "") continue;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      out.push({ user: validateGuestUser(v.user), admin: validateGuestRole(v.admin, "guestRole") });
      continue;
    }
    const m = t.match(/^([^:]+)(?::([^:]+))?$/);
    if (!m) fail("guestUsers", value);
    out.push({ user: validateGuestUser(m[1].trim()), admin: validateGuestRole(m[2] === undefined ? undefined : m[2].trim(), "guestRole") });
  }
  return out;
}

function validateGuestRole(value, what = "guestRole") {
  if (value === undefined || value === null || value === "") return true;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  const t = String(value).trim().toLowerCase();
  if (t === "admin" || t === "true" || t === "1") return true;
  if (t === "user" || t === "standard" || t === "false" || t === "0") return false;
  fail(what, value);
}

// Random per-user password (20 chars, upper/lower/digit/symbol guaranteed):
// generated at run time, carried in child-process env, never persisted.
// randBytes is injectable (Buffer-returning) for deterministic tests.
function randomGuestPassword(length = 20, randBytes) {
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const lower = upper.toLowerCase();
  const digits = "0123456789";
  const special = "!@#$%^&*-_+=?";
  const all = upper + lower + digits + special;
  const need = Number.isSafeInteger(length) && length > 0 ? length : 20;
  const rand = typeof randBytes === "function" ? randBytes : (n) => crypto.randomBytes(n);
  const buf = Buffer.from(rand(need + 4));
  const at = (i) => buf[i % buf.length];
  const chars = [];
  for (let i = 0; i < need; i++) chars.push(all[at(i) % all.length]);
  chars[0] = upper[at(need) % upper.length];
  chars[1] = lower[at(need + 1) % lower.length];
  chars[2] = digits[at(need + 2) % digits.length];
  chars[3] = special[at(need + 3) % special.length];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = at(i) % (i + 1);
    const t = chars[i];
    chars[i] = chars[j];
    chars[j] = t;
  }
  return chars.join("");
}

// Phase 1 image kind is decided by file extension (catalog `kind` is
// reserved for Phase 2 routing): .iso attaches as a DVD with a parked
// manual-setup note; anything else attaches as a disk.
function imageKindFromUrl(url) {
  return /\.iso$/i.test(String(url).split(/[?#]/)[0]) ? "iso" : "vhd";
}

function manualSetupNote(vmName) {
  return (
    `manual setup required: ${vmName} has the ISO image attached as a DVD; ` +
    "complete the OS install on the host, then resume this run"
  );
}

function resolveUrlImage(answers) {
  const url = validateImageUrl(answers.vhdUrl);
  return { url, sha256: validateSha256(answers.vhdSha256), kind: imageKindFromUrl(url) };
}

function q(s) {
  // PowerShell single-quote embedding (windowsVerbatimArguments): the value
  // rides inside '...' with any embedded ' doubled (''). Every builder
  // validates before interpolating, so the doubling is pure defense in
  // depth — a hostile quote can never break out of a spawned script,
  // with or without it.
  return `'${String(s).replace(/'/g, "''")}'`;
}

function credBlock(user) {
  return `$sec = ConvertTo-SecureString $env:HYPERV_GUEST_PASSWORD -AsPlainText -Force; $cred = New-Object System.Management.Automation.PSCredential(${user}, $sec)`;
}

// XML metacharacters, & first. Used for the generated unattend answer so
// operator-supplied names and passwords can never break out of their
// elements (the file itself is written from a child-process env value,
// never interpolated into PowerShell).
function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Windows computer names: 1-15 chars, letters/digits/interior hyphens,
// never all numeric. Anything else fails loudly before an answer file or
// a guest script is built.
function validateComputerName(value, what = "computerName") {
  if (typeof value !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,13}[A-Za-z0-9])?$/.test(value) || /^\d+$/.test(value)) {
    fail(what, value);
  }
  return value;
}

// Deterministic guest computer name derived from the Hyper-V VM name.
// Structured scoped names ("client - server - 172.31.16.2") use the
// server segment plus the IP's last two octets ("monitor-16-2"): short
// enough for Windows, recognizable, and unique per guest address.
// Legacy names without an address are sanitized whole; truncation adds
// a short fingerprint so distinct long names never collide.
function guestComputerName(vmName) {
  const raw = validateNonEmpty(vmName, "vmName").trim();
  let base = raw;
  let suffix = "";
  const ipMatch = raw.match(/^(.*?)[\s-]+(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (ipMatch) {
    let ip = null;
    try {
      ip = validateIpv4(ipMatch[2], "ip");
    } catch {
      ip = null;
    }
    if (ip) {
      const octets = ip.split(".");
      suffix = `-${octets[2]}-${octets[3]}`;
      const segments = ipMatch[1].split("-").map((s) => s.trim()).filter((s) => s !== "");
      base = segments.length > 1 ? segments[segments.length - 1] : ipMatch[1];
    }
  }
  let clean = String(base)
    .replace(/[^A-Za-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (clean === "") clean = "VM";
  if (/^\d+$/.test(clean)) clean = `VM-${clean}`;
  const avail = suffix ? 15 - suffix.length : 15;
  let truncated = false;
  if (clean.length > avail) {
    truncated = true;
    clean = clean.slice(0, avail).replace(/-+$/g, "");
  }
  let name = clean + suffix;
  if (!suffix && truncated) {
    let h = 5381;
    for (const ch of raw) h = ((h * 33) + ch.charCodeAt(0)) >>> 0;
    const fp = h.toString(36).toUpperCase().padStart(3, "0").slice(-3);
    name = `${clean.slice(0, 11).replace(/-+$/g, "")}-${fp}`;
  }
  if (name.length > 15) name = name.slice(0, 15).replace(/-+$/g, "");
  if (/^\d+$/.test(name)) name = `VM-${name}`.slice(0, 15).replace(/-+$/g, "");
  return validateComputerName(name === "" ? "VM" : name);
}

// Minimal unattended answer, mirroring the proven oobeSystem shape:
// en-US locale, EULA skipped, local Administrator password, no join,
// no product key (eval media is pre-keyed; ISO installs are rejected
// before this is ever built). The OOBE block is the full documented skip
// set: HideEULAPage alone leaves Server 2025 sitting at the "Hi there"
// region/keyboard pages (observed on-host). specialize/ComputerName
// carries the VM-derived deterministic name from guestComputerName;
// omitted, `*` keeps the random-name default for direct callers. No
// AutoLogon/FirstLogonCommands: the agent configures the guest itself
// via PowerShell Direct, and no secret may persist in the image.
function buildUnattendXml({ adminUser, adminPassword, computerName }) {
  // The oobeSystem AdministratorPassword element always targets the
  // built-in Administrator account: a different name would be silently
  // ignored, so reject it loudly instead.
  if (String(adminUser).toLowerCase() !== "administrator") {
    throw new Error(`invalid adminUser: unattended setup only supports the built-in Administrator account (got ${JSON.stringify(adminUser)})`);
  }
  const pass = escapeXml(adminPassword);
  const computer =
    computerName === undefined || computerName === null || computerName === ""
      ? "*"
      : escapeXml(validateComputerName(computerName));
  return (
    '<?xml version="1.0" encoding="utf-8"?>\r\n' +
    '<unattend xmlns="urn:schemas-microsoft-com:unattend">\r\n' +
    '  <settings pass="specialize">\r\n' +
    '    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\r\n' +
    `      <ComputerName>${computer}</ComputerName>\r\n` +
    '    </component>\r\n' +
    '  </settings>\r\n' +
    '  <settings pass="oobeSystem">\r\n' +
    '    <component name="Microsoft-Windows-International-Core" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\r\n' +
    '      <InputLocale>0409:00000409</InputLocale>\r\n' +
    '      <SystemLocale>en-US</SystemLocale>\r\n' +
    '      <UILanguage>en-US</UILanguage>\r\n' +
    '      <UILanguageFallback>en-US</UILanguageFallback>\r\n' +
    '      <UserLocale>en-US</UserLocale>\r\n' +
    '    </component>\r\n' +
    '    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\r\n' +
    '      <UserAccounts>\r\n' +
    '        <AdministratorPassword>\r\n' +
    `          <Value>${pass}</Value>\r\n` +
    '          <PlainText>true</PlainText>\r\n' +
    '        </AdministratorPassword>\r\n' +
    '      </UserAccounts>\r\n' +
    '      <OOBE>\r\n' +
    '        <HideEULAPage>true</HideEULAPage>\r\n' +
    '        <HideLocalAccountScreen>true</HideLocalAccountScreen>\r\n' +
    '        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>\r\n' +
    '        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>\r\n' +
    '        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>\r\n' +
    '        <NetworkLocation>Work</NetworkLocation>\r\n' +
    '        <ProtectYourPC>3</ProtectYourPC>\r\n' +
    '      </OOBE>\r\n' +
    '    </component>\r\n' +
    '  </settings>\r\n' +
    '</unattend>\r\n'
  );
}

// Private per-VM disk name: the VM's own name, sanitized for Windows
// filenames (characters illegal in paths become '_'), plus .vhdx. The
// same VM name always maps to the same private path, so a resume that
// re-supplies the password rebuilds the identical attach; two VMs never
// share one mutable disk because duplicate VM names are rejected.
function privateVhdName(vmName) {
  const raw = validateNonEmpty(vmName, "vmName");
  const safe = String(raw).replace(/[/\\:*?"'<>|\x00-\x1f\x7f]/g, "_");
  return `${safe}.vhdx`;
}

// Library drive for finished VMs (Task 5): a single letter (from
// VM_DISK_DRIVE via the loopback options, default F). Anything else —
// "C:", "FF", blank, non-string — fails loudly before any spawn.
function validateDriveLetter(value, what = "libraryDrive") {
  if (typeof value !== "string" || !/^[A-Za-z]$/.test(value)) fail(what, value);
  return value;
}

// Single library path segment (plan client/server): non-empty, no
// Windows-illegal characters or controls, no ".." anywhere (so a segment
// can never climb out of the library drive), no single quote (the one
// character that could break out of the single-quoted PowerShell
// embedding — q() doubles it as defense in depth, but segments reject it
// outright), not a reserved device name (with or without an extension),
// no trailing dot/space (which Windows would silently strip). Throws
// naming the field, before any spawn.
const RESERVED_SEGMENT_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

function validatePathSegment(value, what = "path") {
  if (typeof value !== "string" || value === "" || value.trim() === "") fail(what, value);
  const v = String(value);
  if (/[/\\:*?"'<>|\x00-\x1f\x7f]/.test(v)) fail(what, value);
  if (v.includes("..")) fail(what, value);
  if (RESERVED_SEGMENT_RE.test(v)) fail(what, value);
  if (/[. ]$/.test(v)) fail(what, value);
  return v;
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

// vCPU count is NOT a New-VM parameter (NamedParameterNotFound on every
// Hyper-V version) — it is set on the stopped VM right after creation.
function vmProcessorScript({ name, count, allowSpaces = false }) {
  const vm = allowSpaces ? validateSpacedName(name) : validateName(name);
  if (!Number.isSafeInteger(count) || count <= 0) fail("vcpu", count);
  return `Set-VMProcessor -VMName ${q(vm)} -Count ${count}`;
}

function diskCheckScript(vm) {
  return `Get-VMHardDiskDrive -VMName ${q(vm)} -ErrorAction Stop | Select-Object -ExpandProperty Path`;
}

function attachVhdScript(vm, vhdPath) {
  return `Add-VMHardDiskDrive -VMName ${q(vm)} -Path ${q(vhdPath)}`;
}

function dvdCheckScript(vm) {
  return `Get-VMDvdDrive -VMName ${q(vm)} -ErrorAction Stop | Select-Object -ExpandProperty Path`;
}

function attachDvdScript(vm, isoPath) {
  return `Add-VMDvdDrive -VMName ${q(vm)} -Path ${q(isoPath)}`;
}

function vmRunningCheckScript(name) {
  return `(Get-VM -Name ${q(name)} -ErrorAction Stop).State -eq 'Running'`;
}

function hostNetCheckScript(switchName, gateway) {
  const alias = `vEthernet (${switchName})`;
  return `Get-NetIPAddress -InterfaceAlias ${q(alias)} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq ${q(gateway)} }`;
}

function hostNetRunScript(switchName, gateway) {
  const alias = `vEthernet (${switchName})`;
  return [
    `$alias = ${q(alias)}`,
    `$want = ${q(gateway)}`,
    `$has = Get-NetIPAddress -InterfaceAlias $alias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq $want }`,
    // Fresh internal-switch vNICs run DHCP/APIPA, and New-NetIPAddress
    // 5010s ("object already exists") while any auto entry lives — so the
    // interface leaves DHCP and drops non-manual entries first. Manual
    // entries are kept: extra static addresses never block New-.
    `if (-not $has) {`,
    `  Set-NetIPInterface -InterfaceAlias $alias -AddressFamily IPv4 -Dhcp Disabled -ErrorAction SilentlyContinue | Out-Null`,
    `  Get-NetIPAddress -InterfaceAlias $alias -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.PrefixOrigin -ne 'Manual' } | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue`,
    `  New-NetIPAddress -InterfaceAlias $alias -IPAddress $want -PrefixLength 24 | Out-Null`,
    `}`,
  ].join("\n");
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

// PowerShell Direct readiness probe: the guest answers only once its
// management stack is up, which is minutes after Start-VM on a first
// boot (specialize + OOBE). Firing the real config script once and dying
// on PSSessionStateBroken parks runs for a guest that only needed time,
// so guest-net polls this trivial command until it succeeds or the
// budget (ctx overrides, generous default) runs out.
const GUEST_READY_TIMEOUT_MS = 10 * 60 * 1000;
const GUEST_READY_INTERVAL_MS = 15 * 1000;

function guestReadyScript({ vm, user }) {
  // Pre-spawn hardening: the readiness probe is the first PowerShell the
  // guest steps fire, so it validates exactly like guestNetScript — a
  // hostile user must never reach powershell.exe via this probe.
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock { $env:COMPUTERNAME }`,
  ].join("\n");
}

// Readiness poll shared by the guest steps: the guest answers PowerShell
// Direct only once its management stack is up (minutes after Start-VM),
// so callers poll this trivial command until it succeeds or the budget
// (ctx overrides, generous default) runs out.
async function waitForGuestReady({ runPs, password, name, user, onLog, timeoutMs, intervalMs }) {
  // Fail fast on hostile input before the first probe spawn; the per-try
  // guestReadyScript check would otherwise be swallowed by the retry loop
  // and park as a timeout instead of a 400-class invalid error.
  const n = validateNonEmpty(name, "vm");
  if (/["';\r\n`]/.test(String(n))) fail("vm", n);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  const budget = typeof timeoutMs === "number" ? timeoutMs : GUEST_READY_TIMEOUT_MS;
  const interval = typeof intervalMs === "number" ? intervalMs : GUEST_READY_INTERVAL_MS;
  const deadline = Date.now() + budget;
  let lastErr = "no response";
  for (;;) {
    let r = null;
    try {
      r = await runPs(guestReadyScript({ vm: name, user }), secretEnv(password));
    } catch (err) {
      lastErr = (err && err.message) || String(err);
    }
    if (r && r.code === 0) break;
    if (r) {
      const tail = String(r.stderr || "")
        .trim()
        .split(/\r?\n/)
        .slice(-2)
        .join(" ")
        .slice(-200);
      lastErr = `exit code ${r.code}${tail ? `: ${tail}` : ""}`;
    }
    if (Date.now() >= deadline) {
      throw new Error(`guest not ready for PowerShell Direct after ${budget}ms (${lastErr})`);
    }
    if (onLog && typeof onLog === "function") {
      try {
        onLog("guest-net: waiting for PowerShell Direct ...");
      } catch {
        // Logging never breaks provisioning.
      }
    }
    await new Promise((res) => setTimeout(res, interval));
  }
}

// Idempotent computer-name guard: the answer file names the clone in
// specialize, but a base image that ignores that pass keeps its old name.
// Compare inside the guest and rename only on mismatch; the caller
// reboots when the script reports pending and re-runs this to verify.
function guestRenameScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  const desired = guestComputerName(v);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  $desiredName = ${q(desired)}`,
    `  if ($env:COMPUTERNAME -ne $desiredName) { Rename-Computer -NewName $desiredName -Force -ErrorAction Stop | Out-Null; 'guest rename pending: ' + $desiredName } else { 'guest computer name: ' + $env:COMPUTERNAME }`,
    `  $env:COMPUTERNAME`,
    `}`,
  ].join("\n");
}

// Guest-network setup over PowerShell Direct: assign the static IP with
// the host .1 gateway idempotently, pin DNS to 8.8.8.8, prove browsing
// from inside the guest, apply the host time zone, open ICMPv4 echo for
// host-side ping checks, and print the guest hostname so the run log
// proves the logon worked. The credential comes from child-process env
// (secretEnv at the call site); the validated values ride single-quoted.
function guestNetScript({ vm, ip, gateway, dns = "8.8.8.8", timeZone, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const addr = validateIpv4(ip, "ip");
  const gw = validateIpv4(gateway, "gateway");
  const dnsAddr = validateIpv4(dns, "dns");
  const tz = validateTimeZoneId(timeZone);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  const desiredName = guestComputerName(v);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  $ad = Get-NetAdapter | Where-Object Status -EQ 'Up' | Select-Object -First 1`,
    `  if (-not $ad) { throw 'no Up adapter in guest' }`,
    `  $has = Get-NetIPAddress -InterfaceIndex $ad.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq ${q(addr)} }`,
    `  if (-not $has) { New-NetIPAddress -InterfaceIndex $ad.ifIndex -IPAddress ${q(addr)} -PrefixLength 24 -DefaultGateway ${q(gw)} -ErrorAction Stop | Out-Null }`,
    `  else { $rt = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Where-Object { $_.NextHop -eq ${q(gw)} }; if (-not $rt) { New-NetRoute -DestinationPrefix '0.0.0.0/0' -NextHop ${q(gw)} -InterfaceIndex $ad.ifIndex | Out-Null } }`,
    `  Set-DnsClientServerAddress -InterfaceIndex $ad.ifIndex -ServerAddresses ${q(dnsAddr)}`,
    `  Clear-DnsClientCache`,
    `  $browsed = $false; $browseErr = $null`,
    `  for ($i = 0; $i -lt 6 -and -not $browsed; $i++) {`,
    `    try { Invoke-WebRequest -Uri 'https://www.microsoft.com' -TimeoutSec 20 -UseBasicParsing | Out-Null; $browsed = $true } catch { $browseErr = $_; if ($i -lt 5) { Start-Sleep -Seconds 20 } }`,
    `  }`,
    `  if (-not $browsed) { throw ('browse proof failed after 6 attempts: ' + $browseErr) }`,
    `  Set-TimeZone -Id ${q(tz)}`,
    `  if (-not (Get-NetFirewallRule -DisplayName 'HyperVAgent-ICMPv4' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'HyperVAgent-ICMPv4' -Direction Inbound -Protocol ICMPv4 -IcmpType 8 -Action Allow -Profile Any -Enabled True -ErrorAction Stop | Out-Null }`,
    `  $desiredName = ${q(desiredName)}`,
    `  if ($env:COMPUTERNAME -ne $desiredName) { Rename-Computer -NewName $desiredName -Force -ErrorAction Stop | Out-Null; 'guest rename pending: ' + $desiredName } else { 'guest computer name: ' + $env:COMPUTERNAME }`,
    `  $env:COMPUTERNAME`,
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

function buildNewVmStep({ vmName, memory, switchName }, { allowSpaces = false } = {}) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const memoryBytes = validateMemory(memory);
  const sw = validateName(switchName, "switchName");
  const vcpu = deriveVcpu(memoryBytes);
  return {
    name: "new-vm",
    check: async ({ runPs }) => {
      const r = await runPs(vmCheckScript(name));
      return r.code === 0;
    },
    run: async ({ runPs }) => {
      const created = await runPs(vmCreateScript({ name, memoryBytes, switchName: sw }));
      if (created && typeof created.code === "number" && created.code !== 0) return created;
      return runPs(vmProcessorScript({ name, count: vcpu, allowSpaces }));
    },
  };
}

// Dynamic-memory step (client flow only): Set-VMMemory with max = chosen
// RAM, startup = clamp(max/4, 4GB, max), floor fixed at 4GB. A 4GB choice
// is effectively static (4/4/4). Static (falsy dynamic flag) returns null
// so the caller omits the step. Memory is re-validated so non-numeric
// input still throws via validateMemory before any spawn.
function buildMemoryStep({ vmName, memory, dynamic = true, allowSpaces = false } = {}) {
  if (!isNewSwitchFlag(dynamic)) return null;
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const maxBytes = validateMemory(memory);
  const GB = 1024 ** 3;
  const MIN_BYTES = 4 * GB;
  const minBytes = Math.min(MIN_BYTES, maxBytes);
  const startupBytes = Math.min(Math.max(Math.floor(maxBytes / 4), minBytes), maxBytes);
  return {
    name: "memory",
    check: async () => false,
    run: async ({ runPs }) =>
      runPs(
        `Set-VMMemory -VMName ${q(name)} -DynamicMemoryEnabled $true -MinimumBytes ${minBytes} -StartupBytes ${startupBytes} -MaximumBytes ${maxBytes}`
      ),
  };
}

function buildAttachVhdStep({ vmName, vhdPath }, { allowSpaces = false } = {}) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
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

function buildStartVmStep({ vmName, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  return {
    name: "start",
    check: async ({ runPs }) => {
      const r = await runPs(vmRunningCheckScript(name));
      return r.code === 0 && String(r.stdout || "").trim() === "True";
    },
    run: async ({ runPs }) => runPs(`Start-VM -Name ${q(name)}`),
  };
}

// Host gateway ensure: the guest's .1 must exist on the switch's host
// vNIC (vEthernet (<switch>)) before the guest can route. Check looks for
// the address; run adds it idempotently (no-op when already present).
function buildHostNetStep({ switchName, gateway }) {
  const sw = validateName(switchName, "switchName");
  const gw = validateIpv4(gateway, "gateway");
  return {
    name: "host-net",
    check: async ({ runPs }) => {
      const r = await runPs(hostNetCheckScript(sw, gw));
      if (!r || r.code !== 0) return false;
      return String(r.stdout || "")
        .split(/[\s,;]+/)
        .some((tok) => tok === gw);
    },
    run: async ({ runPs }) => runPs(hostNetRunScript(sw, gw)),
  };
}

// Windows activation over PowerShell Direct: install the key (/ipk),
// upgrade non-Datacenter media to Datacenter when needed (set-edition +
// host-side reboot + readiness re-wait), activate (/ato), and gate on
// Licensed. The key enters only via child-process env: the ScriptBlocks
// read it through $using: from a host variable seeded from
// $env:HYPERV_PRODUCT_KEY, so it is never interpolated into script text.
// Every builder validates before any spawn (the user reaches
// powershell.exe via the readiness probe, same as guest-net), and the
// spawned scripts use single quotes only (windowsVerbatimArguments).
function guestEditionScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  dism /online /Get-CurrentEdition`,
    `}`,
  ].join("\n");
}

function guestSlmgrScript({ vm, user, op }) {
  if (op !== "/ipk" && op !== "/ato") fail("slmgr op", op);
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `$key = $env:HYPERV_PRODUCT_KEY`,
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    op === "/ipk"
      ? `  $k = $using:key; cscript //nologo $env:SystemRoot\\System32\\slmgr.vbs /ipk $k | Out-Null`
      : `  cscript //nologo $env:SystemRoot\\System32\\slmgr.vbs /ato | Out-Null`,
    `}`,
  ].join("\n");
}

function guestSetEditionScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `$key = $env:HYPERV_PRODUCT_KEY`,
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  $k = $using:key`,
    // NoRestart: the reboot is always the deterministic host-side
    // Restart-VM below — a guest-initiated reboot would break the
    // PowerShell Direct session mid-script and race the host restart.
    `  dism /online /Set-Edition:ServerDatacenter /ProductKey:\${k} /AcceptEula /NoRestart | Out-Null`,
    `}`,
  ].join("\n");
}

function guestLicenseScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  Get-CimInstance SoftwareLicensingProduct | Where-Object { $_.PartialProductKey } | Select-Object -ExpandProperty LicenseStatus`,
    `}`,
  ].join("\n");
}

// Guest-initiated reboot: the Set-Edition session ends with
// Reboot-required=yes, and the edition swap only finalizes during a
// graceful guest shutdown (CBS commits on the shutdown pass). The host
// previously Restart-VM -Force'd mid-finalize — the Eval package was
// removed but the Datacenter finalize never ran, leaving DISM unable to
// read the edition at all (Error 2) while slmgr still reported Eval
// grace. Restart-Computer runs inside a guest script block; the session
// breaking mid-spawn is EXPECTED here (the host readiness probe re-waits).
// The optional env arg is unused — Restart-Computer needs no credential.
function guestRebootScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock { Restart-Computer -Force }`,
  ].join("\n");
}

function buildGuestActivateStep({ vmName, adminUser, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  // Same pre-spawn gate as buildGuestNetStep: this user reaches
  // powershell.exe via the readiness probe before any script-level check.
  const user = validateNonEmpty(adminUser, "adminUser");
  if (/["';\r\n`]/.test(String(user))) fail("adminUser", user);
  return {
    name: "guest-activate",
    needsPassword: true,
    needsProductKey: true,
    check: async () => false,
    run: async (ctx = {}) => {
      const key = validateProductKey(ctx.productKey);
      if (!key) {
        throw new Error("missing productKey for guest steps (not stored, provide it to run)");
      }
      const ready = () =>
        waitForGuestReady({
          runPs: ctx.runPs,
          password: ctx.password,
          name,
          user,
          onLog: ctx.onLog,
          timeoutMs: ctx.guestReadyTimeoutMs,
          intervalMs: ctx.guestReadyIntervalMs,
        });
      await ready();
      // Every mutating spawn is checked with its stderr tail (same style
      // as the runProvision wrapper): swallowing a non-zero code here
      // would park later at the Licensed gate with the root cause lost.
      const needOk = (label, r) => {
        if (r && typeof r.code === "number" && r.code !== 0) {
          const tail = String((r && r.stderr) || "")
            .trim()
            .split(/\r?\n/)
            .slice(-5)
            .join("\n")
            .slice(-500);
          throw new Error(`guest-activate: ${label} failed with exit code ${r.code}${tail ? `: ${tail}` : ""}`);
        }
        return r;
      };
      const ed = await ctx.runPs(guestEditionScript({ vm: name, user }), secretEnv(ctx.password));
      // Eval media reports e.g. ServerDatacenterEval, which contains the
      // string "ServerDatacenter" — match on it naively and the Eval-to-
      // retail conversion is skipped, leaving a 180-day TIMEBASED guest
      // whose grace-period LicenseStatus 1 fools the gate below. Eval also
      // rejects slmgr /ipk, so it must be converted before any key install.
      const editionOut = String((ed && ed.stdout) || "");
      const isEval = /Eval/i.test(editionOut);
      const isDatacenter = /ServerDatacenter/i.test(editionOut) && !isEval;
      if (isEval) {
        if (ctx && typeof ctx.onLog === "function") {
          try {
            ctx.onLog("guest-activate: converting Eval edition (DISM Set-Edition can take several minutes) ...");
          } catch {
            // Logging never breaks provisioning.
          }
        }
        const convert = async () => {
          needOk(
            "set-edition",
            await ctx.runPs(guestSetEditionScript({ vm: name, user }), secretEnv(ctx.password, key))
          );
          // Guest-initiated reboot: graceful shutdown lets CBS finalize
          // the staged edition swap. A host-side -Force kill left the swap
          // half-committed (removal without finalize) on-host. The spawn
          // errors as the session dies mid-script — expected, swallowed.
          try {
            await ctx.runPs(guestRebootScript({ vm: name, user }), secretEnv(ctx.password));
          } catch {
            // Session break on reboot is the expected outcome.
          }
          await ready();
        };
        await convert();
        // Verify the conversion actually stuck: a silent no-op here used
        // to sail through /ipk plus grace-/ato into a fake Licensed gate
        // while the guest stayed Eval. Retry once, then park loudly with
        // the CBS log pointer instead of a doomed key install.
        const stillEval = async () => {
          const again = await ctx.runPs(guestEditionScript({ vm: name, user }), secretEnv(ctx.password));
          return /Eval/i.test(String((again && again.stdout) || ""));
        };
        if (await stillEval()) {
          if (ctx && typeof ctx.onLog === "function") {
            try {
              ctx.onLog("guest-activate: still Eval after conversion, retrying once ...");
            } catch {
              // Logging never breaks provisioning.
            }
          }
          await convert();
          if (await stillEval()) {
            throw new Error("guest-activate: edition still Eval after two conversions; see C:\\Windows\\Logs\\DISM\\dism.log and CBS.log in the guest");
          }
        }
      }
      needOk(
        "key install (/ipk)",
        await ctx.runPs(guestSlmgrScript({ vm: name, user, op: "/ipk" }), secretEnv(ctx.password, key))
      );
      if (!isDatacenter && !isEval) {
        needOk(
          "set-edition",
          await ctx.runPs(guestSetEditionScript({ vm: name, user }), secretEnv(ctx.password, key))
        );
        // Graceful guest-initiated reboot (same reason as the Eval path):
        // CBS finalizes the swap on the shutdown pass — a host kill
        // mid-finalize leaves the edition unreadable. Session-break
        // errors are expected and swallowed; ready() re-waits.
        try {
          await ctx.runPs(guestRebootScript({ vm: name, user }), secretEnv(ctx.password));
        } catch {
          // Session break on reboot is the expected outcome.
        }
        await ready();
      }
      // Least privilege: /ato needs no key in the guest, so the secret
      // stays out of this spawn's env.
      needOk(
        "activate (/ato)",
        await ctx.runPs(guestSlmgrScript({ vm: name, user, op: "/ato" }), secretEnv(ctx.password))
      );
      const lic = await ctx.runPs(guestLicenseScript({ vm: name, user }), secretEnv(ctx.password));
      const states = String((lic && lic.stdout) || "")
        .trim()
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s !== "");
      if (!states.includes("1")) {
        throw new Error(`guest-activate: Windows is not Licensed (LicenseStatus=${states.join(",") || "unknown"})`);
      }
      if (ctx && typeof ctx.onLog === "function") {
        try {
          ctx.onLog("activation: Licensed");
        } catch {
          // Logging never breaks provisioning.
        }
      }
      return lic;
    },
  };
}

function buildGuestNetStep({ vmName, ip, gateway, dns = "8.8.8.8", timeZone, adminUser, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const addr = validateIpv4(ip, "ip");
  const gw = validateIpv4(gateway, "gateway");
  const dnsAddr = validateIpv4(dns, "dns");
  let zone = undefined;
  if (timeZone !== undefined && timeZone !== null && String(timeZone) !== "") {
    zone = validateTimeZoneId(timeZone);
  }
  // Same quote/separator rejection as guestNetScript: this user reaches
  // powershell.exe via the readiness probe BEFORE the script-level check,
  // so build-time rejection is the only pre-spawn gate for that first call.
  const user = validateNonEmpty(adminUser, "adminUser");
  if (/["';\r\n`]/.test(String(user))) fail("adminUser", user);
  return {
    name: "guest-net",
    needsPassword: true,
    check: async () => false,
    run: async (ctx = {}) => {
      await waitForGuestReady({
        runPs: ctx.runPs,
        password: ctx.password,
        name,
        user,
        onLog: ctx.onLog,
        timeoutMs: ctx.guestReadyTimeoutMs,
        intervalMs: ctx.guestReadyIntervalMs,
      });
      let tz = zone;
      if (tz === undefined) {
        const tzRes = await ctx.runPs(`(Get-TimeZone).Id`);
        if (!tzRes || tzRes.code !== 0) {
          const tail = String((tzRes && tzRes.stderr) || "").trim().split(/\r?\n/).slice(-2).join(" ").slice(-200);
          throw new Error(`guest-net: host time zone read failed${tail ? `: ${tail}` : ""}`);
        }
        const raw = String((tzRes && tzRes.stdout) || "").trim().split(/\r?\n/).pop() || "";
        tz = validateTimeZoneId(raw.trim());
      }
      tz = validateTimeZoneId(tz);
      const r = await ctx.runPs(
        guestNetScript({ vm: name, ip: addr, gateway: gw, dns: dnsAddr, timeZone: tz, user }),
        secretEnv(ctx.password)
      );
      if (r && r.code === 0) {
        const out = String((r && r.stdout) || "");
        const desired = guestComputerName(name);
        if (out.includes(`guest rename pending: ${desired}`)) {
          if (ctx && typeof ctx.onLog === "function") {
            try {
              ctx.onLog(`guest-net: computer rename to ${desired} pending reboot ...`);
            } catch {
              // Logging never breaks provisioning.
            }
          }
          try {
            await ctx.runPs(guestRebootScript({ vm: name, user }), secretEnv(ctx.password));
          } catch {
            // Session break on reboot is the expected outcome.
          }
          await waitForGuestReady({
            runPs: ctx.runPs,
            password: ctx.password,
            name,
            user,
            onLog: ctx.onLog,
            timeoutMs: ctx.guestReadyTimeoutMs,
            intervalMs: ctx.guestReadyIntervalMs,
          });
          const verify = await ctx.runPs(guestRenameScript({ vm: name, user }), secretEnv(ctx.password));
          const vout = String((verify && verify.stdout) || "");
          if (!verify || verify.code !== 0 || !vout.toLowerCase().includes(`guest computer name: ${desired}`.toLowerCase())) {
            const tail = String((verify && verify.stderr) || "").trim().split(/\r?\n/).slice(-2).join(" ").slice(-200);
            throw new Error(`guest-net: computer name did not change to ${desired}${tail ? `: ${tail}` : ""}`);
          }
          if (ctx && typeof ctx.onLog === "function") {
            try {
              ctx.onLog(`guest computer name: ${desired}`);
            } catch {
              // Logging never breaks provisioning.
            }
          }
        } else if (ctx && typeof ctx.onLog === "function") {
          try {
            const host = out.trim().split(/\r?\n/).pop() || "(unknown)";
            ctx.onLog(`guest hostname: ${host}`);
          } catch {
            // Logging never breaks provisioning.
          }
        }
      }
      return r;
    },
  };
}

// Guest support logins: local accounts with per-user random passwords,
// created over the PowerShell Direct channel like the other guest steps.
// Passwords travel in child-process env ($env:HYPERV_GUEST_USERS JSON on
// the host) and cross into the guest only via $using: (serialised by the
// remoting layer, never rendered into the logged script text) — the guest
// session never inherits host env, so $env: inside the remote block would
// be empty. The run log gets one `guest login: <user> / <password>` line
// per account so the operator can paste it into the handover email
// (live run log only — never saved state, never the audit spool).
function guestUsersScript({ vm, user }) {
  return [
    credBlock(q(user)),
    `$usersJson = $env:HYPERV_GUEST_USERS`,
    `Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  $list = $using:usersJson | ConvertFrom-Json`,
    `  foreach ($u in $list) {`,
    `    $name = [string]$u.user`,
    `    $pw = ConvertTo-SecureString ([string]$u.password) -AsPlainText -Force`,
    `    $existing = Get-LocalUser -Name $name -ErrorAction SilentlyContinue`,
    `    if ($existing) { Set-LocalUser -Name $name -Password $pw } else { New-LocalUser -Name $name -Password $pw -FullName $name -Description 'provisioned support login' | Out-Null }`,
    `    Set-LocalUser -Name $name -PasswordNeverExpires $true`,
    `    if ($u.admin) { Add-LocalGroupMember -Group 'Administrators' -Member $name -ErrorAction SilentlyContinue }`,
    `    Write-Output ('guest login: ' + $name + ' / ' + [string]$u.password)`,
    `  }`,
    `}`,
  ].join("\n");
}

function buildGuestUsersStep({ vmName, adminUser, users, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  // Same quote/separator rejection as the sibling guest steps: this user
  // reaches powershell.exe via the readiness probe BEFORE any script-level
  // check, so build-time rejection is the only pre-spawn gate.
  const user = validateNonEmpty(adminUser, "adminUser");
  if (/["';\r\n`]/.test(String(user))) fail("adminUser", user);
  const raw = Array.isArray(users) ? users : parseGuestUsers(users);
  const logins = raw.map((u) => {
    if (typeof u === "string") return { user: validateGuestUser(u), admin: true };
    if (!u || typeof u !== "object") fail("guestUsers", users);
    return { user: validateGuestUser(u.user), admin: validateGuestRole(u.admin, "guestRole") };
  });
  if (logins.length === 0) fail("guestUsers", users);
  return {
    name: "guest-users",
    needsPassword: true,
    check: async () => false,
    run: async (ctx = {}) => {
      await waitForGuestReady({
        runPs: ctx.runPs,
        password: ctx.password,
        name,
        user,
        onLog: ctx.onLog,
        timeoutMs: ctx.guestReadyTimeoutMs,
        intervalMs: ctx.guestReadyIntervalMs,
      });
      const entries = logins.map((u) => ({ user: u.user, admin: u.admin, password: randomGuestPassword() }));
      const r = await ctx.runPs(guestUsersScript({ vm: name, user }), secretEnv(ctx.password, undefined, JSON.stringify(entries)));
      // Log one emailable line per account on success, from the entries we
      // just created (not parsed guest output): the operator pastes these
      // into the handover email. Live run log only — never saved state.
      if (r && r.code === 0 && ctx && typeof ctx.onLog === "function") {
        try {
          for (const e of entries) ctx.onLog(`guest login: ${e.user} (${e.admin ? "admin" : "user"}) / ${e.password}`);
        } catch {
          // Logging never breaks provisioning.
        }
      }
      return r;
    },
  };
}

// Guest data disk: assign E: to the Data volume carved offline (the pool
// letter used at format time does not survive into the guest — Windows
// assigns letters at boot, so the letter is pinned here, online, where
// the guest actually enumerates it). Runs after guest-net so the logon
// channel is proven before touching disks. New disks often arrive offline
// and/or read-only (then Get-Volume sees nothing, or E: refuses writes),
// so non-system initialized disks are brought online first and the Data
// disk's read-only attribute is cleared once identified; a still-missing
// volume throws the disk table (single line, tail-safe) instead of a bare
// complaint.
function guestDisksScript({ vm, user }) {
  return [
    credBlock(q(user)),
    `Invoke-Command -VMName ${q(vm)} -Credential $cred -ScriptBlock {`,
    `  Get-Disk | Where-Object { $_.IsOffline -and $_.PartitionStyle -ne 'RAW' -and -not $_.IsSystem -and -not $_.IsBoot } | Set-Disk -IsOffline $false`,
    `  $v = Get-Volume -FileSystemLabel 'Data' -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `  if (-not $v) { $disks = (Get-Disk | ForEach-Object { $($_.Number) + ':' + $($_.FriendlyName) + ':' + $($_.PartitionStyle) + ':' + $(if ($_.IsOffline) { 'offline' } else { 'online' }) + ':' + $($_.Size) }) -join '; '; throw ('no Data volume found in guest; disks: ' + $disks) }`,
    `  $dataDisk = Get-Disk -Number ($v | Get-Partition).DiskNumber`,
    `  if ($dataDisk.IsReadOnly) { $dataDisk | Set-Disk -IsReadOnly $false; $dataDisk = Get-Disk -Number $dataDisk.Number; if ($dataDisk.IsReadOnly) { throw 'Data disk remains read-only in guest' } }`,
    `  if ([string]$v.DriveLetter -ne 'E') { $v | Get-Partition | Set-Partition -NewDriveLetter E }`,
    `  'guest disk: E: ready'`,
    `}`,
  ].join("\n");
}

function buildGuestDisksStep({ vmName, adminUser, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const user = validateNonEmpty(adminUser, "adminUser");
  if (/["';\r\n`]/.test(String(user))) fail("adminUser", user);
  return {
    name: "guest-disks",
    needsPassword: true,
    check: async () => false,
    run: async (ctx = {}) => {
      await waitForGuestReady({
        runPs: ctx.runPs,
        password: ctx.password,
        name,
        user,
        onLog: ctx.onLog,
        timeoutMs: ctx.guestReadyTimeoutMs,
        intervalMs: ctx.guestReadyIntervalMs,
      });
      const r = await ctx.runPs(guestDisksScript({ vm: name, user }), secretEnv(ctx.password));
      if (r && r.code === 0 && ctx && typeof ctx.onLog === "function") {
        try {
          ctx.onLog("guest disk: E: ready");
        } catch {
          // Logging never breaks provisioning.
        }
      }
      return r;
    },
  };
}

// Guest Remote Desktop: fresh Server leaves RDP off (console-only), so the
// step flips fDenyTSConnections on, opens the firewall group, ensures the
// Remote Desktop service (a manual-start service may never have come up),
// and proves the 3389 listener answers — the admin account can then remote
// in. A set flag with a dead listener parks loudly instead of passing
// silently. Runs after the users exist, before activation reboots the guest
// (Automatic startup keeps it listening across that reboot).
function guestRdpCheckScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  $ts = Get-ItemProperty -Path 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' -Name fDenyTSConnections -ErrorAction SilentlyContinue`,
    `  $fw = Get-NetFirewallRule -DisplayGroup 'Remote Desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' }`,
    `  $ls = Get-NetTCPConnection -LocalPort 3389 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `  if ($ts.fDenyTSConnections -eq 0 -and $fw -and $ls) { 'rdp ready' }`,
    `}`,
  ].join("\n");
}

function guestRdpScript({ vm, user }) {
  const v = validateNonEmpty(vm, "vm");
  if (/["';\r\n`]/.test(String(v))) fail("vm", v);
  const u = validateNonEmpty(user, "adminUser");
  if (/["';\r\n`]/.test(String(u))) fail("adminUser", u);
  return [
    credBlock(q(u)),
    `Invoke-Command -VMName ${q(v)} -Credential $cred -ScriptBlock {`,
    `  Set-ItemProperty -Path 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' -Name fDenyTSConnections -Value 0`,
    `  Enable-NetFirewallRule -DisplayGroup 'Remote Desktop'`,
    `  Set-Service TermService -StartupType Automatic`,
    `  if ((Get-Service TermService).Status -ne 'Running') { Start-Service TermService }`,
    `  $ls = Get-NetTCPConnection -LocalPort 3389 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `  if (-not $ls) { throw 'RDP is not listening on 3389' }`,
    `  'rdp: enabled'`,
    `}`,
  ].join("\n");
}

function buildGuestRdpStep({ vmName, adminUser, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const user = validateNonEmpty(adminUser, "adminUser");
  if (/["';\r\n`]/.test(String(user))) fail("adminUser", user);
  return {
    name: "guest-rdp",
    needsPassword: true,
    check: async (ctx = {}) => {
      const r = await ctx.runPs(guestRdpCheckScript({ vm: name, user }), secretEnv(ctx.password));
      return !!r && r.code === 0 && String(r.stdout || "").includes("rdp ready");
    },
    run: async (ctx = {}) => {
      await waitForGuestReady({
        runPs: ctx.runPs,
        password: ctx.password,
        name,
        user,
        onLog: ctx.onLog,
        timeoutMs: ctx.guestReadyTimeoutMs,
        intervalMs: ctx.guestReadyIntervalMs,
      });
      const r = await ctx.runPs(guestRdpScript({ vm: name, user }), secretEnv(ctx.password));
      if (r && r.code === 0 && ctx && typeof ctx.onLog === "function") {
        try {
          ctx.onLog("rdp: enabled");
        } catch {
          // Logging never breaks provisioning.
        }
      }
      return r;
    },
  };
}

// Library storage move (final empty-VM step): relocate the finished VM to
// `[drive]:\[client]\[server]` via storage migration, keeping the VM
// registration intact (a raw file move would orphan it). Everything is
// validated at build time — drive, segments, VM name, guest IP — so a
// hostile value throws before any spawn and only single-quoted text ever
// reaches powershell.exe. The library target is never overwritten: the
// move script throws naming the folder when it is non-empty. After the
// move the VM state is re-verified Running plus a host-side ping of the
// guest IP, so a failed move parks with the reason instead of quietly
// leaving files in the agent state dir.
function libraryTarget(libraryDrive, client, server) {
  const drive = validateDriveLetter(libraryDrive).toUpperCase();
  const c = validatePathSegment(client, "client");
  const s = validatePathSegment(server, "server");
  return `${drive}:\\${c}\\${s}`;
}

function moveStorageRunScript(vm, dest) {
  return [
    `$dest = ${q(dest)}`,
    `$hit = Get-ChildItem -LiteralPath $dest -Force -ErrorAction SilentlyContinue | Select-Object -First 1`,
    `if ((Test-Path -LiteralPath $dest) -and ($null -ne $hit)) { throw ('library target ' + $dest + ' is not empty; refusing to overwrite') }`,
    `Move-VMStorage -VMName ${q(vm)} -DestinationStoragePath $dest -ErrorAction Stop`,
  ].join("\n");
}

// Same-directory compare for the move check: Hyper-V may report the
// location with different case or trailing backslashes.
function sameDir(a, b) {
  const norm = (s) => String(s).trim().replace(/\\+$/, "").toLowerCase();
  return norm(a) !== "" && norm(a) === norm(b);
}

// Blank-server form of the final step: the two-segment library path
// cannot be formed, so there is nothing to move. A no-op step (not an
// omission) so the run log states the outcome explicitly instead of
// silently skipping it.
function buildMoveStorageSkippedStep(reason) {
  return {
    name: "move-storage",
    check: async () => false,
    run: async (ctx = {}) => {
      if (ctx && typeof ctx.onLog === "function") {
        try {
          ctx.onLog(`move-storage: skipped (${reason})`);
        } catch {
          // Logging never breaks provisioning.
        }
      }
      return { code: 0, stdout: "skipped", stderr: "" };
    },
  };
}

function buildMoveStorageStep({ vmName, libraryDrive, client, server, ip, allowSpaces = false } = {}) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const addr = validateIpv4(ip, "ip");
  const dest = libraryTarget(libraryDrive, client, server);
  return {
    name: "move-storage",
    check: async ({ runPs }) => {
      const r = await runPs(`(Get-VM -Name ${q(name)} -ErrorAction Stop).ConfigurationLocation`);
      return !!r && r.code === 0 && sameDir(String(r.stdout || ""), dest);
    },
    run: async (ctx = {}) => {
      const mv = await ctx.runPs(moveStorageRunScript(name, dest));
      if (mv && typeof mv.code === "number" && mv.code !== 0) {
        const tail = String((mv && mv.stderr) || "")
          .trim()
          .split(/\r?\n/)
          .slice(-5)
          .join("\n")
          .slice(-500);
        throw new Error(`move-storage: Move-VMStorage failed with exit code ${mv.code}${tail ? `: ${tail}` : ""}`);
      }
      const st = await ctx.runPs(vmRunningCheckScript(name));
      if (!st || st.code !== 0 || String(st.stdout || "").trim() !== "True") {
        const got = String((st && st.stdout) || "").trim().split(/\r?\n/).pop() || "unknown";
        throw new Error(`move-storage: VM ${JSON.stringify(name)} is not Running after the move (state=${got})`);
      }
      const ping = await ctx.runPs(`Test-Connection -ComputerName ${q(addr)} -Count 2 -Quiet`);
      if (!ping || ping.code !== 0 || !/^\s*True\s*$/i.test(String(ping.stdout || ""))) {
        throw new Error(`move-storage: guest ${addr} unreachable after the move (Test-Connection failed)`);
      }
      // Claim the target dir for a later vm/delete: without the marker the
      // delete step keeps library VHDs (it cannot tell agent-placed bytes
      // from the operator's). Best-effort — the move already verified, so a
      // marker failure only logs and the delete path stays conservative.
      try {
        const { writeLibraryMarker } = require("./local-state");
        writeLibraryMarker(dest, { vm: name });
      } catch (err) {
        if (ctx && typeof ctx.onLog === "function") {
          try {
            ctx.onLog(`move-storage: library marker not written (${(err && err.message) || err})`);
          } catch {
            // Logging never breaks provisioning.
          }
        }
      }
      if (ctx && typeof ctx.onLog === "function") {
        try {
          ctx.onLog(`storage moved to ${dest}`);
        } catch {
          // Logging never breaks provisioning.
        }
      }
      return ping;
    },
  };
}

// URL image steps for the Empty VM plan: a fetch-image step that lands the
// URL in the image cache (reusing a verified cache, warning when there is
// no checksum — that warning comes from fetchImage itself), then attach.
// The attach path resolves lazily: the just-fetched path wins in-process,
// otherwise the deterministic cache path for the run's image dir (so a
// resume that skips an already-done fetch still attaches the right file).
// ISO images attach as a DVD and the plan parks with a manual-setup note —
// Phase 1 never attempts an unattended install.
// With `unattend` ({adminUser, adminPassword}) the image is first copied
// to a private per-VM disk and the generated answer is injected offline,
// so the shared cache is never mutated; attach then uses the private copy.
function buildImageSteps({ vmName, image, vhdPath, planDestDir, allowSpaces = false, unattend = null, diskGB } = {}) {
  const hasImage = !!image;
  const hasLocal =
    vhdPath !== undefined && vhdPath !== null && String(vhdPath).trim() !== "";
  if (hasImage && hasLocal) {
    throw new Error("invalid image source: url and local path are mutually exclusive");
  }
  if (!hasImage && !hasLocal) {
    // Preserve the legacy missing-input error exactly.
    validatePath(vhdPath);
  }
  if (image && image.kind === "iso") {
    // Unattended setups are rejected upstream; reaching here with one set
    // would silently park, so keep the guard local too.
    if (unattend) {
      throw new Error("invalid adminPassword: unattended setup needs a VHD image, not an ISO");
    }
    const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
    const destDir = planDestDir || DEFAULT_IMAGE_DIR;
    const fetched = { path: null };
    const resolvePath = (ctx = {}) => {
      if (fetched.path) return fetched.path;
      const dir = (ctx && ctx.imageDir) || destDir;
      return require("./os-images").cachePathFor(image.url, dir);
    };
    return defineSteps([
      {
        name: "fetch-image",
        check: async () => false,
        run: async (ctx = {}) => {
          const { fetchImage } = require("./os-images");
          const dir = (ctx && ctx.imageDir) || destDir;
          const result = await fetchImage({
            url: image.url,
            sha256: image.sha256,
            destDir: dir,
            fetchImpl: ctx && typeof ctx.fetchImpl === "function" ? ctx.fetchImpl : globalThis.fetch,
            onLog: ctx && typeof ctx.onLog === "function" ? ctx.onLog : () => {},
            // Generous multi-GB timeout/progress arrive via run ctx (the
            // loopback API sets them); direct plan use leaves them undefined
            // (no cap, default progress cadence).
            timeoutMs: ctx && ctx.fetchTimeoutMs,
            progressBytes: ctx && ctx.fetchProgressBytes,
          });
          fetched.path = result.path;
          return result;
        },
      },
      {
        name: "attach-dvd",
        check: async (ctx = {}) => {
          const iso = validatePath(resolvePath(ctx), "isoPath");
          const r = await ctx.runPs(dvdCheckScript(name));
          return r.code === 0 && String(r.stdout || "").includes(iso);
        },
        run: async (ctx = {}) => {
          const iso = validatePath(resolvePath(ctx), "isoPath");
          return ctx.runPs(attachDvdScript(name, iso));
        },
      },
      {
        name: "manual-setup",
        check: async () => false,
        run: async (ctx = {}) => {
          try {
            if (ctx && typeof ctx.onLog === "function") ctx.onLog(manualSetupNote(name));
          } catch {
            // Logging never breaks the park.
          }
          throw new Error(manualSetupNote(name));
        },
      },
    ]);
  }
  if (!unattend) {
    if (image) {
      const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
      const destDir = planDestDir || DEFAULT_IMAGE_DIR;
      const fetched = { path: null };
      const resolvePath = (ctx = {}) => {
        if (fetched.path) return fetched.path;
        const dir = (ctx && ctx.imageDir) || destDir;
        return require("./os-images").cachePathFor(image.url, dir);
      };
      return defineSteps([
        {
          name: "fetch-image",
          check: async () => false,
          run: async (ctx = {}) => {
            const { fetchImage } = require("./os-images");
            const dir = (ctx && ctx.imageDir) || destDir;
            const result = await fetchImage({
              url: image.url,
              sha256: image.sha256,
              destDir: dir,
              fetchImpl: ctx && typeof ctx.fetchImpl === "function" ? ctx.fetchImpl : globalThis.fetch,
              onLog: ctx && typeof ctx.onLog === "function" ? ctx.onLog : () => {},
              timeoutMs: ctx && ctx.fetchTimeoutMs,
              progressBytes: ctx && ctx.fetchProgressBytes,
            });
            fetched.path = result.path;
            return result;
          },
        },
        {
          name: "attach-vhd",
          check: async (ctx = {}) => {
            const vhd = validatePath(resolvePath(ctx));
            const r = await ctx.runPs(diskCheckScript(name));
            return r.code === 0 && String(r.stdout || "").includes(vhd);
          },
          run: async (ctx = {}) => {
            const vhd = validatePath(resolvePath(ctx));
            return ctx.runPs(attachVhdScript(name, vhd));
          },
        },
      ]);
    }
    return [buildAttachVhdStep({ vmName, vhdPath }, { allowSpaces })];
  }
  // Unattended local/USB path: copy the source to a private per-VM disk
  // named after the VM itself, inject the generated answer offline,
  // attach the private copy. Above-minimum sizing adds a second private
  // file (<vm>-data.vhdx) holding the Data volume, so the data disk can
  // move independently of the OS copy; the OS copy then stays at 128GB.
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  const destDir = planDestDir || DEFAULT_IMAGE_DIR;
  const privateName = privateVhdName(name);
  const resolvePrivate = (ctx = {}) => {
    const dir = (ctx && ctx.imageDir) || destDir;
    return path.join(dir, "private", privateName);
  };
  const totalGB = diskGB === undefined || diskGB === null ? OS_DISK_GB : diskGB;
  const dataBytes = totalGB > OS_DISK_GB ? (totalGB - OS_DISK_GB) * 1024 ** 3 : 0;
  const osDiskGB = dataBytes > 0 ? OS_DISK_GB : diskGB;
  const dataName = privateDataVhdName(name);
  const resolveData = (ctx = {}) => {
    const dir = (ctx && ctx.imageDir) || destDir;
    return path.join(dir, "private", dataName);
  };
  const unattendXml = buildUnattendXml({ adminUser: unattend.adminUser, adminPassword: unattend.adminPassword, computerName: guestComputerName(name) });
  const steps = [];
  if (image) {
    const fetched = { path: null };
    const resolveSource = (ctx = {}) => {
      if (fetched.path) return fetched.path;
      const dir = (ctx && ctx.imageDir) || destDir;
      return require("./os-images").cachePathFor(image.url, dir);
    };
    steps.push({
      name: "fetch-image",
      check: async () => false,
      run: async (ctx = {}) => {
        const { fetchImage } = require("./os-images");
        const dir = (ctx && ctx.imageDir) || destDir;
        const result = await fetchImage({
          url: image.url,
          sha256: image.sha256,
          destDir: dir,
          fetchImpl: ctx && typeof ctx.fetchImpl === "function" ? ctx.fetchImpl : globalThis.fetch,
          onLog: ctx && typeof ctx.onLog === "function" ? ctx.onLog : () => {},
          timeoutMs: ctx && ctx.fetchTimeoutMs,
          progressBytes: ctx && ctx.fetchProgressBytes,
        });
        fetched.path = result.path;
        return result;
      },
    });
    steps.push(...buildUnattendSteps({ vmName: name, resolveSource, resolvePrivate, unattendXml, diskGB: osDiskGB, allowSpaces }));
  } else {
    const vhd = validatePath(vhdPath);
    steps.push(...buildUnattendSteps({ vmName: name, resolveSource: () => vhd, resolvePrivate, unattendXml, diskGB: osDiskGB, allowSpaces }));
  }
  if (dataBytes > 0) {
    steps.push(buildCreateDataDiskStep({ vmName: name, resolveData, dataBytes, allowSpaces }));
  }
  steps.push({
    name: "attach-vhd",
    check: async (ctx = {}) => {
      const vhd = validatePath(resolvePrivate(ctx));
      const r = await ctx.runPs(diskCheckScript(name));
      return r.code === 0 && String(r.stdout || "").includes(vhd);
    },
    run: async (ctx = {}) => {
      const vhd = validatePath(resolvePrivate(ctx));
      return ctx.runPs(attachVhdScript(name, vhd));
    },
  });
  if (dataBytes > 0) {
    steps.push({
      name: "attach-data-disk",
      check: async (ctx = {}) => {
        const data = validatePath(resolveData(ctx));
        const r = await ctx.runPs(diskCheckScript(name));
        return r.code === 0 && String(r.stdout || "").includes(data);
      },
      run: async (ctx = {}) => {
        const data = validatePath(resolveData(ctx));
        return ctx.runPs(attachVhdScript(name, data));
      },
    });
  }
  return defineSteps(steps);
}

// Fixed-shape offline mount/inject/dismount: only the private VHD path is
// interpolated (single-quoted after validatePath). The answer XML arrives
// via $env:UNATTEND_XML. Drive letters come from a T..Z pool so host
// volumes are never touched; temp letters are released before dismount.
function unattendMountScript(childPath, { totalBytes } = {}) {
  const child = q(validatePath(childPath, "privateVhd"));
  const wantBytes = totalBytes === undefined || totalBytes === null ? OS_DISK_BYTES : totalBytes;
  if (!Number.isSafeInteger(wantBytes) || wantBytes <= 0) fail("diskSizeBytes", totalBytes);
  const osBytes = OS_DISK_BYTES;
  const carveData = wantBytes > osBytes;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$child = ${child}`,
    `$wantBytes = ${wantBytes}`,
    `$osBytes = ${osBytes}`,
    ...(carveData
      ? ["if ((Get-Volume -DriveLetter 'E' -ErrorAction SilentlyContinue)) { throw 'drive letter E is in use on the host' }"]
      : []),
    "$sz = (Get-VHD -Path $child -ErrorAction Stop).Size",
    "if ($sz -lt $wantBytes) { Resize-VHD -Path $child -SizeBytes $wantBytes }",
    "Mount-VHD -Path $child | Out-Null",
    "try {",
    "  $disk = Get-DiskImage -ImagePath $child | Get-Disk",
    "  $used = @(Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object { [string]$_.DriveLetter })",
    "  $pool = @('T','U','V','W','X','Y','Z') | Where-Object { $used -notcontains $_ }",
    "  $osDrive = $null",
    "  $added = @()",
    "  foreach ($part in ($disk | Get-Partition)) {",
    "    $vol = $null",
    "    try { $vol = $part | Get-Volume -ErrorAction Stop } catch { continue }",
    "    if (-not $vol -or -not $vol.DriveLetter) {",
    "      if ($pool.Count -eq 0) { throw 'no free drive letter for offline servicing' }",
    "      $letter = $pool[0]; $pool = @($pool | Select-Object -Skip 1)",
    "      $part | Set-Partition -NewDriveLetter $letter | Out-Null",
    "      try { $vol = Get-Volume -DriveLetter $letter -ErrorAction Stop } catch { continue }",
    "      $added += $letter",
    "    }",
    "    if (Test-Path ($vol.DriveLetter + ':\\Windows\\System32\\config\\SOFTWARE')) { $osDrive = $vol.DriveLetter + ':' }",
    "  }",
    "  if (-not $osDrive) { throw 'no Windows volume found' }",
    "  $osLetter = $osDrive.TrimEnd(':')",
    "  $osMax = (Get-PartitionSupportedSize -DriveLetter $osLetter -ErrorAction Stop).SizeMax",
    "  if ($osMax -gt $osBytes) { $osMax = $osBytes }",
    "  if ((Get-Partition -DriveLetter $osLetter -ErrorAction Stop).Size -lt $osMax) { Resize-Partition -DriveLetter $osLetter -Size $osMax }",
    ...(carveData
      ? [
          "  if ($pool.Count -eq 0) { throw 'no free drive letter for offline servicing' }",
          "  $dletter = $pool[0]",
          "  New-Partition -DiskNumber $disk.Number -UseMaximumSize -DriveLetter $dletter | Out-Null",
          "  Format-Volume -DriveLetter $dletter -FileSystem NTFS -NewFileSystemLabel 'Data' -Confirm:$false | Out-Null",
          "  $added += $dletter",
        ]
      : []),
    "  $panther = Join-Path $osDrive 'Windows\\Panther'",
    "  if (-not (Test-Path $panther)) { New-Item $panther -ItemType Directory -Force | Out-Null }",
    "  $dest = Join-Path $panther 'unattend.xml'",
    "  Set-Content -Value $env:UNATTEND_XML -Path $dest -Encoding UTF8",
    "  if ((Get-Item $dest).Length -lt 100) { throw 'unattend.xml write looks empty' }",
    "} finally {",
    "  foreach ($letter in $added) {",
    "    try { Remove-PartitionAccessPath -AccessPath ($letter + ':\\') -ErrorAction Stop } catch { }",
    "  }",
    "  try { Dismount-VHD -Path $child -ErrorAction Stop } catch { throw }",
    "}",
  ].join("\r\n");
}

// Offline answer-file injection into a private per-VM copy: copy the
// source (cache hit or local base — never mutated in place), mount the
// copy, drop the generated unattend.xml into Windows\Panther, dismount.
// The answer travels in $env:UNATTEND_XML, never interpolated into the
// script. Fixed shape: only the private path is interpolated, single-
// quoted after validatePath rejected quotes and separators.
function buildUnattendSteps({ vmName, resolveSource, resolvePrivate, unattendXml, diskGB, allowSpaces = false }) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  void name;
  const totalBytes = (diskGB === undefined || diskGB === null ? OS_DISK_GB : diskGB) * 1024 ** 3;
  return [
    {
      name: "unattend",
      check: async () => false,
      run: async (ctx = {}) => {
        const fs = require("node:fs");
        const src = resolveSource(ctx);
        const dest = validatePath(resolvePrivate(ctx), "privateVhd");
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.copyFile(src, dest);
        const r = await ctx.runPs(unattendMountScript(dest, { totalBytes }), { UNATTEND_XML: unattendXml });
        if (ctx && typeof ctx.onLog === "function") {
          try {
            ctx.onLog("unattend: answer injected into private copy");
          } catch {
            // Logging never breaks provisioning.
          }
        }
        return r;
      },
    },
  ];
}

// Portable data disk: the second VHDX (<vm>-data.vhdx) holding the Data
// volume, so the operator can move it independently of the OS copy. Same
// sanitization as the private OS name, so a resume rebuilds the identical
// path and duplicate VM names still never share a mutable disk.
function privateDataVhdName(vmName) {
  const raw = validateNonEmpty(vmName, "vmName");
  const safe = String(raw).replace(/[/\\:*?"'<>|\x00-\x1f\x7f]/g, "_");
  return `${safe}-data.vhdx`;
}

// Offline data-disk create+format (fixed shape): a Dynamic VHDX (instant,
// no multi-hundred-GB zeroing) at the private path, single GPT partition,
// NTFS labeled 'Data' for the guest-disks step. Drive letters come from a
// T..Z pool so host volumes are never touched; the temp letter is released
// before dismount, mirroring unattendMountScript. A retried run finds the
// labeled volume and only ensures it is letter-free.
function dataDiskCreateScript({ dataPath, dataBytes } = {}) {
  const data = q(validatePath(dataPath, "dataVhd"));
  if (!Number.isSafeInteger(dataBytes) || dataBytes <= 0) fail("dataDiskBytes", dataBytes);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$data = ${data}`,
    `$wantBytes = ${dataBytes}`,
    "if (-not (Test-Path -LiteralPath $data)) { New-VHD -Path $data -Dynamic -SizeBytes $wantBytes | Out-Null }",
    "Mount-VHD -Path $data | Out-Null",
    "try {",
    "  $disk = Get-DiskImage -ImagePath $data | Get-Disk",
    "  $used = @(Get-Volume | Where-Object { $_.DriveLetter } | ForEach-Object { [string]$_.DriveLetter })",
    "  $pool = @('T','U','V','W','X','Y','Z') | Where-Object { $used -notcontains $_ }",
    "  if ($pool.Count -eq 0) { throw 'no free drive letter for offline servicing' }",
    "  $letter = $pool[0]",
    "  $added = $false",
    "  if ($disk.PartitionStyle -eq 'RAW') {",
    "    $disk | Initialize-Disk -PartitionStyle GPT | Out-Null",
    "    $disk | New-Partition -UseMaximumSize -DriveLetter $letter | Out-Null",
    "    Format-Volume -DriveLetter $letter -FileSystem NTFS -NewFileSystemLabel 'Data' -Confirm:$false | Out-Null",
    "    $added = $true",
    "  } else {",
    "    $v = Get-Volume -FileSystemLabel 'Data' -ErrorAction SilentlyContinue | Select-Object -First 1",
    "    if (-not $v) { throw 'data disk has no Data volume' }",
    "    if (-not $v.DriveLetter) { $v | Get-Partition | Set-Partition -NewDriveLetter $letter | Out-Null; $added = $true }",
    "    else { $letter = [string]$v.DriveLetter }",
    "  }",
    "} finally {",
    "  if ($added) { try { Remove-PartitionAccessPath -AccessPath ($letter + ':\\') -ErrorAction Stop } catch { } }",
    "  try { Dismount-VHD -Path $data -ErrorAction Stop } catch { throw }",
    "}",
  ].join("\r\n");
}

function buildCreateDataDiskStep({ vmName, resolveData, dataBytes, allowSpaces = false } = {}) {
  const name = allowSpaces ? validateSpacedName(vmName) : validateName(vmName);
  void name;
  return {
    name: "create-data-disk",
    check: async (ctx = {}) => {
      const p = validatePath(resolveData(ctx), "dataVhd");
      const r = await ctx.runPs(`Test-Path -LiteralPath ${q(p)}`);
      return !!r && r.code === 0 && /^\s*True\s*$/i.test(String(r.stdout || ""));
    },
    run: async (ctx = {}) => {
      const p = validatePath(resolveData(ctx), "dataVhd");
      return ctx.runPs(dataDiskCreateScript({ dataPath: p, dataBytes }));
    },
  };
}

// Client-networking create path: the form posts three-part name fields and
// the composed "client - server - ip" name is validated against a live
// inventory snapshot before any PowerShell runs. Legacy single-name fields
// keep working when no inventory is passed (existing tests pin that path).
function isNewSwitchFlag(v) {
  return v === true || v === 1 || v === "true" || v === "on" || v === "1";
}

// validateClientNetwork requires a non-blank switchName even for a fresh
// switch, so the form's new-switch name field maps into switchName here
// (dropdown "__new__" + typed name -> typed name with isNewSwitch).
// Newness is derived server-side: a truthy client flag never overrides an
// inventory hit — an existing name is always treated as an existing switch
// so group-match still applies (spec anti-goal: cross-client attach).
function resolveClientSwitch(answers, inventory) {
  const pickedNew = answers.switchName === "__new__" || isNewSwitchFlag(answers.isNewSwitch);
  let resolved;
  if (!pickedNew) resolved = { switchName: answers.switchName, isNewSwitch: false };
  else {
    const typed = typeof answers.newSwitchName === "string" ? answers.newSwitchName.trim() : "";
    if (typed !== "") resolved = { switchName: typed, isNewSwitch: true };
    else if (typeof answers.switchName === "string" && answers.switchName !== "__new__" && answers.switchName.trim() !== "") {
      resolved = { switchName: answers.switchName, isNewSwitch: true };
    } else resolved = { switchName: "", isNewSwitch: true };
  }
  if (resolved.isNewSwitch && inventory && Array.isArray(inventory.switches)) {
    const raw = resolved.switchName;
    const trimmed = typeof raw === "string" ? raw.trim() : raw;
    if (inventory.switches.includes(raw) || inventory.switches.includes(trimmed)) {
      return { switchName: raw, isNewSwitch: false };
    }
  }
  return resolved;
}

function hasClientFields(answers) {
  return answers.client !== undefined || answers.ip !== undefined || answers.customer !== undefined || answers.customerMode !== undefined;
}

// Customer dropdown mapping: an existing `customer` value maps onto
// `client`; `customerMode: "new"` (or `customer: "__new__"`) keeps the typed
// `client` (new-customer name) and flows through the existing new-switch
// path. No new validation rules — the composed name still goes through
// validateClientNetwork unchanged.
function effectiveClient(answers) {
  if (answers.customerMode === "new") return answers.client;
  if (typeof answers.customer === "string" && answers.customer !== "" && answers.customer !== "__new__") return answers.customer;
  return answers.client;
}

// Whether a POST must consult live inventory before building: only modes
// carrying three-part client fields. Legacy single-name posts never query.
function requiresInventory(mode, answers = {}) {
  if (mode === "empty") return hasClientFields(answers);
  if (mode === "ad-rds") return answers.client !== undefined || answers.customer !== undefined || answers.customerMode !== undefined;
  return false;
}

// Resume-safe: a re-validated run must not flag its own already-created VM
// as a duplicate. The start handler persists the composed name(s) into the
// saved answers, so those names are filtered out of the snapshot here.
function withoutSelf(inventory, names) {
  const self = new Set(names.filter((n) => typeof n === "string" && n !== ""));
  if (self.size === 0) return inventory;
  return {
    switches: inventory.switches,
    vms: (inventory.vms || []).filter((v) => !v || !self.has(v.name)),
  };
}

function buildProvisionPlan(mode, answers = {}, inventory) {
  if (mode === "switch") {
    const switchName = validateName(answers.switchName, "switchName");
    return { mode, params: { switchName }, steps: defineSteps([buildSwitchStep(switchName)]) };
  }
  if (mode === "empty") {
    const osSource = normalizeOsSource(answers.osSource);
    const image = osSource === "url" ? resolveUrlImage(answers) : null;
    // The form always posts every image field, so a custom URL typed
    // earlier lingers when the operator switches back to Local. The radio
    // is the intent: non-selected source fields are ignored, never
    // rejected, or a stale box bricks every Local submit until cleared.
    // Unattended setup is armed by an admin password: the agent generates
    // the answer file itself (no URL is ever fetched), injects it into a
    // private per-VM copy, and — scoped only — finishes with a guest
    // networking step. Secrets stay in memory; sanitizeAnswers strips them
    // before anything is persisted.
    const adminPassword =
      typeof answers.adminPassword === "string" && answers.adminPassword !== ""
        ? validateNonEmpty(answers.adminPassword, "adminPassword")
        : null;
    let adminUser = "administrator";
    if (answers.adminUser !== undefined && answers.adminUser !== null && String(answers.adminUser) !== "") {
      adminUser = validateNonEmpty(answers.adminUser, "adminUser");
    }
    if (image && image.kind === "iso" && adminPassword) {
      throw new Error("invalid adminPassword: unattended setup needs a VHD image, not an ISO (ISO boots to manual setup)");
    }
    const unattend = adminPassword ? { adminUser, adminPassword } : null;
    if (inventory !== undefined && inventory !== null && hasClientFields(answers)) {
      const { switchName, isNewSwitch } = resolveClientSwitch(answers, inventory);
      // Late require: clientnet requires this module back for validateIpv4,
      // so the lookup happens at call time when both are fully loaded.
      const { validateClientNetwork } = require("./clientnet");
      const scoped = withoutSelf(inventory, [answers.vmName]);
      const { vmName } = validateClientNetwork({
        client: effectiveClient(answers),
        server: answers.server,
        ip: answers.ip,
        switchName,
        isNewSwitch,
        inventory: scoped,
      });
      const memory = answers.memory === undefined || answers.memory === "" ? "4GB" : answers.memory;
      const params = { ...answers, vmName, switchName };
      if (adminPassword) params.adminUser = adminUser;
      // Activation key for the guest-activate step below: validated 5x5
      // (400 before any spawn), defaulting to the Datacenter GVLK when the
      // field was left blank. In-memory only — sanitizeAnswers strips it
      // before anything is persisted. Without an activation step no key
      // rides the plan, not even a caller-supplied raw one.
      if (adminPassword) params.productKey = validateProductKey(answers.productKey) || DEFAULT_PRODUCT_KEY;
      else delete params.productKey;
      // Private-disk size in GB (C: is always grown to OS_DISK_GB, the
      // remainder becomes the guest E: drive). Defaults to the 128 minimum;
      // without an admin password there is no private copy to resize, so a
      // size above the minimum is rejected instead of touching shared
      // cache (an absent or default-128 value is a harmless no-op).
      if (adminPassword) {
        const rawDisk = answers.diskSizeGB;
        params.diskSizeGB =
          rawDisk === undefined || rawDisk === null || String(rawDisk).trim() === "" ? OS_DISK_GB : validateDiskSizeGB(rawDisk);
      } else {
        const rawDisk = answers.diskSizeGB;
        const gb =
          rawDisk === undefined || rawDisk === null || String(rawDisk).trim() === "" ? OS_DISK_GB : validateDiskSizeGB(rawDisk);
        if (gb > OS_DISK_GB) {
          throw new Error("invalid diskSizeGB: above-minimum sizing needs adminPassword (private per-VM copy)");
        }
        delete params.diskSizeGB;
      }
      // Guest support logins for the step below: explicit list wins,
      // otherwise the default pair. Usernames persist in params (not
      // secret); the per-user random passwords are generated at run time
      // and never persisted. Without guest steps no list rides the plan.
      if (adminPassword) {
        const parsedUsers = parseGuestUsers(answers.guestUsers);
        params.guestUsers = parsedUsers.length > 0 ? parsedUsers : [...DEFAULT_GUEST_USERS];
      } else delete params.guestUsers;
      const steps = [
        buildSwitchStep(switchName),
        buildNewVmStep({ vmName, memory, switchName }, { allowSpaces: true }),
      ];
      // Dynamic memory on by default (client flow only): answers.dynamicMemory
      // (form checkbox, checked) or legacy answers.dynamic; absent means on.
      // Falsy/off omits the step (static RAM from New-VM alone).
      const dynFlag =
        answers.dynamicMemory !== undefined
          ? answers.dynamicMemory
          : answers.dynamic !== undefined
            ? answers.dynamic
            : true;
      const memStep = buildMemoryStep({ vmName, memory, dynamic: dynFlag, allowSpaces: true });
      if (memStep) steps.push(memStep);
      if (image) {
        steps.push(
          ...buildImageSteps({ vmName, image, planDestDir: answers.imageDir, allowSpaces: true, unattend, diskGB: params.diskSizeGB })
        );
        if (image.kind === "iso") params.manualSetup = manualSetupNote(vmName);
      } else if (answers.vhdPath !== undefined && answers.vhdPath !== null && String(answers.vhdPath).trim() !== "") {
        steps.push(
          ...buildImageSteps({
            vmName,
            vhdPath: answers.vhdPath,
            planDestDir: answers.imageDir,
            allowSpaces: true,
            unattend,
            diskGB: params.diskSizeGB,
          })
        );
      }
      if (adminPassword) {
        steps.push(buildStartVmStep({ vmName, allowSpaces: true }));
        const guestIp = String(answers.ip).trim();
        const gateway = gatewayFor(guestIp);
        steps.push(buildHostNetStep({ switchName, gateway }));
        steps.push(buildGuestNetStep({ vmName, ip: guestIp, gateway, adminUser, allowSpaces: true }));
        // No Data volume exists at exactly 128 GB (the offline carve is
        // skipped), so there is nothing to letter — the guest-disks step
        // only runs when the disk was actually grown beyond the OS size.
        if ((params.diskSizeGB || OS_DISK_GB) > OS_DISK_GB) {
          steps.push(buildGuestDisksStep({ vmName, adminUser, allowSpaces: true }));
        }
        steps.push(buildGuestUsersStep({ vmName, adminUser, users: params.guestUsers, allowSpaces: true }));
        steps.push(buildGuestRdpStep({ vmName, adminUser, allowSpaces: true }));
        steps.push(buildGuestActivateStep({ vmName, adminUser, allowSpaces: true }));
        // Finished VMs live on the library drive: missing/unusable drive
        // or path segments fail loudly here, before any spawn. A blank
        // server cannot form the two-segment library path, so the move is
        // skipped with an explicit log line instead of breaking a
        // formerly-valid shape (the VM stays where it was built).
        const rawClient = effectiveClient(answers);
        const rawServer = typeof answers.server === "string" ? answers.server.trim() : answers.server;
        if (rawServer === undefined || rawServer === null || String(rawServer) === "") {
          steps.push(buildMoveStorageSkippedStep("no server segment; VM stays in the agent state dir"));
        } else {
          steps.push(
            buildMoveStorageStep({
              vmName,
              libraryDrive: typeof answers.libraryDrive === "string" ? answers.libraryDrive.trim() : answers.libraryDrive,
              client: typeof rawClient === "string" ? rawClient.trim() : rawClient,
              server: rawServer,
              ip: guestIp,
              allowSpaces: true,
            })
          );
        }
      }
      return { mode, params, steps: defineSteps(steps) };
    }
    const switchName = validateName(answers.switchName, "switchName");
    const legacyParams = { ...answers };
    if (adminPassword) legacyParams.adminUser = adminUser;
    const legacySteps = [
      buildSwitchStep(switchName),
      buildNewVmStep({ vmName: answers.vmName, memory: answers.memory, switchName }),
    ];
    if (image) {
      legacySteps.push(
        ...buildImageSteps({ vmName: answers.vmName, image, planDestDir: answers.imageDir, unattend })
      );
      if (image.kind === "iso") legacyParams.manualSetup = manualSetupNote(answers.vmName);
    } else {
      legacySteps.push(
        ...buildImageSteps({ vmName: answers.vmName, vhdPath: answers.vhdPath, planDestDir: answers.imageDir, unattend })
      );
    }
    return {
      mode,
      params: legacyParams,
      steps: defineSteps(legacySteps),
    };
  }
  if (mode === "ad-rds") {
    let switchName;
    let adVm;
    let rdsVm;
    let adIp;
    let rdsIp;
    if (inventory !== undefined && inventory !== null && (answers.client !== undefined || answers.customer !== undefined || answers.customerMode !== undefined)) {
      const resolved = resolveClientSwitch(answers, inventory);
      const { validateClientNetwork } = require("./clientnet");
      const scoped = withoutSelf(inventory, [answers.adVm, answers.rdsVm]);
      const clientForValidation = effectiveClient(answers);
      const adServer =
        answers.adServer !== undefined && String(answers.adServer).trim() !== "" ? answers.adServer : "AD";
      const rdsServer =
        answers.rdsServer !== undefined && String(answers.rdsServer).trim() !== "" ? answers.rdsServer : "RDS";
      const adTrimmedIp = answers.adIp === undefined || answers.adIp === null ? answers.adIp : String(answers.adIp).trim();
      const rdsTrimmedIp = answers.rdsIp === undefined || answers.rdsIp === null ? answers.rdsIp : String(answers.rdsIp).trim();
      adVm = validateClientNetwork({
        client: clientForValidation,
        server: adServer,
        ip: adTrimmedIp,
        switchName: resolved.switchName,
        isNewSwitch: resolved.isNewSwitch,
        inventory: scoped,
      }).vmName;
      // Intra-batch collision: the RDS entry is checked against the snapshot
      // PLUS the AD entry, so adIp === rdsIp fails as a duplicate naming the
      // AD VM instead of slipping through two clean per-entry checks.
      const scopedForRds = {
        switches: scoped.switches,
        vms: [...(scoped.vms || []), { name: adVm, switchName: resolved.switchName, ips: [adTrimmedIp] }],
      };
      rdsVm = validateClientNetwork({
        client: clientForValidation,
        server: rdsServer,
        ip: rdsTrimmedIp,
        switchName: resolved.switchName,
        isNewSwitch: resolved.isNewSwitch,
        inventory: scopedForRds,
      }).vmName;
      switchName = validateName(resolved.switchName, "switchName");
      adIp = adTrimmedIp;
      rdsIp = rdsTrimmedIp;
    } else {
      switchName = validateName(answers.switchName, "switchName");
      adVm = validateName(answers.adVm || "AD");
      rdsVm = validateName(answers.rdsVm || "RDS");
      adIp = validateIpv4(answers.adIp, "adIp");
      rdsIp = validateIpv4(answers.rdsIp, "rdsIp");
    }
    const domain = validateDomain(answers.domain);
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
// saved state): guest steps receive them through the run context. The
// product key and per-user passwords ride HYPERV_PRODUCT_KEY /
// HYPERV_GUEST_USERS only when provided (existing one-arg callers are
// unchanged).
function secretEnv(password, productKey, usersJson) {
  if (password === undefined) return undefined;
  const env = { HYPERV_GUEST_PASSWORD: String(password) };
  if (productKey !== undefined && productKey !== null && String(productKey) !== "") {
    env.HYPERV_PRODUCT_KEY = String(productKey);
  }
  if (usersJson !== undefined && usersJson !== null && String(usersJson) !== "") {
    env.HYPERV_GUEST_USERS = String(usersJson);
  }
  return env;
}

async function runProvision(plan, { runPs = defaultRunPs, onLog = () => {}, secrets = {}, fetchImpl, imageDir, fetchTimeoutMs, fetchProgressBytes, guestReadyTimeoutMs, guestReadyIntervalMs } = {}, state = {}) {
  const log = (line) => onLog(String(line));
  if (plan.steps.some((s) => s.needsPassword) && !secrets.adminPassword) {
    throw new Error("missing adminPassword for guest steps (not stored, provide it to run)");
  }
  // The plan always supplies the default (params.productKey), so a cleared
  // form field still activates with the GVLK; only a keyless hand-built
  // plan with no secret fails here, mirroring the adminPassword check.
  const planKey = plan && plan.params ? plan.params.productKey : undefined;
  const productKey = secrets.productKey || planKey;
  if (plan.steps.some((s) => s.needsProductKey) && !productKey) {
    throw new Error("missing productKey for guest steps (not stored, provide it to run)");
  }
  const wrapped = plan.steps.map((s) => ({
    name: s.name,
    check: async () => {
      const ok = await s.check({ runPs, onLog: log, fetchImpl, imageDir, fetchTimeoutMs, fetchProgressBytes });
      log(ok ? `[skip] ${s.name} already done` : `[run] ${s.name}`);
      return ok;
    },
    run: async () => {
      const r = await s.run({ runPs, password: secrets.adminPassword, productKey, onLog: log, fetchImpl, imageDir, fetchTimeoutMs, fetchProgressBytes, guestReadyTimeoutMs, guestReadyIntervalMs });
      if (r && typeof r.code === "number" && r.code !== 0) {
        // Parked runs used to log only the step name, discarding the
        // PowerShell stderr — diagnosis needed host-side forensics. Keep
        // the tail (capped; scripts never interpolate secrets) in both
        // the live log and the thrown message runSteps now preserves.
        const tail = String((r && r.stderr) || "")
          .trim()
          .split(/\r?\n/)
          .slice(-5)
          .join("\n")
          .slice(-500);
        const msg = `step ${s.name} failed with exit code ${r.code}${tail ? `: ${tail}` : ""}`;
        log(msg);
        throw new Error(msg);
      }
      log(`[ok] ${s.name}`);
    },
  }));
  const result = await require("./steps").runSteps(defineSteps(wrapped), state);
  if (!result.done) {
    const err = result.error ? `: ${String(result.error).slice(-500)}` : "";
    log(`[parked] failed at ${plan.steps[result.failedStep].name}${err}`);
  }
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
  requiresInventory,
  runProvision,
  defaultRunPs,
  secretEnv,
  validateName,
  validateMemory,
  validatePath,
  validateIpv4,
  validateDomain,
  validateImageUrl,
  validateProductKey,
  DEFAULT_PRODUCT_KEY,
  PRODUCT_KEY_RE,
  validateGuestUser,
  parseGuestUsers,
  randomGuestPassword,
  DEFAULT_GUEST_USERS,
  validateDiskSizeGB,
  OS_DISK_GB,
  escapeXml,
  validateComputerName,
  guestComputerName,
  buildUnattendXml,
  unattendMountScript,
  privateVhdName,
  E_MEMORY_GB,
  deriveVcpu,
  vmCreateScript,
  buildNewVmStep,
  buildMemoryStep,
  gatewayFor,
  validateTimeZoneId,
  guestReadyScript,
  waitForGuestReady,
  guestNetScript,
  guestRenameScript,
  buildGuestNetStep,
  guestUsersScript,
  buildGuestUsersStep,
  guestDisksScript,
  buildGuestDisksStep,
  guestRdpCheckScript,
  guestRdpScript,
  buildGuestRdpStep,
  privateDataVhdName,
  dataDiskCreateScript,
  buildCreateDataDiskStep,
  buildGuestActivateStep,
  guestRebootScript,
  buildHostNetStep,
  buildMoveStorageStep,
  buildMoveStorageSkippedStep,
  validateDriveLetter,
  validatePathSegment,
  q,
  hostNetCheckScript,
  hostNetRunScript,
  credBlock,
};
