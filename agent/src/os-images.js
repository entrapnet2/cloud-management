"use strict";

// OS image catalog + verified download cache (Phase 1): an operator-
// editable JSON catalog next to the exe, and fetch-to-cache for preset
// or custom image URLs. Downloads stream to a `.part` file, are verified
// against sha256 when one was provided, then renamed into place; a
// cached file is re-verified on every reuse and re-downloaded when its
// bytes no longer match. Node built-ins only (the exe is a Node 22 SEA
// bundle); `fetchImpl` is injectable for hermetic tests.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");

function safeLog(onLog, line) {
  try {
    if (typeof onLog === "function") onLog(String(line));
  } catch {
    // Logging must never break a download.
  }
}

// Load the image catalog: a JSON array of { name, url, sha256?, kind? }
// (an object wrapping the array under `images` is also accepted). Only
// entries with string `name`/`url` are kept; `sha256`/`kind` are kept
// when they are strings. Any failure — missing file, bad JSON, wrong
// shape — returns [], so a corrupt or hand-edited catalog degrades to
// local-path-only instead of breaking the page. Never throws.
function loadCatalog(catalogPath) {
  try {
    const data = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
    const entries = Array.isArray(data)
      ? data
      : data && typeof data === "object" && Array.isArray(data.images)
        ? data.images
        : null;
    if (!entries) return [];
    const catalog = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      if (typeof entry.name !== "string" || !entry.name.trim()) continue;
      if (typeof entry.url !== "string" || !entry.url.trim()) continue;
      const kept = { name: entry.name, url: entry.url };
      if (typeof entry.sha256 === "string" && entry.sha256.trim()) kept.sha256 = entry.sha256.trim();
      if (typeof entry.kind === "string" && entry.kind.trim()) kept.kind = entry.kind.trim();
      catalog.push(kept);
    }
    return catalog;
  } catch {
    return [];
  }
}

// decodeURIComponent throws on a bare `%` (which passes URL validation),
// so a failed decode falls back to the raw segment instead of escaping
// as a raw URIError — download failures still surface as
// `download failed for <url>`.
function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function urlBasename(url) {
  let base = "";
  try {
    base = safeDecode(new URL(String(url)).pathname.split("/").filter(Boolean).pop() || "");
  } catch {
    base = safeDecode(String(url).split(/[?#]/)[0].split("/").filter(Boolean).pop() || "");
  }
  base = base.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, "_").replace(/^[.]+/, "");
  return base || "image.bin";
}

// Cache file name: a hash of the full URL plus the URL's basename, so
// two different URLs sharing a file name never collide in the cache.
function cacheFileName(url) {
  const digest = crypto.createHash("sha256").update(String(url)).digest("hex").slice(0, 16);
  return `${digest}-${urlBasename(url)}`;
}

async function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

// Turn a fetch response into a readable byte stream: a real Response
// body (web stream), a Node/async-iterable body, or (for simple fakes)
// an arrayBuffer/text payload.
async function responseToStream(res) {
  if (res && res.body && typeof res.body.getReader === "function") {
    return Readable.fromWeb(res.body);
  }
  if (res && res.body && (typeof res.body[Symbol.asyncIterator] === "function" || typeof res.body.on === "function")) {
    return Readable.from(res.body);
  }
  if (res && typeof res.arrayBuffer === "function") {
    return Readable.from([Buffer.from(await res.arrayBuffer())]);
  }
  if (res && typeof res.text === "function") {
    return Readable.from([Buffer.from(await res.text(), "utf8")]);
  }
  throw new Error("download response has no readable body");
}

// Best-effort remote size probe for the no-checksum cache path: a HEAD
// request costs bytes, not gigabytes. Returns the Content-Length as a
// number, or null when it cannot be determined (no header, failed probe,
// offline host) — callers treat null as "trust the cache", never as a
// reason to download. Short fixed timeout: this must never stall a run.
const HEAD_TIMEOUT_MS = 30000;

async function headContentLength(url, fetchImpl) {
  const fetchFn = typeof fetchImpl === "function" ? fetchImpl : globalThis.fetch;
  if (typeof fetchFn !== "function") return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HEAD_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { method: "HEAD", signal: ctrl.signal });
    if (!responseOk(res)) return null;
    const h = res && res.headers;
    const raw = h && (typeof h.get === "function" ? h.get("content-length") : h["content-length"]);
    if (raw == null) return null;
    const n = Number(String(raw).trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// A response without an `ok` flag is judged by numeric status when one is
// present (explicit instead of loose truthiness); with neither flag nor
// status it is treated as usable so simple fakes keep working.
function responseOk(res) {
  if (!res) return false;
  if (typeof res.ok === "boolean") return res.ok;
  if (typeof res.status === "number") return res.status >= 200 && res.status < 300;
  return true;
}

// Fetch `url` into `destDir` (created as needed) and return
// `{ path, cached }`. The cache file is named from the URL (see above).
// When `sha256` is given, a present cache file is stream-hashed and
// reused only on a match (a mismatch is deleted and re-downloaded), and
// fresh bytes whose hash mismatches throw an error naming the URL. With
// no checksum a present cache file is reused unverified and a download
// proceeds unverified — both logged as a visible warning line.
async function fetchImage({ url, sha256, destDir, fetchImpl = globalThis.fetch, onLog = () => {}, timeoutMs, progressBytes = 8 * 1024 * 1024 } = {}) {
  if (typeof url !== "string" || !url.trim()) throw new Error("fetchImage needs a url");
  if (typeof destDir !== "string" || !destDir) throw new Error("fetchImage needs a destDir");
  if (typeof fetchImpl !== "function") throw new Error("fetchImage needs a fetchImpl");

  const expected = typeof sha256 === "string" && sha256.trim() ? sha256.trim().toLowerCase() : null;
  const warnNoChecksum = () => safeLog(onLog, `warning: no sha256 checksum provided for ${url}; image is unverified`);

  await fs.promises.mkdir(destDir, { recursive: true });
  const cachePath = path.join(destDir, cacheFileName(url));

  let cachedStat = null;
  try {
    const st = await fs.promises.stat(cachePath);
    if (st.isFile()) cachedStat = st;
  } catch {
    cachedStat = null;
  }

  if (cachedStat && !expected && cachedStat.size === 0) {
    // A 0-byte file can never be a valid image, but without a checksum the
    // hit path below would attach it anyway — observed on-host as a cache
    // corpse that failed every later Mount-VHD until deleted by hand.
    safeLog(onLog, `empty cache file for ${url} at ${cachePath} (0 bytes, no checksum to verify): re-downloading`);
    try {
      await fs.promises.unlink(cachePath);
    } catch {
      // Best effort: the download below replaces it, or fails loudly.
    }
    cachedStat = null;
  }

  if (cachedStat && !expected) {
    // No checksum to prove identity, so verify the only cheap signal
    // available: the remote size via HEAD. Same size means the file the
    // operator cached is still current — copy it instead of paying for
    // another multi-GB download. A changed size re-downloads; an
    // unverifiable size (no header, failed probe, offline host) falls
    // back to trusting the cache, same as before.
    const remote = await headContentLength(url, fetchImpl);
    if (remote === null) {
      warnNoChecksum();
      safeLog(onLog, `cache hit: ${url} -> ${cachePath} (${cachedStat.size} bytes, unverified: no remote size to compare)`);
      return { path: cachePath, cached: true };
    }
    if (remote === cachedStat.size) {
      warnNoChecksum();
      safeLog(onLog, `cache hit: ${url} -> ${cachePath} (${cachedStat.size} bytes, size-verified against remote)`);
      return { path: cachePath, cached: true };
    }
    safeLog(onLog, `stale cache for ${url} at ${cachePath}: remote size ${remote} != cached ${cachedStat.size}, re-downloading`);
    try {
      await fs.promises.unlink(cachePath);
    } catch {
      // Best effort: the download below replaces it, or fails loudly.
    }
    cachedStat = null;
  }

  if (cachedStat) {
    let actual = null;
    let bytes = cachedStat.size;
    try {
      const hashed = await hashFile(cachePath);
      actual = hashed.sha256;
      bytes = hashed.bytes;
    } catch {
      actual = null;
    }
    if (actual === expected) {
      safeLog(onLog, `cache hit: ${url} -> ${cachePath} (${bytes} bytes, sha256 verified)`);
      return { path: cachePath, cached: true };
    }
    safeLog(onLog, `stale cache for ${url} at ${cachePath}: sha256 mismatch, re-downloading`);
    try {
      await fs.promises.unlink(cachePath);
    } catch {
      // Best effort: the rename below replaces it, or the download fails loudly.
    }
  }

  if (!expected) warnNoChecksum();

  const partPath = cachePath + ".part";
  const ctrl = new AbortController();
  const timer =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => ctrl.abort(), timeoutMs)
      : null;

  const hash = crypto.createHash("sha256");
  let bytes = 0;
  // Progress cadence: a byte-count line every `progressBytes` (default
  // 8 MiB — generous enough to avoid a line per chunk on multi-GB images,
  // frequent enough to show movement in the run log). The completion line
  // below still carries the final total.
  const progressStep =
    typeof progressBytes === "number" && Number.isFinite(progressBytes) && progressBytes > 0
      ? progressBytes
      : 8 * 1024 * 1024;
  let nextProgress = progressStep;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      bytes += buf.length;
      if (bytes >= nextProgress) {
        safeLog(onLog, `downloading ${url}: ${bytes} bytes so far`);
        nextProgress += progressStep;
      }
      cb(null, buf);
    },
  });

  try {
    safeLog(onLog, `downloading ${url} -> ${partPath}`);
    const res = await fetchImpl(url, { signal: ctrl.signal });
    if (!responseOk(res)) {
      const status = res && res.status != null ? ` (status ${res.status})` : "";
      throw new Error(`download failed for ${url}${status}`);
    }
    const source = await responseToStream(res);
    await pipeline(source, counter, fs.createWriteStream(partPath));
  } catch (err) {
    try {
      await fs.promises.unlink(partPath);
    } catch {
      // ignore cleanup errors; the original failure is what matters
    }
    if (err && typeof err.message === "string" && err.message.includes(url)) throw err;
    const detail = err && err.message ? err.message : String(err);
    throw new Error(`download failed for ${url}: ${detail}`);
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (bytes === 0) {
    try {
      await fs.promises.unlink(partPath);
    } catch {
      // ignore cleanup errors; the empty-response error below is what matters
    }
    throw new Error(`download failed for ${url}: empty response (0 bytes)`);
  }

  if (expected) {
    const actual = hash.digest("hex");
    if (actual !== expected) {
      try {
        await fs.promises.unlink(partPath);
      } catch {
        // ignore cleanup errors; the mismatch error below is what matters
      }
      throw new Error(`sha256 mismatch for ${url}: expected ${expected}, got ${actual}`);
    }
  }

  await fs.promises.rename(partPath, cachePath);
  safeLog(
    onLog,
    expected
      ? `downloaded ${url} -> ${cachePath} (${bytes} bytes, sha256 verified)`
      : `downloaded ${url} -> ${cachePath} (${bytes} bytes, unverified)`
  );
  return { path: cachePath, cached: false };
}

// Plan-time cache path: the attach step needs the exact file the fetch
// step will land, including across a process restart where the fetch step
// is already marked done and skipped. The name is a pure function of the
// URL and the cache dir, so both sides compute the same path.
function cachePathFor(url, destDir) {
  return path.join(destDir, cacheFileName(String(url)));
}

module.exports = { loadCatalog, fetchImage, cachePathFor, cacheFileName, urlBasename };
