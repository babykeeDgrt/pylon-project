import { describe, expect, it, vi } from 'vitest';
import {
  SHARED_API_KEY_PREFIX,
  SHARED_API_KEY_PREFIX_VISIBLE_LEN,
  type SharedApiKeyRecord,
} from '@noid-cloud/shared';
import type { SharedApiKeysStore } from '../db/types.js';
import { hashToken } from '../security/tokens.js';
import { createStreamRoute } from './stream.js';

const INDEXER_URL = 'http://indexer.internal:8090';
const ALLOWED_ORIGIN = 'https://console.example.com';

function makeKey(overrides: Partial<SharedApiKeyRecord> & { secret?: string } = {}) {
  const secret = overrides.secret ?? `${SHARED_API_KEY_PREFIX}streamtestsecret123456`;
  const { secret: _ignored, ...rest } = overrides;
  const record: SharedApiKeyRecord = {
    id: 'key-1',
    userId: 'user-1',
    label: 'Stream Key',
    keyPrefix: secret.slice(0, SHARED_API_KEY_PREFIX_VISIBLE_LEN),
    keyHash: hashToken(secret),
    rateLimitRpm: 60,
    allowedOrigins: [],
    lastUsedAt: null,
    revokedAt: null,
    createdAt: '2027-01-01T00:00:00.000Z',
    ...rest,
  };
  return { record, secret };
}

function makeKeysRepo(records: SharedApiKeyRecord[]): Pick<SharedApiKeysStore, 'findActiveByHash' | 'touchLastUsed'> {
  const byHash = new Map(records.map((r) => [r.keyHash, r]));
  return {
    async findActiveByHash(keyHash) {
      const found = byHash.get(keyHash);
      if (!found || found.revokedAt !== null) return null;
      return { ...found };
    },
    async touchLastUsed() {},
  };
}

describe('GET /v1/stream SSE proxy', () => {
  it('handles OPTIONS preflight with Last-Event-ID allowed', async () => {
    const app = createStreamRoute({ indexerUrl: INDEXER_URL });
    const res = await app.request('/v1/stream', { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toContain('Last-Event-ID');
  });

  it('rejects missing, invalid, and revoked keys with 401', async () => {
    const { record: revoked, secret: revokedSecret } = makeKey({
      id: 'revoked',
      revokedAt: '2027-01-01T01:00:00.000Z',
    });
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createStreamRoute({
      indexerUrl: INDEXER_URL,
      sharedKeysRepo: makeKeysRepo([revoked]),
      fetchImpl,
    });

    expect((await app.request('/v1/stream')).status).toBe(401);
    expect(
      (await app.request('/v1/stream', { headers: { Authorization: 'Bearer bad' } })).status,
    ).toBe(401);
    expect(
      (
        await app.request('/v1/stream', {
          headers: { Authorization: `Bearer ${revokedSecret}` },
        })
      ).status,
    ).toBe(401);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('enforces per-key allowedOrigins and rejects bad since_seq', async () => {
    const { record, secret } = makeKey({ allowedOrigins: [ALLOWED_ORIGIN] });
    const fetchImpl = vi.fn<typeof fetch>();
    const app = createStreamRoute({
      indexerUrl: INDEXER_URL,
      sharedKeysRepo: makeKeysRepo([record]),
      fetchImpl,
    });

    const forbidden = await app.request('/v1/stream', {
      headers: {
        Authorization: `Bearer ${secret}`,
        Origin: 'https://evil.example.com',
      },
    });
    expect(forbidden.status).toBe(403);

    const badSeq = await app.request('/v1/stream?since_seq=abc', {
      headers: {
        Authorization: `Bearer ${secret}`,
        Origin: ALLOWED_ORIGIN,
      },
    });
    expect(badSeq.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('streams SSE chunks unbuffered and forwards Last-Event-ID, query params, and lossless header', async () => {
    const { record, secret } = makeKey();
    const encoder = new TextEncoder();
    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(': keepalive\n\n'));
        controller.enqueue(encoder.encode('id: 5\nevent: block.mined\ndata: {"seq":5}\n\n'));
        controller.close();
      },
    });

    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toBe(
        `${INDEXER_URL}/stream?since_seq=4&types=block.mined&raw_ints=1`,
      );
      const h = new Headers(init?.headers);
      expect(h.get('last-event-id')).toBe('4');
      expect(h.get('authorization')).toBeNull();
      return new Response(upstreamStream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'X-Indexer-Lossless-Ints': 'raw',
        },
      });
    });

    const app = createStreamRoute({
      indexerUrl: INDEXER_URL,
      sharedKeysRepo: makeKeysRepo([record]),
      fetchImpl,
    });

    const res = await app.request('/v1/stream?since_seq=4&types=block.mined&raw_ints=1&ignored=x', {
      headers: {
        Authorization: `Bearer ${secret}`,
        'Last-Event-ID': '4',
      },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.headers.get('x-indexer-lossless-ints')).toBe('raw');
    const body = await res.text();
    expect(body).toContain(': keepalive\n\n');
    expect(body).toContain('id: 5\nevent: block.mined\ndata: {"seq":5}\n\n');
  });

  it('aborts upstream fetch when client cancels the response stream', async () => {
    const { record, secret } = makeKey();
    let aborted = false;
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      const endless = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
        },
      });
      return new Response(endless, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    });

    const app = createStreamRoute({
      indexerUrl: INDEXER_URL,
      sharedKeysRepo: makeKeysRepo([record]),
      fetchImpl,
    });

    const res = await app.request('/v1/stream', {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(aborted).toBe(true);
  });

  it('rejects upstream redirects with 503', async () => {
    const { record, secret } = makeKey();
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 302, headers: { Location: 'https://other.invalid' } }),
    );
    const app = createStreamRoute({
      indexerUrl: INDEXER_URL,
      sharedKeysRepo: makeKeysRepo([record]),
      fetchImpl,
    });
    const res = await app.request('/v1/stream', {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ reason: 'redirect_rejected' });
  });
});
