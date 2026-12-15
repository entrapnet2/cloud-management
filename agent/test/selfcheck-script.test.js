"use strict";

// Static regression tests for scripts/Test-AgentSelfCheck.ps1 (no pwsh on
// CI/Linux, so the contract is pinned by reading the script text).
//
// Regression: ReportPath defaulted via $MyInvocation.MyCommand.Path inside
// the param() block. Default values evaluate in the *caller's* scope, and
// an interactive console has no Path — launching the script from a
// prompt died with "Cannot bind argument to parameter 'Path' because it
// is null" before doing anything. $PSScriptRoot is set when the script
// starts, before parameter binding, so it works everywhere.
//
// The self-check is a pure agent-API client: every mutation goes through
// the loopback HTTP API (provision, vm/status, vm/ping, vm/delete,
// switches/delete, switches/host-address). No Hyper-V or guest-network
// cmdlet may appear in code lines — full-line comments are stripped before
// the check, so prose may name them but code may not.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "Test-AgentSelfCheck.ps1");

function paramBlock(src) {
  const start = src.indexOf("param(");
  assert.ok(start !== -1, "script has a param block");
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "(") depth += 1;
    if (src[i] === ")") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced param block");
}

// Full-line comments stripped: prose may name the cmdlets, code may not.
function codeLines(src) {
  return src.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
}

test("self-check defaults resolve when launched from a console", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(!paramBlock(src).includes("$MyInvocation"), "param defaults use nothing caller-scoped");
  assert.ok(src.includes("$PSScriptRoot"), "script locates its own folder via $PSScriptRoot");
});

test("param defaults need no engine variables", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  const block = paramBlock(src);
  assert.ok(!block.includes("$MyInvocation"), "param defaults evaluate in the caller's scope: no $MyInvocation");
  assert.ok(!block.includes("$PSScriptRoot"), "param defaults evaluate before script scope exists: no $PSScriptRoot (empty on some hosts)");
});

test("script dir resolves with fallbacks in the body", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  const body = src.slice(src.indexOf("param(") === -1 ? 0 : paramBlock(src).length);
  assert.ok(body.includes("$PSScriptRoot"), "prefers $PSScriptRoot when the host provides it");
  assert.ok(body.includes("Get-Location"), "falls back to the current directory when the host provides nothing");
});

test("drives the agent API instead of provisioning directly", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  const code = codeLines(src);
  for (const needle of [
    "New-VM",
    "New-VMSwitch",
    "Start-VM",
    "Get-VM",
    "Mount-VHD",
    "Dismount-VHD",
    "New-VHD",
    "Get-Disk",
    "Get-Volume",
    "New-NetIPAddress",
    "Get-NetIPAddress",
    "Get-NetAdapter",
    "Remove-NetIPAddress",
    "New-NetFirewallRule",
    "Set-Partition",
    "Stop-VM",
    "Remove-VM",
    "Test-Connection",
    "Invoke-Command",
  ]) {
    assert.ok(!code.includes(needle), `no direct ${needle}: every mutation goes through the agent API`);
  }
  for (const needle of [
    "provision/start",
    "provision/status",
    "suggest-range",
    "provision.url",
    "/ops/vm/status",
    "/ops/vm/ping",
    "/ops/vm/delete",
    "/ops/switches/delete",
    "/ops/switches/host-address",
    "adminUser",
    "deleteDisk",
  ]) {
    assert.ok(src.includes(needle), `self-check drives the agent API: ${needle}`);
  }
});

test("auto-generates the guest password when not passed", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(
    !src.includes("-GuestPassword is required (pass the Administrator password on every run)"),
    "no fail-fast throw: missing -GuestPassword auto-generates instead"
  );
  assert.ok(
    src.includes("RandomNumberGenerator") || src.includes("RNGCryptoServiceProvider") || src.includes("Get-Random"),
    "script generates a random guest password when none is passed"
  );
});

test("passes guest credentials as provision answer fields", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(src.includes("adminUser"), "guest user is posted as the adminUser answer");
  assert.ok(src.includes("adminPassword"), "guest password is posted as the adminPassword answer");
  assert.ok(
    /adminPassword\s*=\s*\$GuestPassword/.test(src),
    "-GuestPassword travels only as the adminPassword answer, never a local credential"
  );
});

test("has no unattend-URL mechanism", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(!src.includes("UnattendXmlUrl"), "no UnattendXmlUrl param or reference anywhere");
});

test("proves the logon from the run log", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(
    src.includes("guest hostname:"),
    "the provision run log must carry the agent's guest hostname proof"
  );
});

test("treats a 404 status as an absent leftover", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(src.includes("404"), "leftover guard treats 404 from /ops/vm/status as absent");
});

test("status polls bypass the machine proxy for loopback", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // Loopback must never go through a corporate proxy/PAC: bypass it around
  // API calls (download keeps the system proxy via BITS, untouched here).
  assert.ok(src.includes("DefaultWebProxy"), "API calls override the default proxy");
  assert.ok(src.includes("BypassProxyOnLocal"), "loopback bypasses the proxy");
});

test("status polls escape the id and log value lengths", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // Unprintable characters in a runtime value break System.Uri parsing
  // while looking identical in the log; escaping plus logged lengths
  // make them visible instead of a mystery "Invalid URI".
  assert.ok(src.includes("EscapeDataString([string]$Id)"), "poll id is escaped when building the status URL");
  assert.ok(/base len/.test(src) && /id len/.test(src), "poll logs base/id lengths for diagnosis");
});

test("API failures log the exact URL and exception type", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // The status poll is the only call with a query string; on failure it
  // must print the exact URL it sent, not just the exception message.
  assert.ok(src.includes("FullyQualifiedErrorId"), "failure text names the error id");
  assert.ok(/status check HTTP.*\$StatusUrl/.test(src), "status-check line includes the polled URL");
});

test("self-check script is pure ASCII (host codepage safety)", () => {
  // Break caught on-host: PowerShell 5.1 decodes a BOM-less script with the
  // system codepage, so a UTF-8 em-dash inside a string literal became
  // U+201D (a string delimiter to the tokenizer), terminated the string
  // early, and cascaded into 7 bogus parse errors. ASCII-only is immune.
  const raw = fs.readFileSync(SCRIPT);
  assert.ok(!/[^\x00-\x7F]/.test(raw.toString("binary")), "no non-ASCII bytes anywhere in the script");
});

test("failure captures troubleshooting evidence into the report", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(/function Write-Evidence/i.test(src), "evidence bundle is a function");
  assert.ok(src.includes("/ops/vm/status"), "evidence records guest status");
  assert.ok(src.includes("/ops/vm/ping"), "evidence attempts a host-side ping probe");
  assert.ok(src.includes("/ops/switches"), "evidence records the switch list");
  assert.ok(src.includes("upgrade.log") || src.includes("agent-*.log"), "evidence includes the agent log tail");
});

test("evidence uses the captured run log instead of refetching over HTTP", () => {
  // Break caught on-host: the refetch built an invalid URI and the whole
  // run-log section was lost. Capturing during the polls has no URL in it.
  const src = fs.readFileSync(SCRIPT, "utf8");
  const ev = src.slice(src.indexOf("function Write-Evidence"), src.indexOf("function Wait-AgentRun"));
  assert.ok(ev.includes("EvLastLog"), "evidence prints the log captured during the run");
  assert.ok(!ev.includes("/provision/status"), "evidence performs no HTTP refetch of its own");
});

test("self-check prints guest logins to console, never the report file", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  const i = src.indexOf("^guest login:");
  assert.ok(i !== -1, "reads guest login lines from the run log");
  const win = src.slice(i, i + 500);
  assert.ok(win.includes("Write-Host"), "logins go to the console for the handover email");
  assert.ok(!win.includes("Add-Content") && !win.includes("Set-Content"), "logins are never written to the report file");
});

test("NoCleanup keeps the VM and switch for post-mortem debugging", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(/\[switch\]\$NoCleanup/.test(src.replace(/\s+/g, "")), "-NoCleanup switch declared");
  const finallyBlock = src.slice(src.indexOf("} finally {"));
  assert.ok(finallyBlock.includes("$NoCleanup"), "cleanup honors -NoCleanup");
});

test("cleanup deletes a half-provisioned VM even when provision failed", () => {
  // Break caught: cleanup gated the VM delete on $createdVm, which is only
  // set after a fully successful provision — a parked run left its VM
  // behind, and the switch delete then failed with "switch in use by VMs".
  const src = fs.readFileSync(SCRIPT, "utf8");
  const finallyBlock = src.slice(src.indexOf("} finally {"));
  assert.ok(finallyBlock.includes("/ops/vm/status"), "cleanup probes whether the test VM exists");
  assert.ok(finallyBlock.includes("/ops/vm/delete"), "cleanup removes the test VM");
  assert.ok(!/\$createdVm/.test(finallyBlock), "cleanup must not depend on the provision-success flag ($createdVm stays false when the run parks)");
});

test("self-check covers the full loop and always cleans up", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  for (const needle of [
    "provision/start",
    "/ops/vm/status",
    "/ops/vm/ping",
    "/ops/vm/delete",
    "/ops/switches/delete",
    "/ops/switches/host-address",
    "deleteDisk",
    "selfcheck-report",
  ]) {
    assert.ok(src.includes(needle), `self-check contains ${needle}`);
  }
  assert.ok(/try\s*\{[\s\S]*\}\s*finally\s*\{/.test(src), "cleanup runs in a finally block");
});

test("self-check probes the RDP handshake through the agent", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(src.includes("/ops/vm/port"), "RDP probe goes through the agent API, never a local socket");
  assert.ok(src.includes("rdp-3389"), "RDP result row in the summary table");
  assert.ok(src.includes("rdp: enabled"), "run log must prove the guest enabled RDP before probing");
});

test("self-check covers the NSG forward round trip and cleans up", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(src.includes("/ops/vm/nat"), "test forward added through the agent");
  assert.ok(src.includes("/ops/vm/nsg/sync"), "NSG sync exercised end to end");
  assert.ok(src.includes("/ops/vm/nat/delete"), "test forward removed in cleanup");
  const addAt = src.indexOf("/ops/vm/nat\"");
  assert.ok(addAt >= 0, "forward add present");
  const syncAt = src.indexOf("/ops/vm/nsg/sync\"");
  assert.ok(syncAt > addAt, "sync runs after the forward exists");
});
