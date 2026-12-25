import type { PublicConfigResponse } from '@noid-cloud/shared';
import { ApiError } from './api';
import { buildApiUrl } from './format';

const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';

let cachedConfigPromise: Promise<PublicConfigResponse> | null = null;

export interface FetchConfigOptions {
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
	forceRefresh?: boolean;
}

function isValidPublicConfig(value: unknown): value is PublicConfigResponse {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	if (record.authMode !== 'supabase' && record.authMode !== 'local-test') {
		return false;
	}
	if (record.supabaseUrl !== null && typeof record.supabaseUrl !== 'string') {
		return false;
	}
	if (record.supabaseAnonKey !== null && typeof record.supabaseAnonKey !== 'string') {
		return false;
	}
	if (typeof record.suspendedGraceDays !== 'number' || !Number.isFinite(record.suspendedGraceDays)) {
		return false;
	}
	if (typeof record.mockMode !== 'boolean') {
		return false;
	}
	const planSpec = record.planSpec;
	if (typeof planSpec !== 'object' || planSpec === null || Array.isArray(planSpec)) {
		return false;
	}
	const spec = planSpec as Record<string, unknown>;
	return (
		typeof spec.name === 'string' &&
		typeof spec.cpu === 'string' &&
		typeof spec.ram === 'string' &&
		typeof spec.memoryLimit === 'string' &&
		typeof spec.cpuLimit === 'string'
	);
}

async function requestPublicConfig(options: FetchConfigOptions): Promise<PublicConfigResponse> {
	const doFetch = options.fetchImpl ?? globalThis.fetch;
	const url = buildApiUrl('/api/config', options.apiBaseUrl ?? DEFAULT_API_BASE);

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
		throw new ApiError(0, 'Unable to load runtime configuration (/api/config).');
	}

	if (!response.ok) {
		throw new ApiError(
			response.status,
			`Failed to load runtime configuration (HTTP ${response.status}).`
		);
	}

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new ApiError(response.status, 'Invalid JSON returned by /api/config.');
	}

	if (!isValidPublicConfig(payload)) {
		throw new ApiError(response.status, 'Unexpected response format from /api/config.');
	}

	return payload;
}

/**
 * Fetches `/api/config` once and caches the promise for the lifetime of the SPA session.
 * Passing a custom `fetchImpl`, `apiBaseUrl`, or `forceRefresh: true` bypasses the cache.
 */
export function fetchPublicConfig(options: FetchConfigOptions = {}): Promise<PublicConfigResponse> {
	const useCache = !options.fetchImpl && !options.apiBaseUrl && !options.forceRefresh;
	if (!useCache) {
		return requestPublicConfig(options);
	}

	if (!cachedConfigPromise) {
		cachedConfigPromise = requestPublicConfig(options).catch((err) => {
			// Clear the cache on failure so the user can retry cleanly.
			cachedConfigPromise = null;
			throw err;
		});
	}

	return cachedConfigPromise;
}

/**
 * Clears the cached `/api/config` promise (used in tests or after explicit config reloads).
 */
export function resetConfigCache(): void {
	cachedConfigPromise = null;
}
