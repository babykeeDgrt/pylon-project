import type { NodeStatusResponse } from '@noid-cloud/shared';
import { describe, expect, it } from 'vitest';
import {
	RPC_PLAYGROUND_PRESETS,
	buildApiUrl,
	buildCurlSnippet,
	buildTypeScriptSnippet,
	computeGraceDeletionDate,
	extractBackupFilename,
	formatBillingEventType,
	formatJsonLossless,
	formatMicronoidAsNoid,
	formatMicronoidRaw,
	getStatusDisplay,
	getSyncStateLabel,
	isMockMode,
	parseActiveNodeSession,
	resolveAbsoluteRpcUrl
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

describe('isMockMode & extractBackupFilename', () => {
	it('detects mock mode from hardwareCheckMessage', () => {
		expect(
			isMockMode({
				status: 'ok',
				db: 'ok',
				activeNodes: 0,
				maxNodes: 5,
				hardwareCheck: 'skipped',
				hardwareCheckMessage: 'Mock mode enabled'
			})
		).toBe(true);
		expect(
			isMockMode({
				status: 'ok',
				db: 'ok',
				activeNodes: 0,
				maxNodes: 5,
				hardwareCheck: 'pass'
			})
		).toBe(false);
	});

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
});
