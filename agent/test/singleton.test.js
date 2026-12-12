"use strict";

// Singleton guard: exactly one agent per state dir. A second agent
// starting while another live one holds the lock must refuse to boot
// (duplicate agents fight over ports, power jobs, and self-updates).
// A dead holder (crash, or the old binary during an upgrade handoff —
// the updater relaunches only after the old PID exits) is stale and
// may be taken over. Tests use real child processes, never mocks.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { acquireSingletonLock } = require("../src/singleton");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hv-singleton-"));
}

// A live holder: acquires the lock in another process, then idles until killed.
function spawnHolder(dir) {
  const holderScript = `const s=require(${JSON.stringify(path.join(__dirname, "..", "src", "singleton.js"))});` +
    `const r=s.acquireSingletonLock(${JSON.stringify(dir)});` +
    `console.log("held:" + r.held);setTimeout(()=>{},30000);`;
  const child = spawn(process.execPath, ["-e", holderScript], { stdio: ["ignore", "pipe", "pipe"] });
  return child;
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${file}`);
}

test("acquires the lock when free", () => {
  const dir = tmpDir();
  const r = acquireSingletonLock(dir);
  assert.equal(r.held, true, "free lock is acquired");
  assert.equal(r.holderPid, process.pid);
});

test("refuses while another live process holds it, takes over after it exits", async (t) => {
  const dir = tmpDir();
  const child = spawnHolder(dir);
  t.after(() => {
    try {
      child.kill();
    } catch {}
  });
  await waitForFile(path.join(dir, "agent.lock"));
  // Give the holder a beat to write its pid before we contend.
  await new Promise((r) => setTimeout(r, 200));
  const refused = acquireSingletonLock(dir);
  assert.equal(refused.held, false, "second agent must refuse while the first is alive");
  assert.equal(refused.holderPid, child.pid, "refusal names the live holder pid");
  child.kill();
  await new Promise((resolve) => child.on("exit", resolve));
  const takeover = acquireSingletonLock(dir);
  assert.equal(takeover.held, true, "dead holder is stale: takeover after exit (upgrade handoff)");
});

test("takes over a corrupt lock file", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "agent.lock"), "not json{", "utf8");
  const r = acquireSingletonLock(dir);
  assert.equal(r.held, true, "corrupt lock never blocks boot");
});

test("re-entrant in the same process", () => {
  const dir = tmpDir();
  assert.equal(acquireSingletonLock(dir).held, true);
  assert.equal(acquireSingletonLock(dir).held, true, "own pid is not a conflict");
});
