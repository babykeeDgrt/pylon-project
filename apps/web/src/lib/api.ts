import type {
	CreateNodeRequest,
	CreateNodeResponse,
	HealthResponse,
	NodeLogsResponse,
	NodeStatusResponse,
	RotateTokenResponse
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
 * Formats a clear, actionable message for node-creation failures.
 */
export function mapCreateNodeError(status: number, serverMessage?: string): string {
	switch (status) {
		case 401:
			return serverMessage
				? `Unauthorized: ${serverMessage}`
				: 'Admin API key is missing or invalid. Expand "Admin API Key" and provide a valid key.';
		case 429:
			return serverMessage
				? `Rate limit reached: ${serverMessage}`
				: 'Too many launch requests right now. Wait a moment and try again.';
		case 503:
			return serverMessage
				? `Service unavailable: ${serverMessage}`
				: 'All node slots are full or the host hardware check failed. Try again later.';
		case 400:
			return serverMessage
				? `Invalid request: ${serverMessage}`
				: 'Invalid launch configuration. Check the TTL value and try again.';
		default:
			return serverMessage
				? `Launch failed (HTTP ${status}): ${serverMessage}`
				: `Launch failed with HTTP ${status}.`;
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
		throw new ApiError(0, 'Unable to reach the 01 control plane (/health).');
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
	ttlHours?: number;
	adminApiKey?: string;
}

export async function createNode(options: CreateNodeOptions = {}): Promise<CreateNodeResponse> {
	const doFetch = resolveFetch(options.fetchImpl);
	const url = buildApiUrl('/api/nodes', options.apiBaseUrl ?? DEFAULT_API_BASE);
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json'
	};
	const trimmedKey = options.adminApiKey?.trim();
	if (trimmedKey) {
		headers.Authorization = `Bearer ${trimmedKey}`;
	}

	const body: CreateNodeRequest =
		options.ttlHours !== undefined ? { ttlHours: options.ttlHours } : {};

	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(
			0,
			'Network error while launching node. Confirm the 01 control plane is running and reachable.'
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
	token: string,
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
				Authorization: `Bearer ${token}`,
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

export async function rotateNodeToken(
	nodeId: string,
	currentToken: string,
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
				Authorization: `Bearer ${currentToken}`,
				Accept: 'application/json'
			},
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while rotating bearer token.');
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
	token: string,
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
				Authorization: `Bearer ${token}`,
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
 * Sends a raw JSON-RPC payload verbatim and returns the raw response body text verbatim,
 * preserving lossless `u64` integer values on both request and response.
 */
export async function sendNodeRpc(
	rpcUrl: string,
	token: string,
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
				Authorization: `Bearer ${token}`,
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

export async function downloadNodeBackup(
	nodeId: string,
	token: string,
	includeWallet: boolean,
	options: ApiRequestOptions = {}
): Promise<DownloadBackupResult> {
	const doFetch = resolveFetch(options.fetchImpl);
	const query = includeWallet ? '?include_wallet=1' : '';
	// SECURITY: bearer token is sent exclusively in the Authorization header, never in the URL.
	const url = buildApiUrl(
		`/api/nodes/${encodeURIComponent(nodeId)}/backup${query}`,
		options.apiBaseUrl ?? DEFAULT_API_BASE
	);
	let response: Response;
	try {
		response = await doFetch(url, {
			method: 'GET',
			headers: {
				Authorization: `Bearer ${token}`
			},
			cache: 'no-store',
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while downloading backup archive.');
	}

	if (!response.ok) {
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
	const blob = await response.blob();
	return { blob, filename, includesWallet: includeWallet, isEmpty };
}

export async function destroyNode(
	nodeId: string,
	token: string,
	options: ApiRequestOptions = {}
): Promise<void> {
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
				Authorization: `Bearer ${token}`,
				Accept: 'application/json'
			},
			signal: options.signal
		});
	} catch (err) {
		if (err instanceof DOMException && err.name === 'AbortError') throw err;
		throw new ApiError(0, 'Network error while destroying node.');
	}

	// Treat 404 as already destroyed so the UI can cleanly return to the Launch View.
	if (response.status === 404) {
		return;
	}

	if (!response.ok) {
		const serverMessage = await readServerErrorMessage(response);
		throw new ApiError(
			response.status,
			serverMessage ?? `Destroy failed (HTTP ${response.status}).`,
			serverMessage
		);
	}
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
