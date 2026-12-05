"use strict";

// Task 3: invite + email-code (OTP) auth with trusted device.
//
// Secrets/config come from env only (JWT_SECRET); nothing is committed.
// OTP state and refresh tokens live in the injected store (in-memory by
// default). The persistent trusted-device hash maps to the
// users.trusted_device_token_hash column from Task 2 when a MySQL store is
// wired later; OTP columns do not exist in the Task 2 schema, so OTP state
// is intentionally memory-resident (10-min TTL) — see concerns in report.
//
// Verbatim security values:
// - OTP: 6 digits, 10-min expiry, 5-try lock, bcrypt hash storage.
// - JWT: 15-min access + 7-day refresh (HS256).
// - Trusted device: 30-day httpOnly cookie.
// - Admin gate: isAdmin only for emails ending @globalconnect.com.my,
//   enforced at invite AND at login (verify + trusted login).

const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");

const ADMIN_DOMAIN = "@globalconnect.com.my";

const OTP_LENGTH = 6;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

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

function base64urlEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}

function base64urlDecode(str) {
  return Buffer.from(String(str), "base64url");
}

function signJwt(payload, secret) {
  const header = base64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64urlEncode(JSON.stringify(payload));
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

function createMemoryStore() {
  return {
    users: new Map(),
    usersById: new Map(),
    audits: [],
    codes: new Map(), // email -> last issued plain OTP (dev/test hook; prod wires sendCode/SMTP)
    nextUserId: 1,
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
  const sendCode =
    options.sendCode ||
    (async (email, code) => {
      store.codes.set(normalizeEmail(email), code);
    });

  function audit(action, { tenantId = 1, actorId = null, target = null } = {}) {
    store.audits.push({
      tenantId,
      actorId,
      target,
      action,
      at: new Date().toISOString(),
    });
  }

  function auditCount(action) {
    if (!action) return store.audits.length;
    return store.audits.filter((a) => a.action === action).length;
  }

  function getUser(email) {
    return store.users.get(normalizeEmail(email)) || null;
  }

  function publicUser(user) {
    return {
      id: user.id,
      tenantId: user.tenantId,
      email: user.email,
      isAdmin: user.isAdmin,
    };
  }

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
    if (store.users.has(clean)) throw new HttpError(409, "user already exists");
    const user = {
      id: store.nextUserId++,
      tenantId,
      email: clean,
      isAdmin: Boolean(isAdmin),
      otpHash: null,
      otpExpiresAt: 0,
      otpAttempts: 0,
      otpLocked: false,
      trustedDeviceTokenHash: null,
      refreshTokens: new Map(),
    };
    store.users.set(clean, user);
    store.usersById.set(user.id, user);
    audit("invite", {
      tenantId: user.tenantId,
      actorId: actor.userId ?? null,
      target: user.email,
    });
    return publicUser(user);
  }

  function issueTokens(userRef) {
    const user = store.usersById.get(userRef.id) || userRef;
    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = signJwt(
      {
        sub: user.id,
        tenantId: user.tenantId,
        isAdmin: user.isAdmin,
        type: "access",
        iat: nowSec,
        exp: nowSec + ACCESS_TTL_SEC,
      },
      jwtSecret,
    );
    const refreshToken = crypto.randomBytes(32).toString("hex");
    user.refreshTokens.set(sha256Hex(refreshToken), nowSec + REFRESH_TTL_SEC);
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
    const user = store.users.get(clean);
    if (!user) throw new HttpError(404, "unknown email");
    const code = String(crypto.randomInt(0, 10 ** OTP_LENGTH)).padStart(OTP_LENGTH, "0");
    user.otpHash = await bcrypt.hash(code, BCRYPT_COST);
    user.otpExpiresAt = Date.now() + OTP_TTL_MS;
    user.otpAttempts = 0;
    user.otpLocked = false;
    await sendCode(clean, code);
    audit("auth.request-code", { tenantId: user.tenantId, actorId: user.id, target: user.email });
  }

  function lastCode(email) {
    return store.codes.get(normalizeEmail(email)) || null;
  }

  function checkAdminGate(user) {
    if (user.isAdmin && !isCompanyEmail(user.email)) {
      throw new HttpError(403, "admin login requires a company email", "admin-domain");
    }
  }

  function mintTrustedToken(user) {
    const token = crypto.randomBytes(32).toString("hex");
    user.trustedDeviceTokenHash = sha256Hex(token);
    return token;
  }

  async function verifyCode(email, code, { trustDevice = false } = {}) {
    const clean = normalizeEmail(email);
    const user = store.users.get(clean);
    if (!user) throw new HttpError(404, "unknown email");
    if (user.otpLocked || user.otpAttempts >= OTP_MAX_ATTEMPTS) {
      user.otpLocked = true;
      throw new HttpError(429, "code locked after too many attempts", "otp-locked");
    }
    if (!user.otpHash || Date.now() > user.otpExpiresAt) {
      user.otpHash = null;
      throw new HttpError(400, "code expired; request a new one", "otp-expired");
    }
    const ok = await bcrypt.compare(String(code || ""), user.otpHash);
    if (!ok) {
      user.otpAttempts += 1;
      if (user.otpAttempts >= OTP_MAX_ATTEMPTS || user.otpLocked) {
        user.otpLocked = true;
        throw new HttpError(429, "code locked after too many attempts", "otp-locked");
      }
      throw new HttpError(400, "invalid code", "otp-invalid");
    }
    checkAdminGate(user);
    user.otpHash = null;
    user.otpExpiresAt = 0;
    user.otpAttempts = 0;
    user.otpLocked = false;
    const tokens = issueTokens(user);
    let trustedToken = null;
    if (trustDevice) trustedToken = mintTrustedToken(user);
    audit("login", { tenantId: user.tenantId, actorId: user.id, target: user.email });
    return { ...tokens, trustedToken, user: publicUser(user) };
  }

  function findRefreshOwner(refreshToken) {
    const hash = sha256Hex(String(refreshToken || ""));
    for (const user of store.users.values()) {
      if (user.refreshTokens.has(hash)) return { user, hash };
    }
    return { user: null, hash };
  }

  async function refreshTokens(refreshToken) {
    const { user, hash } = findRefreshOwner(refreshToken);
    if (!user) throw new HttpError(401, "invalid refresh token");
    const nowSec = Math.floor(Date.now() / 1000);
    if (user.refreshTokens.get(hash) <= nowSec) {
      user.refreshTokens.delete(hash);
      throw new HttpError(401, "refresh token expired");
    }
    user.refreshTokens.delete(hash); // rotate
    const tokens = issueTokens(user);
    audit("auth.refresh", { tenantId: user.tenantId, actorId: user.id, target: user.email });
    return { ...tokens, user: publicUser(user) };
  }

  async function trustedLogin(email, presentedToken) {
    const clean = normalizeEmail(email);
    const user = store.users.get(clean);
    if (!user || !presentedToken) throw new HttpError(401, "trusted login failed");
    if (!user.trustedDeviceTokenHash) throw new HttpError(401, "trusted login failed");
    const presented = Buffer.from(sha256Hex(presentedToken));
    const stored = Buffer.from(user.trustedDeviceTokenHash);
    if (presented.length !== stored.length || !crypto.timingSafeEqual(presented, stored)) {
      throw new HttpError(401, "trusted login failed");
    }
    checkAdminGate(user);
    const tokens = issueTokens(user);
    audit("auth.trusted-login", {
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
    refreshTokens,
    trustedLogin,
    requireAuth,
    issueTokens,
    signAccess,
    audit,
    auditCount,
    lastCode,
    getUser,
  };
}

module.exports = {
  ADMIN_DOMAIN,
  OTP_LENGTH,
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  ACCESS_TTL_SEC,
  REFRESH_TTL_SEC,
  TRUSTED_COOKIE_NAME,
  TRUSTED_TTL_SEC,
  HttpError,
  createMemoryStore,
  createAuth,
  normalizeEmail,
};
