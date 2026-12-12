"use strict";

// One agent per state dir. The lock file holds the owner's pid; a second
// agent refuses to boot while that pid is alive (duplicates fight over
// loopback ports, power jobs, and self-updates). A dead pid is stale —
// a crash, or an upgrade handoff (the detached updater relaunches only
// after the old pid exits) — and may be taken over. Never throws: any
// doubt resolves to taking the lock, so a broken state dir can never
// brick the host.

const fs = require("node:fs");
const path = require("node:path");

function lockPath(stateDir) {
  return path.join(stateDir, "agent.lock");
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readLock(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    if (!Number.isInteger(data.pid) || data.pid <= 0) return null;
    return data;
  } catch {
    return null;
  }
}

function acquireSingletonLock(stateDir) {
  const file = lockPath(stateDir);
  try {
    fs.mkdirSync(stateDir, { recursive: true });
  } catch {
    // State dir best-effort; the write below reports.
  }
  const tryClaim = () => {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + "\n", {
        flag: "wx",
        encoding: "utf8",
      });
      return { held: true, holderPid: process.pid };
    } catch (err) {
      if (err && err.code === "EEXIST") return null;
      // Unwritable state dir (permissions, read-only media): refusing to
      // boot here would brick the host over a lock we cannot keep anyway.
      return { held: true, holderPid: process.pid };
    }
  };
  for (let attempt = 0; ; attempt++) {
    const claimed = tryClaim();
    if (claimed) return claimed;
    const existing = readLock(file);
    if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
      return { held: false, holderPid: existing.pid };
    }
    try {
      fs.unlinkSync(file);
    } catch {
      // Lost a race or nothing to clear; the claim below decides.
    }
    // Pathological filesystem (unlink never sticks): boot like today
    // rather than spin forever.
    if (attempt >= 1) return { held: true, holderPid: process.pid };
  }
}

module.exports = { acquireSingletonLock };
