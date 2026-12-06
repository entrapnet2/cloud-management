"use strict";

// Applies api/src/db/schema.sql to MySQL 8. Idempotent (IF NOT EXISTS).
// Secrets/config come from env only: MYSQL_HOST/PORT/DATABASE/USER/PASSWORD.
// Usage: node src/db/migrate.js  (or require("./migrate").migrate(opts))

const fs = require("node:fs");
const path = require("node:path");
const mysql = require("mysql2/promise");

function dbConfig(overrides = {}) {
  return {
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3306),
    database: process.env.MYSQL_DATABASE || "portal",
    user: process.env.MYSQL_USER || "root",
    password: process.env.MYSQL_PASSWORD || "",
    // Stock MySQL 8 uses caching_sha2_password, which needs an RSA public
    // key fetch on plaintext links. Opt in for local dev/compose networks
    // only; keep off wherever TLS is available (use MYSQL_SSL_CA etc.).
    allowPublicKeyRetrieval: process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === "true",
    ...overrides,
  };
}

function quoteDb(name) {
  return "`" + String(name).replace(/`/g, "") + "`";
}

async function ensureDatabase(cfg) {
  const { database, ...noDb } = cfg;
  const admin = await mysql.createConnection({ ...noDb });
  try {
    await admin.query(
      `CREATE DATABASE IF NOT EXISTS ${quoteDb(database)} CHARACTER SET utf8mb4;`,
    );
  } catch (err) {
    // Least-privilege app users may lack CREATE DATABASE; the DB is
    // expected to exist then, so continue and let connect fail loudly.
    if (err && (err.code === "ER_DBACCESS_DENIED_ERROR" || err.code === "ER_ACCESS_DENIED_ERROR")) {
      return;
    }
    throw err;
  } finally {
    await admin.end();
  }
}

async function migrate(overrides = {}) {
  const cfg = dbConfig(overrides);
  await ensureDatabase(cfg);
  const schemaPath = path.join(__dirname, "schema.sql");
  const sql = fs.readFileSync(schemaPath, "utf8");
  const conn = await mysql.createConnection({ ...cfg, multipleStatements: true });
  try {
    await conn.query(sql);
  } finally {
    await conn.end();
  }
  // Task 3 auth columns/tables (additive; migrate-auth is idempotent).
  const { migrateAuth } = require("./migrate-auth");
  await migrateAuth(cfg);
  // Task 4 setup snapshot (additive; migrate-setup is idempotent).
  const { migrateSetup } = require("./migrate-setup");
  await migrateSetup(cfg);
  return cfg;
}

if (require.main === module) {
  migrate()
    .then((cfg) => console.log(`migrated ${cfg.database} @ ${cfg.host}:${cfg.port}`))
    .catch((err) => {
      console.error(`migrate failed: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { migrate, dbConfig };
