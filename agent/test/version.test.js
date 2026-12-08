"use strict";

// Update check tests: version parsing/comparison, offline resilience, and
// the --version flag + boot banner via the real entry point.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const {
  parseVersion,
  isNewer,
  fetchLatest,
  checkForUpdate,
  formatVersionReport,
  shouldRecheck,
  reportUpdate,
} = require("../src/update-check");

test("parseVersion handles tags, partials, and junk", () => {
  assert.deepEqual(parseVersion("v1.2"), [1, 2, 0]);
  assert.deepEqual(parseVersion("1.2.3"), [1, 2, 3]);
  assert.deepEqual(parseVersion("  v10.20.30  "), [10, 20, 30]);
  assert.equal(parseVersion("dev"), null);
  assert.equal(parseVersion(""), null);
  assert.equal(parseVersion(null), null);
  assert.equal(parseVersion("1.x"), null);
});

test("isNewer compares numerically, unknown means no", () => {
  assert.equal(isNewer("1.2", "1.3"), true);
  assert.equal(isNewer("1.9", "1.10"), true);
  assert.equal(isNewer("1.3", "1.3"), false);
  assert.equal(isNewer("2.0", "1.9"), false);
  assert.equal(isNewer("dev", "1.3"), false);
  assert.equal(isNewer("1.3", "dev"), false);
});

test("fetchLatest returns the max asset version and swallows every failure mode", async () => {
  const release = (names) => async () => ({
    ok: true,
    json: async () => ({ assets: [...names.map((n) => ({ name: n, browser_download_url: `https://example.com/dl/${n}` })), { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/dl/SHA256SUMS.txt" }] }),
  });
  const ok = await fetchLatest({ fetchImpl: release(["hyperv-agent-1.4.zip", "hyperv-agent-1.13.zip", "notes.txt"]) });
  assert.equal(ok, "1.13");
  const badStatus = await fetchLatest({ fetchImpl: async () => ({ ok: false, status: 403 }) });
  assert.equal(badStatus, null);
  const badJson = await fetchLatest({ fetchImpl: async () => ({ ok: true, json: async () => { throw new Error("nope"); } }) });
  assert.equal(badJson, null);
  const threw = await fetchLatest({
    fetchImpl: () => { throw new Error("dns"); },
  });
  assert.equal(threw, null);
  const nonTag = await fetchLatest({ fetchImpl: async () => ({ ok: true, json: async () => ({}) }) });
  assert.equal(nonTag, null);
  const noAssets = await fetchLatest({ fetchImpl: release(["notes.txt", "hyperv-agent-latest.zip"]) });
  assert.equal(noAssets, null);
});

test("checkForUpdate reports update, current, and offline distinctly", async () => {
  const sha = { name: "SHA256SUMS.txt", browser_download_url: "https://example.com/dl/SHA256SUMS.txt" };
  const release114 = async () => ({
    ok: true,
    json: async () => ({ assets: [{ name: "hyperv-agent-1.4.zip", browser_download_url: "https://example.com/dl/x.zip" }, sha] }),
  });
  const newer = await checkForUpdate({
    currentVersion: "1.2",
    fetchImpl: release114,
  });
  assert.equal(newer.update, true);
  assert.equal(newer.latest, "1.4");
  assert.ok(newer.url.includes("releases/tag/continuous"));

  const same = await checkForUpdate({
    currentVersion: "1.3",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ assets: [{ name: "hyperv-agent-1.3.zip", browser_download_url: "https://example.com/dl/x.zip" }, sha] }),
    }),
  });
  assert.equal(same.update, false);
  assert.equal(same.offline, false);

  const offline = await checkForUpdate({
    currentVersion: "1.3",
    fetchImpl: async () => { throw new Error("no network"); },
  });
  assert.equal(offline.update, false);
  assert.equal(offline.offline, true);
  assert.equal(offline.latest, null);
});

test("--version prints and exits 0 without any config", () => {
  const entry = path.join(__dirname, "..", "src", "agent.js");
  const r = spawnSync(process.execPath, [entry, "--version"], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.status, 0);
  assert.match((r.stdout || "").trim(), /^hyperv-agent \S+$/);
});

test("formatVersionReport covers offline, update, and current", () => {
  assert.deepEqual(formatVersionReport({ current: "1.2", latest: null, offline: true, update: false }), [
    "hyperv agent: could not reach GitHub releases (offline?) — continuing",
  ]);
  assert.deepEqual(formatVersionReport({ current: "1.2", latest: "1.3", offline: false, update: true, url: "u" }), [
    "hyperv agent: update available: v1.2 -> v1.3 — u",
  ]);
  assert.deepEqual(formatVersionReport({ current: "1.3", latest: "1.3", offline: false, update: false }), [
    "hyperv agent: up to date (v1.3).",
  ]);
});

test("shouldRecheck fires only after the interval", () => {
  assert.equal(shouldRecheck(0, 3599999), false);
  assert.equal(shouldRecheck(0, 3600000), true);
  assert.equal(shouldRecheck(1000, 2000, 5000), false);
});

test("reportUpdate announces only new updates unless forced", () => {
  const upd = { current: "1.2", latest: "1.3", offline: false, update: true, url: "u" };
  let out = reportUpdate(upd, null, false);
  assert.equal(out.announced, "1.3");
  assert.equal(out.lines.length, 1);
  out = reportUpdate(upd, "1.3", false);
  assert.deepEqual(out.lines, []);
  const cur = { current: "1.3", latest: "1.3", offline: false, update: false };
  assert.deepEqual(reportUpdate(cur, null, false).lines, []);
  assert.equal(reportUpdate(cur, null, true).lines.length, 1);
});

test("fetchLatest without a checksum asset resolves to null (single discovery path)", async () => {
  const shaLess = async () => ({
    ok: true,
    json: async () => ({ assets: [{ name: "hyperv-agent-1.13.zip", browser_download_url: "https://example.com/dl/x.zip" }] }),
  });
  assert.equal(await fetchLatest({ fetchImpl: shaLess }), null);
});
