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
