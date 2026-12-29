import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  RPC_GATEWAY_PORT,
  isNodePlan,
  isNodeStatus,
  type BillingEvent,
  type NodeEncryptedMeta,
  type NodeMetrics,
  type NodePlan,
  type NodeRecord,
  type NodeStatus,
} from '@noid-cloud/shared';
import type { Cipher } from '../security/index.js';
import { openDatabase } from './database.js';
import {
  DuplicateUserNodeError,
  type CreateBillingEventInput,
  type CreateNodeRecordInput,
  type NodesStore,
  type UpdateContainerInfoInput,
} from './types.js';

interface NodeRow {
  id: string;
  user_id: string;
  container_id: string | null;
  volume_name: string;
  internal_host: string | null;
  rpc_port: number;
  token_hash: string;
  status: string;
  plan: string;
  allowed_origins: string | null;
  paid_until: string;
  suspended_at: string | null;
  encrypted_meta: string | null;
  created_at: string;
  updated_at: string;
}

interface BillingEventRow {
  id: string;
  user_id: string;
  event_type: string;
  amount_display: string;
  status: string;
  created_at: string;
}

const NODE_COLUMNS = `id, user_id, container_id, volume_name, internal_host, rpc_port, token_hash, status, plan, allowed_origins, paid_until, suspended_at, encrypted_meta, created_at, updated_at`;

const DEFAULT_BILLING_EVENTS_LIMIT = 50;
const MAX_BILLING_EVENTS_LIMIT = 200;

function parseAllowedOriginsJson(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((entry): entry is string => typeof entry === 'string');
    }
  } catch {
    return [];
  }
  return [];
}

function mapRowToNodeRecord(row: NodeRow): NodeRecord {
  if (!isNodeStatus(row.status)) {
    throw new Error(`Invalid node status stored in database for node ${row.id}: ${row.status}`);
  }
  if (!isNodePlan(row.plan)) {
    throw new Error(`Invalid node plan stored in database for node ${row.id}: ${row.plan}`);
  }
  return {
    id: row.id,
    userId: row.user_id,
    containerId: row.container_id,
    volumeName: row.volume_name,
    internalHost: row.internal_host,
    rpcPort: Number(row.rpc_port),
    tokenHash: row.token_hash,
    status: row.status,
    plan: row.plan,
    allowedOrigins: parseAllowedOriginsJson(row.allowed_origins),
    paidUntil: row.paid_until,
    suspendedAt: row.suspended_at,
    encryptedMeta: row.encrypted_meta,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRowToBillingEvent(row: BillingEventRow): BillingEvent {
  return {
    id: row.id,
    userId: row.user_id,
    eventType: row.event_type,
    amountDisplay: row.amount_display,
    status: row.status,
    createdAt: row.created_at,
  };
}

function assertValidIso(value: string, label: string): void {
  if (Number.isNaN(Date.parse(value))) {
    throw new RangeError(`Invalid ISO-8601 timestamp for ${label}: "${value}"`);
  }
}

function isDuplicateUserNodeConstraint(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return /UNIQUE constraint failed:\s*nodes\.user_id/i.test(err.message);
}

/**
 * SQLite-backed `NodesStore` for `AUTH_MODE=local-test` and unit tests.
 * Encrypts metadata JSON with AES-256-GCM before persisting to `encrypted_meta`.
 */
export class SqliteNodesRepository implements NodesStore {
  private readonly db: DatabaseSync;
  private readonly cipher: Cipher;
  private closed = false;

  constructor(db: DatabaseSync, cipher: Cipher) {
    this.db = db;
    this.cipher = cipher;
  }

  async create(input: CreateNodeRecordInput): Promise<NodeRecord> {
    const status: NodeStatus = input.status ?? 'provisioning';
    if (!isNodeStatus(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    const plan: NodePlan = input.plan ?? 'dedicated';
    if (!isNodePlan(plan)) {
      throw new Error(`Invalid node plan: ${String(plan)}`);
    }
    const containerId = input.containerId ?? null;
    const internalHost = input.internalHost ?? null;
    const rpcPort = input.rpcPort ?? RPC_GATEWAY_PORT;
    const allowedOrigins = input.allowedOrigins ? [...input.allowedOrigins] : [];
    const suspendedAt = input.suspendedAt ?? null;
    const encryptedMeta =
      input.meta !== undefined && input.meta !== null ? this.cipher.encryptJson(input.meta) : null;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const updatedAt = input.updatedAt ?? createdAt;

    try {
      this.db
        .prepare(
          `INSERT INTO nodes (
            id,
            user_id,
            container_id,
            volume_name,
            internal_host,
            rpc_port,
            token_hash,
            status,
            plan,
            allowed_origins,
            paid_until,
            suspended_at,
            encrypted_meta,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.userId,
          containerId,
          input.volumeName,
          internalHost,
          rpcPort,
          input.tokenHash,
          status,
          plan,
          JSON.stringify(allowedOrigins),
          input.paidUntil,
          suspendedAt,
          encryptedMeta,
          createdAt,
          updatedAt,
        );
    } catch (err) {
      if (isDuplicateUserNodeConstraint(err)) {
        throw new DuplicateUserNodeError(input.userId);
      }
      throw err;
    }

    return {
      id: input.id,
      userId: input.userId,
      containerId,
      volumeName: input.volumeName,
      internalHost,
      rpcPort,
      tokenHash: input.tokenHash,
      status,
      plan,
      allowedOrigins,
      paidUntil: input.paidUntil,
      suspendedAt,
      encryptedMeta,
      createdAt,
      updatedAt,
    };
  }

  async findById(id: string): Promise<NodeRecord | null> {
    const row = this.db
      .prepare(`SELECT ${NODE_COLUMNS} FROM nodes WHERE id = ?`)
      .get(id) as NodeRow | undefined;
    return row ? mapRowToNodeRecord(row) : null;
  }

  async findLiveByUserId(userId: string): Promise<NodeRecord | null> {
    const row = this.db
      .prepare(
        `SELECT ${NODE_COLUMNS}
         FROM nodes
         WHERE user_id = ? AND status <> 'deleted'
         LIMIT 1`,
      )
      .get(userId) as NodeRow | undefined;
    return row ? mapRowToNodeRecord(row) : null;
  }

  async listActive(): Promise<NodeRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT ${NODE_COLUMNS}
         FROM nodes
         WHERE status IN ('provisioning', 'active')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as NodeRow[];
    return rows.map(mapRowToNodeRecord);
  }

  async countActive(): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM nodes
         WHERE status IN ('provisioning', 'active')`,
      )
      .get() as { count: number } | undefined;
    return row ? Number(row.count) : 0;
  }

  async countLive(): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM nodes
         WHERE status <> 'deleted'`,
      )
      .get() as { count: number } | undefined;
    return row ? Number(row.count) : 0;
  }

  async updateStatus(
    id: string,
    status: NodeStatus,
    extra?: { suspendedAt?: string | null; paidUntil?: string },
  ): Promise<boolean> {
    if (!isNodeStatus(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    const sets: string[] = ['status = ?', 'updated_at = ?'];
    const params: Array<string | number | null> = [status, new Date().toISOString()];

    if (extra?.suspendedAt !== undefined) {
      sets.push('suspended_at = ?');
      params.push(extra.suspendedAt);
    }
    if (extra?.paidUntil !== undefined) {
      sets.push('paid_until = ?');
      params.push(extra.paidUntil);
    }
    params.push(id);

    const result = this.db
      .prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return Number(result.changes) > 0;
  }

  async updateContainerInfo(id: string, info: UpdateContainerInfoInput): Promise<boolean> {
    if (info.status !== undefined && !isNodeStatus(info.status)) {
      throw new Error(`Invalid node status: ${String(info.status)}`);
    }

    const sets: string[] = ['container_id = ?', 'internal_host = ?', 'updated_at = ?'];
    const params: Array<string | number | null> = [
      info.containerId,
      info.internalHost,
      new Date().toISOString(),
    ];

    if (info.rpcPort !== undefined) {
      sets.push('rpc_port = ?');
      params.push(info.rpcPort);
    }
    if (info.status !== undefined) {
      sets.push('status = ?');
      params.push(info.status);
    }
    if (info.suspendedAt !== undefined) {
      sets.push('suspended_at = ?');
      params.push(info.suspendedAt);
    }
    if (info.paidUntil !== undefined) {
      sets.push('paid_until = ?');
      params.push(info.paidUntil);
    }
    if (info.meta !== undefined) {
      sets.push('encrypted_meta = ?');
      params.push(info.meta === null ? null : this.cipher.encryptJson(info.meta));
    }
    params.push(id);

    const result = this.db
      .prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return Number(result.changes) > 0;
  }

  async listDueForSuspension(nowIso: string = new Date().toISOString()): Promise<NodeRecord[]> {
    assertValidIso(nowIso, 'listDueForSuspension');
    const rows = this.db
      .prepare(
        `SELECT ${NODE_COLUMNS}
         FROM nodes
         WHERE status = 'active'
           AND julianday(paid_until) <= julianday(?)
         ORDER BY julianday(paid_until) ASC, id ASC`,
      )
      .all(nowIso) as unknown as NodeRow[];
    return rows.map(mapRowToNodeRecord);
  }

  async listDueForDeletion(graceCutoffIso: string): Promise<NodeRecord[]> {
    assertValidIso(graceCutoffIso, 'listDueForDeletion');
    const rows = this.db
      .prepare(
        `SELECT ${NODE_COLUMNS}
         FROM nodes
         WHERE status = 'suspended'
           AND suspended_at IS NOT NULL
           AND julianday(suspended_at) <= julianday(?)
         ORDER BY julianday(suspended_at) ASC, id ASC`,
      )
      .all(graceCutoffIso) as unknown as NodeRow[];
    return rows.map(mapRowToNodeRecord);
  }

  async markDeleted(id: string): Promise<boolean> {
    const result = this.db
      .prepare(`UPDATE nodes SET status = 'deleted', updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
    return Number(result.changes) > 0;
  }

  async updateTokenHash(id: string, tokenHash: string): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE nodes SET token_hash = ?, updated_at = ? WHERE id = ? AND status <> 'deleted'`,
      )
      .run(tokenHash, new Date().toISOString(), id);
    return Number(result.changes) > 0;
  }

  async updateAllowedOrigins(nodeId: string, allowedOrigins: string[]): Promise<NodeRecord | null> {
    const nextOrigins = [...allowedOrigins];
    const result = this.db
      .prepare(
        `UPDATE nodes SET allowed_origins = ?, updated_at = ? WHERE id = ? AND status <> 'deleted'`,
      )
      .run(JSON.stringify(nextOrigins), new Date().toISOString(), nodeId);
    if (Number(result.changes) === 0) {
      return null;
    }
    const updated = await this.findById(nodeId);
    return updated && updated.status !== 'deleted' ? updated : null;
  }

  async recordRpcMetric(
    nodeId: string,
    isError: boolean,
    timestampIso: string = new Date().toISOString(),
  ): Promise<void> {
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

  async getRpcMetrics(nodeId: string): Promise<NodeMetrics> {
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

  async recordBillingEvent(input: CreateBillingEventInput): Promise<BillingEvent> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO billing_events (id, user_id, event_type, amount_display, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.userId, input.eventType, input.amountDisplay, input.status, createdAt);
    return {
      id,
      userId: input.userId,
      eventType: input.eventType,
      amountDisplay: input.amountDisplay,
      status: input.status,
      createdAt,
    };
  }

  async listBillingEvents(
    userId: string,
    limit: number = DEFAULT_BILLING_EVENTS_LIMIT,
  ): Promise<BillingEvent[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit) || DEFAULT_BILLING_EVENTS_LIMIT, MAX_BILLING_EVENTS_LIMIT));
    const rows = this.db
      .prepare(
        `SELECT id, user_id, event_type, amount_display, status, created_at
         FROM billing_events
         WHERE user_id = ?
         ORDER BY julianday(created_at) DESC, id DESC
         LIMIT ?`,
      )
      .all(userId, safeLimit) as unknown as BillingEventRow[];
    return rows.map(mapRowToBillingEvent);
  }

  decryptMeta(record: NodeRecord): NodeEncryptedMeta | null {
    if (!record.encryptedMeta) {
      return null;
    }
    return this.cipher.decryptJson<NodeEncryptedMeta>(record.encryptedMeta);
  }

  async ping(): Promise<boolean> {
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

export type NodesRepository = NodesStore;

export function createSqliteNodesRepository(
  databasePath: string,
  cipher: Cipher,
): { repo: SqliteNodesRepository; db: DatabaseSync } {
  const db = openDatabase(databasePath);
  const repo = new SqliteNodesRepository(db, cipher);
  return { repo, db };
}
