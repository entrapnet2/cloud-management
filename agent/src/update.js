"use strict";

// Standalone self-update primitives: discovery, verified download,
// verify-boot, updater-script builder, and the upgrade-result marker.
// Pure and injectable (fake fetchImpl / spawnFn / temp dirs in tests);
// every network failure resolves to null or throws a plain Error that
// callers turn into job/page state — nothing here touches the running
// binary. Node built-ins only (the exe is a Node 22 SEA bundle).

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");

const { parseVersion, isNewer, RELEASES_URL } = require("./update-check");

// Exact asset contract: two-component versions on the continuous release.
const AGENT_ASSET_RE = /^hyperv-agent-(\d+)\.(\d+)\.zip$/;
const SHA_ASSET_NAME = "SHA256SUMS.txt";
const MARKER_NAME = "upgrade-result.json";

// GET a release JSON and return its asset list, or null on any failure
// (unreachable, non-OK, bad JSON, no assets array). Never throws.
async function fetchReleaseAssets({ fetchImpl = fetch, url = RELEASES_URL, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: "application/vnd.github+json" } });
    if (!res || !res.ok) return null;
    const data = await res.json().catch(() => null);
    const assets = data && Array.isArray(data.assets) ? data.assets : null;
    return assets || null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function findChecksumAsset(assets) {
  return assets.find((a) => a && a.name === SHA_ASSET_NAME && typeof a.browser_download_url === "string") || null;
}

// GET the continuous release and resolve one exact version by asset name.
// Same contract as the latest path: missing version, missing zip URL, or
// missing checksum asset all resolve to null. Used for reinstalls, where
// the target is pinned instead of taking the max.
async function getReleaseAsset({ fetchImpl = fetch, url = RELEASES_URL, version, timeoutMs = 10000 } = {}) {
  const assets = await fetchReleaseAssets({ fetchImpl, url, timeoutMs });
  if (!assets) return null;
  const want = "hyperv-agent-" + version + ".zip";
  const match = assets.find((a) => a && a.name === want && typeof a.browser_download_url === "string" && a.browser_download_url);
  if (!match) return null;
  const shaAsset = findChecksumAsset(assets);
  if (!shaAsset) return null;
  return { version: String(version), zipUrl: match.browser_download_url, shaUrl: shaAsset.browser_download_url };
}

// GET the continuous release and take the numerically-max asset version.
// Unreachable / non-OK / garbage / empty / checksum-less releases all
// resolve to null — an offline host must boot normally, never throw.
async function getLatestContinuous({ fetchImpl = fetch, url = RELEASES_URL, timeoutMs = 10000 } = {}) {
  const assets = await fetchReleaseAssets({ fetchImpl, url, timeoutMs });
  if (!assets) return null;
  let best = null;
  for (const a of assets) {
    const name = a && typeof a.name === "string" ? a.name : "";
    const m = AGENT_ASSET_RE.exec(name);
    if (!m) continue;
    const version = `${Number(m[1])}.${Number(m[2])}`;
    const zipUrl = a && typeof a.browser_download_url === "string" ? a.browser_download_url : "";
    if (!zipUrl) continue;
    if (best === null || isNewer(best.version, version)) best = { version, zipUrl };
  }
  if (!best) return null;
  const shaAsset = findChecksumAsset(assets);
  if (!shaAsset) return null;
  return { version: best.version, zipUrl: best.zipUrl, shaUrl: shaAsset.browser_download_url };
}

function fetchWithTimeout(fetchImpl, url, timeoutMs, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  return { done: () => clearTimeout(t), promise: fetchImpl(url, { signal: ctrl.signal, headers }) };
}

async function fetchText(fetchImpl, url, timeoutMs) {
  const { done, promise } = fetchWithTimeout(fetchImpl, url, timeoutMs, undefined);
  try {
    const res = await promise;
    if (!res || !res.ok) throw new Error(`checksum download failed for ${url}`);
    return await res.text();
  } finally {
    done();
  }
}

async function fetchBytes(fetchImpl, url, timeoutMs) {
  const { done, promise } = fetchWithTimeout(fetchImpl, url, timeoutMs, undefined);
  try {
    const res = await promise;
    if (!res || !res.ok) throw new Error(`download failed for ${url}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    done();
  }
}

// SHA256SUMS.txt line: "<hex>  <file>" (or "<hex> *<file>").
function findChecksum(shaText, fileName) {
  for (const line of String(shaText).split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line);
    if (!m) continue;
    const name = m[2].split(/[\\/]/).pop();
    if (name === fileName) return m[1].toLowerCase();
  }
  return null;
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

// Minimal zip reader over local file headers: stored + deflate entries.
// Finds one entry by exact file name (basename match, like the release
// zips' top-level files) and returns its raw bytes, or null when absent.
// Corrupt or unsupported entries throw, like the exe path always has.
function findEntry(zipBytes, name) {
  const zip = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  let off = 0;
  while (off + 30 <= zip.length) {
    if (zip.readUInt32LE(off) !== 0x04034b50) return null; // central directory / end
    const flags = zip.readUInt16LE(off + 6);
    const method = zip.readUInt16LE(off + 8);
    const crc = zip.readUInt32LE(off + 14);
    const compSize = zip.readUInt32LE(off + 18);
    const uncompSize = zip.readUInt32LE(off + 22);
    const nameLen = zip.readUInt16LE(off + 26);
    const extraLen = zip.readUInt16LE(off + 28);
    const nameStart = off + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zip.length) throw new Error("agent.exe zip is truncated");
    if (flags & 0x08) throw new Error("agent.exe zip uses data descriptors (unsupported)");
    const entryName = zip.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const data = zip.subarray(dataStart, dataEnd);
    if (entryName.split("/").pop() === name && !entryName.endsWith("/")) {
      let raw;
      if (method === 0) raw = Buffer.from(data);
      else if (method === 8) raw = zlib.inflateRawSync(data);
      else throw new Error(`agent.exe zip uses unsupported method ${method}`);
      if (raw.length !== uncompSize || crc32(raw) !== crc) throw new Error("agent.exe zip entry is corrupt");
      return raw;
    }
    off = dataEnd;
  }
  return null;
}

// The release zips carry a single agent.exe at the top level.
function extractAgentExe(zipBytes) {
  const raw = findEntry(zipBytes, "agent.exe");
  if (!raw) throw new Error("agent.exe not found in the downloaded zip");
  return raw;
}

// Companion files shipped beside agent.exe in the release zip (today: the
// host self-check script). Null when the zip predates them — old releases
// keep updating the exe alone.
const COMPANION_FILES = ["Test-AgentSelfCheck.ps1"];

function extractCompanion(zipBytes, name) {
  return findEntry(zipBytes, name);
}

// Download the zip + checksums, verify the hash BEFORE writing anything,
// then extract the candidate. A hash mismatch (or any failure) leaves
// tmpDir exactly as found — the old binary is never touched here.
async function downloadAndVerify({ version, zipUrl, shaUrl, fetchImpl = fetch, tmpDir, timeoutMs = 120000 } = {}) {
  if (!parseVersion(version)) throw new Error(`refusing download with invalid version: ${version}`);
  if (typeof zipUrl !== "string" || !zipUrl) throw new Error("refusing download with missing zipUrl");
  if (typeof shaUrl !== "string" || !shaUrl) throw new Error("refusing download with missing shaUrl");
  if (typeof tmpDir !== "string" || !tmpDir) throw new Error("refusing download with missing tmpDir");
  const written = [];
  try {
    await fs.promises.mkdir(tmpDir, { recursive: true });
    const zipName = `hyperv-agent-${version}.zip`;
    const shaText = await fetchText(fetchImpl, shaUrl, timeoutMs);
    const expected = findChecksum(shaText, zipName);
    if (!expected) throw new Error(`hash entry for ${zipName} not found in SHA256SUMS.txt`);
    const zipBytes = await fetchBytes(fetchImpl, zipUrl, timeoutMs);
    const actual = crypto.createHash("sha256").update(zipBytes).digest("hex");
    if (actual.toLowerCase() !== expected) throw new Error(`hash mismatch for ${zipName}: zip does not match SHA256SUMS.txt`);
    const exePath = path.join(tmpDir, "agent.exe");
    await fs.promises.writeFile(exePath, extractAgentExe(zipBytes));
    written.push(exePath);
    // Companion files ride the same verified zip: extract each one the
    // release carries into the temp dir. Zips predating them yield none,
    // and the update proceeds with the exe alone.
    const companions = [];
    for (const name of COMPANION_FILES) {
      const raw = extractCompanion(zipBytes, name);
      if (!raw) continue;
      const companionPath = path.join(tmpDir, name);
      await fs.promises.writeFile(companionPath, raw);
      written.push(companionPath);
      companions.push({ name, path: companionPath });
    }
    return { dir: tmpDir, exePath, companions };
  } catch (err) {
    for (const f of written) {
      try {
        fs.unlinkSync(f);
      } catch {
        // ignore cleanup errors; the original failure is what matters
      }
    }
    throw err;
  }
}

function defaultSpawnVersion(exePath, args) {
  const r = spawnSync(exePath, args, { encoding: "utf8", timeout: 30000 });
  return { code: r.status, stdout: r.stdout == null ? "" : String(r.stdout) };
}

// The candidate must boot: exit 0 and print exactly "hyperv-agent <v>".
async function verifyBoot(exePath, expectedVersion, spawnFn = defaultSpawnVersion) {
  const want = `hyperv-agent ${expectedVersion}`;
  let res;
  try {
    res = await spawnFn(exePath, ["--version"]);
  } catch (err) {
    throw new Error(`verify-boot of ${exePath} failed to run (${err && err.message ? err.message : err})`);
  }
  const code = res && res.code != null ? res.code : res && res.status;
  const stdout = res && res.stdout != null ? String(res.stdout) : "";
  if (code !== 0) throw new Error(`verify-boot of ${exePath} failed: exit code ${code}`);
  if (stdout.trim() !== want) {
    throw new Error(`verify-boot of ${exePath} printed ${JSON.stringify(stdout.trim())}, want ${JSON.stringify(want)}`);
  }
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

// Detached PowerShell updater: the agent cannot replace itself, so it
// spawns this, then exits. The script waits for the agent PID to go
// away, swaps current->.bak and candidate->in place, verify-boots the
// in-place binary (restoring .bak on failure), then restarts the
// scheduled task first and falls back to a direct relaunch only for an
// interactive console run. Result lands in upgrade-result.json.
// A console on either stdio stream means a human launched the agent, as
// opposed to a scheduled task or service (no console at all). Used to
// decide whether a detached relaunch is sensible after an update.
function isInteractiveConsole(std = process) {
  try {
    return Boolean((std.stdin && std.stdin.isTTY) || (std.stdout && std.stdout.isTTY));
  } catch {
    return false;
  }
}

// Proofs of life: the agent must not exit until its detached updater has
// proven it is alive, or a silently dead updater strands the host with no
// agent and no marker (exactly what the transcript file was added to
// diagnose). The updater logs "updater <runId> started" as its first line;
// this resolves when that line appears in the transcript and throws when
// the timeout expires first.
async function waitForUpdaterStart({ readLog, runId, timeoutMs = 15000, tickMs = 200, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    let text = "";
    try {
      text = await readLog();
    } catch {
      text = "";
    }
    if (typeof text === "string" && text.includes(`updater ${runId} started`)) {
      return true;
    }
    if (now() >= deadline) {
      throw new Error(`updater did not start within ${timeoutMs}ms (no transcript line for ${runId})`);
    }
    await new Promise((resolve) => setTimeout(resolve, tickMs));
  }
}

// Called once at boot: if the on-disk marker is a pending upgrade *for
// this exact version*, the new binary is alive and well — claim it by
// flipping the marker to ok. Anything else (missing, corrupt, another
// version, already settled) is left untouched and returns false, so a
// stale marker can never report a success that did not happen here.
function claimPendingUpgrade(stateDir, currentVersion) {
  let record = null;
  try {
    record = loadUpgradeResult(stateDir);
  } catch {
    return false;
  }
  if (!record || record.restart !== "pending" || record.to !== currentVersion) {
    return false;
  }
  try {
    saveUpgradeResult(stateDir, { ...record, restart: "ok", claimedAt: new Date().toISOString() });
  } catch {
    return false;
  }
  return true;
}

// Companion moves: auxiliary files riding the release zip (self-check
// script) land next to the new exe. Best-effort by design — the exe
// already verified above, so a companion failure logs and continues. It
// never writes a failed marker or exits non-zero.
function companionLines(companions) {
  if (!companions || companions.length === 0) return [];
  const out = [
    "# 3. Companions: auxiliary files riding the release zip.",
    "$compDir = Split-Path -Parent $current",
  ];
  for (const c of companions) {
    out.push(
      `Write-UpgradeLog 'companion: updating ${c.name}'`,
      "try {",
      `  Move-Item -Force -Path ${psQuote(c.stagedPath)} -Destination (Join-Path $compDir ${psQuote(c.name)})`,
      `  Write-UpgradeLog 'companion: ${c.name} updated'`,
      "} catch {",
      `  Write-UpgradeLog "companion: ${c.name} skipped ($($_.Exception.Message))"`,
      "}"
    );
  }
  return out;
}

function buildUpdaterScript({ pid, currentExe, candidateExe, taskName, interactive, stateDir, fromVersion, toVersion, runId, companions = [] }) {
  if (typeof runId !== "string" || runId === "") throw new Error("updater script needs a runId (used for the proof-of-life handshake)");
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`invalid agent pid for updater script: ${pid}`);
  if (typeof currentExe !== "string" || !currentExe) throw new Error("updater script needs currentExe");
  if (typeof candidateExe !== "string" || !candidateExe) throw new Error("updater script needs candidateExe");
  if (typeof taskName !== "string" || !taskName) throw new Error("updater script needs taskName");
  if (!Array.isArray(companions)) throw new Error("updater script needs companions as an array");
  for (const c of companions) {
    if (!c || typeof c.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(c.name)) {
      throw new Error(`updater script needs a plain file name for each companion (got ${JSON.stringify(c && c.name)})`);
    }
    if (typeof c.stagedPath !== "string" || !c.stagedPath) {
      throw new Error(`updater script needs a stagedPath for companion ${c.name}`);
    }
  }
  const dir = stateDir || path.win32.dirname(currentExe);
  const expected = toVersion ? `hyperv-agent ${toVersion}` : "";
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    `$agentPid = ${pid}`,
    `$current = ${psQuote(currentExe)}`,
    `$candidate = ${psQuote(candidateExe)}`,
    `$taskName = ${psQuote(taskName)}`,
    `$interactive = $${interactive ? "true" : "false"}`,
    `$stateDir = ${psQuote(dir)}`,
    `$fromVersion = ${psQuote(fromVersion || "")}`,
    `$toVersion = ${psQuote(toVersion || "")}`,
    `$expected = ${psQuote(expected)}`,
    "$logFile = Join-Path $stateDir 'upgrade.log'",
    "function Write-UpgradeLog($msg) {",
    "  try { \"[$(Get-Date -Format o)] $msg\" | Add-Content -Path $logFile -Encoding utf8 } catch { }",
    "}",
    "function Write-UpgradeResult($restart) {",
    "  $marker = @{ from = $fromVersion; to = $toVersion; at = (Get-Date -Format o); restart = $restart }",
    "  $marker | ConvertTo-Json | Set-Content -Path (Join-Path $stateDir 'upgrade-result.json') -Encoding utf8",
    "}",
    "Write-UpgradeLog \"updater " + runId + " started for agent PID $agentPid ($fromVersion -> $toVersion)\"",
    "# 1. Wait for the old agent to exit (it exits after detaching us). The",
    "# wait is bounded: PIDs get reused, so an endless wait on a recycled",
    "# PID would hang forever with no marker. After the timeout we proceed",
    "# anyway — a still-running agent fails the swap loudly below instead.",
    "$alive = $true",
    "for ($i = 0; $i -lt 180 -and (Get-Process -Id $agentPid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 500 }",
    "if (Get-Process -Id $agentPid -ErrorAction SilentlyContinue) { Write-UpgradeLog 'waiting for agent exit timed out; attempting swap anyway' } else { Write-UpgradeLog 'waiting for agent exit: agent gone' }",
    "# 2. Swap: current -> .bak (single generation), candidate -> in place.",
    "$bak = \"$current.bak\"",
    "$swapped = $false",
    "try {",
    "  Write-UpgradeLog 'swap: moving current aside'",
    "  if (Test-Path $bak) { Remove-Item -Force $bak }",
    "  Move-Item -Force -Path $current -Destination $bak",
    "  $swapped = $true",
    "  Write-UpgradeLog 'swap: moving candidate in place'",
    "  Move-Item -Force -Path $candidate -Destination $current",
    "  Write-UpgradeLog 'verify-boot: running in-place binary --version'",
    "  $out = & $current --version 2>&1",
    "  if ($LASTEXITCODE -ne 0) { throw \"verify-boot exited with code $LASTEXITCODE\" }",
    "  if ($expected -ne '' -and \"$out\".Trim() -ne $expected) { throw \"verify-boot version mismatch: $out\" }",
    "  Write-UpgradeLog \"verify-boot: OK ($($out.Trim()))\"",
    "} catch {",
    "  Write-UpgradeLog \"swap failed: $($_.Exception.Message)\"",
    "  if ($swapped -and (Test-Path $bak)) { Move-Item -Force -Path $bak -Destination $current }",
    "  Write-UpgradeResult 'failed'",
    "  exit 1",
    "}",
    ...companionLines(companions),
    "# 4. Restart: scheduled task first, interactive relaunch as fallback.",
    "# A native non-zero exit never throws in 5.1, so gate on $LASTEXITCODE.",
    "$restarted = $false",
    "try { schtasks /run /tn $taskName; if ($LASTEXITCODE -eq 0) { $restarted = $true; Write-UpgradeLog \"restart: scheduled task accepted start\" } else { Write-UpgradeLog \"restart: schtasks exit code $LASTEXITCODE\" } } catch { Write-UpgradeLog \"restart: schtasks threw $($_.Exception.Message)\" }",
    "if (-not $restarted -and $interactive) {",
    "  Write-UpgradeLog 'restart: falling back to direct relaunch'",
    "  $env:AGENT_INTERACTIVE_CONSOLE = '1'",
    "  try { $relaunched = Start-Process -FilePath $current -PassThru; Start-Sleep -Seconds 3; if ($relaunched -and -not $relaunched.HasExited) { $restarted = $true; Write-UpgradeLog \"restart: relaunched process $($relaunched.Id) alive\" } else { Write-UpgradeLog 'restart: relaunched process exited immediately' } } catch { Write-UpgradeLog \"restart: relaunch threw $($_.Exception.Message)\" }",
    "}",
    "if ($restarted) { Write-UpgradeResult 'ok'; Write-UpgradeLog 'restart: ok' } else { Write-UpgradeResult 'restartFailed'; Write-UpgradeLog 'restart: FAILED, manual start required' }",
    "",
  ];
  return lines.join("\r\n");
}

// Durable restart-handoff marker beside the state dir. The updater (or
// the pre-spawn orchestration) records pending/ok/restartFailed/failed;
// the new boot reads it back for the banner + Updates section.
function markerPath(stateDir) {
  return path.join(stateDir, MARKER_NAME);
}

function saveUpgradeResult(stateDir, result) {
  if (typeof stateDir !== "string" || !stateDir) throw new Error("saveUpgradeResult needs stateDir");
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("saveUpgradeResult needs a result object");
  fs.mkdirSync(stateDir, { recursive: true });
  const file = markerPath(stateDir);
  fs.writeFileSync(file, JSON.stringify(result, null, 2) + "\n", "utf8");
  return file;
}

function loadUpgradeResult(stateDir) {
  try {
    const data = JSON.parse(fs.readFileSync(markerPath(stateDir), "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

module.exports = {
  getLatestContinuous,
  getReleaseAsset,
  downloadAndVerify,
  verifyBoot,
  isInteractiveConsole,
  waitForUpdaterStart,
  claimPendingUpgrade,
  buildUpdaterScript,
  saveUpgradeResult,
  loadUpgradeResult,
};
