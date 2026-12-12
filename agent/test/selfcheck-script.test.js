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

test("agent VHD comes from the agent images dir, only the throwaway child uses TEMP", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  for (const needle of ["images", "os-images.json", "custom-image-urls.json", "AgentDir"]) {
    assert.ok(src.includes(needle), `self-check locates agent state: ${needle}`);
  }
  const tempUses = src.split("\n").filter((l) => l.includes("GetTempPath"));
  assert.ok(tempUses.length > 0, "throwaway differencing child lives in TEMP");
  assert.ok(
    tempUses.every((l) => l.includes("selfcheck-")),
    "TEMP is only for the self-named differencing child, never the agent VHD"
  );
});

test("prepares a differencing child and injects unattend offline", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // The shared agent cache must never be mutated (a changed cache poisons
  // later provisions), so the test boots a differencing child and injects
  // the answer file offline with the operator's own method (Panther dir).
  for (const needle of ["New-VHD", "Differencing", "ParentPath", "Mount-VHD", "Dismount-VHD", "Panther", "UnattendXmlUrl"]) {
    assert.ok(src.includes(needle), `self-check offline prep: ${needle}`);
  }
});

test("requires the guest password when unattend is enabled", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(
    src.includes("-GuestPassword is required when -UnattendXmlUrl is set"),
    "unattend-enabled runs fail fast unless -GuestPassword matches the answer file"
  );
});

test("wires guest and host IPs plus ICMP for ping", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  for (const needle of ["New-NetIPAddress", "ICMPv4", "vEthernet"]) {
    assert.ok(src.includes(needle), `self-check networking: ${needle}`);
  }
});

test("drives the agent API instead of provisioning directly", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // Full-line comments stripped: prose may name the cmdlets, code may not.
  const code = src.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.ok(!/(^|[\s;{&(])New-VM([\s\r\n]|$)/m.test(code), "no direct New-VM: the test VM comes from POST /provision/start");
  assert.ok(!/(^|[\s;{&(])New-VMSwitch([\s\r\n]|$)/m.test(code), "no direct New-VMSwitch: the test switch comes from POST /provision/start");
  assert.ok(!/(^|[\s;{&(])Start-VM([\s\r\n]|$)/m.test(code), "no direct Start-VM: power-on goes through POST /ops/power");
  for (const needle of ["provision/start", "provision/status", "suggest-range", "provision.url", "/ops/power"]) {
    assert.ok(src.includes(needle), `self-check drives the agent API: ${needle}`);
  }
});

test("verifies read-only and cleans up harness-side", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // The agent API intentionally has no delete endpoints, so removing the
  // test VM/switch is harness-side; everything else asserted here is a read.
  for (const needle of ["Get-VM", "Remove-VM", "Remove-VMSwitch", "Test-Connection", "Heartbeat"]) {
    assert.ok(src.includes(needle), `self-check loop: ${needle}`);
  }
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

test("self-check covers the full loop and always cleans up", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  for (const needle of [
    "provision/start",
    "/ops/power",
    "Stop-VM",
    "Remove-VM",
    "Remove-VMSwitch",
    "Test-Connection",
    "selfcheck-report",
  ]) {
    assert.ok(src.includes(needle), `self-check contains ${needle}`);
  }
  assert.ok(/try\s*\{[\s\S]*\}\s*finally\s*\{/.test(src), "cleanup runs in a finally block");
});
