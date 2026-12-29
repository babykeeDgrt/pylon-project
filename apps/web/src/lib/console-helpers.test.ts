import {
	PYLON_RPC_ERROR_CODES,
	RPC_ORIGIN_DENIED_MESSAGE,
	RPC_UPSTREAM_TIMEOUT_MS
} from '@noid-cloud/shared';
import { describe, expect, it } from 'vitest';
import {
	extractDecodedRpcError,
	formatRpcAllowedOriginsInput,
	getRpcAllowedOriginsSummary,
	parseRpcAllowedOriginsInput
} from './console-helpers';

describe('RPC allowed origins helpers', () => {
	it('parses empty input to an unrestricted empty array', () => {
		expect(parseRpcAllowedOriginsInput('')).toEqual({ ok: true, origins: [] });
		expect(parseRpcAllowedOriginsInput('  \n , \r\n ')).toEqual({ ok: true, origins: [] });
	});

	it('parses newline and comma-separated origins, normalizes case, and deduplicates', () => {
		const res = parseRpcAllowedOriginsInput(
			'HTTPS://App.Example.COM, http://127.0.0.1:5174\nhttps://app.example.com\n\nhttps://dapp.example.com:8443'
		);
		expect(res).toEqual({
			ok: true,
			origins: [
				'https://app.example.com',
				'http://127.0.0.1:5174',
				'https://dapp.example.com:8443'
			]
		});
	});

	it('rejects wildcards, trailing slashes, paths, and exceeding max origins', () => {
		expect(parseRpcAllowedOriginsInput('https://*.example.com').ok).toBe(false);
		expect(parseRpcAllowedOriginsInput('https://app.example.com/').ok).toBe(false);
		expect(parseRpcAllowedOriginsInput('https://app.example.com/rpc').ok).toBe(false);
		expect(parseRpcAllowedOriginsInput('*').ok).toBe(false);
		expect(parseRpcAllowedOriginsInput('null').ok).toBe(false);

		const eleven = Array.from({ length: 11 }, (_, i) => `https://app-${i}.example.com`).join('\n');
		const overLimit = parseRpcAllowedOriginsInput(eleven);
		expect(overLimit.ok).toBe(false);
	});

	it('formats origin arrays for editing and summary badges', () => {
		expect(formatRpcAllowedOriginsInput([])).toBe('');
		expect(
			formatRpcAllowedOriginsInput(['https://a.example.com', 'http://localhost:5174'])
		).toBe('https://a.example.com\nhttp://localhost:5174');

		expect(getRpcAllowedOriginsSummary([])).toBe('Any origin');
		expect(getRpcAllowedOriginsSummary(['https://a.example.com'])).toBe('1 origin');
		expect(
			getRpcAllowedOriginsSummary(['https://a.example.com', 'https://b.example.com'])
		).toBe('2 / 10 origins');
	});
});

describe('extractDecodedRpcError', () => {
	it('decodes Pylon ORIGIN_DENIED (-32094) at HTTP 403 with console-origin guidance', () => {
		const body = JSON.stringify({
			jsonrpc: '2.0',
			id: null,
			error: {
				code: PYLON_RPC_ERROR_CODES.ORIGIN_DENIED,
				message: RPC_ORIGIN_DENIED_MESSAGE
			}
		});
		const decoded = extractDecodedRpcError(body, 403, {
			consoleOrigin: 'http://127.0.0.1:5173'
		});
		expect(decoded).toMatchObject({
			code: -32094,
			label: 'Origin Not Allowed',
			message: RPC_ORIGIN_DENIED_MESSAGE,
			reason: 'origin-denied'
		});
		expect(decoded?.hint).toContain('http://127.0.0.1:5173');
		expect(decoded?.hint).toContain('Allowed Origins');
	});

	it('decodes Pylon FORBIDDEN_METHOD (-32093) at HTTP 403 as Forbidden Method', () => {
		const body = JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			error: {
				code: PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD,
				message: 'RPC method is blocked on shared pool'
			}
		});
		const decoded = extractDecodedRpcError(body, 403, {
			consoleOrigin: 'http://127.0.0.1:5173'
		});
		expect(decoded).toMatchObject({
			code: -32093,
			label: 'Forbidden Method',
			message: 'RPC method is blocked on shared pool'
		});
		expect(decoded?.reason).toBeUndefined();
	});

	it('decodes NODE_UNAVAILABLE (-32097) and UPSTREAM_ERROR (-32098) at HTTP 5xx', () => {
		const unavailable = extractDecodedRpcError(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				error: { code: PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE, message: 'Node is not ready' }
			}),
			503
		);
		expect(unavailable).toMatchObject({
			code: -32097,
			label: 'Node Unavailable',
			message: 'Node is not ready'
		});

		const upstream = extractDecodedRpcError(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				error: { code: PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR, message: 'Upstream RPC request failed' }
			}),
			502
		);
		expect(upstream).toMatchObject({
			code: -32098,
			label: 'Upstream Error',
			message: 'Upstream RPC request failed'
		});
	});

	it('interpolates RPC_UPSTREAM_TIMEOUT_MS into the UPSTREAM_TIMEOUT (-32099) hint', () => {
		const decoded = extractDecodedRpcError(
			JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				error: { code: PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT, message: 'Upstream RPC timed out' }
			}),
			504
		);
		expect(decoded).toMatchObject({
			code: PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT,
			label: 'Upstream Timeout',
			message: 'Upstream RPC timed out',
			hint: `The upstream node did not respond within the ${Math.round(RPC_UPSTREAM_TIMEOUT_MS / 1000)}s gateway timeout.`
		});
	});

	it('requires httpStatus >= 400 before applying gateway labels or origin-denied handling', () => {
		for (const code of [PYLON_RPC_ERROR_CODES.UNAUTHORIZED, PYLON_RPC_ERROR_CODES.ORIGIN_DENIED]) {
			const decoded = extractDecodedRpcError(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					error: { code, message: 'Upstream custom error' }
				}),
				200,
				{ consoleOrigin: 'http://127.0.0.1:5173' }
			);
			expect(decoded).toEqual({
				code,
				label: `Error ${code}`,
				message: 'Upstream custom error',
				hint: 'Inspect the response body below for details.'
			});
			expect(decoded?.reason).toBeUndefined();
		}
	});

	it('does not mislabel upstream parano1d v2.1.0 codes at HTTP 200 as Pylon gateway errors', () => {
		const upstreamCases: Array<{ code: number; message: string }> = [
			{ code: -32001, message: 'mining credential is restricted to getBlockTemplate and submitBlock' },
			{ code: -32002, message: 'operator credential is restricted to the accounting and payout allowlist' },
			{ code: -32003, message: 'RPC request is missing an authenticated access scope' },
			{ code: -32011, message: 'InputLimitExceeded' },
			{ code: -32041, message: 'native planning State changed; prepare the operation again' }
		];

		for (const tc of upstreamCases) {
			const decoded = extractDecodedRpcError(
				JSON.stringify({
					jsonrpc: '2.0',
					id: 1,
					error: { code: tc.code, message: tc.message }
				}),
				200,
				{ consoleOrigin: 'http://127.0.0.1:5173' }
			);
			expect(decoded).toEqual({
				code: tc.code,
				label: `Error ${tc.code}`,
				message: tc.message,
				hint: 'Inspect the response body below for details.'
			});
			expect(decoded?.reason).toBeUndefined();
		}
	});
});
