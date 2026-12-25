import type { DatabaseSync } from 'node:sqlite';
import {
  RPC_GATEWAY_PORT,
  isNodeStatus,
  type NodeMetrics,
  type NodeRecord,
  type NodeStatus,
} from '@noid-cloud/shared';
import { openDatabase } from './database.js';

interface NodeRow {
  id: string;
  container_id: string | null;
  volume_name: string;
  internal_host: string | null;
  rpc_port: number;
  token_hash: string;
  status: string;
  created_at: string;
  expires_at: string;
}

export interface CreateNodeRecordInput {
  id: string;
  containerId?: string | null;
  volumeName: string;
  internalHost?: string | null;
  rpcPort?: number;
  tokenHash: string;
  status?: NodeStatus;
  createdAt?: string;
  expiresAt: string;
}

export interface UpdateContainerInfoInput {
  containerId: string | null;
  internalHost: string | null;
  rpcPort?: number;
  status?: NodeStatus;
}

function mapRowToNodeRecord(row: NodeRow): NodeRecord {
  if (!isNodeStatus(row.status)) {
    throw new Error(`Invalid node status stored in database for node ${row.id}: ${row.status}`);
  }
  return {
    id: row.id,
    containerId: row.container_id,
    volumeName: row.volume_name,
    internalHost: row.internal_host,
    rpcPort: row.rpc_port,
    tokenHash: row.token_hash,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * SQLite-backed CRUD repository for tenant `nodes` records.
 * Maps snake_case database columns cleanly to camelCase `@noid-cloud/shared` `NodeRecord`.
 */
export class NodesRepository {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  create(input: CreateNodeRecordInput): NodeRecord {
    const status: NodeStatus = input.status ?? 'provisioning';
    if (!isNodeStatus(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    const containerId = input.containerId ?? null;
    const internalHost = input.internalHost ?? null;
    const rpcPort = input.rpcPort ?? RPC_GATEWAY_PORT;
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO nodes (
          id,
          container_id,
          volume_name,
          internal_host,
          rpc_port,
          token_hash,
          status,
          created_at,
          expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        containerId,
        input.volumeName,
        internalHost,
        rpcPort,
        input.tokenHash,
        status,
        createdAt,
        input.expiresAt,
      );

    return {
      id: input.id,
      containerId,
      volumeName: input.volumeName,
      internalHost,
      rpcPort,
      tokenHash: input.tokenHash,
      status,
      createdAt,
      expiresAt: input.expiresAt,
    };
  }

  findById(id: string): NodeRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, container_id, volume_name, internal_host, rpc_port, token_hash, status, created_at, expires_at
         FROM nodes
         WHERE id = ?`,
      )
      .get(id) as NodeRow | undefined;
    return row ? mapRowToNodeRecord(row) : null;
  }

  listActive(): NodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, container_id, volume_name, internal_host, rpc_port, token_hash, status, created_at, expires_at
         FROM nodes
         WHERE status IN ('provisioning', 'running')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as NodeRow[];
    return rows.map(mapRowToNodeRecord);
  }

  countActive(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM nodes
         WHERE status IN ('provisioning', 'running')`,
      )
      .get() as { count: number } | undefined;
    return row ? Number(row.count) : 0;
  }

  updateStatus(id: string, status: NodeStatus): boolean {
    if (!isNodeStatus(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    const result = this.db
      .prepare(`UPDATE nodes SET status = ? WHERE id = ?`)
      .run(status, id);
    return Number(result.changes) > 0;
  }

  updateContainerInfo(id: string, info: UpdateContainerInfoInput): boolean {
    if (info.status !== undefined && !isNodeStatus(info.status)) {
      throw new Error(`Invalid node status: ${String(info.status)}`);
    }
    if (info.rpcPort !== undefined && info.status !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE nodes
           SET container_id = ?, internal_host = ?, rpc_port = ?, status = ?
           WHERE id = ?`,
        )
        .run(info.containerId, info.internalHost, info.rpcPort, info.status, id);
      return Number(result.changes) > 0;
    }
    if (info.rpcPort !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE nodes
           SET container_id = ?, internal_host = ?, rpc_port = ?
           WHERE id = ?`,
        )
        .run(info.containerId, info.internalHost, info.rpcPort, id);
      return Number(result.changes) > 0;
    }
    if (info.status !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE nodes
           SET container_id = ?, internal_host = ?, status = ?
           WHERE id = ?`,
        )
        .run(info.containerId, info.internalHost, info.status, id);
      return Number(result.changes) > 0;
    }
    const result = this.db
      .prepare(
        `UPDATE nodes
         SET container_id = ?, internal_host = ?
         WHERE id = ?`,
      )
      .run(info.containerId, info.internalHost, id);
    return Number(result.changes) > 0;
  }

  /**
   * Lists all non-destroyed nodes (including `error` nodes so orphaned containers/volumes
   * can be reaped) whose `expires_at` timestamp is less than or equal to `nowIso`.
   */
  listExpired(nowIso: string = new Date().toISOString()): NodeRecord[] {
    const parsedNow = Date.parse(nowIso);
    if (Number.isNaN(parsedNow)) {
      throw new RangeError(`Invalid ISO-8601 timestamp for listExpired: "${nowIso}"`);
    }
    const rows = this.db
      .prepare(
        `SELECT id, container_id, volume_name, internal_host, rpc_port, token_hash, status, created_at, expires_at
         FROM nodes
         WHERE status != 'destroyed'
           AND julianday(expires_at) <= julianday(?)
         ORDER BY julianday(expires_at) ASC, id ASC`,
      )
      .all(nowIso) as unknown as NodeRow[];
    return rows.map(mapRowToNodeRecord);
  }

  markDestroyed(id: string): boolean {
    const result = this.db
      .prepare(`UPDATE nodes SET status = 'destroyed' WHERE id = ?`)
      .run(id);
    return Number(result.changes) > 0;
  }

  /**
   * Replaces the stored Bearer token hash for a non-destroyed node.
   * Returns `false` if the node does not exist or has already been destroyed.
   */
  updateTokenHash(id: string, tokenHash: string): boolean {
    const result = this.db
      .prepare(`UPDATE nodes SET token_hash = ? WHERE id = ? AND status != 'destroyed'`)
      .run(tokenHash, id);
    return Number(result.changes) > 0;
  }

  /**
   * Atomically increments per-node RPC request/error counters and updates `last_request_at`.
   */
  recordRpcMetric(
    nodeId: string,
    isError: boolean,
    timestampIso: string = new Date().toISOString(),
  ): void {
    const errorInc = isError ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO node_metrics (node_id, total_requests, error_count, last_request_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(node_id) DO UPDATE SET
           total_requests = total_requests + 1,
           error_count = error_count + excluded.error_count,
           last_request_at = excluded.last_request_at`,
      )
      .run(nodeId, errorInc, timestampIso);
  }

  /**
   * Returns aggregated RPC metrics for a node, defaulting to zeroes when no row exists.
   */
  getRpcMetrics(nodeId: string): NodeMetrics {
    const row = this.db
      .prepare(
        `SELECT total_requests, error_count, last_request_at
         FROM node_metrics
         WHERE node_id = ?`,
      )
      .get(nodeId) as
      | { total_requests: number; error_count: number; last_request_at: string | null }
      | undefined;
    if (!row) {
      return { totalRequests: 0, errorCount: 0, lastRequestAt: null };
    }
    return {
      totalRequests: Number(row.total_requests),
      errorCount: Number(row.error_count),
      lastRequestAt: row.last_request_at,
    };
  }

  ping(): boolean {
    if (this.closed) {
      return false;
    }
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
      return row?.ok === 1;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}

export function createNodesRepository(databasePath: string): NodesRepository {
  return new NodesRepository(openDatabase(databasePath));
}
