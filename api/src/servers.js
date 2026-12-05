"use strict";

// Task 4: tenant-isolated server inventory with audit.
//
// Consumes `requireAuth` + `audit`/`auditCount` from api/src/auth.js (Task 3)
// and the MySQL users/servers/audit tables from Task 2. Produces the service
// layer behind `GET /servers`, `GET /servers/:id`, `GET /admin/servers`
// (route wiring lives in api/src/app.js per the foundation-plan ruling:
// app.js owns wiring only, all logic here).
//
// Tenancy rule: every query filters `tenant_id`. A read for a server in
// another tenant (or a missing id) returns 404 — never 403 — and writes a
// `server.access-denied` audit row so cross-tenant probes are visible without
// revealing that the row exists.
//
// Field rule: non-admin responses hide `provider`/`host_id`; admins see them.
//
// Audit rule: every read writes one audit row (`server.list`, `server.get`,
// `server.admin-list`, or `server.access-denied` on denial). `requireAuth`
// itself throws 401 before the service runs, so expired/missing tokens write
// nothing.

const { HttpError } = require("./auth");

function toPublicServer(row, isAdmin) {
  const base = {
    id: row.id,
    tenantId: row.tenantId,
    vmName: row.vmName,
    plan: row.plan,
    status: row.status,
  };
  if (isAdmin) {
    base.provider = row.provider;
    base.hostId = row.hostId;
  }
  return base;
}

function rowFromDb(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tenantId: Number(row.tenant_id),
    provider: row.provider,
    hostId: row.host_id,
    vmName: row.vm_name,
    plan: row.plan,
    status: row.status,
  };
}

// In-memory server table: same interface as the MySQL store. Test/dev only.
function createMemoryServerStore() {
  const rows = [];
  let nextId = 1;
  return {
    kind: "memory",
    async create({ tenantId, provider, hostId, vmName, plan, status = "pending" }) {
      const row = {
        id: nextId++,
        tenantId: Number(tenantId),
        provider,
        hostId,
        vmName,
        plan,
        status,
      };
      rows.push(row);
      return { ...row };
    },
    async listByTenant(tenantId) {
      return rows.filter((r) => r.tenantId === Number(tenantId)).map((r) => ({ ...r }));
    },
    async findById(id) {
      const row = rows.find((r) => r.id === Number(id));
      return row ? { ...row } : null;
    },
    async listAll() {
      return rows.map((r) => ({ ...r }));
    },
    // Task 3 fix round: provisioning lifecycle owns the status field
    // (provisioning -> active / failed). Additive — inventory reads never
    // call it.
    async setStatus(id, status) {
      const row = rows.find((r) => r.id === Number(id));
      if (!row) return null;
      row.status = String(status);
      return { ...row };
    },
  };
}

function createMysqlServerStore(pool) {
  return {
    kind: "mysql",
    async create({ tenantId, provider, hostId, vmName, plan, status = "pending" }) {
      const [res] = await pool.query(
        `INSERT INTO servers (tenant_id, provider, host_id, vm_name, plan, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [tenantId, provider, hostId, vmName, plan, status],
      );
      return await this.findById(res.insertId);
    },
    async listByTenant(tenantId) {
      const [rows] = await pool.query(
        "SELECT id, tenant_id, provider, host_id, vm_name, plan, status FROM servers WHERE tenant_id = ? ORDER BY id",
        [tenantId],
      );
      return rows.map(rowFromDb);
    },
    async findById(id) {
      const [rows] = await pool.query(
        "SELECT id, tenant_id, provider, host_id, vm_name, plan, status FROM servers WHERE id = ?",
        [id],
      );
      return rowFromDb(rows[0]);
    },
    async listAll() {
      const [rows] = await pool.query(
        "SELECT id, tenant_id, provider, host_id, vm_name, plan, status FROM servers ORDER BY id",
      );
      return rows.map(rowFromDb);
    },
    // Task 3 fix round: provisioning lifecycle owns the status field.
    // Additive — inventory reads never call it.
    async setStatus(id, status) {
      await pool.query("UPDATE servers SET status = ? WHERE id = ?", [status, id]);
      return await this.findById(id);
    },
  };
}

function createServers({ auth, serverStore }) {
  if (!auth) throw new Error("createServers requires auth");
  if (!serverStore) throw new Error("createServers requires serverStore");

  async function listServers(caller) {
    const rows = await serverStore.listByTenant(caller.tenantId);
    await auth.audit("server.list", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
    });
    return rows.map((r) => toPublicServer(r, caller.isAdmin));
  }

  async function getServer(caller, id) {
    const numId = Number(id);
    const row = Number.isInteger(numId) && numId > 0 ? await serverStore.findById(numId) : null;
    if (!row || row.tenantId !== Number(caller.tenantId)) {
      await auth.audit("server.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: `server:${String(id)}`,
      });
      throw new HttpError(404, "server not found");
    }
    await auth.audit("server.get", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
      target: `server:${row.id}`,
    });
    return toPublicServer(row, caller.isAdmin);
  }

  async function listAllServers(caller) {
    if (!caller.isAdmin) {
      await auth.audit("server.access-denied", {
        tenantId: caller.tenantId,
        actorId: caller.userId,
        target: "admin:servers",
      });
      throw new HttpError(403, "admin only");
    }
    const rows = await serverStore.listAll();
    await auth.audit("server.admin-list", {
      tenantId: caller.tenantId,
      actorId: caller.userId,
    });
    return rows.map((r) => toPublicServer(r, true));
  }

  return { listServers, getServer, listAllServers };
}

module.exports = {
  toPublicServer,
  createMemoryServerStore,
  createMysqlServerStore,
  createServers,
};
