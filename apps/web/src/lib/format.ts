import {
	MICRONOID_PER_NOID,
	NOID_DECIMALS,
	stripTrailingSlashes,
	type NodeStatus,
	type NodeStatusResponse,
	type PublicNodeSummary,
	type SharedPoolStatusResponse
} from '@noid-cloud/shared';

export const ACTIVE_NODE_STORAGE_KEY = 'noid-cloud:active-node';

/**
 * Tab-scoped per-node RPC bearer token record held in browser tab memory (never `localStorage`/`sessionStorage`).
 */
export interface ActiveNodeSession {
	nodeId: string;
	rpcUrl: string;
	token: string;
	paidUntil?: string;
}

/**
 * Public node record merged with any matching tab-scoped plaintext RPC bearer token.
 */
export interface ActiveNodeContext extends PublicNodeSummary {
	rpcToken: string | null;
}

export type StatusTone = 'emerald' | 'amber' | 'rose' | 'zinc' | 'sky';
export type StatusIcon = 'check' | 'spinner' | 'pulse' | 'warning' | 'stop' | 'lock';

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
		description:
			'Prepare a client-authorized native intent with [owner, canonicalNativeRequest, expectedParentHash | null]. Field order in canonicalNativeRequest affects the BLAKE3 plan_id.',
		payload: JSON.stringify(
			{
				jsonrpc: '2.0',
				id: 1,
				method: 'paranoid_prepareNativeIntent',
				params: [
					'o1...',
					{
						action: 'transfer_token',
						asset_id: '<64-hex>',
						units: '<base-unit-string>',
						recipient: 'o1...'
					},
					null
				]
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

	const parts: string[] = [];
	let depth = 0;
	let inString = false;
	let escaped = false;
	let chunkStart = 0;

	const flushChunk = (end: number) => {
		if (end > chunkStart) {
			parts.push(trimmed.slice(chunkStart, end));
		}
	};

	const pushIndent = () => {
		if (depth > 0) {
			parts.push(indentUnit.repeat(depth));
		}
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (inString) {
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
			flushChunk(i);
			chunkStart = i + 1;
			continue;
		}

		if (ch === '"') {
			inString = true;
		} else if (ch === '{' || ch === '[') {
			flushChunk(i);
			let j = i + 1;
			while (
				j < trimmed.length &&
				(trimmed[j] === ' ' || trimmed[j] === '\t' || trimmed[j] === '\n' || trimmed[j] === '\r')
			) {
				j++;
			}
			const closing = ch === '{' ? '}' : ']';
			if (j < trimmed.length && trimmed[j] === closing) {
				parts.push(ch + closing);
				i = j;
			} else {
				depth++;
				parts.push(ch + '\n');
				pushIndent();
			}
			chunkStart = i + 1;
		} else if (ch === '}' || ch === ']') {
			flushChunk(i);
			depth = Math.max(0, depth - 1);
			parts.push('\n');
			pushIndent();
			parts.push(ch);
			chunkStart = i + 1;
		} else if (ch === ',') {
			flushChunk(i);
			parts.push(',\n');
			pushIndent();
			chunkStart = i + 1;
		} else if (ch === ':') {
			flushChunk(i);
			parts.push(': ');
			chunkStart = i + 1;
		}
	}

	flushChunk(trimmed.length);
	return parts.join('');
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
			!isNonEmptyString(record.token)
		) {
			return null;
		}
		const result: ActiveNodeSession = {
			nodeId: record.nodeId,
			rpcUrl: record.rpcUrl,
			token: record.token
		};
		if (isNonEmptyString(record.paidUntil)) {
			result.paidUntil = record.paidUntil;
		}
		return result;
	} catch {
		return null;
	}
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
 * Formats an ISO timestamp as a concise calendar date (e.g., `Jan 24, 2027`).
 */
export function formatDate(iso: string | null | undefined): string {
	if (!iso) return '—';
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return iso;
	return new Date(ms).toLocaleDateString(undefined, {
		year: 'numeric',
		month: 'short',
		day: 'numeric'
	});
}

/**
 * Calculates the ISO deletion deadline after a node is suspended for `graceDays`.
 */
export function computeGraceDeletionDate(
	suspendedAt: string | null | undefined,
	graceDays: number
): string | null {
	if (!suspendedAt || !Number.isFinite(graceDays)) return null;
	const suspendedMs = Date.parse(suspendedAt);
	if (!Number.isFinite(suspendedMs)) return null;
	return new Date(suspendedMs + graceDays * 86_400_000).toISOString();
}

/**
 * Formats a billing event type slug into a clean title-cased label.
 */
export function formatBillingEventType(eventType: string): string {
	const trimmed = eventType.trim();
	if (!trimmed) return 'Event';
	return trimmed
		.replace(/[_.-]+/g, ' ')
		.replace(/\b\w/g, (ch) => ch.toUpperCase());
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
	return stripTrailingSlashes(raw.trim());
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
 * Builds a copyable `curl` snippet calling `paranoid_getContractProtocol` against `/v1/rpc`.
 */
export function buildSharedRpcCurlSnippet(rpcUrl: string, apiKey: string): string {
	return buildCurlSnippet(rpcUrl, apiKey);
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
 * Builds a copyable TypeScript `fetch()` streaming snippet for `GET /v1/stream` (SSE).
 * Standard browser `EventSource` cannot send `Authorization` headers and will receive HTTP 401.
 */
export function buildStreamFetchSnippet(streamUrl: string, apiKey: string): string {
	return [
		`// EventSource cannot send Authorization headers (it hits 401); use fetch() streaming instead.`,
		`const controller = new AbortController();`,
		`const res = await fetch(${JSON.stringify(streamUrl)}, {`,
		`  method: 'GET',`,
		`  headers: {`,
		`    Authorization: ${JSON.stringify(`Bearer ${apiKey}`)},`,
		`    Accept: 'text/event-stream',`,
		`    // 'Last-Event-ID': lastEventId,`,
		`  },`,
		`  signal: controller.signal,`,
		`});`,
		`if (!res.ok || !res.body) throw new Error(\`Stream failed: \${res.status}\`);`,
		`const reader = res.body.getReader();`,
		`const decoder = new TextDecoder();`,
		`let buffer = '';`,
		`while (true) {`,
		`  const { value, done } = await reader.read();`,
		`  if (done) break;`,
		`  buffer += decoder.decode(value, { stream: true });`,
		`  const frames = buffer.split('\\n\\n');`,
		`  buffer = frames.pop() ?? '';`,
		`  for (const frame of frames) {`,
		`    if (!frame || frame.startsWith(':')) continue;`,
		`    console.log(frame);`,
		`  }`,
		`}`
	].join('\n');
}

/**
 * Derives the Sync State card label from the latest `/status` payload and deleted flag.
 */
export function getSyncStateLabel(
	nodeStatus: NodeStatusResponse | null,
	nodeGone: boolean
): string {
	if (nodeGone || nodeStatus?.status === 'deleted') return 'Deleted';
	if (nodeStatus?.status === 'suspended') return 'Suspended';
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
				description: 'Dedicated container is starting up.'
			};
		case 'active':
			if (synced) {
				return {
					label: 'Dedicated · Active',
					tone: 'emerald',
					icon: 'check',
					description: 'Node is synced and ready.'
				};
			}
			if (blockHeight === null && peers === null) {
				return {
					label: 'Dedicated · Active',
					tone: 'sky',
					icon: 'pulse',
					description:
						'Node is initializing (first boot can take ~1–2 minutes before RPC responds).'
				};
			}
			return {
				label: 'Dedicated · Active',
				tone: 'sky',
				icon: 'pulse',
				description: 'Node is syncing with peers (RPC derivation is available now).'
			};
		case 'suspended':
			return {
				label: 'Suspended · Payment Required',
				tone: 'amber',
				icon: 'lock',
				description: 'Container stopped — wallet and identity keys are sealed with AES-256-GCM at rest.'
			};
		case 'deleted':
			return {
				label: 'Deleted',
				tone: 'zinc',
				icon: 'stop',
				description: 'This node has been deleted and its volume removed.'
			};
	}
}

/**
 * Maps a shared pool status response (or `null` before first poll) to badge label, tone, and icon.
 */
export function getSharedPoolStatusDisplay(status: SharedPoolStatusResponse | null): {
	label: string;
	tone: StatusTone;
	icon: StatusIcon;
} {
	if (status === null) {
		return { label: 'Checking pool…', tone: 'zinc', icon: 'pulse' };
	}

	const tipSuffix =
		status.highestTip !== null ? ` · Tip #${status.highestTip.toLocaleString()}` : '';

	switch (status.status) {
		case 'healthy':
			return {
				label: `Healthy · ${status.healthyNodes}/${status.totalNodes} nodes${tipSuffix}`,
				tone: 'emerald',
				icon: 'check'
			};
		case 'degraded':
			return {
				label: `Degraded · ${status.healthyNodes}/${status.totalNodes} nodes${tipSuffix}`,
				tone: 'amber',
				icon: 'warning'
			};
		case 'syncing':
			return {
				label: `Syncing · ${status.healthyNodes}/${status.totalNodes} nodes${tipSuffix}`,
				tone: 'sky',
				icon: 'pulse'
			};
		case 'unavailable':
			return {
				label: `Unavailable · 0/${status.totalNodes} nodes`,
				tone: 'rose',
				icon: 'stop'
			};
	}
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

export function sanitizeFilename(raw: string): string {
	return raw
		.replace(/[\r\n\0]/g, '')
		.replace(/[/\\"]/g, '')
		.replace(/\.\.+/g, '')
		.trim()
		.replace(/^\.+/, '')
		.trim();
}
