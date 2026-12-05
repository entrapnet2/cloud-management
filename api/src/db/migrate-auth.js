"use strict";

// Task 3 (fix round 1): auth persistence migration. Applied after
// api/src/db/schema.sql by api/src/db/migrate.js (single entrypoint).
// Adds OTP columns to users + refresh_tokens table. Idempotent: column
// existence is checked via INFORMATION_SCHEMA (MySQL 8 has no
// ADD COLUMN IF NOT EXISTS); CREATE TABLE uses IF NOT EXISTS.

const mysql = require("mysql2/promise");

const USER_OTP_COLUMNS = [
  { name: "otp_hash", ddl: "VARCHAR(255) NULL" },
  { name: "otp_expires_at_ms", ddl: "BIGINT UNSIGNED NULL" },
  { name: "otp_attempts", ddl: "INT NOT NULL DEFAULT 0" },
  { name: "otp_request_count", ddl: "INT NOT NULL DEFAULT 0" },
  { name: "otp_request_window_start_ms", ddl: "BIGINT UNSIGNED NULL" },
];

const REFRESH_TOKENS_DDL = `
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at_ms BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_refresh_tokens_hash (token_hash),
  KEY idx_refresh_tokens_user_id (user_id),
  CONSTRAINT fk_refresh_tokens_user FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

async function existingColumns(conn, table) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [table],
  );
  return new Set(rows.map((r) => r.name));
}

async function migrateAuth(overrides = {}) {
  const { dbConfig } = require("./migrate");
  const cfg = { ...dbConfig(), ...overrides };
  const conn = await mysql.createConnection({ ...cfg, multipleStatements: true });
  try {
    const have = await existingColumns(conn, "users");
    const missing = USER_OTP_COLUMNS.filter((c) => !have.has(c.name));
    if (missing.length > 0) {
      await conn.query(
        `ALTER TABLE users ${missing.map((c) => `ADD COLUMN ${c.name} ${c.ddl}`).join(", ")}`,
      );
    }
    await conn.query(REFRESH_TOKENS_DDL);
  } finally {
    await conn.end();
  }
  return cfg;
}

if (require.main === module) {
  migrateAuth()
    .then((cfg) => console.log(`auth schema migrated ${cfg.database} @ ${cfg.host}:${cfg.port}`))
    .catch((err) => {
      console.error(`auth migrate failed: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { migrateAuth, USER_OTP_COLUMNS };
