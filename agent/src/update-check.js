"use strict";

// Self update check: compare the baked-in build version against the max
// versioned asset on this repo's `continuous` release. Best effort only
// — an offline host must boot normally, so every failure mode resolves
// to "unknown", never to an exception that blocks startup.

const RELEASES_URL =
  "https://api.github.com/repos/entrapnet2/cloud-management/releases/tags/continuous";
const RELEASE_PAGE = "https://github.com/entrapnet2/cloud-management/releases";

// "v1.2" / "1.2.3" -> [1,2] / [1,2,3]; anything else -> null ("dev", "").
function parseVersion(s) {
  const m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?\s*$/.exec(String(s == null ? "" : s));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] == null ? 0 : m[3])];
}

function isNewer(current, latest) {
  const c = parseVersion(current);
  const l = parseVersion(latest);
  if (c === null || l === null) return false;
  for (let i = 0; i < 3; i++) {
    if (l[i] !== c[i]) return l[i] > c[i];
  }
  return false;
}

async function fetchLatest({ fetchImpl = fetch, url = RELEASES_URL, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: "application/vnd.github+json" } });
    if (!res || !res.ok) return null;
    const data = await res.json().catch(() => null);
    // Single discovery path: the continuous release carries one versioned
    // zip per build; latest is the numeric max (never string max). The
    // checksum asset is required here too — without it the page would
    // offer an update the download job must refuse.
    const assets = data && Array.isArray(data.assets) ? data.assets : null;
    if (!assets) return null;
    let best = null;
    for (const a of assets) {
      const name = a && typeof a.name === "string" ? a.name : "";
      const m = /^hyperv-agent-(\d+)\.(\d+)\.zip$/.exec(name);
      if (!m) continue;
      const version = `${Number(m[1])}.${Number(m[2])}`;
      if (best === null || isNewer(best, version)) best = version;
    }
    if (best === null) return null;
    const shaAsset = assets.find((a) => a && a.name === "SHA256SUMS.txt" && typeof a.browser_download_url === "string");
    if (!shaAsset) return null;
    return best;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function checkForUpdate({ currentVersion, fetchImpl, timeoutMs } = {}) {
  const latest = await fetchLatest({ fetchImpl, timeoutMs });
  if (latest === null) return { current: currentVersion, latest: null, offline: true, update: false };
  const update = isNewer(currentVersion, latest);
  return { current: currentVersion, latest, offline: false, update, url: update ? `${RELEASE_PAGE}/tag/continuous` : null };
}

// Outcome lines for a check result (the boot banner already names the
// running version). Called for both the boot check and periodic re-checks.
function formatVersionReport(r) {
  if (r.offline) return ["hyperv agent: could not reach GitHub releases (offline?) — continuing"];
  if (r.update) return [`hyperv agent: update available: v${r.current} -> v${r.latest} — ${r.url}`];
  return [`hyperv agent: up to date (v${r.current}).`];
}

// True when a periodic re-check is due. Pure for testability.
function shouldRecheck(lastCheckMs, nowMs, intervalMs = 3600 * 1000) {
  return nowMs - lastCheckMs >= intervalMs;
}

// Decides what to log for a check: a boot check always logs, a periodic
// one only announces a newly seen update (no hourly spam).
function reportUpdate(r, announced, always) {
  if (r.update && (always || announced !== r.latest)) return { lines: formatVersionReport(r), announced: r.latest };
  if (always) return { lines: formatVersionReport(r), announced };
  return { lines: [], announced };
}

module.exports = {
  RELEASES_URL,
  RELEASE_PAGE,
  parseVersion,
  isNewer,
  fetchLatest,
  checkForUpdate,
  formatVersionReport,
  shouldRecheck,
  reportUpdate,
};
