"use strict";

// Image catalog + verified download cache: catalog load tolerates a
// broken/missing file, downloads stream to a .part file, are verified
// against sha256 when given, and are reused from cache (re-verified)
// until the bytes go stale. Hermetic: loopback HTTP bytes + fake fetch,
// temp dirs only — never the internet.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { loadCatalog, fetchImage, cachePathFor, cacheFileName } = require("../src/os-images");

function sha256hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hv-os-images-"));
}

async function startLoopbackBytes(routes) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (Object.prototype.hasOwnProperty.call(routes, pathname)) {
      const bytes = routes[pathname];
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": bytes.length });
      res.end(bytes);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    hits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("fetchImage downloads, verifies, and reuses the cache", async (t) => {
  const bytes = Buffer.from("fake-vhdx-bytes");
  const sha = sha256hex(bytes);
  const server = await startLoopbackBytes({ "/img/base.vhdx": bytes });
  t.after(() => server.close());
  const logs = [];
  const opts = { url: `${server.url}/img/base.vhdx`, sha256: sha, destDir: tmpDir(), fetchImpl: fetch, onLog: (l) => logs.push(String(l)) };
  const first = await fetchImage(opts);
  assert.equal(first.cached, false);
  assert.equal(fs.readFileSync(first.path, "utf8"), "fake-vhdx-bytes");
  assert.ok(path.basename(first.path).includes("base.vhdx"), "cache file is named from the URL basename: " + first.path);
  assert.equal(path.dirname(first.path), opts.destDir);
  assert.ok(!fs.existsSync(first.path + ".part"), "no .part file is left behind");
  assert.ok(logs.some((l) => l.includes(first.path)), "download logs the destination: " + JSON.stringify(logs));
  assert.ok(logs.some((l) => l.includes(String(bytes.length))), "download logs the byte count: " + JSON.stringify(logs));

  const second = await fetchImage(opts);
  assert.equal(second.cached, true, "second run reuses the file");
  assert.equal(second.path, first.path);
  assert.equal(fs.readFileSync(second.path, "utf8"), "fake-vhdx-bytes");
  assert.equal(server.hits.length, 1, "cache reuse does not re-download");
  assert.ok(logs.some((l) => /cache/i.test(l) && l.includes(first.path)), "cache hit is logged: " + JSON.stringify(logs));
});

test("stale cache re-downloads", async (t) => {
  const bytes = Buffer.from("fresh-vhdx-bytes");
  const sha = sha256hex(bytes);
  const server = await startLoopbackBytes({ "/img/base.vhdx": bytes });
  t.after(() => server.close());
  const opts = { url: `${server.url}/img/base.vhdx`, sha256: sha, destDir: tmpDir(), fetchImpl: fetch, onLog: () => {} };
  const first = await fetchImage(opts);
  assert.equal(first.cached, false);
  fs.writeFileSync(first.path, "corrupted-bytes");
  const second = await fetchImage(opts);
  assert.equal(second.cached, false, "checksum mismatch re-downloads instead of attaching");
  assert.equal(second.path, first.path);
  assert.equal(fs.readFileSync(second.path, "utf8"), "fresh-vhdx-bytes");
  assert.equal(server.hits.length, 2);
});

test("broken catalog falls back to local path", () => {
  const dir = tmpDir();
  const catalogPath = path.join(dir, "os-images.json");
  fs.writeFileSync(catalogPath, "not json at all {{{");
  assert.deepEqual(loadCatalog(catalogPath), []);
  assert.deepEqual(loadCatalog(path.join(dir, "does-not-exist.json")), [], "missing catalog also returns []");
});

test("loadCatalog keeps entries with string name/url and optional sha256/kind", () => {
  const dir = tmpDir();
  const catalogPath = path.join(dir, "os-images.json");
  const sha = sha256hex(Buffer.from("x"));
  fs.writeFileSync(catalogPath, JSON.stringify([
    { name: "Windows 11", url: "https://example.com/win11.vhdx", sha256: sha, kind: "vhdx" },
    { name: "No checksum", url: "https://example.com/plain.iso" },
    { name: 42, url: "https://example.com/bad.vhdx" },
    { url: "https://example.com/noname.vhdx" },
    { name: "No url" },
    "garbage",
    null,
  ]));
  assert.deepEqual(loadCatalog(catalogPath), [
    { name: "Windows 11", url: "https://example.com/win11.vhdx", sha256: sha, kind: "vhdx" },
    { name: "No checksum", url: "https://example.com/plain.iso" },
  ]);
});

test("loadCatalog accepts an { images: [...] } wrapper", () => {
  const dir = tmpDir();
  const catalogPath = path.join(dir, "os-images.json");
  const sha = sha256hex(Buffer.from("wrapped"));
  fs.writeFileSync(catalogPath, JSON.stringify({
    images: [
      { name: "Wrapped Ubuntu", url: "https://example.com/ubuntu.vhdx", sha256: sha, kind: "vhdx" },
      { name: "Wrapped ISO", url: "https://example.com/ubuntu.iso" },
    ],
  }));
  assert.deepEqual(loadCatalog(catalogPath), [
    { name: "Wrapped Ubuntu", url: "https://example.com/ubuntu.vhdx", sha256: sha, kind: "vhdx" },
    { name: "Wrapped ISO", url: "https://example.com/ubuntu.iso" },
  ]);
});

test("fresh download with a mismatched checksum throws naming the URL and leaves nothing cached", async (t) => {
  const bytes = Buffer.from("tampered-bytes");
  const server = await startLoopbackBytes({ "/img/base.vhdx": bytes });
  t.after(() => server.close());
  const destDir = tmpDir();
  const url = `${server.url}/img/base.vhdx`;
  await assert.rejects(
    fetchImage({ url, sha256: sha256hex(Buffer.from("expected-bytes")), destDir, fetchImpl: fetch, onLog: () => {} }),
    (err) => err instanceof Error && err.message.includes(url),
    "hash mismatch of fresh bytes throws naming the URL"
  );
  assert.deepEqual(fs.readdirSync(destDir), [], "no cached or partial file is left behind");
});

test("download without a checksum logs a warning line", async () => {
  const bytes = Buffer.from("unverified-bytes");
  const logs = [];
  const destDir = tmpDir();
  const methods = [];
  const fetchImpl = async (u, opts = {}) => {
    methods.push(String((opts && opts.method) || "GET").toUpperCase());
    return { ok: true, arrayBuffer: async () => bytes };
  };
  const opts = {
    url: "https://example.com/img/plain.vhdx",
    destDir,
    fetchImpl,
    onLog: (l) => logs.push(String(l)),
  };
  const result = await fetchImage(opts);
  assert.equal(result.cached, false);
  assert.equal(fs.readFileSync(result.path, "utf8"), "unverified-bytes");
  const joined = logs.join("\n");
  assert.ok(/warn/i.test(joined), "a visible warning line is logged: " + JSON.stringify(logs));
  assert.ok(/checksum|sha256/i.test(joined), "warning names the missing checksum: " + JSON.stringify(logs));

  // Second call without a checksum reuses the cache unverified: it must
  // not fetch again and must warn again (isolated logs prove the reuse
  // path itself warns, not just the fresh download).
  logs.length = 0;
  const second = await fetchImage(opts);
  assert.equal(second.cached, true, "no-checksum second run reuses the cache file");
  assert.equal(second.path, result.path);
  assert.equal(fs.readFileSync(second.path, "utf8"), "unverified-bytes");
  assert.deepEqual(methods, ["GET", "HEAD"], "reuse probes with HEAD only, never re-downloads");
  const secondJoined = logs.join("\n");
  assert.ok(/warn/i.test(secondJoined), "reuse without a checksum logs a warning line: " + JSON.stringify(logs));
  assert.ok(/checksum|sha256/i.test(secondJoined), "reuse warning names the missing checksum: " + JSON.stringify(logs));
});

test("different URLs with the same basename cache to different files", async () => {
  const destDir = tmpDir();
  const fetchImpl = async (url) => ({ ok: true, arrayBuffer: async () => Buffer.from(String(url)) });
  const a = await fetchImage({ url: "https://a.example/img/base.vhdx", sha256: sha256hex(Buffer.from("https://a.example/img/base.vhdx")), destDir, fetchImpl, onLog: () => {} });
  const b = await fetchImage({ url: "https://b.example/img/base.vhdx", sha256: sha256hex(Buffer.from("https://b.example/img/base.vhdx")), destDir, fetchImpl, onLog: () => {} });
  assert.notEqual(a.path, b.path, "cache name incorporates a hash of the full URL");
  assert.ok(path.basename(a.path).includes("base.vhdx") && path.basename(b.path).includes("base.vhdx"));
  assert.equal(fs.readFileSync(a.path, "utf8"), "https://a.example/img/base.vhdx");
  assert.equal(fs.readFileSync(b.path, "utf8"), "https://b.example/img/base.vhdx");
});

test("non-OK download throws naming the URL and leaves nothing cached", async (t) => {
  const server = await startLoopbackBytes({});
  t.after(() => server.close());
  const destDir = tmpDir();
  const url = `${server.url}/img/missing.vhdx`;
  await assert.rejects(
    fetchImage({ url, destDir, fetchImpl: fetch, onLog: () => {} }),
    (err) => err instanceof Error && err.message.includes(url)
  );
  assert.deepEqual(fs.readdirSync(destDir), []);
});

test("url with a bare % falls back to a sanitized name instead of throwing URIError", async () => {
  // Break caught: a bare `%` passes URL validation, then decodeURIComponent
  // throws a raw URIError from the cache-name path instead of a clean
  // `download failed for <url>`.
  const destDir = tmpDir();
  const url = "https://example.com/100%.vhdx";
  assert.doesNotThrow(() => cachePathFor(url, destDir), "cache path resolves without throwing");
  assert.equal(path.dirname(cachePathFor(url, destDir)), destDir);
  const fetchImpl = async () => ({ ok: true, arrayBuffer: async () => Buffer.from("pct-bytes") });
  const result = await fetchImage({ url, destDir, fetchImpl, onLog: () => {} });
  assert.equal(result.cached, false);
  assert.equal(fs.readFileSync(result.path, "utf8"), "pct-bytes");
});

test("download logs periodic byte-count progress lines", async () => {
  // Break caught: multi-GB downloads with no visible progress in the log.
  const bytes = Buffer.from("0123456789abcdef");
  const logs = [];
  await fetchImage({
    url: "https://example.com/img/big.vhdx",
    destDir: tmpDir(),
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => bytes }),
    onLog: (l) => logs.push(String(l)),
    progressBytes: 4,
  });
  assert.ok(logs.some((l) => /bytes so far/i.test(l)), `expected a progress line:\n${logs.join("\n")}`);
});

test("download aborts past timeoutMs with an error naming the URL", async () => {
  const destDir = tmpDir();
  const fetchImpl = (url, init = {}) =>
    new Promise((resolve, reject) => {
      if (init.signal) {
        if (init.signal.aborted) return reject(new Error("aborted"));
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }
    });
  const url = "https://example.com/img/slow.vhdx";
  await assert.rejects(
    fetchImage({ url, destDir, fetchImpl, onLog: () => {}, timeoutMs: 50 }),
    (err) => err instanceof Error && err.message.includes(url),
    "abort surfaces as a download failure naming the URL"
  );
  assert.deepEqual(fs.readdirSync(destDir), [], "aborted download leaves nothing cached");
});

test("response without an ok flag is judged by numeric status", async () => {
  // Break caught: a status-carrying response with no `ok` field slipping
  // through the loose `res.ok === false` check and caching an error page.
  const destDir = tmpDir();
  const gone = "https://example.com/img/gone.vhdx";
  await assert.rejects(
    fetchImage({
      url: gone,
      destDir,
      fetchImpl: async () => ({ status: 404, arrayBuffer: async () => Buffer.from("nope") }),
      onLog: () => {},
    }),
    (err) => err instanceof Error && err.message.includes(gone),
    "a 404 without an ok flag throws naming the URL"
  );
  assert.deepEqual(fs.readdirSync(destDir), [], "failed download leaves nothing cached");
  const here = await fetchImage({
    url: "https://example.com/img/here.vhdx",
    destDir,
    fetchImpl: async () => ({ status: 200, arrayBuffer: async () => Buffer.from("status-bytes") }),
    onLog: () => {},
  });
  assert.equal(here.cached, false);
  assert.equal(fs.readFileSync(here.path, "utf8"), "status-bytes");
});

test("cacheFileName is stable, basename-derived, and collision-free", () => {
  const { cacheFileName } = require("../src/os-images");
  const a = cacheFileName("https://example.com/img/base.vhdx");
  assert.equal(a, cacheFileName("https://example.com/img/base.vhdx"), "deterministic");
  assert.match(a, /^[0-9a-f]{16}-base\.vhdx$/);
  assert.notEqual(a, cacheFileName("https://other.example/img/base.vh2x".replace("2x", "dx")), "same basename, different URL");
});

test("urlBasename sanitizes hostile segments", () => {
  const { urlBasename } = require("../src/os-images");
  assert.equal(urlBasename("https://example.com/img/my image (1).VHDX"), "my_image_(1).VHDX");
  assert.equal(urlBasename("https://example.com/"), "image.bin");
  assert.equal(urlBasename("https://example.com/a:b*c"), "a_b_c");
});

test("empty cache file without a checksum re-downloads instead of attaching", async (t) => {
  // Break caught: a 0-byte cache corpse with no checksum counted as a
  // "cache hit", flowed into the private copy, and Mount-VHD died with
  // OperationFailed on every later run until a human deleted the file.
  const bytes = Buffer.from("fresh-vhdx-bytes");
  const server = await startLoopbackBytes({ "/img/base.vhdx": bytes });
  t.after(() => server.close());
  const url = `${server.url}/img/base.vhdx`;
  const destDir = tmpDir();
  fs.writeFileSync(path.join(destDir, cacheFileName(url)), "");
  const logs = [];
  const second = await fetchImage({ url, destDir, fetchImpl: fetch, onLog: (l) => logs.push(String(l)) });
  assert.equal(second.cached, false, "empty cache re-downloads instead of attaching");
  assert.equal(fs.readFileSync(second.path, "utf8"), "fresh-vhdx-bytes");
  assert.equal(server.hits.length, 1);
  assert.ok(logs.some((l) => /empty|0 bytes|corrupt/i.test(l)), "the corrupt cache is named in the log: " + JSON.stringify(logs));
});

test("empty download throws instead of caching a 0-byte file", async (t) => {
  const server = await startLoopbackBytes({ "/img/empty.vhdx": Buffer.from("") });
  t.after(() => server.close());
  const url = `${server.url}/img/empty.vhdx`;
  const destDir = tmpDir();
  await assert.rejects(fetchImage({ url, destDir, fetchImpl: fetch, onLog: () => {} }), /empty/i);
  assert.ok(!fs.existsSync(path.join(destDir, cacheFileName(url))), "no 0-byte file is left cached");
  assert.ok(!fs.existsSync(path.join(destDir, cacheFileName(url) + ".part")), "no .part file is left behind");
});

test("no-checksum cache hit is size-verified with HEAD instead of blind trust", async () => {
  const { cacheFileName } = require("../src/os-images");
  const payload = Buffer.from("cached-bytes");
  const url = "https://example.com/img/plain.vhdx";
  const destDir = tmpDir();
  fs.writeFileSync(path.join(destDir, cacheFileName(url)), payload);
  const calls = [];
  const logs = [];
  const fetchImpl = async (u, opts = {}) => {
    calls.push(String(opts.method || "GET").toUpperCase());
    return { ok: true, headers: new Map([["content-length", String(payload.length)]]) };
  };
  const r = await fetchImage({ url, destDir, fetchImpl, onLog: (l) => logs.push(String(l)) });
  assert.equal(r.cached, true);
  assert.deepEqual(calls, ["HEAD"], "verified with a lightweight HEAD, nothing re-downloaded");
  assert.equal(fs.readFileSync(r.path, "utf8"), "cached-bytes");
  assert.ok(logs.some((l) => /size-verified/i.test(l)), "verification is logged: " + JSON.stringify(logs));
});

test("no-checksum cache with a changed remote size re-downloads", async () => {
  const { cacheFileName } = require("../src/os-images");
  const url = "https://example.com/img/plain.vhdx";
  const destDir = tmpDir();
  fs.writeFileSync(path.join(destDir, cacheFileName(url)), Buffer.from("stale-bytes"));
  const calls = [];
  const fetchImpl = async (u, opts = {}) => {
    const m = String((opts && opts.method) || "GET").toUpperCase();
    calls.push(m);
    if (m === "HEAD") return { ok: true, headers: new Map([["content-length", "999999"]]) };
    return { ok: true, arrayBuffer: async () => Buffer.from("fresh-bytes") };
  };
  const r = await fetchImage({ url, destDir, fetchImpl, onLog: () => {} });
  assert.equal(r.cached, false, "size mismatch re-downloads");
  assert.deepEqual(calls, ["HEAD", "GET"]);
  assert.equal(fs.readFileSync(r.path, "utf8"), "fresh-bytes");
});

test("no-checksum cache is trusted when HEAD cannot verify (offline)", async () => {
  const { cacheFileName } = require("../src/os-images");
  const url = "https://example.com/img/plain.vhdx";
  const destDir = tmpDir();
  fs.writeFileSync(path.join(destDir, cacheFileName(url)), Buffer.from("offline-bytes"));
  const calls = [];
  const noLength = async (u, opts = {}) => {
    calls.push(String((opts && opts.method) || "GET").toUpperCase());
    return { ok: true, headers: new Map() };
  };
  const first = await fetchImage({ url, destDir, fetchImpl: noLength, onLog: () => {} });
  assert.equal(first.cached, true, "missing content-length falls back to trust");
  assert.ok(!calls.includes("GET"), "no download attempted");
  const throwing = async () => {
    throw new Error("socket hang up");
  };
  const second = await fetchImage({ url, destDir, fetchImpl: throwing, onLog: () => {} });
  assert.equal(second.cached, true, "unreachable host falls back to trust (offline-friendly)");
});
