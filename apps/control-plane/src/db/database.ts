import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  container_id TEXT,
  volume_name TEXT NOT NULL,
  internal_host TEXT,
  rpc_port INTEGER NOT NULL DEFAULT 9602,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('provisioning', 'running', 'error', 'destroyed')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes (status);
CREATE INDEX IF NOT EXISTS idx_nodes_expires_at ON nodes (expires_at);

CREATE TABLE IF NOT EXISTS node_metrics (
  node_id TEXT PRIMARY KEY,
  total_requests INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  last_request_at TEXT
);
`;

function isInMemoryPath(databasePath: string): boolean {
  return databasePath === ':memory:' || databasePath.startsWith('file::memory:');
}

/**
 * Applies idempotent schema creation for the control-plane SQLite database.
 */
export function migrateSchema(db: DatabaseSync): void {
  db.exec(SCHEMA_SQL);
}

/**
 * Opens a Node built-in `node:sqlite` database, configures WAL and busy timeout,
 * and ensures the `nodes` schema and indexes exist.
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
