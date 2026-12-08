"use strict";

// File logging with daily rotation and 7-day retention.
//
// One file per local day: <dir>/agent-YYYY-MM-DD.log. Filenames drive both
// rotation (a new day opens a new file on the next write) and retention
// (anything older than 7 days is deleted at startup and on day rollover),
// so no file-handle juggling or timers are needed: midnight rotation
// happens naturally on the first write after midnight.
//
// installFileLogging() tees console.log/warn/error to the file, so every
// existing log line in the agent is captured without touching call sites.
// All I/O and the clock are injectable for tests.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const RETENTION_DAYS = 7;

function dayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function logFileFor(dir, day) {
  return path.join(dir, `agent-${day}.log`);
}

// Valid log-file name <-> day string. Anything else on disk is ignored,
// never deleted.
function dayFromName(name) {
  const m = /^agent-(\d{4})-(\d{2})-(\d{2})\.log$/.exec(name);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function ensureDir(fsImpl, dir) {
  fsImpl.mkdirSync(dir, { recursive: true });
}

function pruneOldLogs({ fsImpl = fs, dir, today, keepDays = RETENTION_DAYS }) {
  let entries;
  try {
    entries = fsImpl.readdirSync(dir);
  } catch {
    return { deleted: [] };
  }
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  cutoff.setDate(cutoff.getDate() - (keepDays - 1));
  const cutoffKey = dayKey(cutoff);
  const deleted = [];
  for (const name of entries) {
    const day = dayFromName(name);
    if (day === null || day >= cutoffKey) continue;
    try {
      fsImpl.unlinkSync(path.join(dir, name));
      deleted.push(name);
    } catch {
      // Best effort: a locked file is retried on the next rollover.
    }
  }
  return { deleted };
}

function formatLine(level, args, now) {
  const stamp = now.toISOString();
  const msg = args
    .map((a) => (typeof a === "string" ? a : safeJson(a)))
    .join(" ");
  return `[${stamp}] [${level}] ${msg}${os.EOL}`;
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

// Tee console output to the daily log file, stamping every line the same
// way for both destinations: `[ISO time] [LEVEL] message`. Console output
// is what the operator watches, so it carries timestamps too — not just
// the file. Returns a restore function.
// `clock` must return the current Date (injectable for tests).
function installFileLogging({
  dir,
  clock = () => new Date(),
  consoleObj = console,
  fsImpl = fs,
} = {}) {
  if (!dir) throw new Error("installFileLogging requires a log dir");
  ensureDir(fsImpl, dir);
  let currentDay = dayKey(clock());
  pruneOldLogs({ fsImpl, dir, today: clock() });

  const orig = {
    log: consoleObj.log,
    warn: consoleObj.warn,
    error: consoleObj.error,
  };
  function write(level, args) {
    const now = clock();
    const day = dayKey(now);
    if (day !== currentDay) {
      currentDay = day;
      pruneOldLogs({ fsImpl, dir, today: now });
    }
    const stamped = formatLine(level, args, now).trimEnd();
    try {
      fsImpl.appendFileSync(logFileFor(dir, day), stamped + os.EOL, "utf8");
    } catch {
      // Logging must never crash the agent; console output still happened.
    }
    return stamped;
  }
  consoleObj.log = (...args) => {
    orig.log(write("INFO", args));
  };
  consoleObj.warn = (...args) => {
    orig.warn(write("WARN", args));
  };
  consoleObj.error = (...args) => {
    orig.error(write("ERROR", args));
  };
  return function restore() {
    consoleObj.log = orig.log;
    consoleObj.warn = orig.warn;
    consoleObj.error = orig.error;
  };
}

module.exports = {
  RETENTION_DAYS,
  dayKey,
  dayFromName,
  pruneOldLogs,
  installFileLogging,
};
