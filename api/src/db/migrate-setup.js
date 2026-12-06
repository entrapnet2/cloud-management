"use strict";

// Task 4 (fix round 1): setup_state persistence migration. Applied after
// api/src/db/schema.sql by api/src/db/migrate.js (single entrypoint).
// Idempotent: CREATE TABLE uses IF NOT EXISTS (no column patch needed —
// the table is new in this task).
//
// The table holds exactly one row (id = 1): the last known-good setup
// snapshot plus the Event Handler hook secret (needed to keep verifying
// webhook deliveries across restarts). The operator's Azure clientSecret
// is NEVER persisted — only a has_client_secret presence flag.

const mysql = require("mysql2/promise");

const SETUP_STATE_DDL = `
CREATE TABLE IF NOT EXISTS setup_state (
  id TINYINT UNSIGNED NOT NULL DEFAULT 1,
  configured TINYINT(1) NOT NULL DEFAULT 0,
  healthy TINYINT(1) NOT NULL DEFAULT 0,
  degraded TINYINT(1) NOT NULL DEFAULT 1,
  subscription_id VARCHAR(128) NULL,
  tenant_id VARCHAR(128) NULL,
  api_public_url VARCHAR(512) NULL,
  hub VARCHAR(128) NULL,
  hook_secret VARCHAR(255) NULL,
  event_handler_configured TINYINT(1) NOT NULL DEFAULT 0,
  checks_json JSON NULL,
  fixed_json JSON NULL,
  last_error TEXT NULL,
  updated_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

async function migrateSetup(overrides = {}) {
  const { dbConfig } = require("./migrate");
  const cfg = { ...dbConfig(), ...overrides };
  const conn = await mysql.createConnection({ ...cfg, multipleStatements: true });
  try {
    await conn.query(SETUP_STATE_DDL);
  } finally {
    await conn.end();
  }
  return cfg;
}

module.exports = { migrateSetup, SETUP_STATE_DDL };
