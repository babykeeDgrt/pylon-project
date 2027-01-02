import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicConfigResponse } from '@noid-cloud/shared';

const mockRefreshSession = vi.fn();
const mockSignOut = vi.fn();
const mockGetSupabaseClient = vi.fn(() => ({
	auth: {
		refreshSession: mockRefreshSession,
		signOut: mockSignOut
	}
}));

vi.mock('./supabase', () => ({
	getSupabaseClient: mockGetSupabaseClient
}));

const { AUTH_SESSION_STORAGE_KEY, refreshAuthSession, saveLocalAuthSession, signOut } =
	await import('./auth');
const { ACTIVE_NODE_STORAGE_KEY } = await import('./format');
const {
	SHARED_API_KEY_STORAGE_KEY,
	loadActiveNodeSession,
	loadSharedApiKeyRecord,
	saveActiveNodeSession,
	saveSharedApiKey
} = await import('./storage');

const SUPABASE_CONFIG: PublicConfigResponse = {
	authMode: 'supabase',
	supabaseUrl: 'https://proj.supabase.co',
	supabaseAnonKey: 'anon-key',
	suspendedGraceDays: 7,
	planSpec: {
		name: 'Dedicated Node',
		cpu: '1 vCPU',
		ram: '2 GiB RAM',
		memoryLimit: '2g',
		cpuLimit: '1'
	}
};

const LOCAL_CONFIG: PublicConfigResponse = {
	...SUPABASE_CONFIG,
	authMode: 'local-test',
	supabaseUrl: null,
	supabaseAnonKey: null
};

describe('refreshAuthSession', () => {
	beforeEach(() => {
		mockRefreshSession.mockReset();
		mockSignOut.mockReset();
		mockGetSupabaseClient.mockClear();
	});

	it('returns refreshed session and deduplicates concurrent refresh calls', async () => {
		let resolveRefresh!: (value: unknown) => void;
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		mockRefreshSession.mockImplementationOnce(() => {
			markStarted();
			return new Promise((resolve) => {
				resolveRefresh = resolve;
			});
		});

		const p1 = refreshAuthSession({ config: SUPABASE_CONFIG });
		const p2 = refreshAuthSession({ config: SUPABASE_CONFIG });

		await started;
		resolveRefresh({
			data: {
				session: { access_token: 'fresh-jwt' },
				user: { id: 'u-1', email: 'alice@example.com' }
			},
			error: null
		});

		const [r1, r2] = await Promise.all([p1, p2]);
		expect(mockRefreshSession).toHaveBeenCalledTimes(1);
		expect(r1).toEqual({
			status: 'refreshed',
			config: SUPABASE_CONFIG,
			session: {
				accessToken: 'fresh-jwt',
				user: { id: 'u-1', email: 'alice@example.com' }
			}
		});
		expect(r2).toEqual(r1);
	});

	it('classifies network throws, 429, and 5xx as transient_error instead of invalid', async () => {
		mockRefreshSession.mockRejectedValueOnce(new Error('network timeout'));
		expect(await refreshAuthSession({ config: SUPABASE_CONFIG })).toEqual({
			status: 'transient_error'
		});

		mockRefreshSession.mockResolvedValueOnce({
			data: { session: null, user: null },
			error: { name: 'AuthRetryableFetchError', status: 503, message: 'down' }
		});
		expect(await refreshAuthSession({ config: SUPABASE_CONFIG })).toEqual({
			status: 'transient_error'
		});

		mockRefreshSession.mockResolvedValueOnce({
			data: { session: null, user: null },
			error: { status: 429, message: 'rate limited' }
		});
		expect(await refreshAuthSession({ config: SUPABASE_CONFIG })).toEqual({
			status: 'transient_error'
		});
	});

	it('returns invalid for revoked/expired refresh tokens and local-test mode', async () => {
		mockRefreshSession.mockResolvedValueOnce({
			data: { session: null, user: null },
			error: { name: 'AuthApiError', status: 400, message: 'Invalid Refresh Token' }
		});
		expect(await refreshAuthSession({ config: SUPABASE_CONFIG })).toEqual({ status: 'invalid' });

		expect(await refreshAuthSession({ config: LOCAL_CONFIG })).toEqual({ status: 'invalid' });
	});

	it('forwards scope option to supabase.auth.signOut', async () => {
		mockSignOut.mockResolvedValueOnce({ error: null });
		await signOut({ config: SUPABASE_CONFIG, scope: 'local' });
		expect(mockSignOut).toHaveBeenCalledWith({ scope: 'local' });
	});

	it('clears all tab-scoped sessionStorage secrets even when /api/config fails during signOut', async () => {
		const store = new Map<string, string>();
		const fakeSessionStorage: Storage = {
			get length() {
				return store.size;
			},
			clear: () => store.clear(),
			getItem: (key) => store.get(key) ?? null,
			key: (index) => Array.from(store.keys())[index] ?? null,
			removeItem: (key) => {
				store.delete(key);
			},
			setItem: (key, value) => {
				store.set(key, value);
			}
		};
		const originalWindow = globalThis.window;
		Object.defineProperty(globalThis, 'window', {
			value: { sessionStorage: fakeSessionStorage },
			configurable: true,
			writable: true
		});

		try {
			saveLocalAuthSession({
				accessToken: 'local-tok',
				user: { id: 'u-1', email: 'alice@example.com' }
			});
			saveActiveNodeSession({
				nodeId: 'node-1',
				rpcUrl: '/rpc/node-1',
				token: 'ded-secret'
			});
			saveSharedApiKey({
				userId: 'u-1',
				keyId: 'key-1',
				secret: 'pyl_sk_secret'
			});

			const failingFetch = vi.fn(async () => new Response('boom', { status: 500 }));
			await expect(signOut({ fetchImpl: failingFetch })).rejects.toThrow();

			expect(store.get(AUTH_SESSION_STORAGE_KEY)).toBeUndefined();
			expect(store.get(ACTIVE_NODE_STORAGE_KEY)).toBeUndefined();
			expect(store.get(SHARED_API_KEY_STORAGE_KEY)).toBeUndefined();
			expect(loadActiveNodeSession()).toBeNull();
			expect(loadSharedApiKeyRecord('u-1')).toBeNull();
		} finally {
			if (originalWindow === undefined) {
				delete (globalThis as { window?: unknown }).window;
			} else {
				Object.defineProperty(globalThis, 'window', {
					value: originalWindow,
					configurable: true,
					writable: true
				});
			}
		}
	});
});
