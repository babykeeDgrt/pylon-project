import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Cipher } from '../security/crypto.js';
import { isUuid } from '../security/ids.js';

export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'dead';

export interface WebhookSubscriptionSummary {
  id: string;
  ownerId: string;
  url: string;
  eventTypes: string[];
  active: boolean;
  consecutiveFailures: number;
  pausedReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookSubscriptionRecord extends WebhookSubscriptionSummary {
  secretEnc: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  subscriptionId: string;
  eventSeq: number;
  eventId: string;
  eventType: string;
  payloadJson: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  nextRetryAt: string;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWebhookSubscriptionInput {
  id?: string;
  ownerId: string;
  url: string;
  secretPlaintext: string;
  eventTypes: string[];
  active?: boolean;
  createdAt?: string;
}

export interface UpdateWebhookSubscriptionInput {
  url?: string;
  eventTypes?: string[];
  active?: boolean;
  consecutiveFailures?: number;
  pausedReason?: string | null;
  updatedAt?: string;
}

export interface EnqueueWebhookDeliveryInput {
  id?: string;
  subscriptionId: string;
  eventSeq: number;
  eventId: string;
  eventType: string;
  payloadJson: string;
  nextRetryAt?: string;
  createdAt?: string;
}

export interface MarkDeliveryFailedInput {
  attempts: number;
  status: 'pending' | 'dead';
  nextRetryAt: string;
  statusCode: number | null;
  error: string;
  updatedAt?: string;
}

export interface WebhookStore {
  createSubscription(input: CreateWebhookSubscriptionInput): Promise<WebhookSubscriptionSummary>;
  listSubscriptionsByOwner(ownerId: string): Promise<WebhookSubscriptionSummary[]>;
  findSubscriptionById(id: string): Promise<WebhookSubscriptionRecord | null>;
  findSubscriptionByIdForOwner(id: string, ownerId: string): Promise<WebhookSubscriptionSummary | null>;
  listActiveSubscriptions(): Promise<WebhookSubscriptionRecord[]>;
  updateSubscriptionForOwner(
    id: string,
    ownerId: string,
    patch: UpdateWebhookSubscriptionInput,
  ): Promise<WebhookSubscriptionSummary | null>;
  deleteSubscriptionForOwner(id: string, ownerId: string): Promise<boolean>;
  decryptSecret(record: Pick<WebhookSubscriptionRecord, 'secretEnc'>): string;
  getCursor(id?: string): Promise<number>;
  setCursor(lastSeq: number, id?: string, updatedAt?: string): Promise<void>;
  enqueueDelivery(input: EnqueueWebhookDeliveryInput): Promise<WebhookDeliveryRecord | null>;
  listDeliveriesBySubscriptionForOwner(
    subscriptionId: string,
    ownerId: string,
    limit?: number,
  ): Promise<WebhookDeliveryRecord[] | null>;
  listDueDeliveries(nowIso: string, limit?: number): Promise<WebhookDeliveryRecord[]>;
  markDeliveryDelivered(id: string, statusCode: number, updatedAt?: string): Promise<void>;
  markDeliveryFailed(id: string, input: MarkDeliveryFailedInput): Promise<void>;
  recordSubscriptionFailure(
    id: string,
    input: {
      consecutiveFailures: number;
      active: boolean;
      pausedReason: string | null;
      updatedAt?: string;
    },
  ): Promise<void>;
  resetSubscriptionFailures(id: string, updatedAt?: string): Promise<void>;
  close(): void;
}

const DEFAULT_CURSOR_ID = 'default';
const SUB_SUMMARY_COLUMNS =
  'id, owner_id, url, event_types, active, consecutive_failures, paused_reason, created_at, updated_at';
const SUB_RECORD_COLUMNS =
  'id, owner_id, url, secret_enc, event_types, active, consecutive_failures, paused_reason, created_at, updated_at';
const DELIVERY_COLUMNS =
  'id, subscription_id, event_seq, event_id, event_type, payload_json, status, attempts, next_retry_at, last_status_code, last_error, created_at, updated_at';

interface SubSummaryRow {
  id: string;
  owner_id: string;
  url: string;
  event_types: string | string[] | null;
  active: number | boolean;
  consecutive_failures: number | string;
  paused_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface SubRecordRow extends SubSummaryRow {
  secret_enc: string;
}

interface DeliveryRow {
  id: string;
  subscription_id: string;
  event_seq: number | string;
  event_id: string;
  event_type: string;
  payload_json: string;
  status: WebhookDeliveryStatus;
  attempts: number | string;
  next_retry_at: string;
  last_status_code: number | string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function parseEventTypes(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string');
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === 'string');
      }
    } catch {
      return [];
    }
  }
  return [];
}

function mapSubSummary(row: SubSummaryRow): WebhookSubscriptionSummary {
  return {
    id: row.id,
    ownerId: row.owner_id,
    url: row.url,
    eventTypes: parseEventTypes(row.event_types),
    active: row.active === true || row.active === 1,
    consecutiveFailures: Number(row.consecutive_failures),
    pausedReason: row.paused_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSubRecord(row: SubRecordRow): WebhookSubscriptionRecord {
  return {
    ...mapSubSummary(row),
    secretEnc: row.secret_enc,
  };
}

function mapDelivery(row: DeliveryRow): WebhookDeliveryRecord {
  return {
    id: row.id,
    subscriptionId: row.subscription_id,
    eventSeq: Number(row.event_seq),
    eventId: row.event_id,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    status: row.status,
    attempts: Number(row.attempts),
    nextRetryAt: row.next_retry_at,
    lastStatusCode: row.last_status_code === null ? null : Number(row.last_status_code),
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * SQLite-backed `WebhookStore` for `AUTH_MODE=local-test` and unit tests.
 * Borrows an already-open `DatabaseSync` handle; callers remain responsible for closing it.
 */
export class SqliteWebhookStore implements WebhookStore {
  private readonly db: DatabaseSync;
  private readonly cipher: Cipher;

  constructor(db: DatabaseSync, cipher: Cipher) {
    this.db = db;
    this.cipher = cipher;
  }

  async createSubscription(
    input: CreateWebhookSubscriptionInput,
  ): Promise<WebhookSubscriptionSummary> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const active = input.active !== false;
    const secretEnc = this.cipher.encryptString(input.secretPlaintext);
    const eventTypes = [...input.eventTypes];

    this.db
      .prepare(
        `INSERT INTO webhook_subscriptions (
          id, owner_id, url, secret_enc, event_types, active,
          consecutive_failures, paused_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
      )
      .run(
        id,
        input.ownerId,
        input.url,
        secretEnc,
        JSON.stringify(eventTypes),
        active ? 1 : 0,
        createdAt,
        createdAt,
      );

    return {
      id,
      ownerId: input.ownerId,
      url: input.url,
      eventTypes,
      active,
      consecutiveFailures: 0,
      pausedReason: null,
      createdAt,
      updatedAt: createdAt,
    };
  }

  async listSubscriptionsByOwner(ownerId: string): Promise<WebhookSubscriptionSummary[]> {
    const rows = this.db
      .prepare(
        `SELECT ${SUB_SUMMARY_COLUMNS}
         FROM webhook_subscriptions
         WHERE owner_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all(ownerId) as unknown as SubSummaryRow[];
    return rows.map(mapSubSummary);
  }

  async findSubscriptionById(id: string): Promise<WebhookSubscriptionRecord | null> {
    const row = this.db
      .prepare(
        `SELECT ${SUB_RECORD_COLUMNS}
         FROM webhook_subscriptions
         WHERE id = ?
         LIMIT 1`,
      )
      .get(id) as SubRecordRow | undefined;
    return row ? mapSubRecord(row) : null;
  }

  async findSubscriptionByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<WebhookSubscriptionSummary | null> {
    const row = this.db
      .prepare(
        `SELECT ${SUB_SUMMARY_COLUMNS}
         FROM webhook_subscriptions
         WHERE id = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(id, ownerId) as SubSummaryRow | undefined;
    return row ? mapSubSummary(row) : null;
  }

  async listActiveSubscriptions(): Promise<WebhookSubscriptionRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT ${SUB_RECORD_COLUMNS}
         FROM webhook_subscriptions
         WHERE active = 1
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as SubRecordRow[];
    return rows.map(mapSubRecord);
  }

  async updateSubscriptionForOwner(
    id: string,
    ownerId: string,
    patch: UpdateWebhookSubscriptionInput,
  ): Promise<WebhookSubscriptionSummary | null> {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];

    if (patch.url !== undefined) {
      sets.push('url = ?');
      values.push(patch.url);
    }
    if (patch.eventTypes !== undefined) {
      sets.push('event_types = ?');
      values.push(JSON.stringify([...patch.eventTypes]));
    }
    if (patch.active !== undefined) {
      sets.push('active = ?');
      values.push(patch.active ? 1 : 0);
    }
    if (patch.consecutiveFailures !== undefined) {
      sets.push('consecutive_failures = ?');
      values.push(patch.consecutiveFailures);
    }
    if (patch.pausedReason !== undefined) {
      sets.push('paused_reason = ?');
      values.push(patch.pausedReason);
    }

    const updatedAt = patch.updatedAt ?? new Date().toISOString();
    sets.push('updated_at = ?');
    values.push(updatedAt);
    values.push(id, ownerId);

    const result = this.db
      .prepare(
        `UPDATE webhook_subscriptions
         SET ${sets.join(', ')}
         WHERE id = ? AND owner_id = ?`,
      )
      .run(...values);

    if (Number(result.changes) === 0) {
      return null;
    }

    return this.findSubscriptionByIdForOwner(id, ownerId);
  }

  async deleteSubscriptionForOwner(id: string, ownerId: string): Promise<boolean> {
    const result = this.db
      .prepare(`DELETE FROM webhook_subscriptions WHERE id = ? AND owner_id = ?`)
      .run(id, ownerId);
    return Number(result.changes) > 0;
  }

  decryptSecret(record: Pick<WebhookSubscriptionRecord, 'secretEnc'>): string {
    return this.cipher.decryptString(record.secretEnc);
  }

  async getCursor(id: string = DEFAULT_CURSOR_ID): Promise<number> {
    const row = this.db
      .prepare(`SELECT last_seq FROM webhook_cursor WHERE id = ? LIMIT 1`)
      .get(id) as { last_seq: number | string } | undefined;
    return row ? Number(row.last_seq) : 0;
  }

  async setCursor(
    lastSeq: number,
    id: string = DEFAULT_CURSOR_ID,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO webhook_cursor (id, last_seq, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_seq = MAX(webhook_cursor.last_seq, excluded.last_seq),
           updated_at = CASE
             WHEN excluded.last_seq >= webhook_cursor.last_seq THEN excluded.updated_at
             ELSE webhook_cursor.updated_at
           END`,
      )
      .run(id, lastSeq, updatedAt);
  }

  async enqueueDelivery(
    input: EnqueueWebhookDeliveryInput,
  ): Promise<WebhookDeliveryRecord | null> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const nextRetryAt = input.nextRetryAt ?? createdAt;

    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_deliveries (
          id, subscription_id, event_seq, event_id, event_type,
          payload_json, status, attempts, next_retry_at,
          last_status_code, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        input.subscriptionId,
        input.eventSeq,
        input.eventId,
        input.eventType,
        input.payloadJson,
        nextRetryAt,
        createdAt,
        createdAt,
      );

    if (Number(result.changes) === 0) {
      return null;
    }

    return {
      id,
      subscriptionId: input.subscriptionId,
      eventSeq: input.eventSeq,
      eventId: input.eventId,
      eventType: input.eventType,
      payloadJson: input.payloadJson,
      status: 'pending',
      attempts: 0,
      nextRetryAt,
      lastStatusCode: null,
      lastError: null,
      createdAt,
      updatedAt: createdAt,
    };
  }

  async listDeliveriesBySubscriptionForOwner(
    subscriptionId: string,
    ownerId: string,
    limit = 50,
  ): Promise<WebhookDeliveryRecord[] | null> {
    const owned = await this.findSubscriptionByIdForOwner(subscriptionId, ownerId);
    if (!owned) {
      return null;
    }
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM webhook_deliveries
         WHERE subscription_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(subscriptionId, boundedLimit) as unknown as DeliveryRow[];
    return rows.map(mapDelivery);
  }

  async listDueDeliveries(nowIso: string, limit = 50): Promise<WebhookDeliveryRecord[]> {
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM webhook_deliveries
         WHERE status = 'pending' AND next_retry_at <= ?
         ORDER BY next_retry_at ASC, created_at ASC
         LIMIT ?`,
      )
      .all(nowIso, boundedLimit) as unknown as DeliveryRow[];
    return rows.map(mapDelivery);
  }

  async markDeliveryDelivered(
    id: string,
    statusCode: number,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE webhook_deliveries
         SET status = 'delivered',
             attempts = attempts + 1,
             last_status_code = ?,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(statusCode, updatedAt, id);
  }

  async markDeliveryFailed(id: string, input: MarkDeliveryFailedInput): Promise<void> {
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE webhook_deliveries
         SET status = ?,
             attempts = ?,
             next_retry_at = ?,
             last_status_code = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.status,
        input.attempts,
        input.nextRetryAt,
        input.statusCode,
        input.error.slice(0, 500),
        updatedAt,
        id,
      );
  }

  async recordSubscriptionFailure(
    id: string,
    input: {
      consecutiveFailures: number;
      active: boolean;
      pausedReason: string | null;
      updatedAt?: string;
    },
  ): Promise<void> {
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE webhook_subscriptions
         SET consecutive_failures = ?,
             active = ?,
             paused_reason = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        input.consecutiveFailures,
        input.active ? 1 : 0,
        input.pausedReason,
        updatedAt,
        id,
      );
  }

  async resetSubscriptionFailures(
    id: string,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE webhook_subscriptions
         SET consecutive_failures = 0,
             paused_reason = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(updatedAt, id);
  }

  close(): void {
    // Borrowed DatabaseSync handle is owned by the caller.
  }
}

export interface SupabaseWebhookStoreOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
  cipher: Cipher;
}

/**
 * Supabase Postgres-backed `WebhookStore` using the backend `service_role` key.
 */
export class SupabaseWebhookStore implements WebhookStore {
  private readonly client: SupabaseClient;
  private readonly cipher: Cipher;

  constructor(client: SupabaseClient, cipher: Cipher) {
    this.client = client;
    this.cipher = cipher;
  }

  async createSubscription(
    input: CreateWebhookSubscriptionInput,
  ): Promise<WebhookSubscriptionSummary> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const active = input.active !== false;
    const secretEnc = this.cipher.encryptString(input.secretPlaintext);

    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .insert({
        id,
        owner_id: input.ownerId,
        url: input.url,
        secret_enc: secretEnc,
        event_types: [...input.eventTypes],
        active,
        consecutive_failures: 0,
        paused_reason: null,
        created_at: createdAt,
        updated_at: createdAt,
      })
      .select(SUB_SUMMARY_COLUMNS)
      .single();

    if (error) {
      throw new Error(`Failed to create webhook subscription: ${error.message}`);
    }
    return mapSubSummary(data as SubSummaryRow);
  }

  async listSubscriptionsByOwner(ownerId: string): Promise<WebhookSubscriptionSummary[]> {
    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .select(SUB_SUMMARY_COLUMNS)
      .eq('owner_id', ownerId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false });

    if (error) {
      throw new Error(`Failed to list webhook subscriptions: ${error.message}`);
    }
    return ((data ?? []) as SubSummaryRow[]).map(mapSubSummary);
  }

  async findSubscriptionById(id: string): Promise<WebhookSubscriptionRecord | null> {
    if (!isUuid(id)) {
      return null;
    }
    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .select(SUB_RECORD_COLUMNS)
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up webhook subscription ${id}: ${error.message}`);
    }
    return data ? mapSubRecord(data as SubRecordRow) : null;
  }

  async findSubscriptionByIdForOwner(
    id: string,
    ownerId: string,
  ): Promise<WebhookSubscriptionSummary | null> {
    if (!isUuid(id)) {
      return null;
    }
    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .select(SUB_SUMMARY_COLUMNS)
      .eq('id', id)
      .eq('owner_id', ownerId)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up webhook subscription ${id}: ${error.message}`);
    }
    return data ? mapSubSummary(data as SubSummaryRow) : null;
  }

  async listActiveSubscriptions(): Promise<WebhookSubscriptionRecord[]> {
    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .select(SUB_RECORD_COLUMNS)
      .eq('active', true)
      .order('created_at', { ascending: true });

    if (error) {
      throw new Error(`Failed to list active webhook subscriptions: ${error.message}`);
    }
    return ((data ?? []) as SubRecordRow[]).map(mapSubRecord);
  }

  async updateSubscriptionForOwner(
    id: string,
    ownerId: string,
    patch: UpdateWebhookSubscriptionInput,
  ): Promise<WebhookSubscriptionSummary | null> {
    if (!isUuid(id)) {
      return null;
    }
    const update: Record<string, unknown> = {
      updated_at: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.url !== undefined) update.url = patch.url;
    if (patch.eventTypes !== undefined) update.event_types = [...patch.eventTypes];
    if (patch.active !== undefined) update.active = patch.active;
    if (patch.consecutiveFailures !== undefined) {
      update.consecutive_failures = patch.consecutiveFailures;
    }
    if (patch.pausedReason !== undefined) update.paused_reason = patch.pausedReason;

    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .update(update)
      .eq('id', id)
      .eq('owner_id', ownerId)
      .select(SUB_SUMMARY_COLUMNS)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to update webhook subscription ${id}: ${error.message}`);
    }
    return data ? mapSubSummary(data as SubSummaryRow) : null;
  }

  async deleteSubscriptionForOwner(id: string, ownerId: string): Promise<boolean> {
    if (!isUuid(id)) {
      return false;
    }
    const { data, error } = await this.client
      .from('webhook_subscriptions')
      .delete()
      .eq('id', id)
      .eq('owner_id', ownerId)
      .select('id');

    if (error) {
      throw new Error(`Failed to delete webhook subscription ${id}: ${error.message}`);
    }
    return Array.isArray(data) && data.length > 0;
  }

  decryptSecret(record: Pick<WebhookSubscriptionRecord, 'secretEnc'>): string {
    return this.cipher.decryptString(record.secretEnc);
  }

  async getCursor(id: string = DEFAULT_CURSOR_ID): Promise<number> {
    const { data, error } = await this.client
      .from('webhook_cursor')
      .select('last_seq')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to read webhook cursor: ${error.message}`);
    }
    return data ? Number((data as { last_seq: number | string }).last_seq) : 0;
  }

  async setCursor(
    lastSeq: number,
    id: string = DEFAULT_CURSOR_ID,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    const { error } = await this.client.from('webhook_cursor').upsert(
      {
        id,
        last_seq: lastSeq,
        updated_at: updatedAt,
      },
      { onConflict: 'id' },
    );

    if (error) {
      throw new Error(`Failed to update webhook cursor: ${error.message}`);
    }
  }

  async enqueueDelivery(
    input: EnqueueWebhookDeliveryInput,
  ): Promise<WebhookDeliveryRecord | null> {
    const id = input.id ?? randomUUID();
    const createdAt = input.createdAt ?? new Date().toISOString();
    const nextRetryAt = input.nextRetryAt ?? createdAt;

    const { data, error } = await this.client
      .from('webhook_deliveries')
      .upsert(
        {
          id,
          subscription_id: input.subscriptionId,
          event_seq: input.eventSeq,
          event_id: input.eventId,
          event_type: input.eventType,
          payload_json: input.payloadJson,
          status: 'pending',
          attempts: 0,
          next_retry_at: nextRetryAt,
          last_status_code: null,
          last_error: null,
          created_at: createdAt,
          updated_at: createdAt,
        },
        { onConflict: 'subscription_id,event_id', ignoreDuplicates: true },
      )
      .select(DELIVERY_COLUMNS)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to enqueue webhook delivery: ${error.message}`);
    }
    return data ? mapDelivery(data as DeliveryRow) : null;
  }

  async listDeliveriesBySubscriptionForOwner(
    subscriptionId: string,
    ownerId: string,
    limit = 50,
  ): Promise<WebhookDeliveryRecord[] | null> {
    const owned = await this.findSubscriptionByIdForOwner(subscriptionId, ownerId);
    if (!owned) {
      return null;
    }
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const { data, error } = await this.client
      .from('webhook_deliveries')
      .select(DELIVERY_COLUMNS)
      .eq('subscription_id', subscriptionId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(boundedLimit);

    if (error) {
      throw new Error(`Failed to list webhook deliveries: ${error.message}`);
    }
    return ((data ?? []) as DeliveryRow[]).map(mapDelivery);
  }

  async listDueDeliveries(nowIso: string, limit = 50): Promise<WebhookDeliveryRecord[]> {
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const { data, error } = await this.client
      .from('webhook_deliveries')
      .select(DELIVERY_COLUMNS)
      .eq('status', 'pending')
      .lte('next_retry_at', nowIso)
      .order('next_retry_at', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(boundedLimit);

    if (error) {
      throw new Error(`Failed to list due webhook deliveries: ${error.message}`);
    }
    return ((data ?? []) as DeliveryRow[]).map(mapDelivery);
  }

  async markDeliveryDelivered(
    id: string,
    statusCode: number,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    const { data: existing, error: fetchError } = await this.client
      .from('webhook_deliveries')
      .select('attempts')
      .eq('id', id)
      .maybeSingle();

    if (fetchError) {
      throw new Error(`Failed to read delivery ${id}: ${fetchError.message}`);
    }
    const attempts = (existing ? Number((existing as { attempts: number }).attempts) : 0) + 1;

    const { error } = await this.client
      .from('webhook_deliveries')
      .update({
        status: 'delivered',
        attempts,
        last_status_code: statusCode,
        last_error: null,
        updated_at: updatedAt,
      })
      .eq('id', id);

    if (error) {
      throw new Error(`Failed to mark delivery ${id} delivered: ${error.message}`);
    }
  }

  async markDeliveryFailed(id: string, input: MarkDeliveryFailedInput): Promise<void> {
    const { error } = await this.client
      .from('webhook_deliveries')
      .update({
        status: input.status,
        attempts: input.attempts,
        next_retry_at: input.nextRetryAt,
        last_status_code: input.statusCode,
        last_error: input.error.slice(0, 500),
        updated_at: input.updatedAt ?? new Date().toISOString(),
      })
      .eq('id', id);

    if (error) {
      throw new Error(`Failed to mark delivery ${id} failed: ${error.message}`);
    }
  }

  async recordSubscriptionFailure(
    id: string,
    input: {
      consecutiveFailures: number;
      active: boolean;
      pausedReason: string | null;
      updatedAt?: string;
    },
  ): Promise<void> {
    const { error } = await this.client
      .from('webhook_subscriptions')
      .update({
        consecutive_failures: input.consecutiveFailures,
        active: input.active,
        paused_reason: input.pausedReason,
        updated_at: input.updatedAt ?? new Date().toISOString(),
      })
      .eq('id', id);

    if (error) {
      throw new Error(`Failed to update failure count for subscription ${id}: ${error.message}`);
    }
  }

  async resetSubscriptionFailures(
    id: string,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    const { error } = await this.client
      .from('webhook_subscriptions')
      .update({
        consecutive_failures: 0,
        paused_reason: null,
        updated_at: updatedAt,
      })
      .eq('id', id);

    if (error) {
      throw new Error(`Failed to reset failures for subscription ${id}: ${error.message}`);
    }
  }

  close(): void {
    // Supabase client holds no persistent socket.
  }
}

export function createSqliteWebhookStore(db: DatabaseSync, cipher: Cipher): SqliteWebhookStore {
  return new SqliteWebhookStore(db, cipher);
}

export function createSupabaseWebhookStore(
  opts: SupabaseWebhookStoreOptions,
): SupabaseWebhookStore {
  const client = createClient(opts.supabaseUrl, opts.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return new SupabaseWebhookStore(client, opts.cipher);
}
