import {
	MICRONOID_PER_NOID,
	MAX_NODE_TTL_HOURS,
	MIN_NODE_TTL_HOURS,
	NOID_DECIMALS,
	validateTtlHours,
	type HealthResponse,
	type NodeStatus,
	type NodeStatusResponse
} from '@noid-cloud/shared';

export const ACTIVE_NODE_STORAGE_KEY = 'noid-cloud:active-node';
export const TTL_PRESETS = [1, 6, 24, 72] as const;

export interface ActiveNodeSession {
	nodeId: string;
	rpcUrl: string;
	token: string;
	expiresAt: string;
}

export interface CountdownState {
	label: string;
	remainingMs: number;
	expired: boolean;
	urgent: boolean;
}

export type StatusTone = 'emerald' | 'amber' | 'rose' | 'zinc' | 'sky';
export type StatusIcon = 'check' | 'spinner' | 'pulse' | 'warning' | 'stop';

export interface StatusDisplay {
	label: string;
	tone: StatusTone;
	icon: StatusIcon;
	description: string;
}

export interface RpcPlaygroundPreset {
	id: string;
	label: string;
	method: string;
	description: string;
	payload: string;
}

export const RPC_PLAYGROUND_PRESETS: readonly RpcPlaygroundPreset[] = [
	{
		id: 'getContractProtocol',
		label: 'getContractProtocol',
		method: 'paranoid_getContractProtocol',
		description: 'Fetch active contract protocol version and parameters.',
		payload: JSON.stringify(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'paranoid_getContractProtocol',
				params: []
			},
			null,
			2
		)
	},
	{
		id: 'getChainInfo',
		label: 'getChainInfo',
		method: 'paranoid_getChainInfo',
		description: 'Read current chain height, peer count, and sync status.',
		payload: JSON.stringify(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'paranoid_getChainInfo',
				params: []
			},
			null,
			2
		)
	},
	{
		id: 'prepareNativeIntent',
		label: 'prepareNativeIntent',
		method: 'paranoid_prepareNativeIntent',
		description: 'Prepare a native intent. Param 0 must be an encoded intent string.',
		payload: JSON.stringify(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'paranoid_prepareNativeIntent',
				params: ['<native-intent-payload>']
			},
			null,
			2
		)
	},
	{
		id: 'batchDemo',
		label: 'Batch (2 calls)',
		method: 'batch',
		description: 'Execute paranoid_getChainInfo and paranoid_getContractProtocol in one batch.',
		payload: JSON.stringify(
			[
				{ jsonrpc: '2.0', id: 1, method: 'paranoid_getChainInfo', params: [] },
				{ jsonrpc: '2.0', id: 2, method: 'paranoid_getContractProtocol', params: [] }
			],
			null,
			2
		)
	}
] as const;

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function groupDigitsWithCommas(digits: string): string {
	return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function normalizeUnsignedIntegerString(raw: string | null | undefined): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return null;
	return trimmed;
}

/**
 * Formats an unsigned integer μNOID decimal string as NOID using pure `BigInt` math.
 * Zero floating-point conversion occurs so full `u64` precision is preserved.
 */
export function formatMicronoidAsNoid(balanceMicronoid: string | null | undefined): string {
	const normalized = normalizeUnsignedIntegerString(balanceMicronoid);
	if (normalized === null) return '—';

	const amount = BigInt(normalized);
	const whole = amount / MICRONOID_PER_NOID;
	const fractional = amount % MICRONOID_PER_NOID;
	const groupedWhole = groupDigitsWithCommas(whole.toString());

	if (fractional === 0n) {
		return `${groupedWhole} NOID`;
	}

	const fractionalDigits = fractional.toString().padStart(NOID_DECIMALS, '0').replace(/0+$/, '');
	return `${groupedWhole}.${fractionalDigits} NOID`;
}

/**
 * Formats an unsigned integer μNOID decimal string with comma grouping using pure string math.
 */
export function formatMicronoidRaw(balanceMicronoid: string | null | undefined): string {
	const normalized = normalizeUnsignedIntegerString(balanceMicronoid);
	if (normalized === null) return '—';

	const canonical = normalized.replace(/^0+(?=\d)/, '');
	return `${groupDigitsWithCommas(canonical)} μNOID`;
}

/**
 * Pretty-prints valid JSON without re-serializing parsed numbers, preserving exact `u64` digits.
 * Returns the original text untouched if it is not valid JSON.
 */
export function formatJsonLossless(rawText: string, indentUnit = '  '): string {
	const trimmed = rawText.trim();
	if (!trimmed) return rawText;
	try {
		JSON.parse(trimmed);
	} catch {
		return rawText;
	}

	let out = '';
	let depth = 0;
	let inString = false;
	let escaped = false;

	const writeIndent = () => {
		out += indentUnit.repeat(depth);
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (inString) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}

		if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
			continue;
		}

		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === '{' || ch === '[') {
			let j = i + 1;
			while (
				j < trimmed.length &&
				(trimmed[j] === ' ' || trimmed[j] === '\t' || trimmed[j] === '\n' || trimmed[j] === '\r')
			) {
				j++;
			}
			const closing = ch === '{' ? '}' : ']';
			if (j < trimmed.length && trimmed[j] === closing) {
				out += ch + closing;
				i = j;
			} else {
				depth++;
				out += ch + '\n';
				writeIndent();
			}
		} else if (ch === '}' || ch === ']') {
			depth = Math.max(0, depth - 1);
			out += '\n';
			writeIndent();
			out += ch;
		} else if (ch === ',') {
			out += ',\n';
			writeIndent();
		} else if (ch === ':') {
			out += ': ';
		} else {
			out += ch;
		}
	}

	return out;
}

/**
 * Safely parses a stored `sessionStorage` JSON string into an `ActiveNodeSession`.
 * Returns `null` if the payload is missing, malformed, or incomplete.
 */
export function parseActiveNodeSession(raw: string | null): ActiveNodeSession | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		if (
			!isNonEmptyString(record.nodeId) ||
			!isNonEmptyString(record.rpcUrl) ||
			!isNonEmptyString(record.token) ||
			!isNonEmptyString(record.expiresAt)
		) {
			return null;
		}
		return {
			nodeId: record.nodeId,
			rpcUrl: record.rpcUrl,
			token: record.token,
			expiresAt: record.expiresAt
		};
	} catch {
		return null;
	}
}

/**
 * Formats the remaining TTL until `expiresAt` as `HH:MM:SS` (supporting values >= 24h, e.g. `72:00:00`).
 */
export function formatCountdown(expiresAt: string, nowMs: number = Date.now()): CountdownState {
	const expiryMs = Date.parse(expiresAt);
	if (!Number.isFinite(expiryMs)) {
		return { label: '--:--:--', remainingMs: 0, expired: false, urgent: false };
	}

	const diff = expiryMs - nowMs;
	if (diff <= 0) {
		return { label: '00:00:00', remainingMs: 0, expired: true, urgent: true };
	}

	const totalSeconds = Math.floor(diff / 1000);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;

	const hh = String(hours).padStart(2, '0');
	const mm = String(minutes).padStart(2, '0');
	const ss = String(seconds).padStart(2, '0');

	return {
		label: `${hh}:${mm}:${ss}`,
		remainingMs: diff,
		expired: false,
		urgent: diff < 60 * 60 * 1000
	};
}

/**
 * Formats an ISO timestamp for readable display in the user's locale.
 */
export function formatTimestamp(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return iso;
	return new Date(ms).toLocaleString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		timeZoneName: 'short'
	});
}

/**
 * Formats a nullable numeric metric (block height, peer count, or request count).
 */
export function formatMetric(value: number | null | undefined): string {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return '—';
	}
	return value.toLocaleString();
}

/**
 * Normalizes an optional API base URL by trimming whitespace and stripping trailing slashes.
 */
export function normalizeApiBaseUrl(raw?: string): string {
	if (!raw) return '';
	return raw.trim().replace(/\/+$/, '');
}

/**
 * Builds an API URL using an optional `VITE_API_BASE_URL` override (same-origin relative by default).
 */
export function buildApiUrl(path: string, apiBaseUrl?: string): string {
	const normalizedBase = normalizeApiBaseUrl(apiBaseUrl);
	const normalizedPath = path.startsWith('/') ? path : `/${path}`;
	return `${normalizedBase}${normalizedPath}`;
}

/**
 * Resolves a node `rpcUrl` to a full absolute URL suitable for Clause IDE, SDKs, and `curl`.
 * Preserves already-absolute URLs as returned by the control plane.
 */
export function resolveAbsoluteRpcUrl(
	rpcUrl: string,
	origin?: string,
	apiBaseUrl?: string
): string {
	const trimmed = rpcUrl.trim();
	if (/^https?:\/\//i.test(trimmed)) {
		return trimmed;
	}
	const base = normalizeApiBaseUrl(apiBaseUrl) || normalizeApiBaseUrl(origin);
	if (!base) {
		return trimmed;
	}
	return `${base}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
}

/**
 * Escapes a value for safe single-quoted inclusion in POSIX shells.
 */
export function escapeShellSingleQuoted(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds a copyable `curl` snippet calling `paranoid_getContractProtocol`.
 */
export function buildCurlSnippet(rpcUrl: string, token: string): string {
	const payload = '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}';
	return [
		`curl -sS -X POST ${escapeShellSingleQuoted(rpcUrl)} \\`,
		`  -H ${escapeShellSingleQuoted(`Authorization: Bearer ${token}`)} \\`,
		`  -H 'Content-Type: application/json' \\`,
		`  -d '${payload}'`
	].join('\n');
}

/**
 * Builds a copyable TypeScript `fetch` snippet calling `paranoid_getContractProtocol`.
 * Reads the response as text to preserve lossless `u64` integer values.
 */
export function buildTypeScriptSnippet(rpcUrl: string, token: string): string {
	return [
		`const res = await fetch(${JSON.stringify(rpcUrl)}, {`,
		`  method: 'POST',`,
		`  headers: {`,
		`    Authorization: ${JSON.stringify(`Bearer ${token}`)},`,
		`    'Content-Type': 'application/json',`,
		`  },`,
		`  body: JSON.stringify({`,
		`    jsonrpc: '2.0',`,
		`    id: 1,`,
		`    method: 'paranoid_getContractProtocol',`,
		`    params: [],`,
		`  }),`,
		`});`,
		`const rawJson = await res.text();`,
		`console.log(res.status, rawJson);`
	].join('\n');
}

/**
 * Derives the Sync State card label from the latest `/status` payload and destroyed flag.
 */
export function getSyncStateLabel(
	nodeStatus: NodeStatusResponse | null,
	nodeGone: boolean
): string {
	if (nodeGone) return 'Destroyed';
	if (nodeStatus?.status === 'error') return 'Error';
	if (nodeStatus === null || nodeStatus.status === 'provisioning') return 'Provisioning';
	if (nodeStatus.synced) return 'Synced';
	if (nodeStatus.blockHeight === null && nodeStatus.peers === null) return 'Initializing';
	return 'Syncing';
}

/**
 * Maps canonical `NodeStatus`, `synced`, and optional chain metrics to badge text, tone, icon,
 * and an accurate status description.
 */
export function getStatusDisplay(
	status: NodeStatus,
	synced: boolean,
	blockHeight?: number | null,
	peers?: number | null
): StatusDisplay {
	switch (status) {
		case 'provisioning':
			return {
				label: 'Provisioning',
				tone: 'amber',
				icon: 'spinner',
				description: 'Container is starting up.'
			};
		case 'running':
			if (synced) {
				return {
					label: 'Synced',
					tone: 'emerald',
					icon: 'check',
					description: 'Node is synced and ready.'
				};
			}
			if (blockHeight === null && peers === null) {
				return {
					label: 'Running',
					tone: 'sky',
					icon: 'pulse',
					description:
						'Node is initializing (first boot can take ~1 minute before RPC responds).'
				};
			}
			return {
				label: 'Running',
				tone: 'sky',
				icon: 'pulse',
				description: 'Node is syncing with peers (RPC derivation is available now).'
			};
		case 'error':
			return {
				label: 'Error',
				tone: 'rose',
				icon: 'warning',
				description: 'Node reported a runtime or upstream RPC error.'
			};
		case 'destroyed':
			return {
				label: 'Destroyed',
				tone: 'zinc',
				icon: 'stop',
				description: 'This node has been destroyed and its volume removed.'
			};
	}
}

/**
 * Detects whether the control plane appears to be running in mock mode from `/health`.
 */
export function isMockMode(health: HealthResponse | null): boolean {
	if (!health?.hardwareCheckMessage) return false;
	return /(?:^|[^a-z0-9])mock(?:[^a-z0-9]|$)/i.test(health.hardwareCheckMessage);
}

/**
 * Parses a safe download filename from `Content-Disposition`, with a deterministic fallback.
 */
export function extractBackupFilename(
	contentDisposition: string | null,
	nodeId: string,
	includeWallet: boolean
): string {
	if (contentDisposition) {
		const utf8Match = contentDisposition.match(/filename\*=UTF-8''([^;\s]+)/i);
		if (utf8Match?.[1]) {
			try {
				const decoded = sanitizeFilename(decodeURIComponent(utf8Match[1]));
				if (decoded) return decoded;
			} catch {
				// Fall through to plain filename or default
			}
		}
		const plainMatch = contentDisposition.match(/filename="([^"]+)"|filename=([^;\s]+)/i);
		const candidate = plainMatch?.[1] ?? plainMatch?.[2];
		if (candidate) {
			const sanitized = sanitizeFilename(candidate);
			if (sanitized) return sanitized;
		}
	}
	const safeId = sanitizeFilename(nodeId) || 'node';
	const suffix = includeWallet ? '-with-wallet' : '';
	return `noid-node-${safeId}${suffix}.tar.gz`;
}

function sanitizeFilename(raw: string): string {
	return raw
		.replace(/[\r\n\0]/g, '')
		.replace(/[/\\]/g, '')
		.trim();
}

/**
 * Validates raw user input for the TTL hours numeric field using shared contract bounds.
 */
export function validateTtlInput(raw: string): {
	valid: boolean;
	value: number | null;
	error: string | null;
} {
	const trimmed = raw.trim();
	if (!trimmed) {
		return {
			valid: false,
			value: null,
			error: `Enter a whole number between ${MIN_NODE_TTL_HOURS} and ${MAX_NODE_TTL_HOURS}.`
		};
	}
	if (!/^\d+$/.test(trimmed)) {
		return {
			valid: false,
			value: null,
			error: `TTL must be a whole number of hours (${MIN_NODE_TTL_HOURS}–${MAX_NODE_TTL_HOURS}).`
		};
	}
	const parsed = Number(trimmed);
	const result = validateTtlHours(parsed);
	if (!result.ok) {
		return { valid: false, value: null, error: result.error };
	}
	return { valid: true, value: result.ttlHours, error: null };
}
