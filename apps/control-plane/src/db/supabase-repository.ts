import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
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
import { isUuid, type Cipher } from '../security/index.js';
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
  allowed_origins: string[] | null;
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

interface MetricRow {
  total_requests: number | string;
  error_count: number | string;
  last_request_at: string | null;
}

const NODE_COLUMNS =
  'id, user_id, container_id, volume_name, internal_host, rpc_port, token_hash, status, plan, allowed_origins, paid_until, suspended_at, encrypted_meta, created_at, updated_at';
const BILLING_COLUMNS = 'id, user_id, event_type, amount_display, status, created_at';
const DEFAULT_BILLING_EVENTS_LIMIT = 50;
const MAX_BILLING_EVENTS_LIMIT = 200;
const METRIC_UPSERT_MAX_ATTEMPTS = 3;

function parseAllowedOriginsArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((entry): entry is string => typeof entry === 'string');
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
    allowedOrigins: parseAllowedOriginsArray(row.allowed_origins),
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

function isDuplicateUserNodeError(error: { code?: string; message?: string; details?: string | null }): boolean {
  if (error.code !== '23505') {
    return false;
  }
  const combined = `${error.message ?? ''} ${error.details ?? ''}`;
  return (
    combined.includes('nodes_one_live_per_user_idx') ||
    combined.includes('(user_id)=')
  );
}

export interface SupabaseNodesRepositoryOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
  cipher: Cipher;
}

/**
 * Supabase Postgres-backed `NodesStore` using the backend `service_role` key.
 * Encrypts metadata JSON with AES-256-GCM before writing `encrypted_meta`.
 */
export class SupabaseNodesRepository implements NodesStore {
  private readonly client: SupabaseClient;
  private readonly cipher: Cipher;

  constructor(client: SupabaseClient, cipher: Cipher) {
    this.client = client;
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
    const encryptedMeta =
      input.meta !== undefined && input.meta !== null ? this.cipher.encryptJson(input.meta) : null;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const updatedAt = input.updatedAt ?? createdAt;

    const { data, error } = await this.client
      .from('nodes')
      .insert({
        id: input.id,
        user_id: input.userId,
        container_id: input.containerId ?? null,
        volume_name: input.volumeName,
        internal_host: input.internalHost ?? null,
        rpc_port: input.rpcPort ?? RPC_GATEWAY_PORT,
        token_hash: input.tokenHash,
        status,
        plan,
        allowed_origins: input.allowedOrigins ? [...input.allowedOrigins] : [],
        paid_until: input.paidUntil,
        suspended_at: input.suspendedAt ?? null,
        encrypted_meta: encryptedMeta,
        created_at: createdAt,
        updated_at: updatedAt,
      })
      .select(NODE_COLUMNS)
      .single();

    if (error) {
      if (isDuplicateUserNodeError(error)) {
        throw new DuplicateUserNodeError(input.userId);
      }
      throw new Error(`Failed to create node record: ${error.message}`);
    }

    return mapRowToNodeRecord(data as NodeRow);
  }

  async findById(id: string): Promise<NodeRecord | null> {
    if (!isUuid(id)) {
      return null;
    }
    const { data, error } = await this.client
      .from('nodes')
      .select(NODE_COLUMNS)
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to find node ${id}: ${error.message}`);
    }
    return data ? mapRowToNodeRecord(data as NodeRow) : null;
  }

  async findLiveByUserId(userId: string): Promise<NodeRecord | null> {
    const { data, error } = await this.client
      .from('nodes')
      .select(NODE_COLUMNS)
      .eq('user_id', userId)
      .neq('status', 'deleted')
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to find live node for user ${userId}: ${error.message}`);
    }
    return data ? mapRowToNodeRecord(data as NodeRow) : null;
  }

  async listActive(): Promise<NodeRecord[]> {
    const { data, error } = await this.client
      .from('nodes')
      .select(NODE_COLUMNS)
      .in('status', ['provisioning', 'active'])
      .order('created_at', { ascending: true })
      .order('id', { ascending: true });

    if (error) {
      throw new Error(`Failed to list active nodes: ${error.message}`);
    }
    return ((data ?? []) as NodeRow[]).map(mapRowToNodeRecord);
  }

  async countActive(): Promise<number> {
    const { count, error } = await this.client
      .from('nodes')
      .select('id', { count: 'exact', head: true })
      .in('status', ['provisioning', 'active']);

    if (error) {
      throw new Error(`Failed to count active nodes: ${error.message}`);
    }
    return count ?? 0;
  }

  async countLive(): Promise<number> {
    const { count, error } = await this.client
      .from('nodes')
      .select('id', { count: 'exact', head: true })
      .neq('status', 'deleted');

    if (error) {
      throw new Error(`Failed to count live nodes: ${error.message}`);
    }
    return count ?? 0;
  }

  async updateStatus(
    id: string,
    status: NodeStatus,
    extra?: { suspendedAt?: string | null; paidUntil?: string },
  ): Promise<boolean> {
    if (!isUuid(id)) {
      return false;
    }
    if (!isNodeStatus(status)) {
      throw new Error(`Invalid node status: ${String(status)}`);
    }
    const patch: Record<string, string | number | null> = {
      status,
      updated_at: new Date().toISOString(),
    };
    if (extra?.suspendedAt !== undefined) {
      patch.suspended_at = extra.suspendedAt;
    }
    if (extra?.paidUntil !== undefined) {
      patch.paid_until = extra.paidUntil;
    }

    const { data, error } = await this.client
      .from('nodes')
      .update(patch)
      .eq('id', id)
      .select('id');

    if (error) {
      throw new Error(`Failed to update status for node ${id}: ${error.message}`);
    }
    return (data?.length ?? 0) > 0;
  }

  async updateContainerInfo(id: string, info: UpdateContainerInfoInput): Promise<boolean> {
    if (!isUuid(id)) {
      return false;
    }
    if (info.status !== undefined && !isNodeStatus(info.status)) {
      throw new Error(`Invalid node status: ${String(info.status)}`);
    }
    const patch: Record<string, string | number | null> = {
      container_id: info.containerId,
      internal_host: info.internalHost,
      updated_at: new Date().toISOString(),
    };
    if (info.rpcPort !== undefined) {
      patch.rpc_port = info.rpcPort;
    }
    if (info.status !== undefined) {
      patch.status = info.status;
    }
    if (info.suspendedAt !== undefined) {
      patch.suspended_at = info.suspendedAt;
    }
    if (info.paidUntil !== undefined) {
      patch.paid_until = info.paidUntil;
    }
    if (info.meta !== undefined) {
      patch.encrypted_meta = info.meta === null ? null : this.cipher.encryptJson(info.meta);
    }

    const { data, error } = await this.client
      .from('nodes')
      .update(patch)
      .eq('id', id)
      .select('id');

    if (error) {
      throw new Error(`Failed to update container info for node ${id}: ${error.message}`);
    }
    return (data?.length ?? 0) > 0;
  }

  async listDueForSuspension(nowIso: string = new Date().toISOString()): Promise<NodeRecord[]> {
    assertValidIso(nowIso, 'listDueForSuspension');
    const { data, error } = await this.client
      .from('nodes')
      .select(NODE_COLUMNS)
      .eq('status', 'active')
      .lte('paid_until', nowIso)
      .order('paid_until', { ascending: true })
      .order('id', { ascending: true });

    if (error) {
      throw new Error(`Failed to list nodes due for suspension: ${error.message}`);
    }
    return ((data ?? []) as NodeRow[]).map(mapRowToNodeRecord);
  }

  async listDueForDeletion(graceCutoffIso: string): Promise<NodeRecord[]> {
    assertValidIso(graceCutoffIso, 'listDueForDeletion');
    const { data, error } = await this.client
      .from('nodes')
      .select(NODE_COLUMNS)
      .eq('status', 'suspended')
      .not('suspended_at', 'is', null)
      .lte('suspended_at', graceCutoffIso)
      .order('suspended_at', { ascending: true })
      .order('id', { ascending: true });

    if (error) {
      throw new Error(`Failed to list nodes due for deletion: ${error.message}`);
    }
    return ((data ?? []) as NodeRow[]).map(mapRowToNodeRecord);
  }

  async markDeleted(id: string): Promise<boolean> {
    if (!isUuid(id)) {
      return false;
    }
    const { data, error } = await this.client
      .from('nodes')
      .update({ status: 'deleted', updated_at: new Date().toISOString() })
      .eq('id', id)
      .select('id');

    if (error) {
      throw new Error(`Failed to mark node ${id} deleted: ${error.message}`);
    }
    return (data?.length ?? 0) > 0;
  }

  async updateTokenHash(id: string, tokenHash: string): Promise<boolean> {
    if (!isUuid(id)) {
      return false;
    }
    const { data, error } = await this.client
      .from('nodes')
      .update({ token_hash: tokenHash, updated_at: new Date().toISOString() })
      .eq('id', id)
      .neq('status', 'deleted')
      .select('id');

    if (error) {
      throw new Error(`Failed to update token hash for node ${id}: ${error.message}`);
    }
    return (data?.length ?? 0) > 0;
  }

  async updateAllowedOrigins(nodeId: string, allowedOrigins: string[]): Promise<NodeRecord | null> {
    if (!isUuid(nodeId)) {
      return null;
    }
    const { data, error } = await this.client
      .from('nodes')
      .update({
        allowed_origins: [...allowedOrigins],
        updated_at: new Date().toISOString(),
      })
      .eq('id', nodeId)
      .neq('status', 'deleted')
      .select(NODE_COLUMNS)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to update allowed origins for node ${nodeId}: ${error.message}`);
    }
    return data ? mapRowToNodeRecord(data as NodeRow) : null;
  }

  /**
   * Read-and-upsert metric update for PostgREST (which lacks atomic `col = col + 1` in plain upsert).
   * Retries on concurrent write contention and avoids throwing on best-effort metrics writes.
   */
  async recordRpcMetric(
    nodeId: string,
    isError: boolean,
    timestampIso: string = new Date().toISOString(),
  ): Promise<void> {
    if (!isUuid(nodeId)) {
      return;
    }
    const errorInc = isError ? 1 : 0;

    for (let attempt = 0; attempt < METRIC_UPSERT_MAX_ATTEMPTS; attempt += 1) {
      const { data: existing, error: readErr } = await this.client
        .from('node_metrics')
        .select('total_requests, error_count')
        .eq('node_id', nodeId)
        .maybeSingle();

      if (readErr) {
        return;
      }

      if (!existing) {
        const { error: insertErr } = await this.client.from('node_metrics').insert({
          node_id: nodeId,
          total_requests: 1,
          error_count: errorInc,
          last_request_at: timestampIso,
        });
        if (!insertErr) {
          return;
        }
        if (insertErr.code === '23505') {
          continue;
        }
        return;
      }

      const prevTotal = Number((existing as MetricRow).total_requests);
      const prevErrors = Number((existing as MetricRow).error_count);
      const { data: updated, error: updateErr } = await this.client
        .from('node_metrics')
        .update({
          total_requests: prevTotal + 1,
          error_count: prevErrors + errorInc,
          last_request_at: timestampIso,
        })
        .eq('node_id', nodeId)
        .eq('total_requests', prevTotal)
        .select('node_id');

      if (updateErr) {
        return;
      }
      if ((updated?.length ?? 0) > 0) {
        return;
      }
    }
  }

  async getRpcMetrics(nodeId: string): Promise<NodeMetrics> {
    if (!isUuid(nodeId)) {
      return { totalRequests: 0, errorCount: 0, lastRequestAt: null };
    }
    const { data, error } = await this.client
      .from('node_metrics')
      .select('total_requests, error_count, last_request_at')
      .eq('node_id', nodeId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to load RPC metrics for node ${nodeId}: ${error.message}`);
    }
    if (!data) {
      return { totalRequests: 0, errorCount: 0, lastRequestAt: null };
    }
    const row = data as MetricRow;
    return {
      totalRequests: Number(row.total_requests),
      errorCount: Number(row.error_count),
      lastRequestAt: row.last_request_at,
    };
  }

  async recordBillingEvent(input: CreateBillingEventInput): Promise<BillingEvent> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const { data, error } = await this.client
      .from('billing_events')
      .insert({
        id,
        user_id: input.userId,
        event_type: input.eventType,
        amount_display: input.amountDisplay,
        status: input.status,
        created_at: createdAt,
      })
      .select(BILLING_COLUMNS)
      .single();

    if (error) {
      throw new Error(`Failed to record billing event: ${error.message}`);
    }
    return mapRowToBillingEvent(data as BillingEventRow);
  }

  async listBillingEvents(
    userId: string,
    limit: number = DEFAULT_BILLING_EVENTS_LIMIT,
  ): Promise<BillingEvent[]> {
    const safeLimit = Math.max(
      1,
      Math.min(Math.trunc(limit) || DEFAULT_BILLING_EVENTS_LIMIT, MAX_BILLING_EVENTS_LIMIT),
    );
    const { data, error } = await this.client
      .from('billing_events')
      .select(BILLING_COLUMNS)
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(safeLimit);

    if (error) {
      throw new Error(`Failed to list billing events for user ${userId}: ${error.message}`);
    }
    return ((data ?? []) as BillingEventRow[]).map(mapRowToBillingEvent);
  }

  decryptMeta(record: NodeRecord): NodeEncryptedMeta | null {
    if (!record.encryptedMeta) {
      return null;
    }
    return this.cipher.decryptJson<NodeEncryptedMeta>(record.encryptedMeta);
  }

  async ping(): Promise<boolean> {
    try {
      const { error } = await this.client.from('nodes').select('id').limit(1);
      return !error;
    } catch {
      return false;
    }
  }

  close(): void {
    // Supabase JS client holds no persistent socket to close.
  }
}

export function createSupabaseNodesRepository(
  opts: SupabaseNodesRepositoryOptions,
): SupabaseNodesRepository {
  const client = createClient(opts.supabaseUrl, opts.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return new SupabaseNodesRepository(client, opts.cipher);
}
