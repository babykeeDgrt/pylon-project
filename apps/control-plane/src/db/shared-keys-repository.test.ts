import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import {
  SqliteSharedApiKeysRepository,
  SupabaseSharedApiKeysRepository,
  createSqliteSharedApiKeysRepository,
  migrateSchema,
  openDatabase,
} from './index.js';

describe('SqliteSharedApiKeysRepository', () => {
  function setup() {
    const db = openDatabase(':memory:');
    migrateSchema(db); // Verify idempotency.
    const repo = createSqliteSharedApiKeysRepository(db);
    return { db, repo };
  }

  it('creates keys with defaults, omits keyHash from summaries, and enforces unique key_hash', async () => {
    const { db, repo } = setup();
    try {
      const summary = await repo.create({
        userId: 'user-1',
        label: 'Primary app',
        keyPrefix: 'pyl_sk_abc123',
        keyHash: 'h'.repeat(64),
        createdAt: '2026-12-26T10:00:00.000Z',
      });

      expect(summary.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(summary).toMatchObject({
        label: 'Primary app',
        keyPrefix: 'pyl_sk_abc123',
        rateLimitRpm: 120,
        allowedOrigins: [],
        lastUsedAt: null,
        revokedAt: null,
        createdAt: '2026-12-26T10:00:00.000Z',
      });
      expect('keyHash' in summary).toBe(false);
      expect('key_hash' in summary).toBe(false);
      expect('userId' in summary).toBe(false);

      await expect(
        repo.create({
          userId: 'user-2',
          label: 'Duplicate hash',
          keyPrefix: 'pyl_sk_dup123',
          keyHash: 'h'.repeat(64),
        }),
      ).rejects.toThrow(/UNIQUE constraint failed/i);
    } finally {
      repo.close();
      db.close();
    }
  });

  it('enforces label and rate_limit_rpm CHECK constraints in SQLite', async () => {
    const { db, repo } = setup();
    try {
      await expect(
        repo.create({
          userId: 'user-1',
          label: '   ',
          keyPrefix: 'pyl_sk_bad001',
          keyHash: '1'.repeat(64),
        }),
      ).rejects.toThrow();

      await expect(
        repo.create({
          userId: 'user-1',
          label: 'x'.repeat(81),
          keyPrefix: 'pyl_sk_bad002',
          keyHash: '2'.repeat(64),
        }),
      ).rejects.toThrow();

      await expect(
        repo.create({
          userId: 'user-1',
          label: 'Zero rpm',
          keyPrefix: 'pyl_sk_bad003',
          keyHash: '3'.repeat(64),
          rateLimitRpm: 0,
        }),
      ).rejects.toThrow();
    } finally {
      db.close();
    }
  });

  it('lists keys per user ordered by created_at DESC, id DESC without keyHash', async () => {
    const { db, repo } = setup();
    try {
      await repo.create({
        id: 'k-1',
        userId: 'user-1',
        label: 'Oldest',
        keyPrefix: 'pyl_sk_000001',
        keyHash: 'a'.repeat(64),
        createdAt: '2026-12-26T08:00:00.000Z',
      });
      await repo.create({
        id: 'k-2',
        userId: 'user-1',
        label: 'Tie A',
        keyPrefix: 'pyl_sk_000002',
        keyHash: 'b'.repeat(64),
        createdAt: '2026-12-26T09:00:00.000Z',
      });
      await repo.create({
        id: 'k-3',
        userId: 'user-1',
        label: 'Tie B',
        keyPrefix: 'pyl_sk_000003',
        keyHash: 'c'.repeat(64),
        createdAt: '2026-12-26T09:00:00.000Z',
      });
      await repo.create({
        id: 'k-other',
        userId: 'user-2',
        label: 'Other tenant',
        keyPrefix: 'pyl_sk_000004',
        keyHash: 'd'.repeat(64),
        createdAt: '2026-12-26T10:00:00.000Z',
      });

      const user1Keys = await repo.listByUserId('user-1');
      expect(user1Keys.map((k) => k.id)).toEqual(['k-3', 'k-2', 'k-1']);
      for (const item of user1Keys) {
        expect('keyHash' in item).toBe(false);
        expect('key_hash' in item).toBe(false);
        expect('userId' in item).toBe(false);
      }

      const user2Keys = await repo.listByUserId('user-2');
      expect(user2Keys.map((k) => k.id)).toEqual(['k-other']);
    } finally {
      db.close();
    }
  });

  it('finds active key by hash, revokes tenant-scoped & idempotently, and touches last_used_at', async () => {
    const { db, repo } = setup();
    try {
      const hash = 'e'.repeat(64);
      await repo.create({
        id: 'k-live',
        userId: 'owner-1',
        label: 'Live key',
        keyPrefix: 'pyl_sk_live01',
        keyHash: hash,
        rateLimitRpm: 240,
        createdAt: '2026-12-26T08:00:00.000Z',
      });

      expect(await repo.findActiveByHash(hash)).toEqual({
        id: 'k-live',
        userId: 'owner-1',
        label: 'Live key',
        keyPrefix: 'pyl_sk_live01',
        keyHash: hash,
        rateLimitRpm: 240,
        allowedOrigins: [],
        lastUsedAt: null,
        revokedAt: null,
        createdAt: '2026-12-26T08:00:00.000Z',
      });

      // Update allowed origins for active owner key, ignore other tenants and missing keys.
      expect(
        await repo.updateAllowedOriginsByIdForUser('missing', 'owner-1', ['https://app.example']),
      ).toBeNull();
      expect(
        await repo.updateAllowedOriginsByIdForUser('k-live', 'attacker-2', ['https://app.example']),
      ).toBeNull();
      expect(
        await repo.updateAllowedOriginsByIdForUser('k-live', 'owner-1', ['https://app.example']),
      ).toMatchObject({
        id: 'k-live',
        allowedOrigins: ['https://app.example'],
      });
      expect((await repo.findActiveByHash(hash))?.allowedOrigins).toEqual(['https://app.example']);
      expect(
        await repo.updateAllowedOriginsByIdForUser('k-live', 'owner-1', []),
      ).toMatchObject({
        id: 'k-live',
        allowedOrigins: [],
      });

      await repo.touchLastUsed('k-live', '2026-12-26T08:30:00.000Z');
      expect((await repo.findActiveByHash(hash))?.lastUsedAt).toBe('2026-12-26T08:30:00.000Z');

      // Non-existent and cross-tenant revocations return null and leave key active.
      expect(await repo.revokeByIdForUser('missing', 'owner-1')).toBeNull();
      expect(await repo.revokeByIdForUser('k-live', 'attacker-2')).toBeNull();
      expect(await repo.findActiveByHash(hash)).not.toBeNull();

      // Owner revoke succeeds and makes findActiveByHash return null.
      expect(
        await repo.revokeByIdForUser('k-live', 'owner-1', '2026-12-26T09:00:00.000Z'),
      ).toEqual({
        id: 'k-live',
        revokedAt: '2026-12-26T09:00:00.000Z',
      });
      expect(await repo.findActiveByHash(hash)).toBeNull();

      // Double revoke is idempotent and preserves original timestamp.
      expect(
        await repo.revokeByIdForUser('k-live', 'owner-1', '2026-12-26T10:00:00.000Z'),
      ).toEqual({
        id: 'k-live',
        revokedAt: '2026-12-26T09:00:00.000Z',
      });

      // Revoked key cannot have allowed origins updated.
      expect(
        await repo.updateAllowedOriginsByIdForUser('k-live', 'owner-1', ['https://revoked.example']),
      ).toBeNull();
    } finally {
      db.close();
    }
  });

  it('persists allowedOrigins on create and handles legacy corrupted JSON safely', async () => {
    const { db, repo } = setup();
    try {
      const created = await repo.create({
        id: 'k-origins',
        userId: 'user-1',
        label: 'Origin key',
        keyPrefix: 'pyl_sk_orig01',
        keyHash: '9'.repeat(64),
        allowedOrigins: ['https://dapp.example'],
      });
      expect(created.allowedOrigins).toEqual(['https://dapp.example']);
      expect((await repo.findActiveByHash('9'.repeat(64)))?.allowedOrigins).toEqual([
        'https://dapp.example',
      ]);

      db.prepare(`UPDATE shared_api_keys SET allowed_origins = 'not-json' WHERE id = ?`).run(
        'k-origins',
      );
      expect((await repo.findActiveByHash('9'.repeat(64)))?.allowedOrigins).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps close() safe when borrowing a shared DatabaseSync handle', async () => {
    const { db, repo } = setup();
    try {
      const instance = new SqliteSharedApiKeysRepository(db);
      instance.close();
      repo.close();
      expect(await repo.listByUserId('user-1')).toEqual([]);
    } finally {
      db.close();
    }
  });
});

interface MockCall {
  table: string;
  op: 'insert' | 'select' | 'update';
  payload?: unknown;
  selectedColumns?: string;
  filters: Array<{ op: 'eq' | 'is'; col: string; val: unknown }>;
  orders: Array<{ col: string; ascending: boolean }>;
}

function createMockSupabaseClient(
  handler: (call: MockCall) => { data: unknown; error: { message: string } | null },
): { client: SupabaseClient; calls: MockCall[] } {
  const calls: MockCall[] = [];

  const client = {
    from(table: string) {
      const call: MockCall = {
        table,
        op: 'select',
        filters: [],
        orders: [],
      };
      calls.push(call);

      const builder = {
        insert(payload: unknown) {
          call.op = 'insert';
          call.payload = payload;
          return builder;
        },
        update(payload: unknown) {
          call.op = 'update';
          call.payload = payload;
          return builder;
        },
        select(columns: string) {
          call.selectedColumns = columns;
          return builder;
        },
        eq(col: string, val: unknown) {
          call.filters.push({ op: 'eq', col, val });
          return builder;
        },
        is(col: string, val: unknown) {
          call.filters.push({ op: 'is', col, val });
          return builder;
        },
        order(col: string, opts: { ascending: boolean }) {
          call.orders.push({ col, ascending: opts.ascending });
          return builder;
        },
        single() {
          return Promise.resolve(handler(call));
        },
        maybeSingle() {
          return Promise.resolve(handler(call));
        },
        then(
          onFulfilled?: ((value: unknown) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) {
          return Promise.resolve(handler(call)).then(onFulfilled, onRejected);
        },
      };

      return builder;
    },
  };

  return { client: client as unknown as SupabaseClient, calls };
}

describe('SupabaseSharedApiKeysRepository', () => {
  const SK_1 = '30000000-0000-4000-8000-000000000001';
  const SK_2 = '30000000-0000-4000-8000-000000000002';

  it('executes scoped PostgREST queries for create, findActiveByHash, listByUserId, revoke, and touchLastUsed', async () => {
    const queue: Array<{ data: unknown; error: { message: string } | null }> = [
      // create
      {
        data: {
          id: SK_1,
          label: 'Prod',
          key_prefix: 'pyl_sk_prod01',
          rate_limit_rpm: 120,
          allowed_origins: ['https://app.example'],
          last_used_at: null,
          revoked_at: null,
          created_at: '2026-12-26T12:00:00.000Z',
        },
        error: null,
      },
      // findActiveByHash
      {
        data: {
          id: SK_1,
          user_id: 'u-1',
          label: 'Prod',
          key_prefix: 'pyl_sk_prod01',
          key_hash: 'f'.repeat(64),
          rate_limit_rpm: 120,
          allowed_origins: ['https://app.example'],
          last_used_at: null,
          revoked_at: null,
          created_at: '2026-12-26T12:00:00.000Z',
        },
        error: null,
      },
      // listByUserId
      {
        data: [
          {
            id: SK_1,
            label: 'Prod',
            key_prefix: 'pyl_sk_prod01',
            rate_limit_rpm: 120,
            allowed_origins: ['https://app.example'],
            last_used_at: null,
            revoked_at: null,
            created_at: '2026-12-26T12:00:00.000Z',
          },
        ],
        error: null,
      },
      // updateAllowedOriginsByIdForUser
      {
        data: {
          id: SK_1,
          label: 'Prod',
          key_prefix: 'pyl_sk_prod01',
          rate_limit_rpm: 120,
          allowed_origins: ['https://new.example'],
          last_used_at: null,
          revoked_at: null,
          created_at: '2026-12-26T12:00:00.000Z',
        },
        error: null,
      },
      // revokeByIdForUser (other user -> null)
      { data: null, error: null },
      // revokeByIdForUser (already revoked -> idempotent)
      { data: { id: SK_1, revoked_at: '2026-12-26T12:10:00.000Z' }, error: null },
      // revokeByIdForUser (active -> update)
      { data: { id: SK_2, revoked_at: null }, error: null },
      { data: [{ id: SK_2, revoked_at: '2026-12-26T12:20:00.000Z' }], error: null },
      // touchLastUsed (error swallowed)
      { data: null, error: { message: 'transient outage' } },
    ];

    const { client, calls } = createMockSupabaseClient(() => queue.shift() ?? { data: null, error: null });
    const repo = new SupabaseSharedApiKeysRepository(client);

    const created = await repo.create({
      id: SK_1,
      userId: 'u-1',
      label: 'Prod',
      keyPrefix: 'pyl_sk_prod01',
      keyHash: 'f'.repeat(64),
      allowedOrigins: ['https://app.example'],
      createdAt: '2026-12-26T12:00:00.000Z',
    });
    expect(created.id).toBe(SK_1);
    expect(created.allowedOrigins).toEqual(['https://app.example']);
    expect('keyHash' in created).toBe(false);
    expect(calls[0]!.selectedColumns).not.toContain('key_hash');

    const active = await repo.findActiveByHash('f'.repeat(64));
    expect(active?.userId).toBe('u-1');
    expect(active?.allowedOrigins).toEqual(['https://app.example']);
    expect(calls[1]!.filters).toEqual([
      { op: 'eq', col: 'key_hash', val: 'f'.repeat(64) },
      { op: 'is', col: 'revoked_at', val: null },
    ]);

    const listed = await repo.listByUserId('u-1');
    expect(listed).toHaveLength(1);
    expect(calls[2]!.selectedColumns).not.toContain('key_hash');
    expect(calls[2]!.orders).toEqual([
      { col: 'created_at', ascending: false },
      { col: 'id', ascending: false },
    ]);

    const originsUpdated = await repo.updateAllowedOriginsByIdForUser(SK_1, 'u-1', [
      'https://new.example',
    ]);
    expect(originsUpdated?.allowedOrigins).toEqual(['https://new.example']);
    expect(calls[3]!.filters).toEqual([
      { op: 'eq', col: 'id', val: SK_1 },
      { op: 'eq', col: 'user_id', val: 'u-1' },
      { op: 'is', col: 'revoked_at', val: null },
    ]);

    expect(await repo.revokeByIdForUser(SK_1, 'u-other')).toBeNull();
    expect(
      await repo.revokeByIdForUser(SK_1, 'u-1', '2026-12-26T13:00:00.000Z'),
    ).toEqual({
      id: SK_1,
      revokedAt: '2026-12-26T12:10:00.000Z',
    });
    expect(
      await repo.revokeByIdForUser(SK_2, 'u-1', '2026-12-26T12:20:00.000Z'),
    ).toEqual({
      id: SK_2,
      revokedAt: '2026-12-26T12:20:00.000Z',
    });
    expect(calls[7]!.filters).toEqual([
      { op: 'eq', col: 'id', val: SK_2 },
      { op: 'eq', col: 'user_id', val: 'u-1' },
      { op: 'is', col: 'revoked_at', val: null },
    ]);

    // touchLastUsed never throws on Supabase errors.
    await expect(
      repo.touchLastUsed(SK_1, '2026-12-26T12:30:00.000Z'),
    ).resolves.toBeUndefined();

    // Non-UUID IDs short-circuit without calling PostgREST.
    const callsBeforeInvalid = calls.length;
    expect(await repo.updateAllowedOriginsByIdForUser('../account', 'u-1', [])).toBeNull();
    expect(await repo.revokeByIdForUser('../account', 'u-1')).toBeNull();
    await repo.touchLastUsed('../account');
    expect(calls.length).toBe(callsBeforeInvalid);

    // Rejected promise is also swallowed.
    const rejectingClient = {
      from: () => ({
        update: () => ({
          eq: vi.fn().mockRejectedValue(new Error('network down')),
        }),
      }),
    } as unknown as SupabaseClient;
    const failingRepo = new SupabaseSharedApiKeysRepository(rejectingClient);
    await expect(failingRepo.touchLastUsed(SK_1)).resolves.toBeUndefined();
    failingRepo.close();
  });
});
