import type {
	AccountResponse,
	CreateNodeRequest,
	CreateNodeResponse,
	CreateSharedApiKeyResponse,
	HealthResponse,
	ListSharedApiKeysResponse,
	LocalAuthResponse,
	NodeLogsResponse,
	NodePlan,
	NodeStatusResponse,
	PublicNodeSummary,
	RevokeSharedApiKeyResponse,
	RotateTokenResponse,
	SharedApiKeySummary,
	SharedPoolStatusResponse
} from '@noid-cloud/shared';
import { buildApiUrl, extractBackupFilename } from './format';

const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';

export class ApiError extends Error {
	readonly status: number;
	readonly serverMessage: string | undefined;

	constructor(status: number, message: string, serverMessage?: string) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.serverMessage = serverMessage;
	}
}

async function readServerErrorMessage(response: Response): Promise<string | undefined> {
	const contentType = response.headers.get('content-type') ?? '';
	if (contentType.includes('application/json')) {
		try {
			const data: unknown = await response.json();
			if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
				const record = data as Record<string, unknown>;
				if (typeof record.error === 'string' && record.error.trim().length > 0) {
					return record.error.trim();
				}
				if (typeof record.message === 'string' && record.message.trim().length > 0) {
					return record.message.trim();
				}
			}
		} catch {
			return undefined;
		}
		return undefined;
	}
	try {
		const text = (await response.text()).trim();
		return text.length > 0 && text.length <= 240 ? text : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Formats a clear, actionable message for dedicated node deployment failures.
 */
export function mapCreateNodeError(status: number, serverMessage?: string): string {
	switch (status) {
		case 401:
			return serverMessage
				? `Unauthorized: ${serverMessage}`
				: 'Your session has expired. Please sign in again.';
		case 402:
			return serverMessage
				? `Payment required: ${serverMessage}`
				: 'Payment is required before deploying or reactivating a node.';
		case 409:
			return serverMessage
				? `Node already exists: ${serverMessage}`
				: 'This account already has an active or suspended node. Refreshing your console.';
		case 429:
			return serverMessage
				? `Rate limit reached: ${serverMessage}`
				: 'Too many deployment requests right now. Wait a moment and try again.';
		case 503:
			return serverMessage
				? `Service unavailable: ${serverMessage}`
				: 'All node slots are full or the host hardware check failed. Try again later.';
		case 400:
			return serverMessage
				? `Invalid request: ${serverMessage}`
				: 'Invalid node deployment configuration. Try again.';
		default:
			return serverMessage
				? `Deployment failed (HTTP ${status}): ${serverMessage}`
				: `Deployment failed with HTTP ${status}.`;
	}
}

function resolveFetch(fetchImpl?: typeof fetch): typeof fetch {
	return fetchImpl ?? globalThis.fetch;
}

function nowMilliseconds(): number {
	return typeof performance !== 'undefined' && typeof performance.now === 'function'
		? performance.now()
		: Date.now();
}

export interface ApiRequestOptions {
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}

export async function localRegister(
	email: string,
	password: string,
	options: ApiRequestOptions = {}
): Promise<LocalAuthResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/auth/register', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify({ email, password }),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while creating account.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Account registration failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as LocalAuthResponse;
}

export async function localLogin(
	email: string,
	password: string,
	options: ApiRequestOptions = {}
): Promise<LocalAuthResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/auth/login', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify({ email, password }),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while signing in.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Sign-in failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as LocalAuthResponse;
}

export async function localLogout(
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<void> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/auth/logout', options.apiBaseUrl ?? DEFAULT_API_BASE);
	try {
		await doFetch(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while signing out.');
	}
}

export async function fetchAccount(
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<AccountResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/account', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to load account details (/api/account).');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Failed to load account (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as AccountResponse;
}

export async function fetchHealth(options: ApiRequestOptions = {}): Promise<HealthResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/health', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: { Accept: 'application/json' },
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to reach the Pylon control plane (/health).');
	}

	// Control plane returns 503 with a JSON HealthResponse body when DB or hardware gate fails.
	try {
		const payload = (await response.json()) as HealthResponse;
		if (
			typeof payload === 'object' &&
			payload !== null &&
			typeof payload.activeNodes === 'number' &&
			typeof payload.maxNodes === 'number'
		) {
			return payload;
		}
	} catch {
		// Fall through to error
	}

	throw new ApiError(response.status, `Health check failed (HTTP ${response.status}).`);
}

export interface CreateNodeOptions extends ApiRequestOptions {
	plan?: NodePlan;
	label?: string;
}

export async function createNode(
	accessToken: string,
	options: CreateNodeOptions = {}
): Promise<CreateNodeResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/nodes', options.apiBaseUrl ?? DEFAULT_API_BASE);
	const body: CreateNodeRequest = {
		plan: options.plan ?? 'dedicated'
	};
	if (options.label?.trim()) {
		body.label = options.label.trim();
	}

	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify(body),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(
			0,
			'Network error while deploying node. Confirm the Pylon control plane is running and reachable.'
		);
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			mapCreateNodeError(response.status, serverMessage),
			serverMessage
		);
	}

	return (await response.json()) as CreateNodeResponse;
}

export async function fetchNodeStatus(
	nodeId: string,
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<NodeStatusResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}/status`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to reach status endpoint.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Status check failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as NodeStatusResponse;
}

export interface UpdateNodeAllowedOriginsResponse {
	node: PublicNodeSummary;
}

export async function updateNodeAllowedOrigins(
	nodeId: string,
	accessToken: string,
	allowedOrigins: string[],
	options: ApiRequestOptions = {}
): Promise<UpdateNodeAllowedOriginsResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}/origins`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'PATCH',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify({ allowedOrigins }),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while updating allowed RPC origins.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Failed to update allowed origins (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as UpdateNodeAllowedOriginsResponse;
}

export async function rotateNodeToken(
	nodeId: string,
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<RotateTokenResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}/rotate-token`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while rotating RPC bearer token.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Token rotation failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as RotateTokenResponse;
}

export async function fetchNodeLogs(
	nodeId: string,
	accessToken: string,
	tail: number = 100,
	options: ApiRequestOptions = {}
): Promise<NodeLogsResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const query = `?tail=${encodeURIComponent(String(tail))}`;
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}/logs${query}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to reach container logs endpoint.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Log fetch failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as NodeLogsResponse;
}

export interface SendNodeRpcResult {
	status: number;
	bodyText: string;
	ok: boolean;
	durationMs: number;
}

/**
 * Sends a raw JSON-RPC payload verbatim using the per-node RPC bearer token (never the user JWT)
 * and returns the raw response body text verbatim, preserving lossless `u64` integer values.
 */
export async function sendNodeRpc(
	rpcUrl: string,
	rpcToken: string,
	rawBody: string,
	options: ApiRequestOptions = {}
): Promise<SendNodeRpcResult> {
	const doFetch = resolveFetch(options.fetchImpl);
	const startedAt = nowMilliseconds();
	let response: Response;
	try {
		response = await doFetch(rpcUrl, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${rpcToken}`,
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: rawBody,
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while sending JSON-RPC request.');
	}

	const bodyText = await response.text();
	const durationMs = Math.max(0, Math.round(nowMilliseconds() - startedAt));
	return {
		status: response.status,
		bodyText,
		ok: response.ok,
		durationMs
	};
}

export interface DownloadBackupResult {
	blob: Blob;
	filename: string;
	includesWallet: boolean;
	isEmpty: boolean;
}

export interface DownloadBackupOptions extends ApiRequestOptions {
	/** Called as chunks arrive with the total number of bytes downloaded so far. */
	onProgress?: (loadedBytes: number) => void;
	/** Abort if no headers or bytes arrive within this many milliseconds (default 120s). */
	stallTimeoutMs?: number;
}

export const DEFAULT_BACKUP_STALL_TIMEOUT_MS = 120_000;

export async function downloadNodeBackup(
	nodeId: string,
	accessToken: string,
	includeWallet: boolean,
	options: DownloadBackupOptions = {}
): Promise<DownloadBackupResult> {
	const doFetch = resolveFetch(options.fetchImpl);
	const query = includeWallet ? '?include_wallet=1' : '';
	// SECURITY: bearer token is sent exclusively in the Authorization header, never in the URL.
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}/backup${query}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);

	const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_BACKUP_STALL_TIMEOUT_MS;
	const internalController = new AbortController();
	let stalled = false;
	let stallTimer: ReturnType<typeof setTimeout> | undefined;

	const resetStallTimer = () => {
		if (stallTimer !== undefined) {
			clearTimeout(stallTimer);
		}
		if (stallTimeoutMs > 0) {
			stallTimer = setTimeout(() => {
				stalled = true;
				internalController.abort();
			}, stallTimeoutMs);
		}
	};

	const clearStallTimer = () => {
		if (stallTimer !== undefined) {
			clearTimeout(stallTimer);
			stallTimer = undefined;
		}
	};

	const onExternalAbort = () => {
		internalController.abort(options.signal?.reason);
	};

	if (options.signal) {
		if (options.signal.aborted) {
			throw new DOMException('The operation was aborted.', 'AbortError');
		}
		options.signal.addEventListener('abort', onExternalAbort, { once: true });
	}

	resetStallTimer();

	try {
		let response: Response;
		try {
			response = await doFetch(url, {
				method: 'GET',
				headers: {
					Authorization: `Bearer ${accessToken}`
				},
				cache: 'no-store',
				signal: internalController.signal
			});
		} catch (err) {
			if (stalled) {
				throw new ApiError(
					0,
					`Backup request stalled with no response after ${Math.round(stallTimeoutMs / 1000)}s. Please try again.`
				);
			}
			if (err instanceof DOMException && err.name === 'AbortError') throw err;
			throw new ApiError(0, 'Network error while downloading backup archive.');
		}

		if (!response.ok) {
			clearStallTimer();
			const serverMessage = await readServerErrorMessage(response);
			throw new ApiError(
				response.status,
				serverMessage ?? `Backup download failed (HTTP ${response.status}).`,
				serverMessage
			);
		}

		const filename = extractBackupFilename(
			response.headers.get('content-disposition'),
			nodeId,
			includeWallet
		);
		const isEmpty = response.headers.get('x-noid-backup-empty') === 'true';

		let blob: Blob;
		try {
			if (response.body) {
				const reader = response.body.getReader();
				const chunks: BlobPart[] = [];
				let loadedBytes = 0;
				while (true) {
					resetStallTimer();
					const { done, value } = await reader.read();
					if (done) break;
					if (value && value.byteLength > 0) {
						chunks.push(new Uint8Array(value));
						loadedBytes += value.byteLength;
						options.onProgress?.(loadedBytes);
					}
				}
				blob = new Blob(chunks, {
					type: response.headers.get('content-type') ?? 'application/gzip'
				});
			} else {
				resetStallTimer();
				blob = await response.blob();
				options.onProgress?.(blob.size);
			}
		} catch (err) {
			if (stalled) {
				throw new ApiError(
					0,
					`Backup stream stalled with no data for ${Math.round(stallTimeoutMs / 1000)}s. Please try again.`
				);
			}
			if (err instanceof DOMException && err.name === 'AbortError') throw err;
			throw new ApiError(
				response.status,
				'Backup stream was interrupted while downloading. Please try again.'
			);
		}

		return { blob, filename, includesWallet: includeWallet, isEmpty };
	} finally {
		clearStallTimer();
		options.signal?.removeEventListener('abort', onExternalAbort);
	}
}

export interface DeleteNodeResponse {
	nodeId: string;
	status: 'deleted';
}

export async function destroyNode(
	nodeId: string,
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<DeleteNodeResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'DELETE',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while terminating node.');
	}

	// Treat 404 as already deleted so the UI can cleanly return to the Launch View.
	if (response.status === 404) {
		return { nodeId, status: 'deleted' };
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Terminate failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as DeleteNodeResponse;
}

export async function fetchSharedPoolStatus(
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<SharedPoolStatusResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/shared-pool/status', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to reach shared pool status endpoint.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Shared pool status check failed (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as SharedPoolStatusResponse;
}

export async function listSharedApiKeys(
	accessToken: string,
	options: ApiRequestOptions = {}
): Promise<ListSharedApiKeysResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/shared-keys', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to load shared RPC API keys.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Failed to load API keys (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as ListSharedApiKeysResponse;
}

export interface CreateSharedApiKeyOptions extends ApiRequestOptions {
	allowedOrigins?: string[];
}

export async function createSharedApiKey(
	accessToken: string,
	label: string,
	options: CreateSharedApiKeyOptions = {}
): Promise<CreateSharedApiKeyResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/shared-keys', options.apiBaseUrl ?? DEFAULT_API_BASE);
	const payload: { label: string; allowedOrigins?: string[] } = { label };
	if (options.allowedOrigins !== undefined) {
		payload.allowedOrigins = options.allowedOrigins;
	}
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify(payload),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while creating shared RPC API key.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Failed to create API key (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as CreateSharedApiKeyResponse;
}

export interface UpdateSharedApiKeyOriginsResponse {
	key: SharedApiKeySummary;
}

export async function updateSharedApiKeyOrigins(
	accessToken: string,
	keyId: string,
	allowedOrigins: string[],
	options: ApiRequestOptions = {}
): Promise<UpdateSharedApiKeyOriginsResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/shared-keys/${encodeURIComponent(keyId)}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'PATCH',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify({ allowedOrigins }),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while updating API key allowed origins.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Failed to update API key allowed origins (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as UpdateSharedApiKeyOriginsResponse;
}

export async function revokeSharedApiKey(
	accessToken: string,
	keyId: string,
	options: ApiRequestOptions = {}
): Promise<RevokeSharedApiKeyResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/shared-keys/${encodeURIComponent(keyId)}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'DELETE',
			headers: {
				Authorization: `Bearer ${accessToken}`,
				Accept: 'application/json'
			},
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while revoking shared RPC API key.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Failed to revoke API key (HTTP ${response.status}).`,
			serverMessage
		);
	}

	return (await response.json()) as RevokeSharedApiKeyResponse;
}

export interface PublicIndexerCounts {
	blocks: number;
	blocks_with_body?: number;
	txs: number;
	openings: number;
	receipts: number;
	reorgs: number;
	gaps: number;
	mempool_pending?: number;
}

export interface PublicIndexerStatusResponse {
	ok?: boolean;
	unhealthy_reason?: string | null;
	tip_height: number | string;
	tip_hash: string | null;
	finalized_height: number | string;
	backfill_height?: number | string;
	node_highest_tip: number | string | null;
	lag_blocks?: number | null;
	lag?: number | null;
	pruning_cliff_headroom: number | null;
	retention_window_blocks?: number;
	finality_depth_blocks?: number;
	halted_reason: string | null;
	last_mempool_poll: string | null;
	last_block_poll: string | null;
	updated_at?: string;
	counts: PublicIndexerCounts;
	[key: string]: unknown;
}

export interface IndexerHeaderProof {
	height: number | string;
	hash: string;
	parent_hash: string;
	state_root: string | null;
	history_terminal: string | null;
	canonical: boolean | number;
	finalized: boolean | number;
	timestamp_unix?: number | string | null;
	tx_count?: number;
	body_available?: boolean | number;
}

export interface IndexerProofOpening {
	txid: string;
	opening_hash: string;
	contract_opening_hex: string;
	captured_from?: string;
	first_seen_at?: string;
}

export interface IndexerProofTx {
	txid: string;
	block_hash?: string;
	block_height?: number | string;
	tx_index?: number;
	contract_kind?: 'call' | 'close' | null;
	fee_micronoid?: string | null;
	canonical?: boolean | number;
	finalized?: boolean | number;
	raw_json?: string;
}

export interface IndexerProofReceipt {
	receipt_hash: string;
	txid?: string | null;
	block_hash?: string | null;
	receipt_kind?: 'payment' | 'object';
	valid?: boolean | number;
	verified_at?: string;
}

export interface PublicIndexerProofResponse {
	query?: string;
	kind?: 'block' | 'tx' | 'opening' | string;
	pruned_on_node_estimate: boolean;
	body_available?: boolean | number;
	tx_count?: number;
	header: IndexerHeaderProof | null;
	block?: Record<string, unknown> | null;
	tx?: IndexerProofTx | null;
	transactions?: IndexerProofTx[];
	txs?: IndexerProofTx[];
	opening?: IndexerProofOpening | null;
	receipts?: IndexerProofReceipt[];
	raw_json?: string | null;
	[key: string]: unknown;
}

export interface VerifyReceiptRequest {
	receipt_hex: string;
	kind?: 'payment' | 'object';
}

export interface VerifyReceiptResponse {
	valid: boolean;
	receipt_hash?: string;
	receipt_kind?: 'payment' | 'object';
	header?: IndexerHeaderProof | null;
	verification?: unknown;
	verification_json?: string;
	error?: string;
	[key: string]: unknown;
}

/**
 * Quotes bare JSON integer literals outside `±Number.MAX_SAFE_INTEGER` (when outside string
 * literals) so `JSON.parse()` never silently rounds Parano1d `u64` fields such as
 * `creation_id: 9223372036855223363` -> `9223372036855223296`.
 */
export function quoteUnsafeJsonIntegers(rawText: string): string {
	const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
	let out = '';
	let i = 0;
	while (i < rawText.length) {
		const ch = rawText.charCodeAt(i);
		// Copy string literals verbatim (handling backslash escapes).
		if (ch === 0x22 /* " */) {
			let j = i + 1;
			while (j < rawText.length) {
				const c = rawText.charCodeAt(j);
				if (c === 0x5c /* \ */) {
					j += 2;
					continue;
				}
				if (c === 0x22 /* " */) {
					j += 1;
					break;
				}
				j += 1;
			}
			out += rawText.slice(i, j);
			i = j;
			continue;
		}
		// Inspect bare JSON numeric tokens.
		if (ch === 0x2d /* - */ || (ch >= 0x30 /* 0 */ && ch <= 0x39 /* 9 */)) {
			let j = i + 1;
			let isFloat = false;
			while (j < rawText.length) {
				const c = rawText.charCodeAt(j);
				if (c >= 0x30 && c <= 0x39) {
					j += 1;
				} else if (c === 0x2e /* . */ || c === 0x65 /* e */ || c === 0x45 /* E */ || c === 0x2b /* + */ || c === 0x2d /* - */) {
					isFloat = true;
					j += 1;
				} else {
					break;
				}
			}
			const token = rawText.slice(i, j);
			if (!isFloat && token.length >= 16) {
				try {
					const big = BigInt(token);
					if (big > MAX_SAFE || big < -MAX_SAFE) {
						out += `"${token}"`;
						i = j;
						continue;
					}
				} catch {
					// Not an integer — fall through and copy verbatim.
				}
			}
			out += token;
			i = j;
			continue;
		}
		out += rawText[i];
		i += 1;
	}
	return out;
}

export function parseLosslessJson<T>(rawText: string): T {
	return JSON.parse(quoteUnsafeJsonIntegers(rawText)) as T;
}

export async function fetchPublicIndexerStatus(
	options: ApiRequestOptions = {}
): Promise<PublicIndexerStatusResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/public/indexer/status', options.apiBaseUrl ?? DEFAULT_API_BASE);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: { Accept: 'application/json' },
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Indexer offline / syncing.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ??
				(response.status === 503
					? 'Indexer offline / syncing.'
					: `Indexer status unavailable (HTTP ${response.status}).`),
			serverMessage
		);
	}

	return parseLosslessJson<PublicIndexerStatusResponse>(await response.text());
}

export async function fetchPublicIndexerProof(
	query: string,
	options: ApiRequestOptions = {}
): Promise<PublicIndexerProofResponse> {
	const trimmed = query.trim();
	if (!trimmed) {
		throw new ApiError(400, 'Enter a block height, block hash, txid, or opening hash.');
	}
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		`/api/public/indexer/proof/${encodeURIComponent(trimmed)}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: { Accept: 'application/json' },
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to reach the indexer proof endpoint.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		const fallback =
			response.status === 404
				? 'No archived proof found for that height, hash, txid, or opening hash.'
				: response.status === 429
					? 'Public proof rate limit reached. Wait a moment and try again.'
					: response.status === 503
						? 'Indexer offline / syncing.'
						: `Proof lookup failed (HTTP ${response.status}).`;
		throw new ApiError(response.status, serverMessage ?? fallback, serverMessage);
	}

	return parseLosslessJson<PublicIndexerProofResponse>(await response.text());
}

export async function verifyPublicIndexerReceipt(
	payload: VerifyReceiptRequest,
	options: ApiRequestOptions = {}
): Promise<VerifyReceiptResponse> {
	const receiptHex = payload.receipt_hex.trim();
	if (!receiptHex) {
		throw new ApiError(400, 'Paste a receipt hex payload to verify.');
	}
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl(
		'/api/public/indexer/receipts/verify',
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	const body: VerifyReceiptRequest = {
		receipt_hex: receiptHex,
		...(payload.kind ? { kind: payload.kind } : {})
	};
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json'
			},
			body: JSON.stringify(body),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Unable to reach the receipt verification endpoint.');
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		const fallback =
			response.status === 429
				? 'Receipt verification rate limit reached. Wait a moment and try again.'
				: response.status === 503
					? 'Indexer offline / syncing.'
					: `Receipt verification failed (HTTP ${response.status}).`;
		throw new ApiError(response.status, serverMessage ?? fallback, serverMessage);
	}

	return parseLosslessJson<VerifyReceiptResponse>(await response.text());
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
	const objectUrl = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = objectUrl;
	link.download = filename;
	link.style.display = 'none';
	document.body.appendChild(link);
	link.click();
	document.body.removeChild(link);
	setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
