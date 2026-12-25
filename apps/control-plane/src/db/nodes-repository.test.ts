import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNodesRepository, migrateSchema, openDatabase, type NodesRepository } from './index.js';

describe('NodesRepository', () => {
  const repos: NodesRepository[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const repo of repos.splice(0)) {
      repo.close();
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRepo(path = ':memory:'): NodesRepository {
    const repo = createNodesRepository(path);
    repos.push(repo);
    return repo;
  }

  it('creates schema idempotently and supports file-backed WAL database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'noid-cloud-db-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nested', 'control-plane.db');

    const db = openDatabase(dbPath);
    migrateSchema(db);
    const journalRow = db.prepare('PRAGMA journal_mode;').get() as { journal_mode: string };
    expect(journalRow.journal_mode.toLowerCase()).toBe('wal');
    db.close();

    const reopened = makeRepo(dbPath);
    expect(reopened.ping()).toBe(true);
    expect(reopened.countActive()).toBe(0);
  });

  it('performs full CRUD and maps snake_case columns to camelCase NodeRecord', () => {
    const repo = makeRepo();

    const created = repo.create({
      id: 'node-1',
      volumeName: 'noid-node-node-1',
      tokenHash: 'a'.repeat(64),
      createdAt: '2026-12-25T08:00:00.000Z',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });

    expect(created).toEqual({
      id: 'node-1',
      containerId: null,
      volumeName: 'noid-node-node-1',
      internalHost: null,
      rpcPort: 9602,
      tokenHash: 'a'.repeat(64),
      status: 'provisioning',
      createdAt: '2026-12-25T08:00:00.000Z',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });

    expect(repo.findById('node-1')).toEqual(created);
    expect(repo.findById('missing')).toBeNull();

    expect(
      repo.updateContainerInfo('node-1', {
        containerId: 'ctr-123',
        internalHost: 'parano1d-node-1',
        rpcPort: 9602,
        status: 'running',
      }),
    ).toBe(true);

    expect(repo.findById('node-1')).toMatchObject({
      containerId: 'ctr-123',
      internalHost: 'parano1d-node-1',
      rpcPort: 9602,
      status: 'running',
    });

    expect(repo.updateStatus('node-1', 'error')).toBe(true);
    expect(repo.findById('node-1')?.status).toBe('error');

    expect(repo.markDestroyed('node-1')).toBe(true);
    expect(repo.findById('node-1')?.status).toBe('destroyed');
    expect(repo.markDestroyed('missing')).toBe(false);
    expect(repo.updateStatus('missing', 'running')).toBe(false);
    expect(
      repo.updateContainerInfo('missing', { containerId: null, internalHost: null }),
    ).toBe(false);
  });

  it('counts and lists only provisioning and running nodes as active', () => {
    const repo = makeRepo();

    repo.create({
      id: 'n-prov',
      volumeName: 'v-1',
      tokenHash: '1'.repeat(64),
      status: 'provisioning',
      createdAt: '2026-12-25T08:00:00.000Z',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });
    repo.create({
      id: 'n-run',
      volumeName: 'v-2',
      tokenHash: '2'.repeat(64),
      status: 'running',
      createdAt: '2026-12-25T08:01:00.000Z',
      expiresAt: '2026-12-26T08:01:00.000Z',
    });
    repo.create({
      id: 'n-err',
      volumeName: 'v-3',
      tokenHash: '3'.repeat(64),
      status: 'error',
      createdAt: '2026-12-25T08:02:00.000Z',
      expiresAt: '2026-12-26T08:02:00.000Z',
    });
    repo.create({
      id: 'n-dead',
      volumeName: 'v-4',
      tokenHash: '4'.repeat(64),
      status: 'destroyed',
      createdAt: '2026-12-25T08:03:00.000Z',
      expiresAt: '2026-12-26T08:03:00.000Z',
    });

    expect(repo.countActive()).toBe(2);
    expect(repo.listActive().map((n) => n.id)).toEqual(['n-prov', 'n-run']);
  });

  it('scans expired non-destroyed nodes accurately across ISO-8601 precision formats', () => {
    const repo = makeRepo();

    repo.create({
      id: 'expired-z',
      volumeName: 'v-1',
      tokenHash: '1'.repeat(64),
      status: 'running',
      createdAt: '2026-12-24T00:00:00Z',
      expiresAt: '2026-12-25T08:00:00Z',
    });
    repo.create({
      id: 'expired-err',
      volumeName: 'v-2',
      tokenHash: '2'.repeat(64),
      status: 'error',
      createdAt: '2026-12-24T00:00:00.000Z',
      expiresAt: '2026-12-25T07:59:59.500Z',
    });
    repo.create({
      id: 'expired-destroyed',
      volumeName: 'v-3',
      tokenHash: '3'.repeat(64),
      status: 'destroyed',
      createdAt: '2026-12-24T00:00:00.000Z',
      expiresAt: '2026-12-25T06:00:00.000Z',
    });
    repo.create({
      id: 'future',
      volumeName: 'v-4',
      tokenHash: '4'.repeat(64),
      status: 'running',
      createdAt: '2026-12-25T00:00:00.000Z',
      expiresAt: '2026-12-25T08:00:00.500Z',
    });

    const expired = repo.listExpired('2026-12-25T08:00:00.000Z');
    expect(expired.map((n) => n.id)).toEqual(['expired-err', 'expired-z']);

    expect(() => repo.listExpired('not-a-date')).toThrow(RangeError);
  });

  it('supports ping and idempotent close', () => {
    const repo = makeRepo();
    expect(repo.ping()).toBe(true);
    repo.close();
    expect(repo.ping()).toBe(false);
    expect(() => repo.close()).not.toThrow();
  });

  it('enforces database status CHECK constraint', () => {
    const db = openDatabase(':memory:');
    try {
      expect(() => {
        db.prepare(
          `INSERT INTO nodes (id, volume_name, token_hash, status, created_at, expires_at)
           VALUES ('bad', 'v', 'h', 'unknown', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')`,
        ).run();
      }).toThrow();
    } finally {
      db.close();
    }
  });

  it('updates token hash only for non-destroyed nodes', () => {
    const repo = makeRepo();
    const initialHash = 'a'.repeat(64);
    const rotatedHash = 'b'.repeat(64);
    const postDestroyHash = 'c'.repeat(64);

    repo.create({
      id: 'rot-1',
      volumeName: 'v-rot-1',
      tokenHash: initialHash,
      status: 'running',
      expiresAt: '2026-12-26T08:00:00.000Z',
    });

    expect(repo.updateTokenHash('rot-1', rotatedHash)).toBe(true);
    expect(repo.findById('rot-1')?.tokenHash).toBe(rotatedHash);

    expect(repo.updateTokenHash('missing', rotatedHash)).toBe(false);

    repo.markDestroyed('rot-1');
    expect(repo.updateTokenHash('rot-1', postDestroyHash)).toBe(false);
    expect(repo.findById('rot-1')?.tokenHash).toBe(rotatedHash);
  });

  it('records and retrieves per-node RPC metrics with idempotent upsert and zero defaults', () => {
    const repo = makeRepo();

    expect(repo.getRpcMetrics('no-such-node')).toEqual({
      totalRequests: 0,
      errorCount: 0,
      lastRequestAt: null,
    });

    repo.recordRpcMetric('node-m', false, '2026-12-25T10:00:00.000Z');
    expect(repo.getRpcMetrics('node-m')).toEqual({
      totalRequests: 1,
      errorCount: 0,
      lastRequestAt: '2026-12-25T10:00:00.000Z',
    });

    repo.recordRpcMetric('node-m', true, '2026-12-25T10:01:00.000Z');
    repo.recordRpcMetric('node-m', false, '2026-12-25T10:02:00.000Z');
    expect(repo.getRpcMetrics('node-m')).toEqual({
      totalRequests: 3,
      errorCount: 1,
      lastRequestAt: '2026-12-25T10:02:00.000Z',
    });

    // Separate node stays isolated.
    expect(repo.getRpcMetrics('node-other')).toEqual({
      totalRequests: 0,
      errorCount: 0,
      lastRequestAt: null,
    });
  });
});
