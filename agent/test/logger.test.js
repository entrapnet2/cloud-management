"use strict";

// File logging tests: daily rotation by filename, 7-day retention, and
// console tee behavior. Uses an in-memory fs double plus a controllable
// clock — no real files, no waiting for midnight.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const {
  RETENTION_DAYS,
  dayKey,
  dayFromName,
  pruneOldLogs,
  installFileLogging,
} = require("../src/logger");

function memfs(seed = {}) {
  const files = { ...seed };
  let dirs = [];
  return {
    files,
    mkdirSync: (dir) => {
      dirs.push(dir);
    },
    appendFileSync: (p, s) => {
      files[p] = (files[p] || "") + s;
    },
    readdirSync: (dir) => Object.keys(files).filter((p) => path.dirname(p) === dir).map((p) => path.basename(p)),
    unlinkSync: (p) => {
      delete files[p];
    },
    existsSync: (p) => p in files,
  };
}

function clockAt(iso) {
  let t = new Date(iso).getTime();
  return { now: () => new Date(t), advanceMs: (ms) => { t += ms; } };
}

test("dayKey formats local days and dayFromName accepts only log files", () => {
  assert.equal(dayKey(new Date(2026, 11, 7, 23, 59)), "2026-12-07");
  assert.equal(dayKey(new Date(2026, 0, 5, 0, 0)), "2026-01-05");
  assert.equal(dayFromName("agent-2026-12-07.log"), "2026-12-07");
  assert.equal(dayFromName("agent-2026-13-40.log"), "2026-13-40");
  assert.equal(dayFromName("notes.txt"), null);
  assert.equal(dayFromName("agent-old.log"), null);
});

test("prune keeps 7 days, deletes older, ignores foreign files", () => {
  const files = {};
  for (let d = 1; d <= 12; d++) {
    files[`/logs/agent-2026-01-${String(d).padStart(2, "0")}.log`] = "x";
  }
  files["/logs/notes.txt"] = "keep me";
  const fsx = memfs(files);
  const { deleted } = pruneOldLogs({ fsImpl: fsx, dir: "/logs", today: new Date(2026, 0, 12, 12, 0) });
  // Keeps Jan 6..12 (7 days), deletes Jan 1..5, leaves notes.txt alone.
  assert.deepEqual(deleted.sort(), [
    "agent-2026-01-01.log",
    "agent-2026-01-02.log",
    "agent-2026-01-03.log",
    "agent-2026-01-04.log",
    "agent-2026-01-05.log",
  ]);
  assert.ok("/logs/notes.txt" in fsx.files, "foreign files are never touched");
  assert.ok(!Object.keys(fsx.files).some((k) => k.endsWith("agent-2026-01-01.log")), "oldest file is gone");
  const remaining = Object.keys(fsx.files).filter((p) => p.endsWith(".log")).length;
  assert.equal(remaining, 7);
});

test("writes roll over to a new file after midnight", () => {
  const fsx = memfs();
  const clk = clockAt("2026-12-07T23:59:30");
  const logged = [];
  const fake = { log: (...a) => logged.push(["log", ...a]), warn: () => {}, error: () => {} };
  const restore = installFileLogging({ dir: "/logs", clock: clk.now, consoleObj: fake, fsImpl: fsx });
  try {
    fake.log("before midnight");
    assert.ok(("/logs/agent-2026-12-07.log" in fsx.files));
    clk.advanceMs(31 * 1000);
    fake.log("after midnight");
    assert.ok(("/logs/agent-2026-12-08.log" in fsx.files));
    assert.match(fsx.files["/logs/agent-2026-12-08.log"], /after midnight/);
    assert.ok(!fsx.files["/logs/agent-2026-12-07.log"].includes("after midnight"));
  } finally {
    restore();
  }
});

test("console output still happens when file writes fail", () => {
  const logged = [];
  const fake = { log: (...a) => logged.push(a.join(" ")), warn: () => {}, error: () => {} };
  const badFs = {
    mkdirSync: () => {},
    readdirSync: () => [],
    appendFileSync: () => { throw new Error("disk full"); },
    unlinkSync: () => {},
  };
  const stamp = new Date(2026, 11, 7, 12, 0, 0).toISOString();
  const restore = installFileLogging({ dir: "/logs", clock: () => new Date(2026, 11, 7, 12, 0, 0), consoleObj: fake, fsImpl: badFs });
  try {
    fake.log("hello");
    assert.deepEqual(logged, [`[${stamp}] [INFO] hello`]);
  } finally {
    restore();
  }
  assert.equal(RETENTION_DAYS, 7);
});
