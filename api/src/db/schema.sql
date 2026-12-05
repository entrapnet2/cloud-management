-- Hyper-V manager portal schema (MySQL 8, InnoDB, utf8mb4).
-- Conventions: one row in `servers` = one VM (UNIQUE host_id+vm_name);
-- `tenants` = company; every mutating action writes to `audit`.
-- Applied by api/src/db/migrate.js. All tables use IF NOT EXISTS so
-- migration is idempotent.

CREATE TABLE IF NOT EXISTS tenants (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(255) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_tenants_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id BIGINT UNSIGNED NOT NULL,
  email VARCHAR(255) NOT NULL,
  is_admin TINYINT(1) NOT NULL DEFAULT 0,
  trusted_device_token_hash CHAR(64) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email),
  KEY idx_users_tenant_id (tenant_id),
  CONSTRAINT fk_users_tenant FOREIGN KEY (tenant_id)
    REFERENCES tenants (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS servers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id BIGINT UNSIGNED NOT NULL,
  provider VARCHAR(32) NOT NULL,
  host_id VARCHAR(128) NOT NULL,
  vm_name VARCHAR(255) NOT NULL,
  plan VARCHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  PRIMARY KEY (id),
  UNIQUE KEY uq_servers_host_vm (host_id, vm_name),
  KEY idx_servers_tenant_id (tenant_id),
  CONSTRAINT fk_servers_tenant FOREIGN KEY (tenant_id)
    REFERENCES tenants (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Idempotency scope note: UNIQUE(idempotency_key) is GLOBAL while replay
-- scope is (tenantId, key) — see api/src/power.js. A key reused under a
-- *different* tenant 409s instead of creating an independent job. A future
-- migration may scope the index per tenant (uq_jobs_tenant_key); until
-- then this is fail-closed and safe.
CREATE TABLE IF NOT EXISTS jobs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id BIGINT UNSIGNED NOT NULL,
  server_id BIGINT UNSIGNED NULL,
  type VARCHAR(64) NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'queued',
  current_step INT NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(64) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_jobs_idempotency_key (idempotency_key),
  KEY idx_jobs_tenant_id (tenant_id),
  KEY idx_jobs_server_id (server_id),
  CONSTRAINT fk_jobs_tenant FOREIGN KEY (tenant_id)
    REFERENCES tenants (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_jobs_server FOREIGN KEY (server_id)
    REFERENCES servers (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS job_steps (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_id BIGINT UNSIGNED NOT NULL,
  step INT NOT NULL,
  state VARCHAR(32) NOT NULL DEFAULT 'pending',
  log MEDIUMTEXT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_job_steps_job_step (job_id, step),
  CONSTRAINT fk_job_steps_job FOREIGN KEY (job_id)
    REFERENCES jobs (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tenant_id BIGINT UNSIGNED NOT NULL,
  actor_id BIGINT UNSIGNED NULL,
  action VARCHAR(128) NOT NULL,
  target VARCHAR(255) NULL,
  at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_audit_tenant_id (tenant_id),
  KEY idx_audit_actor_id (actor_id),
  CONSTRAINT fk_audit_tenant FOREIGN KEY (tenant_id)
    REFERENCES tenants (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_audit_actor FOREIGN KEY (actor_id)
    REFERENCES users (id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Single-use Guacamole connect tokens. Bearer tokens are stored as
-- sha256 hashes (never plaintext): take() hashes the presented token and
-- claims the row atomically (SELECT .. FOR UPDATE + DELETE + COMMIT —
-- MySQL has no DELETE .. RETURNING). Memory fallback
-- (createMemoryTokenStore) is used when no MySQL pool is configured.
CREATE TABLE IF NOT EXISTS connect_tokens (
  token_hash CHAR(64) NOT NULL,
  tenant_id BIGINT UNSIGNED NOT NULL,
  server_id BIGINT UNSIGNED NOT NULL,
  protocol VARCHAR(16) NOT NULL,
  expires_at_ms BIGINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (token_hash),
  KEY idx_connect_tokens_expiry (expires_at_ms),
  CONSTRAINT fk_connect_tokens_tenant FOREIGN KEY (tenant_id)
    REFERENCES tenants (id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_connect_tokens_server FOREIGN KEY (server_id)
    REFERENCES servers (id) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
