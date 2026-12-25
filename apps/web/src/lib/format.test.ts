import type { NodeStatusResponse } from '@noid-cloud/shared';
import { describe, expect, it } from 'vitest';
import {
	RPC_PLAYGROUND_PRESETS,
	buildApiUrl,
	buildCurlSnippet,
	buildTypeScriptSnippet,
	extractBackupFilename,
	formatCountdown,
	formatJsonLossless,
	formatMicronoidAsNoid,
	formatMicronoidRaw,
	getStatusDisplay,
	getSyncStateLabel,
	isMockMode,
	parseActiveNodeSession,
	resolveAbsoluteRpcUrl,
	validateTtlInput
} from './format';

describe('formatCountdown', () => {
	it('formats hours, minutes, and seconds including >24h TTLs', () => {
		const base = Date.parse('2026-12-25T10:00:00.000Z');
		const expires = new Date(base + (72 * 3600 + 5 * 60 + 9) * 1000).toISOString();
		expect(formatCountdown(expires, base)).toEqual({
			label: '72:05:09',
			remainingMs: (72 * 3600 + 5 * 60 + 9) * 1000,
			expired: false,
			urgent: false
		});
	});

	it('marks countdown urgent when less than 1 hour remains', () => {
		const base = Date.parse('2026-12-25T10:00:00.000Z');
		const expires = new Date(base + 59 * 60 * 1000).toISOString();
		const res = formatCountdown(expires, base);
		expect(res.label).toBe('00:59:00');
		expect(res.expired).toBe(false);
		expect(res.urgent).toBe(true);
	});

	it('clamps expired timestamps to 00:00:00', () => {
		const base = Date.parse('2026-12-25T10:00:00.000Z');
		const expires = new Date(base - 15_000).toISOString();
		expect(formatCountdown(expires, base)).toEqual({
			label: '00:00:00',
			remainingMs: 0,
			expired: true,
			urgent: true
		});
	});
});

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
	it('accepts valid session records and rejects malformed ones', () => {
		const valid = JSON.stringify({
			nodeId: 'abc',
			rpcUrl: '/rpc/abc',
			token: 'secret',
			expiresAt: '2026-12-26T00:00:00.000Z'
		});
		expect(parseActiveNodeSession(valid)).toEqual({
			nodeId: 'abc',
			rpcUrl: '/rpc/abc',
			token: 'secret',
			expiresAt: '2026-12-26T00:00:00.000Z'
		});
		expect(parseActiveNodeSession(null)).toBeNull();
		expect(parseActiveNodeSession('not-json')).toBeNull();
		expect(parseActiveNodeSession(JSON.stringify({ nodeId: 'abc' }))).toBeNull();
	});
});

describe('getStatusDisplay', () => {
	it('distinguishes Provisioning, Initializing, Syncing, Synced, Error, and Destroyed', () => {
		const provisioning = getStatusDisplay('provisioning', false);
		expect(provisioning.label).toBe('Provisioning');
		expect(provisioning.description).toBe('Container is starting up.');
		expect(provisioning.description).not.toContain('hardware check');

		const initializing = getStatusDisplay('running', false, null, null);
		expect(initializing.label).toBe('Running');
		expect(initializing.description).toContain('initializing');

		const syncing = getStatusDisplay('running', false, 120, 3);
		expect(syncing.label).toBe('Running');
		expect(syncing.description).toContain('syncing with peers');

		const synced = getStatusDisplay('running', true, 12345, 4);
		expect(synced.label).toBe('Synced');
		expect(synced.description).toBe('Node is synced and ready.');

		expect(getStatusDisplay('error', false).label).toBe('Error');
		expect(getStatusDisplay('destroyed', false).label).toBe('Destroyed');
	});
});

describe('getSyncStateLabel', () => {
	const makeStatus = (overrides: Partial<NodeStatusResponse> = {}): NodeStatusResponse => ({
		status: 'running',
		blockHeight: null,
		peers: null,
		synced: false,
		expiresAt: '2026-12-26T00:00:00.000Z',
		...overrides
	});

	it('returns Destroyed when nodeGone is true regardless of nodeStatus', () => {
		expect(getSyncStateLabel(null, true)).toBe('Destroyed');
		expect(getSyncStateLabel(makeStatus({ status: 'error' }), true)).toBe('Destroyed');
		expect(getSyncStateLabel(makeStatus({ synced: true, blockHeight: 42, peers: 3 }), true)).toBe(
			'Destroyed'
		);
	});

	it('returns Error when status is error', () => {
		expect(getSyncStateLabel(makeStatus({ status: 'error' }), false)).toBe('Error');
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

	it('returns Initializing when running unsynced with null height and peers', () => {
		expect(getSyncStateLabel(makeStatus({ blockHeight: null, peers: null }), false)).toBe(
			'Initializing'
		);
	});

	it('returns Syncing when running unsynced with height or peers present', () => {
		expect(getSyncStateLabel(makeStatus({ blockHeight: 120, peers: 3 }), false)).toBe('Syncing');
		expect(getSyncStateLabel(makeStatus({ blockHeight: 0, peers: null }), false)).toBe('Syncing');
		expect(getSyncStateLabel(makeStatus({ blockHeight: null, peers: 2 }), false)).toBe('Syncing');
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
				hardwareCheck: 'skipped',
				hardwareCheckMessage: 'Hardware check skipped because PARANO1D_MOCK=1'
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
		expect(
			isMockMode({
				status: 'ok',
				db: 'ok',
				activeNodes: 0,
				maxNodes: 5,
				hardwareCheck: 'pass',
				hardwareCheckMessage: 'Hardware check passed on x86_64'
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

describe('validateTtlInput', () => {
	it('enforces shared 1..72 integer bounds', () => {
		expect(validateTtlInput('24')).toEqual({ valid: true, value: 24, error: null });
		expect(validateTtlInput('0').valid).toBe(false);
		expect(validateTtlInput('73').valid).toBe(false);
		expect(validateTtlInput('12.5').valid).toBe(false);
		expect(validateTtlInput('').valid).toBe(false);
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

		const intentPreset = RPC_PLAYGROUND_PRESETS.find((p) => p.id === 'prepareNativeIntent');
		const parsedIntent = JSON.parse(intentPreset!.payload) as { method: string; params: unknown[] };
		expect(parsedIntent.method).toBe('paranoid_prepareNativeIntent');
		expect(typeof parsedIntent.params[0]).toBe('string');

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
