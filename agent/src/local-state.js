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
  saveAudit,
  uploadSpool,
  loadCache,
  saveCache,
  loadNatMap,
  saveNatMap,
};
