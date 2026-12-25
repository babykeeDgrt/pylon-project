import { describe, expect, it, vi } from 'vitest';
import {
	createNode,
	downloadNodeBackup,
	fetchHealth,
	fetchNodeLogs,
	fetchNodeStatus,
	mapCreateNodeError,
	rotateNodeToken,
	sendNodeRpc
} from './api';

describe('mapCreateNodeError', () => {
	it('provides clear guidance for 401, 429, and 503', () => {
		expect(mapCreateNodeError(401)).toContain('Admin API key');
		expect(mapCreateNodeError(429)).toContain('Too many launch requests');
		expect(mapCreateNodeError(503)).toContain('slots are full');
	});
});

describe('API client security & headers', () => {
	it('sends optional Admin API key in Authorization header on createNode', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(
				JSON.stringify({
					nodeId: 'n1',
					rpcUrl: '/rpc/n1',
					token: 'tok-1',
					expiresAt: '2026-12-26T00:00:00.000Z'
				}),
				{ status: 201, headers: { 'content-type': 'application/json' } }
			)
		);

		const res = await createNode({
			ttlHours: 6,
			adminApiKey: 'admin-secret',
			fetchImpl: mockFetch
		});

		expect(res.nodeId).toBe('n1');
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer admin-secret');
		expect(JSON.parse(String(init.body))).toEqual({ ttlHours: 6 });
	});

	it('sends bearer token in header (never query string) on downloadNodeBackup', async () => {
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
			'secret-token',
			true,
			{
				fetchImpl: mockFetch
			}
		);

		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes/n1/backup?include_wallet=1');
		expect(url).not.toContain('secret-token');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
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
		const emptyRes = await downloadNodeBackup('n1', 'tok', false, { fetchImpl: emptyFetch });
		expect(emptyRes.includesWallet).toBe(false);
		expect(emptyRes.isEmpty).toBe(true);

		const falseFetch = vi.fn().mockResolvedValue(
			new Response(new Uint8Array([31, 139, 8]), {
				status: 200,
				headers: {
					'content-type': 'application/gzip',
					'x-noid-backup-empty': 'false'
				}
			})
		);
		const falseRes = await downloadNodeBackup('n1', 'tok', false, { fetchImpl: falseFetch });
		expect(falseRes.isEmpty).toBe(false);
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

		await expect(fetchNodeStatus('gone', 'tok', { fetchImpl: mockFetch })).rejects.toMatchObject({
			status: 404
		});
	});

	it('posts bearer token on rotateNodeToken and returns the new token', async () => {
		const mockFetch = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ token: 'new-token-456' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		const res = await rotateNodeToken('n1', 'old-token-123', { fetchImpl: mockFetch });
		expect(res).toEqual({ token: 'new-token-456' });
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes/n1/rotate-token');
		expect(init.method).toBe('POST');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer old-token-123');
	});

	it('fetches container logs with tail query parameter and bearer header', async () => {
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

		const res = await fetchNodeLogs('node/1', 'tok-xyz', 50, { fetchImpl: mockFetch });
		expect(res).toEqual({
			lines: ['boot ok', 'rpc listening'],
			tail: 50,
			truncated: true
		});
		const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
		expect(url).toBe('/api/nodes/node%2F1/logs?tail=50');
		expect(init.method).toBe('GET');
		expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-xyz');
	});

	it('sends raw JSON-RPC payload verbatim and returns raw text without parsing u64', async () => {
		const rawRequest = '{"jsonrpc":"2.0","id":1,"method":"paranoid_test","params":[18446744073709551615]}';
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
