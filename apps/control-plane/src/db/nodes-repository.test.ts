import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createCipher } from '../security/index.js';
import {
  DuplicateUserNodeError,
  LocalAuthError,
  LocalAuthStore,
  createSqliteNodesRepository,
  migrateSchema,
  openDatabase,
  type SqliteNodesRepository,
} from './index.js';

const TEST_CIPHER = createCipher(Buffer.alloc(32, 0x42));

describe('SqliteNodesRepository', () => {
  const repos: SqliteNodesRepository[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      repo.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRepo(path = ':memory:'): { repo: SqliteNodesRepository; db: DatabaseSync } {
    const created = createSqliteNodesRepository(path, TEST_CIPHER);
    repos.push(created.repo);
    return created;
  }

  it('creates schema idempotently and supports file-backed WAL database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'noid-cloud-db-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nested', 'control-plane.db');

    const db = openDatabase(dbPath);
    migrateSchema(db);
    const journalRow = db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    expect(journalRow.journal_mode.toLowerCase()).toBe('wal');
    db.close();

    const { repo: reopened } = makeRepo(dbPath);
    expect(await reopened.ping()).toBe(true);
    expect(await reopened.countActive()).toBe(0);
    expect(await reopened.countLive()).toBe(0);
  });

  it('performs full CRUD, maps columns to camelCase NodeRecord, and encrypts metadata at rest', async () => {
    const { repo, db } = makeRepo();

    const created = await repo.create({
      id: 'node-1',
      userId: 'user-1',
      volumeName: 'noid-node-node-1',
      tokenHash: 'a'.repeat(64),
      paidUntil: '2027-01-25T08:00:00.000Z',
      createdAt: '2026-12-25T08:00:00.000Z',
      meta: {
        internalHost: 'parano1d-secret-host',
        ownerEmail: 'alice@example.com',
        label: 'Primary mainnet node',
      },
    });

    expect(created).toMatchObject({
      id: 'node-1',
      userId: 'user-1',
      containerId: null,
      volumeName: 'noid-node-node-1',
      internalHost: null,
      rpcPort: 9602,
      tokenHash: 'a'.repeat(64),
      status: 'provisioning',
      plan: 'dedicated',
      allowedOrigins: [],
      paidUntil: '2027-01-25T08:00:00.000Z',
      suspendedAt: null,
      createdAt: '2026-12-25T08:00:00.000Z',
      updatedAt: '2026-12-25T08:00:00.000Z',
    });
    expect(created.encryptedMeta).toMatch(/^v1:/);

    const rawRow = db.prepare(`SELECT encrypted_meta FROM nodes WHERE id = 'node-1'`).get() as {
      encrypted_meta: string;
    };
    expect(rawRow.encrypted_meta).toMatch(/^v1:/);
    expect(rawRow.encrypted_meta).not.toContain('alice@example.com');
    expect(rawRow.encrypted_meta).not.toContain('parano1d-secret-host');
    expect(rawRow.encrypted_meta).not.toContain('Primary mainnet node');

    expect(repo.decryptMeta(created)).toEqual({
      internalHost: 'parano1d-secret-host',
      ownerEmail: 'alice@example.com',
      label: 'Primary mainnet node',
    });

    expect(await repo.findById('node-1')).toEqual(created);
    expect(await repo.findById('missing')).toBeNull();
    expect(await repo.findLiveByUserId('user-1')).toEqual(created);

    expect(
      await repo.updateContainerInfo('node-1', {
        containerId: 'ctr-123',
        internalHost: 'parano1d-node-1',
        rpcPort: 9602,
        status: 'active',
        meta: {
          internalHost: 'parano1d-node-1',
          containerName: 'noid-node-1',
        },
      }),
    ).toBe(true);

    const updated = await repo.findById('node-1');
    expect(updated).toMatchObject({
      containerId: 'ctr-123',
      internalHost: 'parano1d-node-1',
      rpcPort: 9602,
      status: 'active',
    });
    expect(repo.decryptMeta(updated!)).toEqual({
      internalHost: 'parano1d-node-1',
      containerName: 'noid-node-1',
    });

    expect(
      await repo.updateStatus('node-1', 'suspended', {
        suspendedAt: '2027-01-26T08:00:00.000Z',
      }),
    ).toBe(true);
    expect(await repo.findById('node-1')).toMatchObject({
      status: 'suspended',
      suspendedAt: '2027-01-26T08:00:00.000Z',
    });

    expect(await repo.markDeleted('node-1')).toBe(true);
    expect((await repo.findById('node-1'))?.status).toBe('deleted');
    expect(await repo.findLiveByUserId('user-1')).toBeNull();
    expect(await repo.markDeleted('missing')).toBe(false);
    expect(await repo.updateStatus('missing', 'active')).toBe(false);
    expect(
      await repo.updateContainerInfo('missing', { containerId: null, internalHost: null }),
    ).toBe(false);
  });

  it('enforces one live node per user and allows re-deploying after deleted', async () => {
    const { repo } = makeRepo();

    await repo.create({
      id: 'u1-first',
      userId: 'user-1',
      volumeName: 'v-1',
      tokenHash: '1'.repeat(64),
      status: 'active',
      paidUntil: '2027-01-25T08:00:00.000Z',
    });

    await expect(
      repo.create({
        id: 'u1-second',
        userId: 'user-1',
        volumeName: 'v-2',
        tokenHash: '2'.repeat(64),
        status: 'provisioning',
        paidUntil: '2027-01-25T08:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(DuplicateUserNodeError);

    // Suspended still counts as live.
    await repo.updateStatus('u1-first', 'suspended', {
      suspendedAt: '2027-01-26T00:00:00.000Z',
    });
    await expect(
      repo.create({
        id: 'u1-third',
        userId: 'user-1',
        volumeName: 'v-3',
        tokenHash: '3'.repeat(64),
        status: 'active',
        paidUntil: '2027-01-25T08:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(DuplicateUserNodeError);

    // Another user is unaffected.
    await repo.create({
      id: 'u2-first',
      userId: 'user-2',
      volumeName: 'v-4',
      tokenHash: '4'.repeat(64),
      status: 'active',
      paidUntil: '2027-01-25T08:00:00.000Z',
    });

    // Once deleted, user-1 may deploy a new dedicated node.
    await repo.markDeleted('u1-first');
    const replacement = await repo.create({
      id: 'u1-replacement',
      userId: 'user-1',
      volumeName: 'v-5',
      tokenHash: '5'.repeat(64),
      status: 'provisioning',
      paidUntil: '2027-02-25T08:00:00.000Z',
    });
    expect(replacement.id).toBe('u1-replacement');
    expect((await repo.findLiveByUserId('user-1'))?.id).toBe('u1-replacement');
  });

  it('counts active and live nodes accurately', async () => {
    const { repo } = makeRepo();

    await repo.create({
      id: 'n-prov',
      userId: 'u-1',
      volumeName: 'v-1',
      tokenHash: '1'.repeat(64),
      status: 'provisioning',
      createdAt: '2026-12-25T08:00:00.000Z',
      paidUntil: '2027-01-25T08:00:00.000Z',
    });
    await repo.create({
      id: 'n-act',
      userId: 'u-2',
      volumeName: 'v-2',
      tokenHash: '2'.repeat(64),
      status: 'active',
      createdAt: '2026-12-25T08:01:00.000Z',
      paidUntil: '2027-01-25T08:01:00.000Z',
    });
    await repo.create({
      id: 'n-susp',
      userId: 'u-3',
      volumeName: 'v-3',
      tokenHash: '3'.repeat(64),
      status: 'suspended',
      createdAt: '2026-12-25T08:02:00.000Z',
      paidUntil: '2026-12-20T08:02:00.000Z',
      suspendedAt: '2026-12-21T08:02:00.000Z',
    });
    await repo.create({
      id: 'n-del',
      userId: 'u-4',
      volumeName: 'v-4',
      tokenHash: '4'.repeat(64),
      status: 'deleted',
      createdAt: '2026-12-25T08:03:00.000Z',
      paidUntil: '2026-12-10T08:03:00.000Z',
    });

    expect(await repo.countActive()).toBe(2);
    expect(await repo.countLive()).toBe(3);
    expect((await repo.listActive()).map((n) => n.id)).toEqual(['n-prov', 'n-act']);
  });

  it('lists nodes due for suspension and deletion across ISO-8601 precision formats', async () => {
    const { repo } = makeRepo();

    await repo.create({
      id: 'due-suspend-z',
      userId: 'u-1',
      volumeName: 'v-1',
      tokenHash: '1'.repeat(64),
      status: 'active',
      paidUntil: '2026-12-25T08:00:00Z',
    });
    await repo.create({
      id: 'due-suspend-earlier',
      userId: 'u-2',
      volumeName: 'v-2',
      tokenHash: '2'.repeat(64),
      status: 'active',
      paidUntil: '2026-12-25T07:59:59.500Z',
    });
    await repo.create({
      id: 'not-due-future',
      userId: 'u-3',
      volumeName: 'v-3',
      tokenHash: '3'.repeat(64),
      status: 'active',
      paidUntil: '2026-12-25T08:00:00.500Z',
    });
    await repo.create({
      id: 'already-suspended-due-delete',
      userId: 'u-4',
      volumeName: 'v-4',
      tokenHash: '4'.repeat(64),
      status: 'suspended',
      paidUntil: '2026-12-10T00:00:00Z',
      suspendedAt: '2026-12-18T07:59:59.500Z',
    });
    await repo.create({
      id: 'suspended-in-grace',
      userId: 'u-5',
      volumeName: 'v-5',
      tokenHash: '5'.repeat(64),
      status: 'suspended',
      paidUntil: '2026-12-15T00:00:00Z',
      suspendedAt: '2026-12-18T08:00:00.500Z',
    });
    await repo.create({
      id: 'deleted-ignored',
      userId: 'u-6',
      volumeName: 'v-6',
      tokenHash: '6'.repeat(64),
      status: 'deleted',
      paidUntil: '2026-12-01T00:00:00Z',
      suspendedAt: '2026-12-02T00:00:00Z',
    });

    const toSuspend = await repo.listDueForSuspension('2026-12-25T08:00:00.000Z');
    expect(toSuspend.map((n) => n.id)).toEqual(['due-suspend-earlier', 'due-suspend-z']);

    const toDelete = await repo.listDueForDeletion('2026-12-18T08:00:00.000Z');
    expect(toDelete.map((n) => n.id)).toEqual(['already-suspended-due-delete']);

    await expect(repo.listDueForSuspension('not-a-date')).rejects.toThrow(RangeError);
    await expect(repo.listDueForDeletion('not-a-date')).rejects.toThrow(RangeError);
  });

  it('supports ping and idempotent close', async () => {
    const { repo } = makeRepo();
    expect(await repo.ping()).toBe(true);
    repo.close();
    expect(await repo.ping()).toBe(false);
    expect(() => repo.close()).not.toThrow();
  });

  it('enforces database status and plan CHECK constraints', () => {
    const db = openDatabase(':memory:');
    try {
      expect(() => {
        db.prepare(
          `INSERT INTO nodes (id, user_id, volume_name, token_hash, status, plan, paid_until, created_at, updated_at)
           VALUES ('bad', 'u1', 'v', 'h', 'unknown', 'dedicated', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        ).run();
      }).toThrow();
      expect(() => {
        db.prepare(
          `INSERT INTO nodes (id, user_id, volume_name, token_hash, status, plan, paid_until, created_at, updated_at)
           VALUES ('bad2', 'u1', 'v', 'h', 'active', 'enterprise', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        ).run();
      }).toThrow();
    } finally {
      db.close();
    }
  });

  it('updates token hash only for non-deleted nodes', async () => {
    const { repo } = makeRepo();
    const initialHash = 'a'.repeat(64);
    const rotatedHash = 'b'.repeat(64);
    const postDeleteHash = 'c'.repeat(64);

    await repo.create({
      id: 'rot-1',
      userId: 'u-1',
      volumeName: 'v-rot-1',
      tokenHash: initialHash,
      status: 'active',
      paidUntil: '2027-01-26T08:00:00.000Z',
    });

    expect(await repo.updateTokenHash('rot-1', rotatedHash)).toBe(true);
    expect((await repo.findById('rot-1'))?.tokenHash).toBe(rotatedHash);

    expect(await repo.updateTokenHash('missing', rotatedHash)).toBe(false);

    await repo.markDeleted('rot-1');
    expect(await repo.updateTokenHash('rot-1', postDeleteHash)).toBe(false);
    expect((await repo.findById('rot-1'))?.tokenHash).toBe(rotatedHash);
  });

  it('updates allowedOrigins only for non-deleted nodes and migrates legacy tables safely', async () => {
    const { repo } = makeRepo();
    await repo.create({
      id: 'orig-1',
      userId: 'u-orig',
      volumeName: 'v-orig-1',
      tokenHash: 'd'.repeat(64),
      status: 'active',
      paidUntil: '2027-01-26T08:00:00.000Z',
    });

    expect((await repo.findById('orig-1'))?.allowedOrigins).toEqual([]);
    const updated = await repo.updateAllowedOrigins('orig-1', ['https://dapp.example']);
    expect(updated?.allowedOrigins).toEqual(['https://dapp.example']);
    expect((await repo.findById('orig-1'))?.allowedOrigins).toEqual(['https://dapp.example']);

    const cleared = await repo.updateAllowedOrigins('orig-1', []);
    expect(cleared?.allowedOrigins).toEqual([]);

    expect(await repo.updateAllowedOrigins('missing', ['https://dapp.example'])).toBeNull();
    await repo.markDeleted('orig-1');
    expect(await repo.updateAllowedOrigins('orig-1', ['https://dapp.example'])).toBeNull();

    // Verify idempotent ALTER TABLE migration on an older schema lacking allowed_origins.
    const { DatabaseSync } = await import('node:sqlite');
    const legacyDb = new DatabaseSync(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          container_id TEXT,
          volume_name TEXT NOT NULL,
          internal_host TEXT,
          rpc_port INTEGER NOT NULL DEFAULT 9602,
          token_hash TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'provisioning',
          plan TEXT NOT NULL DEFAULT 'dedicated',
          paid_until TEXT NOT NULL,
          suspended_at TEXT,
          encrypted_meta TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE shared_api_keys (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          label TEXT NOT NULL,
          key_prefix TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          rate_limit_rpm INTEGER NOT NULL DEFAULT 120,
          last_used_at TEXT,
          revoked_at TEXT,
          created_at TEXT NOT NULL
        );
      `);
      migrateSchema(legacyDb);
      migrateSchema(legacyDb);
      const nodeCols = legacyDb.prepare('PRAGMA table_info(nodes)').all() as Array<{ name: string }>;
      const keyCols = legacyDb.prepare('PRAGMA table_info(shared_api_keys)').all() as Array<{
        name: string;
      }>;
      expect(nodeCols.some((c) => c.name === 'allowed_origins')).toBe(true);
      expect(keyCols.some((c) => c.name === 'allowed_origins')).toBe(true);
    } finally {
      legacyDb.close();
    }
  });

  it('records and retrieves per-node RPC metrics with idempotent upsert and zero defaults', async () => {
    const { repo } = makeRepo();

    expect(await repo.getRpcMetrics('no-such-node')).toEqual({
      totalRequests: 0,
      errorCount: 0,
      lastRequestAt: null,
    });

    await repo.recordRpcMetric('node-m', false, '2026-12-25T10:00:00.000Z');
    expect(await repo.getRpcMetrics('node-m')).toEqual({
      totalRequests: 1,
      errorCount: 0,
      lastRequestAt: '2026-12-25T10:00:00.000Z',
    });

    await repo.recordRpcMetric('node-m', true, '2026-12-25T10:01:00.000Z');
    await repo.recordRpcMetric('node-m', false, '2026-12-25T10:02:00.000Z');
    expect(await repo.getRpcMetrics('node-m')).toEqual({
      totalRequests: 3,
      errorCount: 1,
      lastRequestAt: '2026-12-25T10:02:00.000Z',
    });

    expect(await repo.getRpcMetrics('node-other')).toEqual({
      totalRequests: 0,
      errorCount: 0,
      lastRequestAt: null,
    });
  });

  it('records and lists billing events scoped by user in descending chronological order', async () => {
    const { repo } = makeRepo();

    await repo.recordBillingEvent({
      id: 'evt-1',
      userId: 'u-1',
      eventType: 'node_provisioned',
      amountDisplay: '$0.00 (beta)',
      status: 'recorded',
      createdAt: '2026-12-25T08:00:00.000Z',
    });
    await repo.recordBillingEvent({
      id: 'evt-2',
      userId: 'u-1',
      eventType: 'period_extended',
      amountDisplay: '30d comp',
      status: 'recorded',
      createdAt: '2026-12-25T09:00:00.000Z',
    });
    await repo.recordBillingEvent({
      id: 'evt-3',
      userId: 'u-2',
      eventType: 'node_provisioned',
      amountDisplay: '$0.00 (beta)',
      status: 'recorded',
      createdAt: '2026-12-25T10:00:00.000Z',
    });

    const u1Events = await repo.listBillingEvents('u-1');
    expect(u1Events.map((e) => e.id)).toEqual(['evt-2', 'evt-1']);
    expect((await repo.listBillingEvents('u-1', 1)).map((e) => e.id)).toEqual(['evt-2']);
    expect((await repo.listBillingEvents('u-2')).map((e) => e.id)).toEqual(['evt-3']);
  });
});

describe('LocalAuthStore', () => {
  it('registers, hashes passwords/tokens, logs in, verifies expiration, and logs out', () => {
    let clockMs = Date.parse('2026-12-25T12:00:00.000Z');
    const db = openDatabase(':memory:');
    try {
      const auth = new LocalAuthStore(db, {
        now: () => clockMs,
        sessionTtlMs: 60_000,
      });

      const registered = auth.register('Alice@Example.com', 'Secret123!');
      expect(registered.user.email).toBe('alice@example.com');
      expect(registered.accessToken.length).toBeGreaterThan(20);

      // Raw DB rows must never store plaintext password or session token.
      const userRow = db
        .prepare(`SELECT password_hash FROM local_users WHERE id = ?`)
        .get(registered.user.id) as { password_hash: string };
      expect(userRow.password_hash).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
      expect(userRow.password_hash).not.toContain('Secret123!');

      const sessionRow = db
        .prepare(`SELECT token_hash FROM local_sessions WHERE user_id = ?`)
        .get(registered.user.id) as { token_hash: string };
      expect(sessionRow.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(sessionRow.token_hash).not.toBe(registered.accessToken);

      expect(auth.verifySession(registered.accessToken)).toEqual(registered.user);

      // Duplicate email rejected with 409.
      expect(() => auth.register('alice@example.com', 'Another123')).toThrowError(LocalAuthError);
      try {
        auth.register('alice@example.com', 'Another123');
      } catch (err) {
        expect((err as LocalAuthError).status).toBe(409);
      }

      // Weak passwords rejected with 400.
      expect(() => auth.register('bob@example.com', 'short1')).toThrowError(LocalAuthError);
      expect(() => auth.register('bob@example.com', 'allletters')).toThrowError(LocalAuthError);
      expect(() => auth.register('bob@example.com', '12345678')).toThrowError(LocalAuthError);
      expect(() => auth.register('not-an-email', 'Secret123')).toThrowError(LocalAuthError);

      // Login success and generic 401 failures.
      const loggedIn = auth.login('  ALICE@example.com ', 'Secret123!');
      expect(loggedIn.user).toEqual(registered.user);

      for (const [email, pass] of [
        ['alice@example.com', 'WrongPass1'],
        ['missing@example.com', 'WrongPass1'],
      ] as const) {
        try {
          auth.login(email, pass);
          expect.unreachable('Expected login failure');
        } catch (err) {
          expect(err).toBeInstanceOf(LocalAuthError);
          expect((err as LocalAuthError).status).toBe(401);
          expect((err as LocalAuthError).message).toBe('Invalid email or password');
        }
      }

      // Logout invalidates only that session.
      auth.logout(registered.accessToken);
      expect(auth.verifySession(registered.accessToken)).toBeNull();
      expect(auth.verifySession(loggedIn.accessToken)).toEqual(registered.user);

      // Expiration invalidates remaining session.
      clockMs += 60_000;
      expect(auth.verifySession(loggedIn.accessToken)).toBeNull();
    } finally {
      db.close();
    }
  });
});
