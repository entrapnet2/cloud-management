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

test("self-check resolves the VHD from the agent API state, not TEMP", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  // The agent pins downloads to <stateDir>\images with cache names
  // <sha16>-<basename> (see agent/src/os-images cachePathFor); the
  // self-check must resolve that same location instead of TEMP.
  for (const needle of ["images", "os-images.json", "custom-image-urls.json", "AgentDir"]) {
    assert.ok(src.includes(needle), `self-check locates agent state: ${needle}`);
  }
  assert.ok(!src.includes("GetTempPath"), "no TEMP fallback for the VHD path");
});

test("self-check mirrors the agent cache file naming", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.ok(/ComputeHash/.test(src), "hashes the URL like the agent cache");
  assert.ok(src.includes(".Substring(0, 16)"), "uses the first 16 hex chars like the agent cache");
});

test("self-check covers the full loop and always cleans up", () => {
  const src = fs.readFileSync(SCRIPT, "utf8");
  for (const needle of [
    "New-VMSwitch",
    "New-VM",
    "Start-VM",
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
