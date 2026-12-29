import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
  type RevokeSharedApiKeyResponse,
  type SharedApiKeyRecord,
  type SharedApiKeySummary,
} from '@noid-cloud/shared';
import { isUuid } from '../security/ids.js';
import type { CreateSharedApiKeyInput, SharedApiKeysStore } from './types.js';

interface SharedApiKeySummaryRow {
  id: string;
  label: string;
  key_prefix: string;
  rate_limit_rpm: number | string;
  allowed_origins: string | string[] | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface SharedApiKeyRecordRow extends SharedApiKeySummaryRow {
  user_id: string;
  key_hash: string;
}

interface RevokeLookupRow {
  id: string;
  revoked_at: string | null;
}

const SHARED_KEY_SUMMARY_COLUMNS =
  'id, label, key_prefix, rate_limit_rpm, allowed_origins, last_used_at, revoked_at, created_at';
const SHARED_KEY_RECORD_COLUMNS =
  'id, user_id, label, key_prefix, key_hash, rate_limit_rpm, allowed_origins, last_used_at, revoked_at, created_at';

function parseAllowedOrigins(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is string => typeof entry === 'string');
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((entry): entry is string => typeof entry === 'string');
      }
    } catch {
      return [];
    }
  }
  return [];
}

function mapRowToSummary(row: SharedApiKeySummaryRow): SharedApiKeySummary {
  return {
    id: row.id,
    label: row.label,
    keyPrefix: row.key_prefix,
    rateLimitRpm: Number(row.rate_limit_rpm),
    allowedOrigins: parseAllowedOrigins(row.allowed_origins),
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function mapRowToRecord(row: SharedApiKeyRecordRow): SharedApiKeyRecord {
  return {
    ...mapRowToSummary(row),
    userId: row.user_id,
    keyHash: row.key_hash,
  };
}

/**
 * SQLite-backed `SharedApiKeysStore` for `AUTH_MODE=local-test` and unit tests.
 * Borrows an already-open `DatabaseSync` handle; callers remain responsible for closing it.
 */
export class SqliteSharedApiKeysRepository implements SharedApiKeysStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  async create(input: CreateSharedApiKeyInput): Promise<SharedApiKeySummary> {
    const id = input.id ?? randomUUID();
    const rateLimitRpm = input.rateLimitRpm ?? DEFAULT_SHARED_KEY_RATE_LIMIT_RPM;
    const allowedOrigins = input.allowedOrigins ? [...input.allowedOrigins] : [];
    const createdAt = input.createdAt ?? new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO shared_api_keys (
          id,
          user_id,
          label,
          key_prefix,
          key_hash,
          rate_limit_rpm,
          allowed_origins,
          last_used_at,
          revoked_at,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(
        id,
        input.userId,
        input.label,
        input.keyPrefix,
        input.keyHash,
        rateLimitRpm,
        JSON.stringify(allowedOrigins),
        createdAt,
      );

    return {
      id,
      label: input.label,
      keyPrefix: input.keyPrefix,
      rateLimitRpm,
      allowedOrigins,
      lastUsedAt: null,
      revokedAt: null,
      createdAt,
    };
  }

  async findActiveByHash(keyHash: string): Promise<SharedApiKeyRecord | null> {
    const row = this.db
      .prepare(
        `SELECT ${SHARED_KEY_RECORD_COLUMNS}
         FROM shared_api_keys
         WHERE key_hash = ? AND revoked_at IS NULL
         LIMIT 1`,
      )
      .get(keyHash) as SharedApiKeyRecordRow | undefined;
    return row ? mapRowToRecord(row) : null;
  }

  async listByUserId(userId: string): Promise<SharedApiKeySummary[]> {
    const rows = this.db
      .prepare(
        `SELECT ${SHARED_KEY_SUMMARY_COLUMNS}
         FROM shared_api_keys
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .all(userId) as unknown as SharedApiKeySummaryRow[];
    return rows.map(mapRowToSummary);
  }

  async updateAllowedOriginsByIdForUser(
    id: string,
    userId: string,
    allowedOrigins: string[],
  ): Promise<SharedApiKeySummary | null> {
    const nextOrigins = [...allowedOrigins];
    const result = this.db
      .prepare(
        `UPDATE shared_api_keys
         SET allowed_origins = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(JSON.stringify(nextOrigins), id, userId);

    if (Number(result.changes) === 0) {
      return null;
    }

    const row = this.db
      .prepare(
        `SELECT ${SHARED_KEY_SUMMARY_COLUMNS}
         FROM shared_api_keys
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL
         LIMIT 1`,
      )
      .get(id, userId) as SharedApiKeySummaryRow | undefined;
    return row ? mapRowToSummary(row) : null;
  }

  async revokeByIdForUser(
    id: string,
    userId: string,
    revokedAtIso: string = new Date().toISOString(),
  ): Promise<RevokeSharedApiKeyResponse | null> {
    const existing = this.db
      .prepare(
        `SELECT id, revoked_at
         FROM shared_api_keys
         WHERE id = ? AND user_id = ?
         LIMIT 1`,
      )
      .get(id, userId) as RevokeLookupRow | undefined;

    if (!existing) {
      return null;
    }
    if (existing.revoked_at !== null) {
      return { id: existing.id, revokedAt: existing.revoked_at };
    }

    const result = this.db
      .prepare(
        `UPDATE shared_api_keys
         SET revoked_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(revokedAtIso, id, userId);

    if (Number(result.changes) > 0) {
      return { id, revokedAt: revokedAtIso };
    }

    const reread = this.db
      .prepare(
        `SELECT id, revoked_at
         FROM shared_api_keys
         WHERE id = ? AND user_id = ?
         LIMIT 1`,
      )
      .get(id, userId) as RevokeLookupRow | undefined;

    if (!reread || reread.revoked_at === null) {
      return null;
    }
    return { id: reread.id, revokedAt: reread.revoked_at };
  }

  async touchLastUsed(id: string, timestampIso: string = new Date().toISOString()): Promise<void> {
    try {
      this.db
        .prepare(`UPDATE shared_api_keys SET last_used_at = ? WHERE id = ?`)
        .run(timestampIso, id);
    } catch {
      // Best-effort telemetry update.
    }
  }

  close(): void {
    // Borrowed DatabaseSync lifecycle is owned by the caller / NodesRepository.
  }
}

export interface SupabaseSharedApiKeysRepositoryOptions {
  supabaseUrl: string;
  serviceRoleKey: string;
}

/**
 * Supabase Postgres-backed `SharedApiKeysStore` using the backend `service_role` key.
 */
export class SupabaseSharedApiKeysRepository implements SharedApiKeysStore {
  private readonly client: SupabaseClient;

  constructor(client: SupabaseClient) {
    this.client = client;
  }

  async create(input: CreateSharedApiKeyInput): Promise<SharedApiKeySummary> {
    const id = input.id ?? randomUUID();
    const rateLimitRpm = input.rateLimitRpm ?? DEFAULT_SHARED_KEY_RATE_LIMIT_RPM;
    const allowedOrigins = input.allowedOrigins ? [...input.allowedOrigins] : [];
    const createdAt = input.createdAt ?? new Date().toISOString();

    const { data, error } = await this.client
      .from('shared_api_keys')
      .insert({
        id,
        user_id: input.userId,
        label: input.label,
        key_prefix: input.keyPrefix,
        key_hash: input.keyHash,
        rate_limit_rpm: rateLimitRpm,
        allowed_origins: allowedOrigins,
        last_used_at: null,
        revoked_at: null,
        created_at: createdAt,
      })
      .select(SHARED_KEY_SUMMARY_COLUMNS)
      .single();

    if (error) {
      throw new Error(`Failed to create shared API key: ${error.message}`);
    }
    return mapRowToSummary(data as SharedApiKeySummaryRow);
  }

  async findActiveByHash(keyHash: string): Promise<SharedApiKeyRecord | null> {
    const { data, error } = await this.client
      .from('shared_api_keys')
      .select(SHARED_KEY_RECORD_COLUMNS)
      .eq('key_hash', keyHash)
      .is('revoked_at', null)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to look up shared API key: ${error.message}`);
    }
    return data ? mapRowToRecord(data as SharedApiKeyRecordRow) : null;
  }

  async listByUserId(userId: string): Promise<SharedApiKeySummary[]> {
    const { data, error } = await this.client
      .from('shared_api_keys')
      .select(SHARED_KEY_SUMMARY_COLUMNS)
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false });

    if (error) {
      throw new Error(`Failed to list shared API keys for user ${userId}: ${error.message}`);
    }
    return ((data ?? []) as SharedApiKeySummaryRow[]).map(mapRowToSummary);
  }

  async updateAllowedOriginsByIdForUser(
    id: string,
    userId: string,
    allowedOrigins: string[],
  ): Promise<SharedApiKeySummary | null> {
    if (!isUuid(id)) {
      return null;
    }
    const { data, error } = await this.client
      .from('shared_api_keys')
      .update({ allowed_origins: [...allowedOrigins] })
      .eq('id', id)
      .eq('user_id', userId)
      .is('revoked_at', null)
      .select(SHARED_KEY_SUMMARY_COLUMNS)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to update allowed origins for shared API key ${id}: ${error.message}`);
    }
    return data ? mapRowToSummary(data as SharedApiKeySummaryRow) : null;
  }

  async revokeByIdForUser(
    id: string,
    userId: string,
    revokedAtIso: string = new Date().toISOString(),
  ): Promise<RevokeSharedApiKeyResponse | null> {
    if (!isUuid(id)) {
      return null;
    }
    const { data: existing, error: lookupError } = await this.client
      .from('shared_api_keys')
      .select('id, revoked_at')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();

    if (lookupError) {
      throw new Error(`Failed to look up shared API key ${id}: ${lookupError.message}`);
    }
    if (!existing) {
      return null;
    }
    const existingRow = existing as RevokeLookupRow;
    if (existingRow.revoked_at !== null) {
      return { id: existingRow.id, revokedAt: existingRow.revoked_at };
    }

    const { data: updated, error: updateError } = await this.client
      .from('shared_api_keys')
      .update({ revoked_at: revokedAtIso })
      .eq('id', id)
      .eq('user_id', userId)
      .is('revoked_at', null)
      .select('id, revoked_at');

    if (updateError) {
      throw new Error(`Failed to revoke shared API key ${id}: ${updateError.message}`);
    }
    const updatedRow = (updated as RevokeLookupRow[] | null)?.[0];
    if (updatedRow && updatedRow.revoked_at !== null) {
      return { id: updatedRow.id, revokedAt: updatedRow.revoked_at };
    }

    const { data: reread, error: rereadError } = await this.client
      .from('shared_api_keys')
      .select('id, revoked_at')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();

    if (rereadError) {
      throw new Error(`Failed to verify revocation of shared API key ${id}: ${rereadError.message}`);
    }
    const rereadRow = reread as RevokeLookupRow | null;
    if (!rereadRow || rereadRow.revoked_at === null) {
      return null;
    }
    return { id: rereadRow.id, revokedAt: rereadRow.revoked_at };
  }

  async touchLastUsed(id: string, timestampIso: string = new Date().toISOString()): Promise<void> {
    if (!isUuid(id)) {
      return;
    }
    try {
      await this.client
        .from('shared_api_keys')
        .update({ last_used_at: timestampIso })
        .eq('id', id);
    } catch {
      // Best-effort telemetry update.
    }
  }

  close(): void {
    // Supabase JS client holds no persistent socket to close.
  }
}

export type SharedApiKeysRepository = SharedApiKeysStore;

export function createSqliteSharedApiKeysRepository(
  db: DatabaseSync,
): SqliteSharedApiKeysRepository {
  return new SqliteSharedApiKeysRepository(db);
}

export function createSupabaseSharedApiKeysRepository(
  opts: SupabaseSharedApiKeysRepositoryOptions,
): SupabaseSharedApiKeysRepository {
  const client = createClient(opts.supabaseUrl, opts.serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return new SupabaseSharedApiKeysRepository(client);
}
