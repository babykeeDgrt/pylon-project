import { describe, expect, it, vi } from 'vitest';
import {
	createNode,
	downloadNodeBackup,
	fetchHealth,
	fetchNodeStatus,
	mapCreateNodeError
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
});
