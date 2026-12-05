"use strict";

// Task 3: invite + email-code (OTP) auth with trusted device (fix round 1:
// DB-backed state, no user enumeration, tenant-scoped invites, throttling).
//
// Persistence: createAuth works against any store implementing the async
// interface below. Production uses the MySQL store
// (api/src/db/mysql-store.js: Task 2 users/audit tables + Task 3 OTP
// columns and refresh_tokens table). createMemoryStore is a test/dev
// stand-in with identical semantics.
//
// Secrets/config come from env only (JWT_SECRET); nothing is committed.
//
// Verbatim security values:
// - OTP: 6 digits, 10-min expiry, 5-try lock, bcrypt hash storage.
// - OTP request throttle: max 5 requests/hour per email; a locked code
//   cannot be reset by requesting a new one (re-request while locked -> 429).
// - JWT: 15-min access + 7-day refresh (HS256).
// - Trusted device: 30-day httpOnly cookie.
// - Admin gate: isAdmin only for emails ending @globalconnect.com.my,
//   enforced at invite AND at login (verify + trusted login).
// - Anti-enumeration: request-code always answers 200 {ok:true}, even for
//   unknown emails; verify-code answers generic 400 for unknown emails
//   (dummy bcrypt compare equalises timing) and never 429s them.

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");

const ADMIN_DOMAIN = "@globalconnect.com.my";

const OTP_LENGTH = 6;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

const OTP_REQUEST_MAX = 5;
const OTP_REQUEST_WINDOW_MS = 60 * 60 * 1000;

const ACCESS_TTL_SEC = 15 * 60;
const REFRESH_TTL_SEC = 7 * 24 * 60 * 60;

const TRUSTED_COOKIE_NAME = "trusted_device";
const TRUSTED_TTL_SEC = 30 * 24 * 60 * 60;

const BCRYPT_COST = 10;

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function isCompanyEmail(email) {
  return normalizeEmail(email).endsWith(ADMIN_DOMAIN);
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));
}

function base64urlDecode(str) {
  return Buffer.from(String(str), "base64url");
}

function signJwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new HttpError(401, "invalid token");
  const [headerB64, bodyB64, sig] = parts;
  let header;
  try {
    header = JSON.parse(base64urlDecode(headerB64).toString("utf8"));
  } catch {
    throw new HttpError(401, "invalid token");
  }
  if (header.alg !== "HS256") throw new HttpError(401, "invalid token");
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${headerB64}.${bodyB64}`)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new HttpError(401, "invalid token");
  }
  let payload;
  try {
    payload = JSON.parse(base64urlDecode(bodyB64).toString("utf8"));
  } catch {
    throw new HttpError(401, "invalid token");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new HttpError(401, "token expired");
  }
  return payload;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

// Locked = 5 failed attempts inside the current code window. Past expiry the
// lock lapses and a fresh code may be requested (but never while locked).
function isLocked(user, nowMs) {
  return user.otpAttempts >= OTP_MAX_ATTEMPTS && nowMs < user.otpExpiresAtMs;
}

function blankUser(id, tenantId, email, isAdmin) {
  return {
    id,
    tenantId,
    email,
    isAdmin,
    otpHash: null,
    otpExpiresAtMs: 0,
    otpAttempts: 0,
    otpRequestCount: 0,
    otpRequestWindowStartMs: 0,
    trustedDeviceTokenHash: null,
  };
}

// In-memory store: same async interface + semantics as the MySQL store.
// Test/dev only — production must pass a DB-backed store.
function createMemoryStore() {
  const users = new Map();
  const usersById = new Map();
  const audits = [];
  const refreshTokens = new Map(); // sha256(token) -> { userId, expiresAtMs }
  let nextUserId = 1;
  return {
    kind: "memory",
    // Dev/test hook: captures last issued plain OTP per email when no SMTP
    // sender is configured. Production wires sendCode (SMTP) instead.
    codes: new Map(),
    async findUserByEmail(email) {
      return users.get(normalizeEmail(email)) || null;
    },
    async findUserById(id) {
      return usersById.get(Number(id)) || null;
    },
    async createUser({ tenantId, email, isAdmin }) {
      const clean = normalizeEmail(email);
      if (users.has(clean)) throw new HttpError(409, "user already exists");
      const user = blankUser(nextUserId++, tenantId, clean, Boolean(isAdmin));
      users.set(clean, user);
      usersById.set(user.id, user);
      return user;
    },
    async saveUser() {
      // Objects are stored by reference; nothing to do.
    },
    async createRefreshToken({ userId, tokenHash, expiresAtMs }) {
      refreshTokens.set(tokenHash, { userId, expiresAtMs });
    },
    async findRefreshToken(tokenHash) {
      return refreshTokens.get(tokenHash) || null;
    },
    async deleteRefreshToken(tokenHash) {
      refreshTokens.delete(tokenHash);
    },
    async insertAudit({ tenantId, actorId, target, action }) {
      audits.push({ tenantId, actorId, target, action, at: new Date().toISOString() });
    },
    async countAudits(action) {
      if (!action) return audits.length;
      return audits.filter((a) => a.action === action).length;
    },
  };
}

function jwtSecretFromEnv(provided) {
  if (provided) return provided;
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET must be set in production");
  }
  return "dev-only-insecure-secret";
}

function createAuth(options = {}) {
  const store = options.store || createMemoryStore();
  const jwtSecret = jwtSecretFromEnv(options.jwtSecret);
  // Production wires sendCode to SMTP. Default keeps a dev/test capture on
  // stores that expose one (memory); otherwise logs the destination only —
  // the plain code is never retained by default.
  const sendCode =
    options.sendCode ||
    (async (email, code) => {
      if (store.codes) store.codes.set(normalizeEmail(email), code);
    });

  // Throttle buckets for unknown emails (no DB row exists for them).
  // Known users carry counters on their record (persisted via saveUser).
  const unknownRequestBuckets = new Map();
  let dummyHashPromise = null;

  async function audit(action, { tenantId = 1, actorId = null, target = null } = {}) {
    await store.insertAudit({ tenantId, actorId, target, action });
  }

  async function auditCount(action) {
    return store.countAudits(action);
  }

  // Sliding-window throttle. Returns true when this request exceeds the
  // budget. Mutates the passed counter holder {count, windowStart}.
  function throttleExceeded(holder, nowMs) {
    if (!holder.windowStart || nowMs - holder.windowStart >= OTP_REQUEST_WINDOW_MS) {
      holder.windowStart = nowMs;
      holder.count = 1;
      return false;
    }
    holder.count += 1;
    return holder.count > OTP_REQUEST_MAX;
  }

  function publicUser(user) {
    return { id: user.id, tenantId: user.tenantId, email: user.email, isAdmin: user.isAdmin };
  }

  // Server-side invite. tenantId is explicit here; the HTTP layer always
  // passes the caller's tenant (v1: admins invite within their own tenant).
  // The very first admin is bootstrapped server-side via this function
  // (script/console), never over HTTP.
  async function invite({ email, isAdmin = false, tenantId = 1 }, actor = {}) {
    const clean = normalizeEmail(email);
    if (!isValidEmail(clean)) throw new HttpError(400, "invalid email");
    if (isAdmin && !isCompanyEmail(clean)) {
      throw new HttpError(
        400,
        `admin accounts must use a ${ADMIN_DOMAIN} email`,
        "admin-domain",
      );
    }
    const user = await store.createUser({ tenantId, email: clean, isAdmin: Boolean(isAdmin) });
    await audit("invite", {
      tenantId: user.tenantId,
      actorId: actor.userId ?? null,
      target: user.email,
    });
    return publicUser(user);
  }

  async function issueTokens(user) {
    const full = (await store.findUserById(user.id)) || user;
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = signJwt(
      {
        sub: full.id,
        tenantId: full.tenantId,
        isAdmin: full.isAdmin,
        type: "access",
        iat: nowSec,
        exp: nowSec + ACCESS_TTL_SEC,
      },
      jwtSecret,
    );
    const refreshToken = crypto.randomBytes(32).toString("hex");
    await store.createRefreshToken({
      userId: full.id,
      tokenHash: sha256Hex(refreshToken),
      expiresAtMs: (nowSec + REFRESH_TTL_SEC) * 1000,
    });
    return { accessToken, refreshToken };
  }

  function signAccess({ userId, tenantId, isAdmin }, expiresInSec = ACCESS_TTL_SEC) {
    const nowSec = Math.floor(Date.now() / 1000);
    return signJwt(
      { sub: userId, tenantId, isAdmin, type: "access", iat: nowSec, exp: nowSec + expiresInSec },
      jwtSecret,
    );
  }

  async function requestCode(email) {
    const clean = normalizeEmail(email);
    if (!isValidEmail(clean)) throw new HttpError(400, "email is required");
    const nowMs = Date.now();
    const user = await store.findUserByEmail(clean);
    if (!user) {
      // Anti-enumeration: identical 200 {ok:true} as for known emails.
      // Throttle unknown emails process-locally (no DB row exists).
      let bucket = unknownRequestBuckets.get(clean);
      if (!bucket) {
        bucket = { count: 0, windowStart: 0 };
        unknownRequestBuckets.set(clean, bucket);
      }
      if (throttleExceeded(bucket, nowMs)) {
        throw new HttpError(429, "too many requests", "otp-throttled");
      }
      return { ok: true };
    }
    const holder = {
      count: user.otpRequestCount,
      windowStart: user.otpRequestWindowStartMs,
    };
    if (throttleExceeded(holder, nowMs)) {
      user.otpRequestCount = holder.count;
      user.otpRequestWindowStartMs = holder.windowStart;
      await store.saveUser(user);
      throw new HttpError(429, "too many requests", "otp-throttled");
    }
    user.otpRequestCount = holder.count;
    user.otpRequestWindowStartMs = holder.windowStart;
    if (isLocked(user, nowMs)) {
      // A locked code cannot be reset by requesting a new one.
      await store.saveUser(user);
      throw new HttpError(429, "code locked after too many attempts", "otp-locked");
    }
    const code = String(crypto.randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, "0");
    user.otpHash = await bcrypt.hash(code, BCRYPT_COST);
    user.otpExpiresAtMs = nowMs + OTP_TTL_MS;
    user.otpAttempts = 0;
    await store.saveUser(user);
    await sendCode(clean, code);
    await audit("auth.request-code", {
      tenantId: user.tenantId,
      actorId: user.id,
      target: user.email,
    });
    return { ok: true };
  }

  function lastCode(email) {
    if (!store.codes) return null;
    return store.codes.get(normalizeEmail(email)) || null;
  }

  function checkAdminGate(user) {
    if (user.isAdmin && !isCompanyEmail(user.email)) {
      throw new HttpError(403, "admin login requires a company email", "admin-domain");
    }
  }

  async function mintTrustedToken(user) {
    const token = crypto.randomBytes(32).toString("hex");
    user.trustedDeviceTokenHash = sha256Hex(token);
    await store.saveUser(user);
    return token;
  }

  async function dummyCompare() {
    // Equalise timing for unknown emails so verify latency reveals nothing.
    if (!dummyHashPromise) dummyHashPromise = bcrypt.hash("000000", BCRYPT_COST);
    await bcrypt.compare("000000", await dummyHashPromise);
  }

  async function verifyCode(email, code, { trustDevice = false } = {}) {
    const clean = normalizeEmail(email);
    const user = await store.findUserByEmail(clean);
    if (!user) {
      await dummyCompare();
      throw new HttpError(400, "invalid code", "otp-invalid");
    }
    const nowMs = Date.now();
    if (isLocked(user, nowMs)) {
      throw new HttpError(429, "code locked after too many attempts", "otp-locked");
    }
    if (!user.otpHash || nowMs > user.otpExpiresAtMs) {
      user.otpHash = null;
      await store.saveUser(user);
      await audit("auth.verify-failed", {
        tenantId: user.tenantId,
        actorId: user.id,
        target: user.email,
      });
      throw new HttpError(400, "code expired; request a new one", "otp-expired");
    }
    const ok = await bcrypt.compare(String(code || ""), user.otpHash);
    if (!ok) {
      user.otpAttempts += 1;
      const locked = user.otpAttempts >= OTP_MAX_ATTEMPTS;
      await store.saveUser(user);
      await audit("auth.verify-failed", {
        tenantId: user.tenantId,
        actorId: user.id,
        target: user.email,
      });
      if (locked) {
        throw new HttpError(429, "code locked after too many attempts", "otp-locked");
      }
      throw new HttpError(400, "invalid code", "otp-invalid");
    }
    checkAdminGate(user);
    user.otpHash = null;
    user.otpExpiresAtMs = 0;
    user.otpAttempts = 0;
    await store.saveUser(user);
    const tokens = await issueTokens(user);
    let trustedToken = null;
    if (trustDevice) trustedToken = await mintTrustedToken(user);
    await audit("login", { tenantId: user.tenantId, actorId: user.id, target: user.email });
    return { ...tokens, trustedToken, user: publicUser(user) };
  }

  // Step-up second factor for destructive/admin actions (turnoff, ...).
  // The caller (already authenticated via JWT) requests a fresh OTP with
  // POST /auth/request-code, then supplies it as `secondFactor`. Verified
  // against the same OTP record as verifyCode: 10-min window
  // (OTP_TTL_MS), 5-try lock, single-use (consumed on success, so each
  // destructive action needs a fresh code). Failures are 403 (never a
  // login, never new tokens); a held lock surfaces as 429.
  async function verifySecondFactor(userId, code) {
    const user = await store.findUserById(Number(userId));
    if (!user) throw new HttpError(403, "second factor required", "second-factor");
    const nowMs = Date.now();
    if (isLocked(user, nowMs)) {
      throw new HttpError(429, "code locked after too many attempts", "otp-locked");
    }
    if (!code || !user.otpHash || nowMs > user.otpExpiresAtMs) {
      await audit("auth.second-factor-failed", {
        tenantId: user.tenantId,
        actorId: user.id,
        target: user.email,
      });
      throw new HttpError(403, "second factor required", "second-factor");
    }
    const ok = await bcrypt.compare(String(code), user.otpHash);
    if (!ok) {
      user.otpAttempts += 1;
      const locked = user.otpAttempts >= OTP_MAX_ATTEMPTS;
      await store.saveUser(user);
      await audit("auth.second-factor-failed", {
        tenantId: user.tenantId,
        actorId: user.id,
        target: user.email,
      });
      if (locked) {
        throw new HttpError(429, "code locked after too many attempts", "otp-locked");
      }
      throw new HttpError(403, "second factor required", "second-factor");
    }
    user.otpHash = null;
    user.otpExpiresAtMs = 0;
    user.otpAttempts = 0;
    await store.saveUser(user);
    await audit("auth.second-factor", {
      tenantId: user.tenantId,
      actorId: user.id,
      target: user.email,
    });
    return { ok: true };
  }

  async function refreshTokens(refreshToken) {
    const rec = await store.findRefreshToken(sha256Hex(String(refreshToken || "")));
    if (!rec) throw new HttpError(401, "invalid refresh token");
    if (rec.expiresAtMs <= Date.now()) {
      await store.deleteRefreshToken(sha256Hex(String(refreshToken || "")));
      throw new HttpError(401, "refresh token expired");
    }
    const user = await store.findUserById(rec.userId);
    if (!user) throw new HttpError(401, "invalid refresh token");
    await store.deleteRefreshToken(sha256Hex(String(refreshToken || ""))); // rotate
    const tokens = await issueTokens(user);
    await audit("auth.refresh", {
      tenantId: user.tenantId,
      actorId: user.id,
      target: user.email,
    });
    return { ...tokens, user: publicUser(user) };
  }

  async function trustedLogin(email, presentedToken) {
    const clean = normalizeEmail(email);
    const user = await store.findUserByEmail(clean);
    if (!user || !presentedToken) throw new HttpError(401, "trusted login failed");
    if (!user.trustedDeviceTokenHash) throw new HttpError(401, "trusted login failed");
    const presented = Buffer.from(sha256Hex(presentedToken));
    const stored = Buffer.from(user.trustedDeviceTokenHash);
    if (presented.length !== stored.length || !crypto.timingSafeEqual(presented, stored)) {
      throw new HttpError(401, "trusted login failed");
    }
    checkAdminGate(user);
    const tokens = await issueTokens(user);
    await audit("auth.trusted-login", {
      tenantId: user.tenantId,
      actorId: user.id,
      target: user.email,
    });
    return { ...tokens, user: publicUser(user) };
  }

  // requireAuth(req) -> { userId, tenantId, isAdmin }. Consumed by later
  // tasks (Task 4) as the single auth entrypoint. Throws 401 HttpError and
  // performs no DB/audit writes itself, so expired tokens write nothing.
  function requireAuth(req) {
    const header = (req && req.headers && req.headers.authorization) || "";
    const match = /^Bearer (.+)$/.exec(String(header).trim());
    if (!match) throw new HttpError(401, "missing bearer token");
    const payload = verifyJwt(match[1], jwtSecret);
    if (payload.type !== "access") throw new HttpError(401, "invalid token");
    return { userId: payload.sub, tenantId: payload.tenantId, isAdmin: payload.isAdmin };
  }

  return {
    store,
    invite,
    requestCode,
    verifyCode,
    verifySecondFactor,
    refreshTokens,
    trustedLogin,
    requireAuth,
    issueTokens,
    signAccess,
    audit,
    auditCount,
    lastCode,
  };
}

module.exports = {
  ADMIN_DOMAIN,
  OTP_LENGTH,
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  OTP_REQUEST_MAX,
  OTP_REQUEST_WINDOW_MS,
  ACCESS_TTL_SEC,
  REFRESH_TTL_SEC,
  TRUSTED_COOKIE_NAME,
  TRUSTED_TTL_SEC,
  HttpError,
  createMemoryStore,
  createAuth,
  normalizeEmail,
};
