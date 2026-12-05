"use strict";

// Test entrypoint: `node --test <dir>` is unreliable in some runtimes, so
// `npm test` runs this instead. It resolves *.test.js files explicitly and
// forwards `npm test -- <substring>` as a file filter (e.g. schema.test.js).

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const all = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith(".test.js"))
  .map((f) => path.join(__dirname, f))
  .sort();

const filters = process.argv.slice(2);
const files = filters.length
  ? all.filter((f) => filters.some((a) => f.endsWith(a)))
  : all;

if (files.length === 0) {
  console.error(`no test files match: ${filters.join(" ")}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(res.status ?? 1);
