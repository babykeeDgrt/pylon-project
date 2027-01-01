import type { NodeStatusResponse } from '@noid-cloud/shared';
import { describe, expect, it } from 'vitest';
import {
	RPC_PLAYGROUND_PRESETS,
	buildApiUrl,
	buildCurlSnippet,
	buildSharedRpcCurlSnippet,
	buildStreamFetchSnippet,
	buildTypeScriptSnippet,
	computeGraceDeletionDate,
	extractBackupFilename,
	formatBillingEventType,
	formatJsonLossless,
	formatMicronoidAsNoid,
	formatMicronoidRaw,
	getSharedPoolStatusDisplay,
	getStatusDisplay,
	getSyncStateLabel,
	parseActiveNodeSession,
	resolveAbsoluteRpcUrl,
	sanitizeFilename
} from './format';

describe('buildCurlSnippet', () => {
	it('builds a POSIX-safe curl command calling paranoid_getContractProtocol', () => {
		const cmd = buildCurlSnippet('https://noid.example.com/rpc/node-1', "tok'en-123");
		expect(cmd).toContain("curl -sS -X POST 'https://noid.example.com/rpc/node-1'");
		expect(cmd).toContain("'Authorization: Bearer tok'\\''en-123'");
		expect(cmd).toContain("-H 'Content-Type: application/json'");
		expect(cmd).toContain('"method":"paranoid_getContractProtocol"');
		expect(cmd).toContain('"params":[]');
	});
});

describe('URL helpers', () => {
	it('uses relative paths by default and strips trailing slashes from overrides', () => {
		expect(buildApiUrl('/health')).toBe('/health');
		expect(buildApiUrl('api/nodes', 'https://api.example.com///')).toBe(
			'https://api.example.com/api/nodes'
		);
	});

	it('resolves relative rpcUrl against origin or apiBaseUrl', () => {
		expect(resolveAbsoluteRpcUrl('https://rpc.example.com/rpc/abc', 'http://localhost:5173')).toBe(
			'https://rpc.example.com/rpc/abc'
		);
		expect(resolveAbsoluteRpcUrl('/rpc/abc', 'http://127.0.0.1:5173')).toBe(
			'http://127.0.0.1:5173/rpc/abc'
		);
		expect(
			resolveAbsoluteRpcUrl('/rpc/abc', 'http://127.0.0.1:5173', 'https://node.example.com/')
		).toBe('https://node.example.com/rpc/abc');
	});
});

describe('parseActiveNodeSession', () => {
	it('accepts valid session records (with or without paidUntil) and rejects malformed ones', () => {
		const validWithPaidUntil = JSON.stringify({
			nodeId: 'abc',
			rpcUrl: '/rpc/abc',
			token: 'secret',
			paidUntil: '2027-01-25T00:00:00.000Z'
		});
		expect(parseActiveNodeSession(validWithPaidUntil)).toEqual({
			nodeId: 'abc',
			rpcUrl: '/rpc/abc',
			token: 'secret',
			paidUntil: '2027-01-25T00:00:00.000Z'
		});

		const validMinimal = JSON.stringify({
			nodeId: 'abc',
			rpcUrl: '/rpc/abc',
			token: 'secret'
		});
		expect(parseActiveNodeSession(validMinimal)).toEqual({
			nodeId: 'abc',
			rpcUrl: '/rpc/abc',
			token: 'secret'
		});

		expect(parseActiveNodeSession(null)).toBeNull();
		expect(parseActiveNodeSession('not-json')).toBeNull();
		expect(parseActiveNodeSession(JSON.stringify({ nodeId: 'abc' }))).toBeNull();
	});
});

describe('getStatusDisplay', () => {
	it('distinguishes provisioning, active (initializing/syncing/synced), suspended, and deleted', () => {
		const provisioning = getStatusDisplay('provisioning', false);
		expect(provisioning.label).toBe('Provisioning');
		expect(provisioning.description).toBe('Dedicated container is starting up.');

		const initializing = getStatusDisplay('active', false, null, null);
		expect(initializing.label).toBe('Dedicated · Active');
		expect(initializing.tone).toBe('sky');
		expect(initializing.description).toContain('initializing');
		expect(initializing.description).toContain('~1–2 minutes');

		const syncing = getStatusDisplay('active', false, 120, 3);
		expect(syncing.label).toBe('Dedicated · Active');
		expect(syncing.description).toContain('syncing with peers');

		const synced = getStatusDisplay('active', true, 12345, 4);
		expect(synced.label).toBe('Dedicated · Active');
		expect(synced.tone).toBe('emerald');
		expect(synced.description).toBe('Node is synced and ready.');

		const suspended = getStatusDisplay('suspended', false);
		expect(suspended.label).toBe('Suspended · Payment Required');
		expect(suspended.icon).toBe('lock');
		expect(suspended.description).toContain('AES-256-GCM');

		const deleted = getStatusDisplay('deleted', false);
		expect(deleted.label).toBe('Deleted');
		expect(deleted.tone).toBe('zinc');
	});
});

describe('getSyncStateLabel', () => {
	const makeStatus = (overrides: Partial<NodeStatusResponse> = {}): NodeStatusResponse => ({
		status: 'active',
		plan: 'dedicated',
		blockHeight: null,
		peers: null,
		synced: false,
		paidUntil: '2027-01-25T00:00:00.000Z',
		suspendedAt: null,
		...overrides
	});

	it('returns Deleted when nodeGone is true or status is deleted', () => {
		expect(getSyncStateLabel(null, true)).toBe('Deleted');
		expect(getSyncStateLabel(makeStatus({ status: 'deleted' }), false)).toBe('Deleted');
		expect(getSyncStateLabel(makeStatus({ synced: true, blockHeight: 42, peers: 3 }), true)).toBe(
			'Deleted'
		);
	});

	it('returns Suspended when status is suspended', () => {
		expect(getSyncStateLabel(makeStatus({ status: 'suspended' }), false)).toBe('Suspended');
	});

	it('returns Provisioning before first status poll and while provisioning', () => {
		expect(getSyncStateLabel(null, false)).toBe('Provisioning');
		expect(getSyncStateLabel(makeStatus({ status: 'provisioning' }), false)).toBe('Provisioning');
	});

	it('returns Synced when nodeStatus.synced is true', () => {
		expect(getSyncStateLabel(makeStatus({ synced: true, blockHeight: 100, peers: 4 }), false)).toBe(
			'Synced'
		);
	});

	it('returns Initializing when active unsynced with null height and peers', () => {
		expect(getSyncStateLabel(makeStatus({ blockHeight: null, peers: null }), false)).toBe(
			'Initializing'
		);
	});

	it('returns Syncing when active unsynced with height or peers present', () => {
		expect(getSyncStateLabel(makeStatus({ blockHeight: 120, peers: 3 }), false)).toBe('Syncing');
		expect(getSyncStateLabel(makeStatus({ blockHeight: 0, peers: null }), false)).toBe('Syncing');
		expect(getSyncStateLabel(makeStatus({ blockHeight: null, peers: 2 }), false)).toBe('Syncing');
	});
});

describe('computeGraceDeletionDate & formatBillingEventType', () => {
	it('adds grace days cleanly and returns null for invalid inputs', () => {
		expect(computeGraceDeletionDate('2026-12-25T00:00:00.000Z', 7)).toBe(
			'2027-01-01T00:00:00.000Z'
		);
		expect(computeGraceDeletionDate(null, 7)).toBeNull();
		expect(computeGraceDeletionDate('not-a-date', 7)).toBeNull();
	});

	it('formats billing event type slugs cleanly', () => {
		expect(formatBillingEventType('node_created')).toBe('Node Created');
		expect(formatBillingEventType('node.suspended')).toBe('Node Suspended');
		expect(formatBillingEventType('')).toBe('Event');
	});
});

describe('extractBackupFilename', () => {
	it('extracts and sanitizes Content-Disposition filenames', () => {
		expect(
			extractBackupFilename(
				'attachment; filename="noid-backup-123.tar.gz"',
				'123',
				false
			)
		).toBe('noid-backup-123.tar.gz');
		expect(extractBackupFilename(null, 'node/1', true)).toBe('noid-node-node1-with-wallet.tar.gz');
	});

	it('hardens sanitizeFilename against quotes, path separators, traversal dots, and leading dots', () => {
		expect(sanitizeFilename('..secret/..\\file"name\r\n\0.tar.gz')).toBe('secretfilename.tar.gz');
		expect(sanitizeFilename('.hidden.tar.gz')).toBe('hidden.tar.gz');
		expect(sanitizeFilename('...')).toBe('');
		expect(extractBackupFilename('attachment; filename="..///"', 'node-9', false)).toBe(
			'noid-node-node-9.tar.gz'
		);
	});
});

describe('BigInt NOID formatting', () => {
	it('formats μNOID balances to NOID without floating-point loss', () => {
		expect(formatMicronoidAsNoid(null)).toBe('—');
		expect(formatMicronoidAsNoid(undefined)).toBe('—');
		expect(formatMicronoidAsNoid('')).toBe('—');
		expect(formatMicronoidAsNoid('-5')).toBe('—');
		expect(formatMicronoidAsNoid('1.5')).toBe('—');
		expect(formatMicronoidAsNoid('abc')).toBe('—');
		expect(formatMicronoidAsNoid('0')).toBe('0 NOID');
		expect(formatMicronoidAsNoid('250000000')).toBe('250 NOID');
		expect(formatMicronoidAsNoid('1500000')).toBe('1.5 NOID');
		expect(formatMicronoidAsNoid('1')).toBe('0.000001 NOID');
		expect(formatMicronoidAsNoid('18446744073709551615')).toBe(
			'18,446,744,073,709.551615 NOID'
		);
	});

	it('formats exact raw μNOID strings with comma grouping', () => {
		expect(formatMicronoidRaw(null)).toBe('—');
		expect(formatMicronoidRaw(undefined)).toBe('—');
		expect(formatMicronoidRaw('not-a-number')).toBe('—');
		expect(formatMicronoidRaw('0')).toBe('0 μNOID');
		expect(formatMicronoidRaw('0000')).toBe('0 μNOID');
		expect(formatMicronoidRaw('250000000')).toBe('250,000,000 μNOID');
		expect(formatMicronoidRaw('18446744073709551615')).toBe(
			'18,446,744,073,709,551,615 μNOID'
		);
	});
});

describe('buildTypeScriptSnippet & RPC_PLAYGROUND_PRESETS', () => {
	it('builds a safe TypeScript fetch snippet calling paranoid_getContractProtocol', () => {
		const snippet = buildTypeScriptSnippet('https://rpc.example.com/rpc/n1', 'tok"123');
		expect(snippet).toContain('await fetch("https://rpc.example.com/rpc/n1"');
		expect(snippet).toContain('Authorization: "Bearer tok\\"123"');
		expect(snippet).toContain("method: 'paranoid_getContractProtocol'");
		expect(snippet).toContain('await res.text()');
	});

	it('includes valid JSON presets for parano1d v2.1.0 methods and batch', () => {
		const ids = RPC_PLAYGROUND_PRESETS.map((p) => p.id);
		expect(ids).toContain('getContractProtocol');
		expect(ids).toContain('getChainInfo');
		expect(ids).toContain('prepareNativeIntent');
		expect(ids).toContain('batchDemo');

		for (const preset of RPC_PLAYGROUND_PRESETS) {
			expect(() => JSON.parse(preset.payload)).not.toThrow();
		}

		const batchPreset = RPC_PLAYGROUND_PRESETS.find((p) => p.id === 'batchDemo');
		const parsedBatch = JSON.parse(batchPreset!.payload) as unknown[];
		expect(Array.isArray(parsedBatch)).toBe(true);
		expect(parsedBatch).toHaveLength(2);

		const preparePreset = RPC_PLAYGROUND_PRESETS.find((p) => p.id === 'prepareNativeIntent');
		const parsedPrepare = JSON.parse(preparePreset!.payload) as {
			method: string;
			params: unknown[];
		};
		expect(parsedPrepare.method).toBe('paranoid_prepareNativeIntent');
		expect(parsedPrepare.params).toHaveLength(3);
		expect(parsedPrepare.params[0]).toBe('o1...');
		expect(parsedPrepare.params[2]).toBeNull();
		const nativeRequest = parsedPrepare.params[1] as Record<string, unknown>;
		expect(Object.keys(nativeRequest)).toEqual(['action', 'asset_id', 'units', 'recipient']);
		expect(nativeRequest).toEqual({
			action: 'transfer_token',
			asset_id: '<64-hex>',
			units: '<base-unit-string>',
			recipient: 'o1...'
		});
		expect(preparePreset!.description).toContain(
			'[owner, canonicalNativeRequest, expectedParentHash | null]'
		);
	});
});

describe('formatJsonLossless', () => {
	it('pretty-prints JSON while preserving exact u64 integer digits', () => {
		const raw = '{"jsonrpc":"2.0","id":1,"result":{"max":18446744073709551615,"nested":{},"list":[]}}';
		const formatted = formatJsonLossless(raw);
		expect(formatted).toContain('"max": 18446744073709551615');
		expect(formatted).not.toContain('18446744073709552000');
		expect(formatted).toContain('"nested": {}');
		expect(formatted).toContain('"list": []');
		expect(formatJsonLossless('not valid json')).toBe('not valid json');
	});

	it('preserves escaped strings and exact u64 digits on large (~300 KiB) payloads', () => {
		const items = Array.from({ length: 6000 }, (_, i) =>
			`{"i":${i},"bal":18446744073709551615,"s":"a:b,c}d\\"e"}`
		);
		const raw = `{"jsonrpc":"2.0","id":1,"result":[${items.join(',')}]}`;
		expect(raw.length).toBeGreaterThan(256 * 1024);

		const formatted = formatJsonLossless(raw);
		expect(() => JSON.parse(formatted)).not.toThrow();
		expect(formatted).toContain('"bal": 18446744073709551615');
		expect(formatted).not.toContain('18446744073709552000');
		expect(formatted).toContain('"s": "a:b,c}d\\"e"');
		expect(formatted).toContain('\n    {\n      "i": 5999,');
	});
});

describe('getSharedPoolStatusDisplay & buildSharedRpcCurlSnippet', () => {
	it('formats all shared pool status states with and without highestTip', () => {
		expect(getSharedPoolStatusDisplay(null)).toEqual({
			label: 'Checking pool…',
			tone: 'zinc',
			icon: 'pulse'
		});

		expect(
			getSharedPoolStatusDisplay({
				status: 'healthy',
				healthyNodes: 2,
				totalNodes: 2,
				highestTip: 12345,
				lastPolledAt: '2026-12-26T17:00:00.000Z'
			})
		).toEqual({
			label: `Healthy · 2/2 nodes · Tip #${(12345).toLocaleString()}`,
			tone: 'emerald',
			icon: 'check'
		});

		expect(
			getSharedPoolStatusDisplay({
				status: 'healthy',
				healthyNodes: 1,
				totalNodes: 1,
				highestTip: null,
				lastPolledAt: null
			})
		).toEqual({
			label: 'Healthy · 1/1 nodes',
			tone: 'emerald',
			icon: 'check'
		});

		expect(
			getSharedPoolStatusDisplay({
				status: 'degraded',
				healthyNodes: 1,
				totalNodes: 3,
				highestTip: 99,
				lastPolledAt: null
			})
		).toEqual({
			label: 'Degraded · 1/3 nodes · Tip #99',
			tone: 'amber',
			icon: 'warning'
		});

		expect(
			getSharedPoolStatusDisplay({
				status: 'syncing',
				healthyNodes: 0,
				totalNodes: 2,
				highestTip: 42,
				lastPolledAt: null
			})
		).toEqual({
			label: 'Syncing · 0/2 nodes · Tip #42',
			tone: 'sky',
			icon: 'pulse'
		});

		expect(
			getSharedPoolStatusDisplay({
				status: 'unavailable',
				healthyNodes: 0,
				totalNodes: 2,
				highestTip: null,
				lastPolledAt: null
			})
		).toEqual({
			label: 'Unavailable · 0/2 nodes',
			tone: 'rose',
			icon: 'stop'
		});
	});

	it('builds a POSIX-safe curl command for /v1/rpc calling paranoid_getContractProtocol', () => {
		const cmd = buildSharedRpcCurlSnippet("https://noid.example.com/v1/rpc", "pyl_sk_abc'def");
		expect(cmd).toContain("curl -sS -X POST 'https://noid.example.com/v1/rpc'");
		expect(cmd).toContain("'Authorization: Bearer pyl_sk_abc'\\''def'");
		expect(cmd).toContain("-H 'Content-Type: application/json'");
		expect(cmd).toContain('{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}');
	});

	it('builds a fetch() SSE streaming snippet for /v1/stream with Authorization and EventSource note', () => {
		const snippet = buildStreamFetchSnippet('https://noid.example.com/v1/stream', 'pyl_sk_abc"def');
		expect(snippet).toContain('EventSource cannot send Authorization headers');
		expect(snippet).toContain('await fetch("https://noid.example.com/v1/stream"');
		expect(snippet).toContain('Authorization: "Bearer pyl_sk_abc\\"def"');
		expect(snippet).toContain("Accept: 'text/event-stream'");
		expect(snippet).toContain('Last-Event-ID');
		expect(snippet).toContain('res.body.getReader()');
		expect(snippet).toContain('AbortController');
	});
});
