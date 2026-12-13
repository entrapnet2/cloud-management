"use strict";

// Local file-backed state for offline runs: resume state per run id,
// append-only audit spool with idempotency keys, and a VM mapping cache.
// All paths take an explicit dir (production passes the exe-adjacent dir);
// nothing here touches the network. Uploading spooled entries uses an
// injected sender so tests never need a live API.

const fs = require("node:fs");
const path = require("node:path");

function statePath(dir) {
  return path.join(dir, "provision-state.json");
}

function auditPath(dir) {
  return path.join(dir, "audit-spool.jsonl");
}

function cachePath(dir) {
  return path.join(dir, "vm-cache.json");
}

function readJsonFile(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// Best-effort owner-only permissions: chmod on POSIX, icacls on Windows.
// Never throws — state must never break provisioning.
function restrictFile(p) {
  try {
    if (process.platform === "win32") {
      const { execFileSync } = require("node:child_process");
      execFileSync("icacls", [p, "/inheritance:r", "/grant:r", "Administrators:(F)", "SYSTEM:(F)"], { stdio: "ignore" });
    } else {
      fs.chmodSync(p, 0o600);
    }
  } catch {
    /* best effort only */
  }
}

function secureWriteFile(p, content) {
  fs.writeFileSync(p, content, "utf8");
  restrictFile(p);
}

function loadState(dir, runId) {
  const all = readJsonFile(statePath(dir), {});
  if (typeof all !== "object" || all === null || !(runId in all)) return null;
  return all[runId];
}

function saveState(dir, runId, state) {
  ensureDir(dir);
  const all = readJsonFile(statePath(dir), {});
  const next = typeof all === "object" && all !== null ? { ...all } : {};
  next[runId] = state;
  secureWriteFile(statePath(dir), JSON.stringify(next, null, 2));
}

function appendAudit(dir, entry) {
  ensureDir(dir);
  const record = { ...entry, at: new Date().toISOString(), sent: false };
  const line = JSON.stringify(record) + "\n";
  try {
    fs.appendFileSync(auditPath(dir), line, "utf8");
  } catch {
    throw new Error(`cannot write audit spool: ${auditPath(dir)}`);
  }
  restrictFile(auditPath(dir));
  try {
    // Keep the spool bounded: entries older than the display window are
    // dropped on every append (best-effort; the append above stands).
    pruneAudit(dir);
  } catch {
    // ignore pruning errors; the audit record itself was written
  }
  return record;
}

function loadAudit(dir) {
  try {
    const raw = fs.readFileSync(auditPath(dir), "utf8");
    return raw
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

// Display window for the loopback activity feed: the page shows only
// recent records, and appends prune anything older so the spool file
// itself stays bounded. Entries with a missing/unparseable timestamp
// fail open (kept) — appendAudit always stamps `at`, so an undated line
// is foreign data we must not silently destroy.
const AUDIT_WINDOW_MS = 48 * 3600 * 1000;

function auditInWindow(entry, now = Date.now(), maxAgeMs = AUDIT_WINDOW_MS) {
  if (!entry || typeof entry !== "object") return true;
  const at = entry.at;
  if (typeof at !== "string" || at === "") return true;
  const t = Date.parse(at);
  if (Number.isNaN(t)) return true;
  return t >= now - maxAgeMs;
}

function loadRecentAudit(dir, maxAgeMs = AUDIT_WINDOW_MS) {
  const now = Date.now();
  return loadAudit(dir)
    .filter((e) => auditInWindow(e, now, maxAgeMs))
    .reverse();
}

function pruneAudit(dir, maxAgeMs = AUDIT_WINDOW_MS) {
  const entries = loadAudit(dir);
  const now = Date.now();
  const kept = entries.filter((e) => auditInWindow(e, now, maxAgeMs));
  if (kept.length !== entries.length) saveAudit(dir, kept);
  return kept;
}

function saveAudit(dir, entries) {
  ensureDir(dir);
  secureWriteFile(auditPath(dir), entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : ""));
}

// Uploads unsent spool entries via an injected sender. The sender returns
// the confirmed idempotency keys; only confirmed entries are marked sent,
// so a retry never duplicates an upload.
async function uploadSpool(dir, sender) {
  const entries = loadAudit(dir);
  const unsent = entries.filter((e) => !e.sent);
  if (unsent.length === 0) return { uploaded: 0 };
  const confirmed = new Set(await sender(unsent));
  let uploaded = 0;
  for (const e of entries) {
    if (!e.sent && confirmed.has(e.idempotencyKey)) {
      e.sent = true;
      uploaded += 1;
    }
  }
  saveAudit(dir, entries);
  return { uploaded };
}

function loadCache(dir) {
  const v = readJsonFile(cachePath(dir), null);
  return v === null || typeof v !== "object" ? v : v;
}

function saveCache(dir, cache) {
  ensureDir(dir);
  secureWriteFile(cachePath(dir), JSON.stringify(cache, null, 2));
}

// Library target claim marker: Move-VMStorage writes
// `.hyperv-agent.json` {vm, at} into the target dir it just populated.
// vm/delete only removes VHDs outside the private cache when such a marker
// names the VM being deleted — the marker proves the agent (not the
// operator) put those bytes there, and the guard at move time guarantees
// the dir held nothing else when claimed. No marker, no touch.
const LIBRARY_MARKER = ".hyperv-agent.json";

function libraryMarkerPath(dir) {
  return path.join(dir, LIBRARY_MARKER);
}

function writeLibraryMarker(dir, record, fsImpl = fs) {
  if (!record || typeof record !== "object" || typeof record.vm !== "string" || record.vm === "") {
    throw new Error("writeLibraryMarker needs { vm }");
  }
  const file = libraryMarkerPath(dir);
  fsImpl.writeFileSync(file, JSON.stringify({ vm: record.vm, at: new Date().toISOString() }) + "\n", "utf8");
  return file;
}

function readLibraryMarker(dir, fsImpl = fs) {
  try {
    const raw = fsImpl.readFileSync(libraryMarkerPath(dir), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.vm !== "string" || parsed.vm === "") return null;
    return parsed;
  } catch {
    return null;
  }
}

// Walk up from a VHD path looking for a marker that names this VM.
// Returns the claiming directory or null. Bounded depth, stops at the
// filesystem root; never follows anything but plain parent links.
function findClaimedDir(startPath, vmName, { fsImpl = fs, maxDepth = 6 } = {}) {
  if (typeof startPath !== "string" || startPath === "" || typeof vmName !== "string" || vmName === "") return null;
  let dir = path.dirname(startPath);
  for (let i = 0; i < maxDepth; i++) {
    const hit = readLibraryMarker(dir, fsImpl);
    if (hit && hit.vm === vmName) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function natMapPath(dir) {
  return path.join(dir, "nat-map.json");
}

// Per-VM public NAT mapping ({ vmName: { publicIp, publicPort } }) for the
// NAT chain detail view. Owner-only file like the spool/cache; missing or
// corrupt files read as an empty map.
function loadNatMap(dir) {
  const v = readJsonFile(natMapPath(dir), {});
  if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
  return v;
}

function saveNatMap(dir, map) {
  ensureDir(dir);
  secureWriteFile(natMapPath(dir), JSON.stringify(map, null, 2));
}

module.exports = {
  loadState,
  saveState,
  appendAudit,
  loadAudit,
  loadRecentAudit,
  pruneAudit,
  AUDIT_WINDOW_MS,
  LIBRARY_MARKER,
  libraryMarkerPath,
  writeLibraryMarker,
  readLibraryMarker,
  findClaimedDir,
  saveAudit,
  uploadSpool,
  loadCache,
  saveCache,
  loadNatMap,
  saveNatMap,
};
