"use strict";

// Task 3 (fix round 1): MySQL-backed store for auth state. All auth state
// lives in MySQL (Task 2 users/audit tables + Task 3 OTP columns and
// refresh_tokens table from migrate-auth.js):
// - users row: identity, is_admin, otp_hash/expiry/attempts, request
//   throttle counters, trusted_device_token_hash.
// - refresh_tokens rows: sha256(token) -> user + expiry (rotation deletes).
// - audit rows: every invite / request-code / login / refresh / trusted-login
//   (and verify failures for known users).
// Secrets/config come from env only (MYSQL_*); nothing is committed.

const mysql = require("mysql2/promise");
const { HttpError } = require("../auth");
const { dbConfig } = require("./migrate");

function createPool(overrides = {}) {
  return mysql.createPool({
    ...dbConfig(overrides),
    waitForConnections: true,
    connectionLimit: 10,
  });
}

function rowToUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tenantId: Number(row.tenant_id),
    email: row.email,
    isAdmin: row.is_admin === 1 || row.is_admin === true,
    otpHash: row.otp_hash || null,
    otpExpiresAtMs: row.otp_expires_at_ms == null ? 0 : Number(row.otp_expires_at_ms),
    otpAttempts: Number(row.otp_attempts || 0),
    otpRequestCount: Number(row.otp_request_count || 0),
    otpRequestWindowStartMs:
      row.otp_request_window_start_ms == null ? 0 : Number(row.otp_request_window_start_ms),
    trustedDeviceTokenHash: row.trusted_device_token_hash || null,
  };
}

const USER_COLS = `id, tenant_id, email, is_admin, trusted_device_token_hash,
  otp_hash, otp_expires_at_ms, otp_attempts, otp_request_count,
  otp_request_window_start_ms`;

function createMysqlStore(pool) {
  async function findUserByEmail(email) {
    const [rows] = await pool.query(`SELECT ${USER_COLS} FROM users WHERE email = ?`, [email]);
    return rowToUser(rows[0]);
  }

  async function findUserById(id) {
    const [rows] = await pool.query(`SELECT ${USER_COLS} FROM users WHERE id = ?`, [id]);
    return rowToUser(rows[0]);
  }

  async function createUser({ tenantId, email, isAdmin }) {
    try {
      const [res] = await pool.query(
        "INSERT INTO users (tenant_id, email, is_admin) VALUES (?, ?, ?)",
        [tenantId, email, isAdmin ? 1 : 0],
      );
      return await findUserById(res.insertId);
    } catch (err) {
      if (err && err.code === "ER_DUP_ENTRY") throw new HttpError(409, "user already exists");
      if (err && (err.code === "ER_NO_REFERENCED_ROW" || err.code === "ER_NO_REFERENCED_ROW_2")) {
        throw new HttpError(400, "unknown tenant");
      }
      throw err;
    }
  }

  async function saveUser(user) {
    await pool.query(
      `UPDATE users SET otp_hash = ?, otp_expires_at_ms = ?, otp_attempts = ?,
        otp_request_count = ?, otp_request_window_start_ms = ?,
        trusted_device_token_hash = ? WHERE id = ?`,
      [
        user.otpHash,
        user.otpExpiresAtMs || null,
        user.otpAttempts,
        user.otpRequestCount,
        user.otpRequestWindowStartMs || null,
        user.trustedDeviceTokenHash,
        user.id,
      ],
    );
  }

  async function createRefreshToken({ userId, tokenHash, expiresAtMs }) {
    await pool.query(
      "INSERT INTO refresh_tokens (user_id, token_hash, expires_at_ms) VALUES (?, ?, ?)",
      [userId, tokenHash, expiresAtMs],
    );
  }

  async function findRefreshToken(tokenHash) {
    const [rows] = await pool.query(
      "SELECT user_id, expires_at_ms FROM refresh_tokens WHERE token_hash = ?",
      [tokenHash],
    );
    if (rows.length === 0) return null;
    return { userId: Number(rows[0].user_id), expiresAtMs: Number(rows[0].expires_at_ms) };
  }

  async function deleteRefreshToken(tokenHash) {
    await pool.query("DELETE FROM refresh_tokens WHERE token_hash = ?", [tokenHash]);
  }

  async function insertAudit({ tenantId, actorId, target, action }) {
    await pool.query("INSERT INTO audit (tenant_id, actor_id, action, target) VALUES (?, ?, ?, ?)", [
      tenantId,
      actorId,
      action,
      target,
    ]);
  }

  async function countAudits(action) {
    const [rows] = action
      ? await pool.query("SELECT COUNT(*) AS n FROM audit WHERE action = ?", [action])
      : await pool.query("SELECT COUNT(*) AS n FROM audit");
    return Number(rows[0].n);
  }

  return {
    kind: "mysql",
    pool,
    findUserByEmail,
    findUserById,
    createUser,
    saveUser,
    createRefreshToken,
    findRefreshToken,
    deleteRefreshToken,
    insertAudit,
    countAudits,
  };
}

module.exports = { createPool, createMysqlStore };
