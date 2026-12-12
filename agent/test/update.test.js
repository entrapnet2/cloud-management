"use strict";

// Standalone update core tests: continuous-release discovery, verified
// download, verify-boot, updater script text, and the upgrade-result
// marker. Hermetic: canned release JSON + in-memory zip bytes, fake
// spawn, temp dirs. No network.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const {
  getLatestContinuous,
  getReleaseAsset,
  downloadAndVerify,
  verifyBoot,
  buildUpdaterScript,
  waitForUpdaterStart,
  saveUpgradeResult,
  loadUpgradeResult,
} = require("../src/update");

// --- helpers ---

// Release fixture: asset names get browser_download_url values, and a
// SHA256SUMS.txt asset is always present (discovery requires it).
function cannedRelease(names) {
  const assets = names.map((n) => ({ name: n, browser_download_url: `https://example.com/dl/${n}` }));
  assets.push({ name: "SHA256SUMS.txt", browser_download_url: "https://example.com/dl/SHA256SUMS.txt" });
  return async () => ({ ok: true, json: async () => ({ assets }) });
}

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
  }
  let crc = -1;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

// Minimal zip writer (stored entries) for fixtures.
function makeZipBytes(files, deflated = []) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const data = deflated.includes(name) ? zlib.deflateRawSync(raw) : raw;
    const method = deflated.includes(name) ? 8 : 0;
    const nameBuf = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0, 6);
    head.writeUInt16LE(method, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0, 12);
    head.writeUInt32LE(crc32(raw), 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(raw.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    chunks.push(head, nameBuf, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(0, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt16LE(0, 12);
    c.writeUInt16LE(0, 14);
    c.writeUInt32LE(crc32(raw), 16);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(raw.length, 24);
    c.writeUInt16LE(nameBuf.length, 28);
    for (const o of [30, 32, 34, 36, 38, 40]) c.writeUInt16LE(0, o);
    c.writeUInt32LE(offset, 42);
    central.push(c, nameBuf);
    offset += head.length + nameBuf.length + data.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(central);
  chunks.push(cd);
  offset += cd.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  for (const o of [4, 6, 8, 10]) end.writeUInt16LE(o === 8 ? central.length / 2 : 0, o);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(cdStart, 16);
  end.writeUInt16LE(0, 20);
  chunks.push(end);
  return Buffer.concat(chunks);
}

function shaFixture(zipName, zipBytes) {
  const hash = crypto.createHash("sha256").update(zipBytes).digest("hex");
  return `${hash}  ${zipName}\n`;
}

// fetchImpl serving one zip + its matching SHA256SUMS.txt.
function cannedDownload(zipName, zipBytes) {
  const shaText = shaFixture(zipName, zipBytes);
  return async (url) => {
    if (String(url).endsWith("SHA256SUMS.txt")) {
      return { ok: true, text: async () => shaText };
    }
    return { ok: true, arrayBuffer: async () => zipBytes };
  };
}

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agent-update-"));
}

// --- brief-pinned tests ---

test("discovers the max asset version from the continuous release", async () => {
  const r = await getLatestContinuous({ fetchImpl: cannedRelease(["hyperv-agent-1.9.zip", "hyperv-agent-1.13.zip"]) });
  assert.equal(r.version, "1.13");
  assert.match(r.zipUrl, /hyperv-agent-1\.13\.zip$/);
});

test("getReleaseAsset resolves an exact version instead of the max", async () => {
  const r = await getReleaseAsset({ fetchImpl: cannedRelease(["hyperv-agent-1.9.zip", "hyperv-agent-1.13.zip"]), version: "1.9" });
  assert.deepEqual(r, { version: "1.9", zipUrl: "https://example.com/dl/hyperv-agent-1.9.zip", shaUrl: "https://example.com/dl/SHA256SUMS.txt" });
});

test("getReleaseAsset returns null when that exact version is absent", async () => {
  assert.equal(await getReleaseAsset({ fetchImpl: cannedRelease(["hyperv-agent-1.9.zip"]), version: "1.13" }), null);
});

test("getReleaseAsset requires the checksum asset like the latest path does", async () => {
  const noSha = async () => ({ ok: true, json: async () => ({ assets: [{ name: "hyperv-agent-1.9.zip", browser_download_url: "https://example.com/dl/hyperv-agent-1.9.zip" }] }) });
  assert.equal(await getReleaseAsset({ fetchImpl: noSha, version: "1.9" }), null);
  assert.equal(await getReleaseAsset({ fetchImpl: async () => ({ ok: false }) }), null);
});

test("unreachable or empty release resolves to null, never throws", async () => {
  assert.equal(await getLatestContinuous({ fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await getLatestContinuous({ fetchImpl: async () => ({ ok: true, json: async () => ({ assets: [] }) }) }), null);
});

test("hash mismatch aborts and removes the candidate", async () => {
  const tmpDir = makeTmp();
  const zipBytes = makeZipBytes({ "agent.exe": "TAMPERED" });
  // sha line is for different bytes -> mismatch
  const tampered = async (url) => {
    if (url === "s") {
      return { ok: true, text: async () => shaFixture("hyperv-agent-9.9.zip", Buffer.from("something else")) };
    }
    return { ok: true, arrayBuffer: async () => zipBytes };
  };
  await assert.rejects(downloadAndVerify({ version: "9.9", zipUrl: "u", shaUrl: "s", fetchImpl: tampered, tmpDir }), /hash/i);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
});

test("verify-boot rejects wrong exit code and wrong version string", async () => {
  await assert.rejects(verifyBoot("n.exe", "1.13", async () => ({ code: 1, stdout: "" })), /exit/i);
  await assert.rejects(verifyBoot("n.exe", "1.13", async () => ({ code: 0, stdout: "hyperv-agent 1.12\n" })), /1\.13/);
});

test("updater script waits for pid, swaps with bak restore, restarts task or relaunches", () => {
  const s = buildUpdaterScript({ pid: 1234, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "HyperVAgent", interactive: true, runId: "u1" });
  assert.ok(s.includes("1234") && s.includes(".bak") && s.includes("schtasks") && s.includes("agent.exe"));
});

// --- real-behavior coverage ---

test("discovery ignores non-agent assets and exposes the checksum url", async () => {
  const r = await getLatestContinuous({
    fetchImpl: cannedRelease(["notes.txt", "hyperv-agent-1.9.zip", "hyperv-agent-latest.zip", "hyperv-agent-1.10.zip"]),
  });
  assert.equal(r.version, "1.10");
  assert.match(r.zipUrl, /hyperv-agent-1\.10\.zip$/);
  assert.match(r.shaUrl, /SHA256SUMS\.txt$/);
});

test("discovery without a checksum asset resolves to null", async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ assets: [{ name: "hyperv-agent-1.13.zip", browser_download_url: "https://example.com/dl/x.zip" }] }),
  });
  assert.equal(await getLatestContinuous({ fetchImpl }), null);
});

test("verified download extracts the candidate exe", async () => {
  const tmpDir = makeTmp();
  const zipBytes = makeZipBytes({ "agent.exe": "NEW-BINARY" });
  const out = await downloadAndVerify({
    version: "1.13",
    zipUrl: "https://example.com/dl/hyperv-agent-1.13.zip",
    shaUrl: "https://example.com/dl/SHA256SUMS.txt",
    fetchImpl: cannedDownload("hyperv-agent-1.13.zip", zipBytes),
    tmpDir,
  });
  assert.equal(out.dir, tmpDir);
  assert.equal(fs.readFileSync(out.exePath, "utf8"), "NEW-BINARY");
});

test("verified download handles deflated zip entries", async () => {
  const tmpDir = makeTmp();
  const zipBytes = makeZipBytes({ "agent.exe": "NEW-BINARY".repeat(100) }, ["agent.exe"]);
  const out = await downloadAndVerify({
    version: "1.13",
    zipUrl: "https://example.com/dl/hyperv-agent-1.13.zip",
    shaUrl: "https://example.com/dl/SHA256SUMS.txt",
    fetchImpl: cannedDownload("hyperv-agent-1.13.zip", zipBytes),
    tmpDir,
  });
  assert.equal(fs.readFileSync(out.exePath, "utf8"), "NEW-BINARY".repeat(100));
});

test("verify-boot accepts the exact version banner", async () => {
  await verifyBoot("n.exe", "1.13", async () => ({ code: 0, stdout: "hyperv-agent 1.13\n" }));
});

test("updater script pins the task name and verifies the swapped binary", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "CustomTask", interactive: false, runId: "u2" });
  assert.ok(s.includes("CustomTask"));
  assert.ok(s.includes("--version"));
  const s2 = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: false, stateDir: "C:\\state", fromVersion: "1.11", toVersion: "1.12", runId: "u3" });
  assert.ok(s2.includes("upgrade-result.json") && s2.includes("1.11") && s2.includes("1.12"));
});

test("upgrade result marker round-trips and tolerates absence", () => {
  const dir = makeTmp();
  assert.equal(loadUpgradeResult(dir), null);
  const result = { from: "1.11", to: "1.12", at: "2026-01-01", restart: "ok" };
  saveUpgradeResult(dir, result);
  assert.deepEqual(loadUpgradeResult(dir), result);
  fs.writeFileSync(path.join(dir, "upgrade-result.json"), "not json{");
  assert.equal(loadUpgradeResult(dir), null);
});

test("updater restart gates on the schtasks exit code, not try/catch", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, runId: "u4" });
  const i = s.indexOf("schtasks /run /tn $taskName");
  assert.ok(i !== -1, "script runs the scheduled task");
  const rest = s.slice(i);
  assert.ok(/\$LASTEXITCODE\s+-eq\s+0/.test(rest), "schtasks success is gated on $LASTEXITCODE -eq 0");
  assert.ok(!/try\s*\{\s*schtasks \/run \/tn \$taskName;\s*\$restarted\s*=\s*\$true\s*\}/.test(s), "no bare try/catch that always reports ok");
});

test("updater early-swap failure still writes the failed marker", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: false, runId: "u5" });
  const tryIdx = s.indexOf("try {");
  const firstMove = s.indexOf("Move-Item -Force -Path $current -Destination $bak");
  assert.ok(tryIdx !== -1 && firstMove !== -1, "script has a guarded swap");
  assert.ok(firstMove > tryIdx, "current->.bak move runs inside try so its failure still writes a marker");
  assert.ok(s.includes("Write-UpgradeResult 'failed'"), "failed path writes the marker");
});

test("updater wait loop is bounded and proceeds after the timeout", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, runId: "u6" });
  assert.ok(!/while\s*\(\s*Get-Process\s+-Id\s+\$agentPid/.test(s), "no unbounded wait on the agent PID");
  assert.ok(/for\s*\(\s*\$i\s*=\s*0/.test(s) || /1\.\.\d+/.test(s), "wait loop is a bounded retry");
});

test("updater writes a transcript to upgrade.log at every phase", () => {  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, stateDir: "C:\\state", fromVersion: "1.18", toVersion: "1.19", runId: "u7" });
  assert.ok(s.includes("upgrade.log"), "transcript file is named");
  assert.ok(
    s.indexOf("$logFile =") !== -1 && s.indexOf("$logFile =") < s.indexOf('Write-UpgradeLog "'),
    "log path is assigned before the first log call"
  );
  for (const phase of ["waiting for agent exit", "swap", "verify-boot", "restart"]) {
    assert.ok(s.toLowerCase().includes(phase), `transcript covers phase: ${phase}`);
  }
});

test("updater verifies the relaunched process is alive before reporting ok", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, runId: "u8" });
  assert.ok(/Start-Process[^;]*-PassThru/.test(s), "relaunch captures the new process");
  const i = s.indexOf("Start-Process");
  const rest = s.slice(i);
  assert.ok(/HasExited/.test(rest), "aliveness is checked before reporting ok");
});

test("isInteractiveConsole treats either stdio TTY as interactive", () => {
  const { isInteractiveConsole } = require("../src/update");
  assert.equal(isInteractiveConsole({ stdin: { isTTY: true }, stdout: {} }), true);
  assert.equal(isInteractiveConsole({ stdin: {}, stdout: { isTTY: true } }), true);
  assert.equal(isInteractiveConsole({ stdin: {}, stdout: {} }), false);
  assert.equal(isInteractiveConsole({}), false);
});

test("waitForUpdaterStart resolves when the run line appears in the transcript", async () => {
  const lines = ["noise"];
  setTimeout(() => { lines.push("updater u1 started for agent PID 1"); }, 5).unref?.();
  const ok = await waitForUpdaterStart({
    readLog: async () => lines.join("\n"),
    runId: "u1",
    timeoutMs: 500,
    tickMs: 5,
  });
  assert.equal(ok, true);
});

test("waitForUpdaterStart rejects when the run line never appears", async () => {
  await assert.rejects(
    waitForUpdaterStart({ readLog: async () => "something else", runId: "u1", timeoutMs: 60, tickMs: 5 }),
    /did not start/i
  );
});

test("updater script requires a run id for the proof-of-life handshake", () => {
  assert.throws(() => buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true }), /runId/);
  assert.throws(() => buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, runId: "" }), /runId/);
});

test("updater started line carries the run id in the exact gate phrase", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, stateDir: "C:\\state", fromVersion: "1.18", toVersion: "1.19", runId: "u9" });
  // waitForUpdaterStart looks for exactly `updater <runId> started`: the
  // updater once wrote a different sentence here, so every update timed
  // out at the proof-of-life gate. Pin the phrase, not just the id.
  assert.ok(s.includes("updater u9 started"), "started line matches the gate's expected phrase");
});

test("updater interactive relaunch carries the console marker for the successor", () => {
  // The relaunched successor is spawned detached (no TTY), so it only
  // idles on the setup page instead of fail-fast exiting when it sees
  // AGENT_INTERACTIVE_CONSOLE (see setup-ui ensureConfig). The marker
  // must be set before Start-Process so the child inherits it.
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: true, runId: "u10" });
  const i = s.indexOf("Start-Process");
  assert.ok(i !== -1, "script relaunches directly in interactive mode");
  assert.ok(s.slice(0, i).includes("AGENT_INTERACTIVE_CONSOLE"), "console marker set before the relaunch");
});

test("downloadAndVerify extracts the companion script beside the exe", async () => {
  const dir = makeTmp();
  const zipBytes = makeZipBytes({ "agent.exe": "NEW-BINARY", "Test-AgentSelfCheck.ps1": "SELFCHECK" });
  const dl = await downloadAndVerify({
    version: "9.9",
    zipUrl: "https://example.com/dl/hyperv-agent-9.9.zip",
    shaUrl: "https://example.com/dl/SHA256SUMS.txt",
    fetchImpl: cannedDownload("hyperv-agent-9.9.zip", zipBytes),
    tmpDir: dir,
  });
  assert.equal(dl.companions.length, 1, "one companion extracted");
  assert.equal(fs.readFileSync(dl.companions[0].path, "utf8"), "SELFCHECK", "companion bytes land on disk");
});

test("downloadAndVerify tolerates zips without the companion (old releases)", async () => {
  const dir = makeTmp();
  const zipBytes = makeZipBytes({ "agent.exe": "NEW-BINARY" });
  const dl = await downloadAndVerify({
    version: "9.9",
    zipUrl: "https://example.com/dl/hyperv-agent-9.9.zip",
    shaUrl: "https://example.com/dl/SHA256SUMS.txt",
    fetchImpl: cannedDownload("hyperv-agent-9.9.zip", zipBytes),
    tmpDir: dir,
  });
  assert.deepEqual(dl.companions, [], "no companion, still verifies");
  assert.ok(fs.existsSync(dl.exePath), "exe still extracted");
});

test("updater moves the companion next to the exe without failing the update", () => {
  const s = buildUpdaterScript({
    pid: 42,
    currentExe: "C:\\a\\agent.exe",
    candidateExe: "C:\\a\\new.exe",
    taskName: "T",
    interactive: false,
    runId: "u11",
    companions: [{ name: "Test-AgentSelfCheck.ps1", stagedPath: "C:\\s\\Test-AgentSelfCheck.ps1.new" }],
  });
  assert.ok(s.includes("Test-AgentSelfCheck.ps1"), "companion handled by the script");
  assert.equal(
    (s.match(/Write-UpgradeResult 'failed'/g) || []).length,
    1,
    "companion trouble never fails the update (only the exe swap can)"
  );
});

test("updater without companions emits no companion lines", () => {
  const s = buildUpdaterScript({ pid: 42, currentExe: "C:\\a\\agent.exe", candidateExe: "C:\\a\\new.exe", taskName: "T", interactive: false, runId: "u12" });
  assert.ok(!s.includes("Test-AgentSelfCheck"), "no companion handling for old releases");
});

test("claimPendingUpgrade flips a matching pending marker to ok", () => {
  const dir = makeTmp();
  const { claimPendingUpgrade } = require("../src/update");
  fs.writeFileSync(
    path.join(dir, "upgrade-result.json"),
    JSON.stringify({ from: "1.27", to: "1.28", at: "x", restart: "pending" })
  );
  assert.equal(claimPendingUpgrade(dir, "1.28"), true);
  const after = JSON.parse(fs.readFileSync(path.join(dir, "upgrade-result.json"), "utf8"));
  assert.equal(after.restart, "ok");
});

test("claimPendingUpgrade leaves non-matching markers alone", () => {
  const { claimPendingUpgrade } = require("../src/update");
  const dir = makeTmp();
  assert.equal(claimPendingUpgrade(dir, "1.28"), false, "missing marker is not an upgrade");
  fs.writeFileSync(
    path.join(dir, "upgrade-result.json"),
    JSON.stringify({ from: "1.27", to: "1.28", at: "x", restart: "pending" })
  );
  assert.equal(claimPendingUpgrade(dir, "1.99"), false);
  const kept = JSON.parse(fs.readFileSync(path.join(dir, "upgrade-result.json"), "utf8"));
  assert.equal(kept.restart, "pending", "version mismatch leaves the marker for a human");
  fs.writeFileSync(path.join(dir, "upgrade-result.json"), "not json");
  assert.equal(claimPendingUpgrade(dir, "1.28"), false);
});
