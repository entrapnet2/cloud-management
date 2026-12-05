"use strict";

// Task 2 (TDD RED): schema creates tenants/users/servers/jobs/audit.
// Uses only node:test + node:assert/strict plus a minimal jest-compatible
// `expect` shim (arrayContaining/toEqual) so `npm test` needs no framework.

const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const { migrate } = require("../src/db/migrate");

function expect(actual) {
  return {
    toEqual(expected) {
      if (expected && expected.__arrayContaining) {
        for (const item of expected.__arrayContaining) {
          assert.ok(
            actual.includes(item),
            `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(item)}`,
          );
        }
        return;
      }
      assert.deepStrictEqual(actual, expected);
    },
  };
}
expect.arrayContaining = (items) => ({ __arrayContaining: items });

function dbConfig() {
  return {
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3306),
    database: process.env.MYSQL_DATABASE || "portal",
    user: process.env.MYSQL_USER || "portal",
    password: process.env.MYSQL_PASSWORD || "testpw",
    allowPublicKeyRetrieval: process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === "true",
  };
}

async function listTables() {
  const conn = await mysql.createConnection(dbConfig());
  try {
    const [rows] = await conn.query(
      "SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()",
    );
    return rows.map((r) => r.name).sort();
  } finally {
    await conn.end();
  }
}

before(async () => {
  await migrate(dbConfig());
});

test("schema creates tenants/users/servers/jobs/audit", async () => {
  const tables = await listTables();
  expect(tables).toEqual(expect.arrayContaining(["tenants","users","servers","jobs","job_steps","audit","refresh_tokens","connect_tokens"]));
});

test("jobs.idempotency_key is unique", async () => {
  const conn = await mysql.createConnection(dbConfig());
  try {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'jobs'
       AND COLUMN_NAME = 'idempotency_key' AND NON_UNIQUE = 0`,
    );
    assert.ok(rows[0].n >= 1, "jobs.idempotency_key must have a unique index");
  } finally {
    await conn.end();
  }
});

test("foreign keys link users/servers/jobs to tenants", async () => {
  const conn = await mysql.createConnection(dbConfig());
  try {
    const [rows] = await conn.query(
      `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS ref
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`,
    );
    const fk = (t, c, r) =>
      rows.some((x) => x.tbl === t && x.col === c && x.ref === r);
    assert.ok(fk("users", "tenant_id", "tenants"), "users.tenant_id -> tenants");
    assert.ok(fk("servers", "tenant_id", "tenants"), "servers.tenant_id -> tenants");
    assert.ok(fk("jobs", "tenant_id", "tenants"), "jobs.tenant_id -> tenants");
    assert.ok(fk("jobs", "server_id", "servers"), "jobs.server_id -> servers");
  } finally {
    await conn.end();
  }
});

test("migrate is idempotent and enforces duplicate idempotency_key", async () => {
  await migrate(dbConfig()); // second run must not throw
  const conn = await mysql.createConnection({ ...dbConfig(), multipleStatements: true });
  try {
    await conn.query("DELETE FROM job_steps; DELETE FROM jobs; DELETE FROM servers; DELETE FROM users; DELETE FROM tenants;");
    await conn.query("INSERT INTO tenants (name) VALUES ('acme');");
    const [t] = await conn.query("SELECT id FROM tenants WHERE name='acme';");
    const tenantId = t[0].id;
    await conn.query(
      "INSERT INTO servers (tenant_id, provider, host_id, vm_name, plan, status) VALUES (?, 'hyperv', 'host-1', 'vm-1', 'm', 'active');",
      [tenantId],
    );
    const [s] = await conn.query("SELECT id FROM servers WHERE vm_name='vm-1';");
    await conn.query(
      "INSERT INTO jobs (tenant_id, server_id, type, state, current_step, idempotency_key) VALUES (?, ?, 'provision', 'queued', 0, 'key-1');",
      [tenantId, s[0].id],
    );
    await assert.rejects(
      conn.query(
        "INSERT INTO jobs (tenant_id, server_id, type, state, current_step, idempotency_key) VALUES (?, ?, 'provision', 'queued', 0, 'key-1');",
        [tenantId, s[0].id],
      ),
      /Duplicate entry/,
    );
    await conn.query("DELETE FROM jobs; DELETE FROM servers; DELETE FROM tenants;");
  } finally {
    await conn.end();
  }
});
