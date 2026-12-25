import type { PublicConfigResponse } from '@noid-cloud/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createNode,
	destroyNode,
	downloadNodeBackup,
	fetchAccount,
	fetchHealth,
	fetchNodeLogs,
	fetchNodeStatus,
	localLogin,
	localLogout,
	localRegister,
	mapCreateNodeError,
	rotateNodeToken,
	sendNodeRpc
} from './api';
import {
	parseStoredAuthSession,
	signInWithOAuth,
	signUpWithPassword,
	validatePasswordStrength
} from './auth';
import { fetchPublicConfig, resetConfigCache } from './config';

const LOCAL_CONFIG: PublicConfigResponse = {
	authMode: 'local-test',
	supabaseUrl: null,
	supabaseAnonKey: null,
	suspendedGraceDays: 7,
	planSpec: {
		name: 'Dedicated Node',
		cpu: '1 vCPU',
		ram: '2 GiB RAM',
		memoryLimit: '2g',
		cpuLimit: '1'
	},
	mockMode: true
};

beforeEach(() => {
	resetConfigCache();
	vi.restoreAllMocks();
});

describe('mapCreateNodeError', () => {
	it('provides clear guidance for 401, 402, 409, 429, 503, and 400', () => {
		expect(mapCreateNodeError(401)).toContain('session has expired');
		expect(mapCreateNodeError(402)).toContain('Payment is required');
		expect(mapCreateNodeError(409)).toContain('already has an active or suspended node');
		expect(mapCreateNodeError(429)).toContain('Too many deployment requests');
		expect(mapCreateNodeError(503)).toContain('slots are full');
		expect(mapCreateNodeError(400)).toContain('Invalid node deployment');
	});
});

describe('fetchPublicConfig', () => {
	it('fetches and caches /api/config across default calls and clears cache on failure', async () => {
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				new Response(JSON.stringify(LOCAL_CONFIG), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			);

		const first = await fetchPublicConfig();
		const second = await fetchPublicConfig();
		expect(first).toEqual(LOCAL_CONFIG);
		expect(second).toEqual(LOCAL_CONFIG);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		resetConfigCache();
		fetchSpy.mockResolvedValueOnce(new Response('boom', { status: 500 }));
		await expect(fetchPublicConfig()).rejects.toMatchObject({ status: 500 });

		fetchSpy.mockResolvedValueOnce(
			new Response(JSON.stringify(LOCAL_CONFIG), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		const recovered = await fetchPublicConfig();
		expect(recovered.authMode).toBe('local-test');
		expect(fetchSpy).toHaveBeenCalledTimes(3);
	});
});

describe('validatePasswordStrength & parseStoredAuthSession', () => {
	it('enforces minimum 8 chars, at least 1 letter, and at least 1 number', () => {
		expect(validatePasswordStrength('')).toMatchObject({
			valid: false,
			label: 'Weak',
			score: 0
		});
		expect(validatePasswordStrength('short1')).toMatchObject({
			valid: false,
			label: 'Weak'
		});
		expect(validatePasswordStrength('12345678')).toMatchObject({
			valid: false,
			label: 'Weak'
		});
		expect(validatePasswordStrength('abcdefgh')).toMatchObject({
			valid: false,
			label: 'Weak'
		});
		expect(validatePasswordStrength('abcd1234')).toMatchObject({
			valid: true,
			label: 'Fair',
			score: 2
		});
		expect(validatePasswordStrength('StrongPass123!')).toMatchObject({
			valid: true,
			label: 'Strong',
			score: 3
		});
	});

	it('parses valid local-test auth sessions and rejects malformed payloads', () => {
		const valid = JSON.stringify({
			accessToken: 'jwt-123',
			user: { id: 'u1', email: 'dev@example.com' }
		});
		expect(parseStoredAuthSession(valid)).toEqual({
			accessToken: 'jwt-123',
			user: { id: 'u1', email: 'dev@example.com' }
		});
		expect(parseStoredAuthSession(null)).toBeNull();
		expect(parseStoredAuthSession('not-json')).toBeNull();
		expect(parseStoredAuthSession(JSON.stringify({ accessToken: 'x' }))).toBeNull();
	});

	it('blocks OAuth in local-test mode and registers via /api/auth/register', async () => {
		await expect(signInWithOAuth('google', { config: LOCAL_CONFIG })).rejects.toMatchObject({
			message: 'OAuth requires Supabase Auth.'
		});

		const mockFetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					accessToken: 'local-tok',
					user: { id: 'u1', email: 'alice@example.com' }
				}),
				{ status: 201, headers: { 'content-type': 'application/json' } }
			)
		);
		const result = await signUpWithPassword('alice@example.com', 'Secret123!', {
			config: LOCAL_CONFIG,
			fetchImpl: mockFetch
		});
		expect(result.emailConfirmationRequired).toBe(false);
		expect(result.session?.accessToken).toBe('local-tok');
	});
});

describe('API client contract & security headers', () => {
	it('calls local-test auth endpoints and /api/account with Authorization header', async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ accessToken: 't1', user: { id: 'u1', email: 'a@b.com' } }),
					{ status: 201, headers: { 'content-type': 'application/json' } }
				)
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ accessToken: 't2', user: { id: 'u1', email: 'a@b.com' } }),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						user: { id: 'u1', email: 'a@b.com' },
						node: null,
						billingEvents: []
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				)
			)
			.mockResolvedValueOnce(new Response(null, { status: 200 }));

		const reg = await localRegister('a@b.com', 'Pass1234', { fetchImpl: mockFetch });
		expect(reg.accessToken).toBe('t1');

		const login = await localLogin('a@b.com', 'Pass1234', { fetchImpl: mockFetch });
		expect(login.accessToken).toBe('t2');

		const account = await fetchAccount('t2', { fetchImpl: mockFetch });
		expect(account.node).toBeNull();
		const [accUrl, accInit] = mockFetch.mock.calls[2] as [string, RequestInit];
		expect(accUrl).toBe('/api/account');
		expect((accInit.headers as Record<string, string>).Authorization).toBe('Bearer t2');

		await localLogout('t2', { fetchImpl: mockFetch });
		const [logoutUrl, logoutInit] = mockFetch.mock.calls[3] as [string, RequestInit];
		expect(logoutUrl).toBe('/api/auth/logout');
		expect((logoutInit.headers as Record<string, string>).Authorization).toBe('Bearer t2');
	});

	it('sends user JWT and dedicated plan on createNode', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					nodeId: 'n1',
					rpcUrl: '/rpc/n1',
					token: 'rpc-tok-1',
					status: 'active',
					plan: 'dedicated',
					paidUntil: '2027-01-25T00:00:00.000Z',
					suspendedAt: null,
					createdAt: '2026-12-25T00:00:00.000Z'
				}),
				{ status: 201, headers: { 'content-type': 'application/json' } }
			)
		);

		const res = await createNode('user-jwt', {
			plan: 'dedicated',
			fetchImpl: mockFetch
		});

		expect(res.nodeId).toBe('n1');
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer user-jwt');
		expect(JSON.parse(String(init.body))).toEqual({ plan: 'dedicated' });
	});

	it('sends user JWT in header (never query string) on downloadNodeBackup', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: {
					'content-type': 'application/gzip',
					'content-disposition': 'attachment; filename="n1.tar.gz"'
				}
			})
		);

		const { blob, filename, includesWallet, isEmpty } = await downloadNodeBackup(
			'n1',
			'user-jwt-secret',
			true,
			{ fetchImpl: mockFetch }
		);

		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes/n1/backup?include_wallet=1');
		expect(url).not.toContain('user-jwt-secret');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer user-jwt-secret');
		expect(filename).toBe('n1.tar.gz');
		expect(includesWallet).toBe(true);
		expect(isEmpty).toBe(false);
		expect(blob.size).toBe(3);
	});

	it('parses X-Noid-Backup-Empty header for default backups', async () => {
		const emptyFetch = vi.fn().mockResolvedValue(
			new Response(new Uint8Array([31, 139]), {
				status: 200,
				headers: {
					'content-type': 'application/gzip',
					'content-disposition': 'attachment; filename="n1.tar.gz"',
					'x-noid-backup-empty': 'true'
				}
			})
		);
		const emptyRes = await downloadNodeBackup('n1', 'jwt', false, { fetchImpl: emptyFetch });
		expect(emptyRes.includesWallet).toBe(false);
		expect(emptyRes.isEmpty).toBe(true);
	});

	it('parses HealthResponse even on HTTP 503', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					status: 'degraded',
					db: 'ok',
					activeNodes: 5,
					maxNodes: 5,
					hardwareCheck: 'fail',
					hardwareCheckMessage: 'Missing PCLMULQDQ'
				}),
				{ status: 503, headers: { 'content-type': 'application/json' } }
			)
		);

		const health = await fetchHealth({ fetchImpl: mockFetch });
		expect(health.hardwareCheck).toBe('fail');
		expect(health.activeNodes).toBe(5);
	});

	it('throws ApiError with status 404 when node is gone on status poll', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ error: 'Node not found' }), {
				status: 404,
				headers: { 'content-type': 'application/json' }
			})
		);

		await expect(fetchNodeStatus('gone', 'jwt', { fetchImpl: mockFetch })).rejects.toMatchObject({
			status: 404
		});
	});

	it('posts user JWT on rotateNodeToken and returns the new RPC token', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ token: 'new-rpc-token-456' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		const res = await rotateNodeToken('n1', 'user-jwt', { fetchImpl: mockFetch });
		expect(res).toEqual({ token: 'new-rpc-token-456' });
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes/n1/rotate-token');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer user-jwt');
	});

	it('fetches container logs with tail query parameter and user JWT header', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					lines: ['boot ok', 'rpc listening'],
					tail: 50,
					truncated: true
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			)
		);

		const res = await fetchNodeLogs('node/1', 'user-jwt', 50, { fetchImpl: mockFetch });
		expect(res).toEqual({
			lines: ['boot ok', 'rpc listening'],
			tail: 50,
			truncated: true
		});
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes/node%2F1/logs?tail=50');
		expect(init.method).toBe('GET');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer user-jwt');
	});

	it('deletes a node via DELETE /api/nodes/:id and treats 404 as already deleted', async () => {
		const mockFetch = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ nodeId: 'n1', status: 'deleted' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			)
			.mockResolvedValueOnce(new Response(null, { status: 404 }));

		expect(await destroyNode('n1', 'user-jwt', { fetchImpl: mockFetch })).toEqual({
			nodeId: 'n1',
			status: 'deleted'
		});
		expect(await destroyNode('n2', 'user-jwt', { fetchImpl: mockFetch })).toEqual({
			nodeId: 'n2',
			status: 'deleted'
		});
	});

	it('sends raw JSON-RPC payload with per-node RPC token verbatim and preserves u64', async () => {
		const rawRequest =
			'{"jsonrpc":"2.0","id":1,"method":"paranoid_test","params":[18446744073709551615]}';
		const rawResponse = '{"jsonrpc":"2.0","id":1,"result":{"balance":18446744073709551615}}';
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(rawResponse, {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		const res = await sendNodeRpc('https://rpc.example.com/rpc/n1', 'tok-rpc', rawRequest, {
			fetchImpl: mockFetch
		});

		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('https://rpc.example.com/rpc/n1');
		expect(init.method).toBe('POST');
		expect(init.body).toBe(rawRequest);
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-rpc');
		expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
		expect(res.ok).toBe(true);
		expect(res.status).toBe(200);
		expect(res.bodyText).toBe(rawResponse);
		expect(res.bodyText).toContain('18446744073709551615');
		expect(typeof res.durationMs).toBe('number');
		expect(res.durationMs).toBeGreaterThanOrEqual(0);
	});
});
