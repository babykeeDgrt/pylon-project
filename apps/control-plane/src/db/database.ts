import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  container_id TEXT,
  volume_name TEXT NOT NULL,
  internal_host TEXT,
  rpc_port INTEGER NOT NULL DEFAULT 9602 CHECK (rpc_port BETWEEN 1 AND 65535),
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'provisioning'
    CHECK (status IN ('provisioning', 'active', 'suspended', 'deleted')),
  plan TEXT NOT NULL DEFAULT 'dedicated'
    CHECK (plan IN ('dedicated', 'sandbox')),
  allowed_origins TEXT NOT NULL DEFAULT '[]',
  paid_until TEXT NOT NULL,
  suspended_at TEXT,
  encrypted_meta TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS nodes_one_live_per_user_idx
  ON nodes (user_id)
  WHERE status <> 'deleted';

CREATE INDEX IF NOT EXISTS nodes_user_id_idx ON nodes (user_id);
CREATE INDEX IF NOT EXISTS nodes_status_idx ON nodes (status);
CREATE INDEX IF NOT EXISTS nodes_due_suspend_idx
  ON nodes (paid_until)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS nodes_due_delete_idx
  ON nodes (suspended_at)
  WHERE status = 'suspended';

CREATE TABLE IF NOT EXISTS node_metrics (
  node_id TEXT PRIMARY KEY,
  total_requests INTEGER NOT NULL DEFAULT 0 CHECK (total_requests >= 0),
  error_count INTEGER NOT NULL DEFAULT 0 CHECK (error_count >= 0),
  last_request_at TEXT
);

CREATE TABLE IF NOT EXISTS billing_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  amount_display TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS billing_events_user_created_idx
  ON billing_events (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS local_users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS local_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES local_users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS local_sessions_user_id_idx
  ON local_sessions (user_id);

CREATE TABLE IF NOT EXISTS shared_api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 80),
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  rate_limit_rpm INTEGER NOT NULL DEFAULT 120 CHECK (rate_limit_rpm > 0),
  allowed_origins TEXT NOT NULL DEFAULT '[]',
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS shared_api_keys_user_created_idx
  ON shared_api_keys (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS shared_api_keys_active_hash_idx
  ON shared_api_keys (key_hash)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  url TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  event_types TEXT NOT NULL DEFAULT '[]',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  paused_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS webhook_subscriptions_owner_created_idx
  ON webhook_subscriptions (owner_id, created_at DESC);

CREATE INDEX IF NOT EXISTS webhook_subscriptions_active_idx
  ON webhook_subscriptions (id)
  WHERE active = 1;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  event_seq INTEGER NOT NULL DEFAULT 0 CHECK (event_seq >= 0),
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_retry_at TEXT NOT NULL,
  last_status_code INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS webhook_deliveries_sub_event_idx
  ON webhook_deliveries (subscription_id, event_id);

CREATE INDEX IF NOT EXISTS webhook_deliveries_sub_created_idx
  ON webhook_deliveries (subscription_id, created_at DESC);

CREATE INDEX IF NOT EXISTS webhook_deliveries_pending_due_idx
  ON webhook_deliveries (next_retry_at)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS webhook_cursor (
  id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at TEXT NOT NULL
);
`;

function isInMemoryPath(databasePath: string): boolean {
  return databasePath === ':memory:' || databasePath.startsWith('file::memory:');
}

function ensureColumn(
  db: DatabaseSync,
  table: 'nodes' | 'shared_api_keys',
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((col) => col.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Applies idempotent schema creation for the local-test SQLite database.
 */
export function migrateSchema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);
  ensureColumn(db, 'nodes', 'allowed_origins', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'shared_api_keys', 'allowed_origins', "TEXT NOT NULL DEFAULT '[]'");
}

/**
 * Opens a Node built-in `node:sqlite` database, configures WAL and busy timeout,
 * and ensures the NaaS schema and indexes exist.
 */
export function openDatabase(databasePath: string): DatabaseSync {
  if (!isInMemoryPath(databasePath)) {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const db = new DatabaseSync(databasePath);
  if (!isInMemoryPath(databasePath)) {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  migrateSchema(db);
  return db;
}
