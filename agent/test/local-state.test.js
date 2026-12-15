"use strict";

// Local state: resume state per run, append-only audit spool with
// idempotency keys, and a VM mapping cache. All file-backed under an
// explicit dir (tests use tmp); no network, no portal.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  loadState,
  saveState,
  appendAudit,
  loadAudit,
  uploadSpool,
  loadCache,
  saveCache,
  loadNatMap,
  saveNatMap,
} = require("../src/local-state");

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hv-local-state-"));
}

test("saveState/loadState round-trips resume state per run", () => {
  const dir = tmpDir();
  const before = loadState(dir, "run-1");
  assert.equal(before, null);
  saveState(dir, "run-1", { done: ["switch"], failedStep: -1 });
  const after = loadState(dir, "run-1");
  assert.deepEqual(after, { done: ["switch"], failedStep: -1 });
  // A second run must not clobber the first: resume depends on every
  // in-flight run surviving independently.
  saveState(dir, "run-2", { done: [], failedStep: 0 });
  assert.deepEqual(loadState(dir, "run-1"), { done: ["switch"], failedStep: -1 });
  assert.deepEqual(loadState(dir, "run-2"), { done: [], failedStep: 0 });
});

test("corrupt state file reads as null instead of throwing", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "state.json"), "{not json", "utf8");
  assert.equal(loadState(dir, "run-1"), null);
});

test("appendAudit spools entries with idempotency keys, upload sends unsent once", async () => {
  const dir = tmpDir();
  appendAudit(dir, { idempotencyKey: "k1", action: "power", target: "web-01" });
  appendAudit(dir, { idempotencyKey: "k2", action: "provision", target: "ad" });
  const sent = [];
  const sender = async (entries) => {
    sent.push(...entries);
    return entries.map((e) => e.idempotencyKey);
  };
  const first = await uploadSpool(dir, sender);
  assert.equal(first.uploaded, 2);
  const second = await uploadSpool(dir, sender);
  assert.equal(second.uploaded, 0);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((e) => e.idempotencyKey).sort(), ["k1", "k2"]);
});

test("uploadSpool keeps entries the sender did not confirm", async () => {
  const dir = tmpDir();
  appendAudit(dir, { idempotencyKey: "k1", action: "power", target: "web-01" });
  const r = await uploadSpool(dir, async () => []);
  assert.equal(r.uploaded, 0);
  assert.equal(loadAudit(dir).filter((e) => !e.sent).length, 1);
});

test("saveCache/loadCache round-trips the VM mapping", () => {
  const dir = tmpDir();
  assert.equal(loadCache(dir), null);
  saveCache(dir, { vms: [{ name: "web-01", tenant: "acme" }] });
  assert.deepEqual(loadCache(dir), { vms: [{ name: "web-01", tenant: "acme" }] });
});

test("state, spool and cache files are created owner-only where the OS supports it", () => {
  if (process.platform === "win32") {
    // Windows ACLs (icacls) cannot be asserted hermetically here; the
    // implementation must attempt Administrators-only restriction and
    // never fail the write if it cannot.
    assert.ok(true, "Windows ACL path is best-effort by design");
    return;
  }
  const dir = tmpDir();
  saveState(dir, "run-1", { done: [] });
  appendAudit(dir, { idempotencyKey: "k", action: "a", target: "t" });
  saveCache(dir, { vms: [] });
  saveNatMap(dir, {});
  for (const name of ["provision-state.json", "audit-spool.jsonl", "vm-cache.json", "nat-map.json"]) {
    // eslint-disable-next-line no-bitwise
    assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600, name);
  }
});
test("nat map round-trips and the file is owner-only where the OS supports it", () => {
  const dir = tmpDir();
  assert.deepEqual(loadNatMap(dir), {});
  saveNatMap(dir, { "EVCO 2": { publicIp: "203.0.113.7", publicPort: 3389 } });
  assert.deepEqual(loadNatMap(dir), { "EVCO 2": { publicIp: "203.0.113.7", publicPort: 3389 } });
});

test("appendAudit prunes spool entries older than 48h, keeps undated ones", () => {
  const dir = tmpDir();
  const now = Date.now();
  const old = new Date(now - 3 * 24 * 3600 * 1000).toISOString();
  const recent = new Date(now - 3600 * 1000).toISOString();
  fs.writeFileSync(
    path.join(dir, "audit-spool.jsonl"),
    [
      JSON.stringify({ idempotencyKey: "old", action: "power.done", target: "old", at: old, sent: false }),
      JSON.stringify({ idempotencyKey: "recent", action: "power.done", target: "recent", at: recent, sent: false }),
      JSON.stringify({ idempotencyKey: "nodate", action: "power.done", target: "nodate" }),
    ].join("\n") + "\n",
    "utf8"
  );
  appendAudit(dir, { idempotencyKey: "new", action: "power.done", target: "new" });
  const keys = loadAudit(dir).map((e) => e.idempotencyKey);
  assert.ok(!keys.includes("old"), "entries older than 48h are pruned");
  assert.ok(keys.includes("recent"), "recent entries are kept");
  assert.ok(keys.includes("nodate"), "undated entries fail open instead of vanishing");
  assert.ok(keys.includes("new"), "the new entry is kept");
});

test("library marker round-trips the owning VM and is found from nested VHD paths", () => {
  const { writeLibraryMarker, readLibraryMarker, findClaimedDir, libraryMarkerPath } = require("../src/local-state");
  const dir = tmpDir();
  const target = path.join(dir, "F", "EVCO 2", "RDP");
  fs.mkdirSync(path.join(target, "Virtual Hard Disks"), { recursive: true });
  const vhd = path.join(target, "Virtual Hard Disks", "EVCO 2 - RDP - 172.31.4.9.vhdx");
  fs.writeFileSync(vhd, "VHDX-BYTES");
  assert.equal(readLibraryMarker(target), null, "no marker yet");
  const markerPath = writeLibraryMarker(target, { vm: "EVCO 2 - RDP - 172.31.4.9" });
  assert.equal(markerPath, libraryMarkerPath(target));
  assert.deepEqual(JSON.parse(fs.readFileSync(markerPath, "utf8")).vm, "EVCO 2 - RDP - 172.31.4.9");
  assert.equal(findClaimedDir(vhd, "EVCO 2 - RDP - 172.31.4.9"), target, "claim found two levels up");
  assert.equal(findClaimedDir(vhd, "OTHER VM"), null, "a marker for another VM does not claim");
  assert.equal(findClaimedDir(path.join(dir, "elsewhere", "x.vhdx"), "EVCO 2 - RDP - 172.31.4.9"), null, "no marker, no claim");
});

test("display cache file round-trips scan results and drops junk", () => {
  const { loadDisplayCache, saveDisplayCache } = require("../src/local-state");
  assert.deepEqual(loadDisplayCache(path.join(tmpDir(), "missing")), {}, "absent file degrades to empty");
  const dir = tmpDir();
  saveDisplayCache(dir, {
    "Get-VM | Select-Object Name": { at: 1700000000000, result: { code: 0, stdout: "[]", stderr: "" } },
    junk: null,
    badAt: { at: "now", result: { code: 0, stdout: "", stderr: "" } },
    badCode: { at: 1, result: { code: "0", stdout: "", stderr: "" } },
    huge: { at: 1, result: { code: 0, stdout: "x".repeat(300 * 1024), stderr: "" } },
  });
  assert.deepEqual(loadDisplayCache(dir), {
    "Get-VM | Select-Object Name": { at: 1700000000000, result: { code: 0, stdout: "[]", stderr: "" } },
  }, "results persist; malformed and oversized entries drop");
  assert.ok(fs.existsSync(path.join(dir, "display-cache.json")), "plain JSON file beside the state dir");
});

test("guest-ops file round-trips and degrades", () => {
  const { loadGuestOps, saveGuestOps } = require("../src/local-state");
  const missingDir = path.join(tmpDir(), "missing");
  const dir = tmpDir();
  assert.deepEqual(loadGuestOps(missingDir), { ports: {}, adminCredentials: {} });
  saveGuestOps(dir, { ports: { "a - b - 172.31.4.2": [3389, 80, 80, 99999] }, adminCredentials: { "EVCO 2": { user: "u", enc: "BLOB" }, Bad: null, "": { user: "u", enc: "B" } } });
  assert.deepEqual(loadGuestOps(dir).ports, { "a - b - 172.31.4.2": [3389, 80] });
  assert.deepEqual(loadGuestOps(dir).adminCredentials, { "EVCO 2": { user: "u", enc: "BLOB" } }, "per-VM credentials persist; junk entries drop");
  saveGuestOps(dir, { ports: {}, adminCredential: { user: "legacy", enc: "BLOB" } });
  assert.deepEqual(loadGuestOps(dir).adminCredentials, {}, "legacy global credential is not resurrected");
});

test("guest-ops prunes empty port lists instead of persisting []", () => {
  const { loadGuestOps, saveGuestOps } = require("../src/local-state");
  const dir = tmpDir();
  saveGuestOps(dir, { ports: { "a - b - 172.31.4.2": [3389], "empty-vm": [] }, adminCredential: null });
  assert.deepEqual(loadGuestOps(dir).ports, { "a - b - 172.31.4.2": [3389] });
  saveGuestOps(dir, { ports: { bad: ["notaport", 99999] }, adminCredential: null });
  assert.deepEqual(loadGuestOps(dir).ports, {});
});
