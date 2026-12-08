"use strict";

// Task 4: SEA single-exe packaging. The CI workflow already builds the exe,
// so these tests lock the contract hermetically: sea-config entrypoint,
// local build script flow, package wiring, and the exe entry boot.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const agentDir = path.join(__dirname, "..");
const repoRoot = path.join(agentDir, "..");

test("sea config points at the bundled entry with the warning disabled", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(agentDir, "sea-config.json"), "utf8"));
  assert.equal(cfg.main, "dist/agent-entry.bundle.cjs");
  assert.equal(cfg.disableExperimentalSEAWarning, true);
});

test("local exe build script exists and follows the CI flow", () => {
  const ps1 = fs.readFileSync(path.join(repoRoot, "scripts", "Build-AgentExe.ps1"), "utf8");
  for (const needle of ["esbuild", "sea-config", "postject", "agent.exe", "--version"]) {
    assert.ok(ps1.includes(needle), `Build-AgentExe.ps1 should mention ${needle}`);
  }
});

test("package.json wires the local exe build", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(agentDir, "package.json"), "utf8"));
  assert.ok(pkg.scripts && pkg.scripts["build:exe"], "package.json needs a build:exe script");
});

test("exe entry boots to --version without any config", () => {
  const r = spawnSync(process.execPath, [path.join(agentDir, "src", "agent.js"), "--version"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.match(String(r.stdout).trim(), /^hyperv-agent \S+/);
});

test("bundled entry boots to --version without any config", () => {
  const r = spawnSync(process.execPath, [path.join(agentDir, "src", "agent-entry.js"), "--version"], {
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.match(String(r.stdout).trim(), /^hyperv-agent \S+/);
});
