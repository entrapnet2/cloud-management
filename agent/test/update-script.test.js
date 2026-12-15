"use strict";

// Static regression tests for scripts/Update-AgentExe.ps1 (no pwsh on
// CI/Linux, so the contract is pinned by reading the script text).
//
// The script is the standalone alternative to the agent's self-update
// button: same release contract (continuous tag, versioned zips,
// SHA256SUMS.txt), same safety order (hash -> verify-boot -> stop ->
// swap with .bak rollback -> pending marker -> start -> health check).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "Update-AgentExe.ps1");

function src() {
  return fs.readFileSync(SCRIPT, "utf8");
}

test("updater script is pure ASCII (host codepage safety)", () => {
  const raw = fs.readFileSync(SCRIPT);
  assert.ok(!/[^\x00-\x7F]/.test(raw.toString("binary")), "no non-ASCII bytes anywhere in the script");
});

test("requires admin and PowerShell 5.1", () => {
  const s = src();
  assert.ok(s.includes("#Requires -RunAsAdministrator"), "task stop/start needs elevation");
  assert.ok(s.includes("#Requires -Version 5.1"), "runs on stock Windows PowerShell");
});

test("uses the same release contract as the agent updater", () => {
  const s = src();
  assert.ok(s.includes("releases/tags/continuous"), "continuous release tag");
  assert.ok(s.includes("hyperv-agent-(\\d+)\\.(\\d+)\\.zip"), "versioned zip asset pattern");
  assert.ok(s.includes("SHA256SUMS.txt"), "checksum asset required");
  assert.ok(!s.includes("latest/download"), "never the floating latest URL: exact asset only");
});

test("verifies hash before touching the install", () => {
  const s = src();
  assert.ok(s.includes("Get-FileHash"), "SHA256 of the downloaded zip");
  assert.ok(/hash mismatch/i.test(s), "mismatch throws before extraction");
  const hashAt = s.indexOf("Get-FileHash");
  const moveAt = s.indexOf("Move-Item -Force -Path $candidate");
  assert.ok(hashAt !== -1 && moveAt !== -1 && hashAt < moveAt, "hash verified before the swap");
});

test("verify-boots the candidate and the placed binary", () => {
  const s = src();
  assert.ok(s.includes("--version"), "boots the binary for its version string");
  assert.ok(s.includes("hyperv-agent"), "expects the exact version line");
  assert.ok(/candidate booted as/i.test(s), "candidate version must equal the target");
  assert.ok(/in-place binary booted as/i.test(s), "placed binary re-verified after the move");
});

test("swap keeps a single .bak generation and restores it on failure", () => {
  const s = src();
  assert.ok(s.includes(".bak"), "current binary moved aside first");
  const swapAt = s.indexOf("Move-Item -Force -Path $candidate");
  const restoreAt = s.indexOf("Move-Item -Force -Path $bak");
  assert.ok(swapAt !== -1 && restoreAt !== -1 && restoreAt > swapAt, "failure after the swap restores .bak");
});

test("stops the task, waits out the processes, then restarts it", () => {
  const s = src();
  assert.ok(s.includes("Stop-ScheduledTask"), "task stopped before the swap");
  assert.ok(s.includes("Start-ScheduledTask"), "task restarted after");
  const stopAt = s.indexOf("Stop-ScheduledTask");
  const swapAt = s.indexOf("Move-Item -Force -Path $candidate");
  const startAt = s.lastIndexOf("Start-AgentNow");
  assert.ok(stopAt < swapAt && swapAt < startAt, "order: stop -> swap -> start");
  assert.ok(s.includes("HyperVAgent"), "default task name matches the installer");
});

test("supports a pinned version and a force reinstall", () => {
  const s = src();
  assert.ok(/\[string\]\$Version/.test(s), "-Version pin declared");
  assert.ok(/\[switch\]\$Force/.test(s), "-Force declared");
  assert.ok(/Up to date.*-Force to reinstall/i.test(s), "up-to-date short-circuits unless forced");
});

test("missing checksum entry names a mid-publish retry", () => {
  const s = src();
  assert.ok(/mid-publish, retry/i.test(s), "transient skew gets a retry hint, not a bare refusal");
});

test("writes the pending marker the new boot claims", () => {
  const s = src();
  assert.ok(s.includes("upgrade-result.json"), "marker beside the state dir");
  assert.ok(s.includes("pending"), "marker starts pending for claimPendingUpgrade");
});

test("NoTask mode starts the agent directly instead of the task", () => {
  const s = src();
  assert.ok(/\[switch\]\$NoTask\s*=\s*\$true/.test(s), "-NoTask defaults to true");
  const guards = (s.match(/if \(-?not \$NoTask\)/g) || []).length + (s.match(/if \(\$NoTask\)/g) || []).length;
  assert.ok(guards >= 3, "task lookup, stop, and start gated on -NoTask");
  assert.ok(s.includes("Start-Process -FilePath $exe"), "NoTask launches agent.exe directly");
  const directAt = s.indexOf("Start-Process -FilePath $exe");
  const startAt = s.indexOf("Start-ScheduledTask -TaskName $TaskName | Out-Null");
  assert.ok(directAt !== -1 && startAt !== -1 && directAt < startAt, "direct start precedes the task start");
  assert.ok(!s.includes("Start it manually"), "no manual-start message: the script starts it");
});

test("install dir defaults to the script folder, resolved in the body", () => {
  const s = src();
  assert.ok(s.includes("ContainsKey('InstallDir')"), "explicit -InstallDir still wins");
  assert.ok(s.includes("$PSScriptRoot"), "script folder is the default base");
  assert.ok(!/InstallDir\s*=\s*\$PSScriptRoot/.test(s), "param default never uses $PSScriptRoot (caller scope: can be empty)");
  assert.ok(s.includes("(Get-Location).Path"), "falls back to the current directory when the host provides nothing");
});

test("up-to-date path starts a stopped agent instead of only exiting", () => {
  const s = src();
  assert.ok(s.includes("Agent is already running; nothing to do."), "running agent short-circuits");
  assert.ok(s.includes("Agent is not running; starting it."), "stopped agent is started on the up-to-date path");
  const calls = s.match(/Start-AgentNow/g) || [];
  assert.ok(calls.length >= 3, "shared start routine used by both the update and up-to-date paths");
});

test("health-checks the loopback API without failing the update on a custom port", () => {
  const s = src();
  assert.ok(s.includes("/ops/vms"), "polls the loopback API after start");
  assert.ok(/did not answer.*continuing/i.test(s), "unreachable API warns instead of rolling back a healthy process");
});
