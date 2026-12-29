import {
	JSON_RPC_ERROR_CODES,
	MAX_RPC_ALLOWED_ORIGINS,
	MAX_RPC_BATCH_SIZE,
	MAX_RPC_BODY_BYTES,
	PYLON_RPC_ERROR_CODES,
	RPC_UPSTREAM_TIMEOUT_MS,
	SHARED_CONTRACT_RPC_METHODS,
	SHARED_READ_CHAIN_RPC_METHODS,
	SHARED_READ_NATIVE_RPC_METHODS,
	SHARED_TX_INTENT_RPC_METHODS,
	validateRpcAllowedOrigins,
	type ValidateRpcAllowedOriginsResult
} from '@noid-cloud/shared';
import { escapeShellSingleQuoted } from './format';

export type ConsoleView = 'overview' | 'rpc-api' | 'dedicated' | 'playground' | 'plans';
export type PlaygroundTarget = 'rpc-api' | 'dedicated';

export interface AllowlistCategory {
	id: 'chain' | 'native' | 'contracts' | 'tx-intent';
	label: string;
	methods: readonly string[];
}

export const SHARED_RPC_ALLOWLIST_CATEGORIES: readonly AllowlistCategory[] = [
	{
		id: 'chain',
		label: 'Chain & Read',
		methods: SHARED_READ_CHAIN_RPC_METHODS
	},
	{
		id: 'native',
		label: 'Native Assets',
		methods: SHARED_READ_NATIVE_RPC_METHODS
	},
	{
		id: 'contracts',
		label: 'Contracts',
		methods: SHARED_CONTRACT_RPC_METHODS
	},
	{
		id: 'tx-intent',
		label: 'Tx Intent',
		methods: SHARED_TX_INTENT_RPC_METHODS
	}
] as const;

export function truncateNodeId(nodeId: string): string {
	const trimmed = nodeId.trim();
	if (trimmed.length <= 16) return trimmed;
	return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export function formatBytesCompact(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
	if (bytes >= 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
	}
	if (bytes >= 1024) {
		return `${(bytes / 1024).toFixed(1)} KiB`;
	}
	return `${Math.round(bytes)} B`;
}

export interface RpcPayloadInspection {
	valid: boolean;
	isBatch: boolean;
	count: number;
	bytes: number;
	overBytes: boolean;
	overBatch: boolean;
	emptyBatch: boolean;
	methods: string[];
}

const utf8Encoder = new TextEncoder();

export function inspectRpcPayload(raw: string): RpcPayloadInspection {
	const bytes = utf8Encoder.encode(raw).byteLength;
	const overBytes = bytes > MAX_RPC_BODY_BYTES;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (Array.isArray(parsed)) {
			const methods: string[] = [];
			for (const item of parsed) {
				if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
					const method = (item as Record<string, unknown>).method;
					if (typeof method === 'string' && method.trim().length > 0) {
						methods.push(method);
					}
				}
			}
			return {
				valid: true,
				isBatch: true,
				count: parsed.length,
				bytes,
				overBytes,
				overBatch: parsed.length > MAX_RPC_BATCH_SIZE,
				emptyBatch: parsed.length === 0,
				methods
			};
		}

		const methods: string[] = [];
		if (typeof parsed === 'object' && parsed !== null) {
			const method = (parsed as Record<string, unknown>).method;
			if (typeof method === 'string' && method.trim().length > 0) {
				methods.push(method);
			}
		}

		return {
			valid: true,
			isBatch: false,
			count: 1,
			bytes,
			overBytes,
			overBatch: false,
			emptyBatch: false,
			methods
		};
	} catch {
		return {
			valid: false,
			isBatch: false,
			count: 1,
			bytes,
			overBytes,
			overBatch: false,
			emptyBatch: false,
			methods: []
		};
	}
}

export function buildCurlFromPayload(rpcUrl: string, token: string, rawBody: string): string {
	const compactBody = rawBody.trim() || '{}';
	return [
		`curl -sS -X POST ${escapeShellSingleQuoted(rpcUrl)} \\`,
		`  -H ${escapeShellSingleQuoted(`Authorization: Bearer ${token}`)} \\`,
		`  -H 'Content-Type: application/json' \\`,
		`  -d ${escapeShellSingleQuoted(compactBody)}`
	].join('\n');
}

/**
 * Parses a newline- and/or comma-separated Allowed Origins textarea string and validates it
 * with the shared `validateRpcAllowedOrigins` helper so client checks match the server 1:1.
 */
export function parseRpcAllowedOriginsInput(raw: string): ValidateRpcAllowedOriginsResult {
	const entries = raw
		.split(/[\r\n,]+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	if (entries.length === 0) {
		return { ok: true, origins: [] };
	}
	return validateRpcAllowedOrigins(entries);
}

/**
 * Formats an `allowedOrigins` array for multi-line textarea editing (one origin per line).
 */
export function formatRpcAllowedOriginsInput(origins: readonly string[]): string {
	return origins.join('\n');
}

export function getRpcAllowedOriginsSummary(origins: readonly string[]): string {
	if (origins.length === 0) return 'Any origin';
	if (origins.length === 1) return '1 origin';
	return `${origins.length} / ${MAX_RPC_ALLOWED_ORIGINS} origins`;
}

export interface DecodedRpcError {
	code: number | null;
	label: string;
	message: string;
	hint: string;
	reason?: 'origin-denied';
}

export interface DecodeRpcErrorOptions {
	consoleOrigin?: string;
}

const STANDARD_ERROR_CODE_META: Record<number, { label: string; hint: string }> = {
	[JSON_RPC_ERROR_CODES.PARSE_ERROR]: {
		label: 'Parse Error',
		hint: 'The request body is not valid JSON.'
	},
	[JSON_RPC_ERROR_CODES.INVALID_REQUEST]: {
		label: 'Invalid Request',
		hint: 'Check jsonrpc: "2.0", method, params, and batch limits (1–20 calls).'
	},
	[JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND]: {
		label: 'Method Not Found',
		hint: 'The upstream parano1d node does not recognize this RPC method.'
	},
	[JSON_RPC_ERROR_CODES.INVALID_PARAMS]: {
		label: 'Invalid Params',
		hint: 'One or more method parameters failed validation.'
	},
	[JSON_RPC_ERROR_CODES.INTERNAL_ERROR]: {
		label: 'Internal Error',
		hint: 'The upstream node encountered an internal error.'
	}
};

const GATEWAY_ERROR_CODE_META: Record<number, { label: string; hint: string }> = {
	[PYLON_RPC_ERROR_CODES.UNAUTHORIZED]: {
		label: 'Unauthorized',
		hint: 'Provide a valid, active API key in Authorization: Bearer <key>.'
	},
	[PYLON_RPC_ERROR_CODES.PAYMENT_REQUIRED]: {
		label: 'Payment Required',
		hint: 'This dedicated node is suspended and returns HTTP 402 until reactivated.'
	},
	[PYLON_RPC_ERROR_CODES.FORBIDDEN_METHOD]: {
		label: 'Forbidden Method',
		hint: 'This method is blocked by the gateway allowlist/denylist.'
	},
	[PYLON_RPC_ERROR_CODES.PAYLOAD_TOO_LARGE]: {
		label: 'Payload Too Large',
		hint: `Request or response exceeded ${formatBytesCompact(MAX_RPC_BODY_BYTES)}.`
	},
	[PYLON_RPC_ERROR_CODES.RATE_LIMITED]: {
		label: 'Rate Limited',
		hint: 'Wait for the sliding 60s window to reset. Batch calls charge batch.length tokens on RPC API.'
	},
	[PYLON_RPC_ERROR_CODES.NODE_UNAVAILABLE]: {
		label: 'Node Unavailable',
		hint: 'No healthy or ready upstream node is available to fulfill this request.'
	},
	[PYLON_RPC_ERROR_CODES.UPSTREAM_ERROR]: {
		label: 'Upstream Error',
		hint: 'Failed to reach the upstream node or read a valid bounded response.'
	},
	[PYLON_RPC_ERROR_CODES.UPSTREAM_TIMEOUT]: {
		label: 'Upstream Timeout',
		hint: `The upstream node did not respond within the ${Math.round(RPC_UPSTREAM_TIMEOUT_MS / 1000)}s gateway timeout.`
	}
};

function isOriginDeniedRpcError(code: number | null, httpStatus: number): boolean {
	return httpStatus >= 400 && code === PYLON_RPC_ERROR_CODES.ORIGIN_DENIED;
}

function buildOriginDeniedHint(consoleOrigin?: string): string {
	const originClause = consoleOrigin?.trim()
		? `Pylon's console origin (${consoleOrigin.trim()})`
		: "Pylon's console origin";
	return `This API key's Allowed Origins don't include ${originClause}. Add that origin or clear restrictions in RPC API (for Pro keys) or Dedicated Node → Settings → Allowed RPC Origins (for Dedicated keys).`;
}

function readErrorFromObject(
	value: unknown,
	httpStatus: number,
	options?: DecodeRpcErrorOptions
): DecodedRpcError | null {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const errorField = (value as Record<string, unknown>).error;
	if (typeof errorField === 'string' && errorField.trim().length > 0) {
		return {
			code: null,
			label: 'Gateway Error',
			message: errorField.trim(),
			hint: 'Check node status, authentication, and request payload.'
		};
	}
	if (typeof errorField !== 'object' || errorField === null || Array.isArray(errorField)) {
		return null;
	}
	const errObj = errorField as Record<string, unknown>;
	const code = typeof errObj.code === 'number' ? errObj.code : null;
	const message = typeof errObj.message === 'string' ? errObj.message : 'JSON-RPC error returned.';
	if (isOriginDeniedRpcError(code, httpStatus)) {
		return {
			code,
			label: 'Origin Not Allowed',
			message,
			hint: buildOriginDeniedHint(options?.consoleOrigin),
			reason: 'origin-denied'
		};
	}
	const meta =
		code !== null
			? (STANDARD_ERROR_CODE_META[code] ??
				(httpStatus >= 400 ? GATEWAY_ERROR_CODE_META[code] : undefined))
			: undefined;
	return {
		code,
		label: meta?.label ?? (code !== null ? `Error ${code}` : 'JSON-RPC Error'),
		message,
		hint: meta?.hint ?? 'Inspect the response body below for details.'
	};
}

export function extractDecodedRpcError(
	bodyText: string,
	httpStatus: number,
	options?: DecodeRpcErrorOptions
): DecodedRpcError | null {
	const trimmed = bodyText.trim();
	if (!trimmed) {
		return httpStatus >= 400
			? {
					code: null,
					label: `HTTP ${httpStatus}`,
					message: 'Empty error response returned.',
					hint: 'Inspect your endpoint, API key, and gateway status.'
				}
			: null;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (Array.isArray(parsed)) {
			for (const entry of parsed) {
				const found = readErrorFromObject(entry, httpStatus, options);
				if (found) return found;
			}
			return null;
		}
		return readErrorFromObject(parsed, httpStatus, options);
	} catch {
		return httpStatus >= 400
			? {
					code: null,
					label: `HTTP ${httpStatus}`,
					message: trimmed.slice(0, 200),
					hint: 'The server returned a non-JSON error body.'
				}
			: null;
	}
}
