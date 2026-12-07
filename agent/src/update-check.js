"use strict";

// Self update check: compare the baked-in build version against the latest
// GitHub release. Best effort only — an offline host must boot normally,
// so every failure mode resolves to "unknown", never to an exception that
// blocks startup.

const RELEASES_URL =
  "https://api.github.com/repos/entrapnet2/cloud-management/releases/latest";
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
    const tag = data && typeof data.tag_name === "string" ? data.tag_name : "";
    return parseVersion(tag) ? tag.replace(/^v/, "") : null;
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
  return { current: currentVersion, latest, offline: false, update, url: update ? `${RELEASE_PAGE}/tag/v${latest}` : null };
}

module.exports = {
  RELEASES_URL,
  RELEASE_PAGE,
  parseVersion,
  isNewer,
  fetchLatest,
  checkForUpdate,
};
