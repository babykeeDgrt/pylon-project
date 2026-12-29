import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetUser = vi.fn();
const mockCreateClient = vi.fn(() => ({
  auth: {
    getUser: mockGetUser,
  },
}));

vi.mock('@supabase/supabase-js', () => ({
  createClient: mockCreateClient,
}));

const { LocalAuthStore, createSqliteNodesRepository, openDatabase } = await import('../db/index.js');
const { createCipher } = await import('../security/index.js');
const { createAccountRoute } = await import('../routes/account.js');
const { createAuthRoute } = await import('../routes/auth.js');
const { createConfigRoute } = await import('../routes/config.js');
const {
  AuthServiceUnavailableError,
  createAdminAuthMiddleware,
  createLocalTokenVerifier,
  createSupabaseTokenVerifier,
  createUserAuthMiddleware,
} = await import('./auth.js');

describe('auth middleware', () => {
  beforeEach(() => {
    mockGetUser.mockReset();
    mockCreateClient.mockClear();
  });

  it('authenticates valid Bearer tokens and rejects missing, malformed, or invalid tokens', async () => {
    const app = new Hono<{ Variables: { user: { id: string; email: string | null } } }>();
    const verifier = vi.fn(async (token: string) => {
      if (token === 'good-token') {
        return { id: 'user-123', email: 'alice@example.com' };
      }
      if (token === 'throw-token') {
        throw new Error('network boom');
      }
      if (token === 'unavailable-token') {
        throw new AuthServiceUnavailableError('auth service down');
      }
      return null;
    });
    app.use('/protected', createUserAuthMiddleware(verifier));
    app.get('/protected', (c) => c.json({ user: c.get('user') }));

    expect((await app.request('/protected')).status).toBe(401);
    expect(
      (await app.request('/protected', { headers: { Authorization: 'Basic abc' } })).status,
    ).toBe(401);
    expect(
      (await app.request('/protected', { headers: { Authorization: 'Bearer bad' } })).status,
    ).toBe(401);
    expect(
      (await app.request('/protected', { headers: { Authorization: 'Bearer throw-token' } })).status,
    ).toBe(401);
    expect(
      (await app.request('/protected', { headers: { Authorization: 'Bearer unavailable-token' } }))
        .status,
    ).toBe(503);

    const okRes = await app.request('/protected', {
      headers: { Authorization: 'Bearer good-token' },
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      user: { id: 'user-123', email: 'alice@example.com' },
    });
  });

  it('verifies Supabase JWTs via supabase.auth.getUser without reading user_metadata', async () => {
    mockGetUser.mockResolvedValueOnce({
      data: {
        user: {
          id: 'sb-user-1',
          email: 'sb@example.com',
          user_metadata: { role: 'admin' },
        },
      },
      error: null,
    });
    const verify = createSupabaseTokenVerifier({
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-key',
    });

    expect(mockCreateClient).toHaveBeenCalledWith('https://proj.supabase.co', 'anon-key', {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    expect(await verify('sb-jwt')).toEqual({ id: 'sb-user-1', email: 'sb@example.com' });
    expect(mockGetUser).toHaveBeenCalledWith('sb-jwt');

    mockGetUser.mockResolvedValueOnce({ data: { user: null }, error: { message: 'expired', status: 401 } });
    expect(await verify('expired-jwt')).toBeNull();

    // Transient errors must throw AuthServiceUnavailableError (mapped to 503, never 401).
    mockGetUser.mockResolvedValueOnce({
      data: { user: null },
      error: { name: 'AuthRetryableFetchError', message: 'gateway timeout', status: 504 },
    });
    await expect(verify('retryable-jwt')).rejects.toBeInstanceOf(AuthServiceUnavailableError);

    mockGetUser.mockResolvedValueOnce({
      data: { user: null },
      error: { message: 'rate limited', status: 429 },
    });
    await expect(verify('ratelimited-jwt')).rejects.toBeInstanceOf(AuthServiceUnavailableError);

    mockGetUser.mockRejectedValueOnce(new Error('timeout'));
    await expect(verify('boom-jwt')).rejects.toBeInstanceOf(AuthServiceUnavailableError);
  });

  it('caches positively verified Supabase tokens briefly and expires cleanly', async () => {
    let nowMs = 1_000_000;
    const expSec = Math.floor((nowMs + 10_000) / 1_000);
    const payload = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
    const token = `hdr.${payload}.sig`;

    mockGetUser.mockResolvedValue({
      data: { user: { id: 'sb-cached', email: 'cached@example.com' } },
      error: null,
    });

    const verify = createSupabaseTokenVerifier({
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-key',
      cacheTtlMs: 30_000,
      now: () => nowMs,
    });

    expect(await verify(token)).toEqual({ id: 'sb-cached', email: 'cached@example.com' });
    expect(mockGetUser).toHaveBeenCalledTimes(1);

    // Within exp (10s < 30s cacheTtlMs): served from cache.
    nowMs += 9_000;
    expect(await verify(token)).toEqual({ id: 'sb-cached', email: 'cached@example.com' });
    expect(mockGetUser).toHaveBeenCalledTimes(1);

    // Past exp (10s): re-verifies with Supabase.
    nowMs += 1_000;
    expect(await verify(token)).toEqual({ id: 'sb-cached', email: 'cached@example.com' });
    expect(mockGetUser).toHaveBeenCalledTimes(2);
  });

  it('verifies local-test session tokens via LocalAuthStore', async () => {
    const db = openDatabase(':memory:');
    try {
      const localAuth = new LocalAuthStore(db);
      const { accessToken, user } = localAuth.register('bob@example.com', 'Passw0rd!');
      const verify = createLocalTokenVerifier(localAuth);

      expect(await verify(accessToken)).toEqual(user);
      localAuth.logout(accessToken);
      expect(await verify(accessToken)).toBeNull();
    } finally {
      db.close();
    }
  });

  it('fails closed on admin auth: 503 when unset, 401 when wrong, 200 when valid', async () => {
    const unsetApp = new Hono();
    unsetApp.use('/admin/*', createAdminAuthMiddleware(undefined));
    unsetApp.post('/admin/test', (c) => c.json({ ok: true }));

    const unsetRes = await unsetApp.request('/admin/test', {
      method: 'POST',
      headers: { Authorization: 'Bearer anything' },
    });
    expect(unsetRes.status).toBe(503);

    const configuredApp = new Hono();
    configuredApp.use('/admin/*', createAdminAuthMiddleware('super-admin-secret'));
    configuredApp.post('/admin/test', (c) => c.json({ ok: true }));

    expect((await configuredApp.request('/admin/test', { method: 'POST' })).status).toBe(401);
    expect(
      (
        await configuredApp.request('/admin/test', {
          method: 'POST',
          headers: { Authorization: 'Bearer wrong-key' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await configuredApp.request('/admin/test', {
          method: 'POST',
          headers: { Authorization: 'Bearer super-admin-secret' },
        })
      ).status,
    ).toBe(200);
  });
});

describe('auth, account, and config routes', () => {
  it('returns only safe public config and hides supabase creds in local-test mode', async () => {
    const app = new Hono();
    app.route(
      '/',
      createConfigRoute({
        config: {
          authMode: 'local-test',
          supabaseUrl: 'https://should-not-leak.supabase.co',
          supabaseAnonKey: 'should-not-leak',
          suspendedGraceDays: 7,
          nodeMemoryLimit: '2g',
          nodeCpuLimit: '1',
          allowedOrigins: ['http://127.0.0.1:5173'],
        },
      }),
    );

    const res = await app.request('/api/config', {
      headers: { Origin: 'http://127.0.0.1:5173' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:5173');
    expect(await res.json()).toEqual({
      authMode: 'local-test',
      supabaseUrl: null,
      supabaseAnonKey: null,
      suspendedGraceDays: 7,
      planSpec: {
        name: 'Dedicated Node',
        cpu: '1 vCPU',
        ram: '2 GiB RAM',
        memoryLimit: '2g',
        cpuLimit: '1',
      },
    });
  });

  it('disables /api/auth/* in supabase mode and supports full flow in local-test mode', async () => {
    const disabledApp = new Hono();
    disabledApp.route(
      '/',
      createAuthRoute({
        authMode: 'supabase',
        allowedOrigins: ['http://127.0.0.1:5173'],
      }),
    );
    expect(
      (
        await disabledApp.request('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'a@b.com', password: 'Password1' }),
        })
      ).status,
    ).toBe(404);

    const cipher = createCipher(Buffer.alloc(32, 9));
    const { repo, db } = createSqliteNodesRepository(':memory:', cipher);
    try {
      const localAuth = new LocalAuthStore(db);
      const userAuth = createUserAuthMiddleware(createLocalTokenVerifier(localAuth));
      const app = new Hono();
      app.route(
        '/',
        createAuthRoute({
          authMode: 'local-test',
          localAuth,
          allowedOrigins: ['http://127.0.0.1:5173'],
        }),
      );
      app.route(
        '/',
        createAccountRoute({
          config: {
            allowedOrigins: ['http://127.0.0.1:5173'],
            publicBaseUrl: 'https://cloud.example.com/',
            port: 8080,
          },
          store: repo,
          userAuth,
        }),
      );

      const regRes = await app.request('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'Password1!' }),
      });
      expect(regRes.status).toBe(201);

      const hugeAuthRes = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'a@b.com', password: 'x'.repeat(70_000) }),
      });
      expect(hugeAuthRes.status).toBe(413);
      const regBody = (await regRes.json()) as {
        accessToken: string;
        user: { id: string; email: string };
      };

      await repo.create({
        id: 'node-abc',
        userId: regBody.user.id,
        containerId: 'secret-container-id',
        volumeName: 'secret-volume-name',
        internalHost: 'secret-internal-host',
        tokenHash: 'f'.repeat(64),
        status: 'active',
        paidUntil: '2027-01-25T00:00:00.000Z',
        meta: { ownerEmail: 'alice@example.com' },
      });
      await repo.recordBillingEvent({
        id: 'evt-1',
        userId: regBody.user.id,
        eventType: 'node_provisioned',
        amountDisplay: '$0.00',
        status: 'recorded',
        createdAt: '2026-12-25T10:00:00.000Z',
      });

      const acctRes = await app.request('/api/account', {
        headers: { Authorization: `Bearer ${regBody.accessToken}` },
      });
      expect(acctRes.status).toBe(200);
      const acctBody = await acctRes.json();
      expect(acctBody).toEqual({
        user: regBody.user,
        node: {
          nodeId: 'node-abc',
          rpcUrl: 'https://cloud.example.com/rpc/node-abc',
          status: 'active',
          plan: 'dedicated',
          allowedOrigins: [],
          paidUntil: '2027-01-25T00:00:00.000Z',
          suspendedAt: null,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        },
        billingEvents: [
          {
            id: 'evt-1',
            userId: regBody.user.id,
            eventType: 'node_provisioned',
            amountDisplay: '$0.00',
            status: 'recorded',
            createdAt: '2026-12-25T10:00:00.000Z',
          },
        ],
      });
      expect(JSON.stringify(acctBody)).not.toContain('secret-container-id');
      expect(JSON.stringify(acctBody)).not.toContain('secret-volume-name');
      expect(JSON.stringify(acctBody)).not.toContain('secret-internal-host');
      expect(JSON.stringify(acctBody)).not.toContain('tokenHash');
      expect(JSON.stringify(acctBody)).not.toContain('encryptedMeta');

      // CORS preflight succeeds without Authorization.
      const preflight = await app.request('/api/account', {
        method: 'OPTIONS',
        headers: { Origin: 'http://127.0.0.1:5173' },
      });
      expect(preflight.status).toBe(204);

      const logoutRes = await app.request('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${regBody.accessToken}` },
      });
      expect(logoutRes.status).toBe(200);
      expect(
        (
          await app.request('/api/account', {
            headers: { Authorization: `Bearer ${regBody.accessToken}` },
          })
        ).status,
      ).toBe(401);
    } finally {
      db.close();
    }
  });
});
