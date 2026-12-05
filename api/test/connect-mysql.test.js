"use strict";

// Connect-token MySQL persistence: createMysqlTokenStore over `connect_tokens`.
// Requires MySQL (same MYSQL_* env as schema.test.js). Skips cleanly when no
// DB is reachable so `npm test` stays green without one. Each test creates
// its own tenant+server rows (the table has FKs to both) and removes them
// afterwards, so parallel files sharing the DB cannot collide.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { migrate } = require("../src/db/migrate");
const { createPool } = require("../src/db/mysql-store");
const { createAuth, createMemoryStore } = require("../src/auth");
const { createConnect, createMysqlTokenStore } = require("../src/connect");

let pool;
let dbAvailable = false;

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

function skipIfNoDb(t) {
  if (!dbAvailable) t.skip("no MySQL available");
}

before(async () => {
  try {
    await migrate(dbConfig());
  } catch (err) {
    console.log(`connect-mysql tests skipped: ${err.message}`);
    return;
  }
  dbAvailable = true;
  pool = createPool(dbConfig());
});

after(async () => {
  if (pool) await pool.end();
});

// Own tenant+server scope for one test; cleaned up afterwards.
async function withScope(fn) {
  const suffix = crypto.randomBytes(4).toString("hex");
  const [t] = await pool.query("INSERT INTO tenants (name) VALUES (?)", [`connect-t-${suffix}`]);
  const tenantId = t.insertId;
  const [s] = await pool.query(
    "INSERT INTO servers (tenant_id, provider, host_id, vm_name, plan, status)" +
      " VALUES (?, 'hyperv', 'host-1', ?, 'm', 'active')",
    [tenantId, `ct-vm-${suffix}`],
  );
  const serverId = s.insertId;
  try {
    await fn({ tenantId, serverId });
  } finally {
    await pool.query("DELETE FROM connect_tokens WHERE tenant_id = ?", [tenantId]);
    await pool.query("DELETE FROM servers WHERE id = ?", [serverId]);
    await pool.query("DELETE FROM tenants WHERE id = ?", [tenantId]);
  }
}

test("mysql token take is atomic and single-use", async (t) => {
  skipIfNoDb(t);
  await withScope(async ({ tenantId, serverId }) => {
    const tokens = createMysqlTokenStore(pool);
    await tokens.save("tok-1", {
      tenantId,
      serverId,
      protocol: "rdp",
      expiresAtMs: Date.now() + 60000,
    });
    const rec = await tokens.take("tok-1");
    assert.deepStrictEqual(rec, {
      tenantId,
      serverId,
      protocol: "rdp",
      expiresAtMs: rec.expiresAtMs,
    });
    assert.equal(await tokens.take("tok-1"), null);
  });
});

test("mysql tokens are stored as hashes, never plaintext", async (t) => {
  skipIfNoDb(t);
  await withScope(async ({ tenantId, serverId }) => {
    const tokens = createMysqlTokenStore(pool);
    const plain = crypto.randomBytes(32).toString("hex");
    await tokens.save(plain, {
      tenantId,
      serverId,
      protocol: "ssh",
      expiresAtMs: Date.now() + 60000,
    });
    const [rows] = await pool.query("SELECT token_hash FROM connect_tokens WHERE tenant_id = ?", [
      tenantId,
    ]);
    const hashes = rows.map((r) => r.token_hash);
    assert.ok(!hashes.includes(plain), "plaintext token must never be stored");
    const expected = crypto.createHash("sha256").update(plain).digest("hex");
    assert.ok(hashes.includes(expected), "stored hash must match sha256(token)");
  });
});

test("service redeem works over the mysql store", async (t) => {
  skipIfNoDb(t);
  await withScope(async ({ tenantId, serverId }) => {
    const auth = createAuth({ store: createMemoryStore(), jwtSecret: "test-secret" });
    // Stub server table returning the real DB row shape: the service only
    // needs findById, and the id must satisfy the connect_tokens FK.
    const serverStore = {
      kind: "stub",
      async findById() {
        return { id: serverId, tenantId, vmName: "vm-win-1" };
      },
    };
    // pool (not tokenStore): the service builds the mysql token store
    // itself — the same wiring createApp uses in production.
    const svc = createConnect({ auth, serverStore, pool });
    const caller = { userId: 1, tenantId, isAdmin: false };
    const issued = await svc.requestConnect(caller, serverId, {});
    assert.equal(issued.protocol, "rdp");
    const redeemed = await svc.redeemByToken(caller, issued.token);
    assert.deepStrictEqual(redeemed, { protocol: "rdp" });
    await assert.rejects(svc.redeemByToken(caller, issued.token), (err) => {
      assert.equal(err.status, 404);
      return true;
    });
  });
});
