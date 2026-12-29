import {
	ACTIVE_NODE_STORAGE_KEY,
	parseActiveNodeSession,
	type ActiveNodeSession
} from './format';

export const SHARED_API_KEY_STORAGE_KEY = 'noid-cloud:shared-api-key';

/**
 * Tab-scoped Pro RPC API key bound to a specific authenticated user (and optional key ID).
 */
export interface StoredSharedApiKey {
	userId: string;
	keyId: string | null;
	secret: string;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Safely parses a stored `sessionStorage` JSON string into a `StoredSharedApiKey`.
 * Rejects legacy plain strings, malformed payloads, and records bound to another `userId`.
 */
export function parseStoredSharedApiKey(
	raw: string | null,
	expectedUserId?: string
): StoredSharedApiKey | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		if (!isNonEmptyString(record.userId) || !isNonEmptyString(record.secret)) {
			return null;
		}
		let keyId: string | null = null;
		if (record.keyId !== null && record.keyId !== undefined) {
			if (!isNonEmptyString(record.keyId)) {
				return null;
			}
			keyId = record.keyId.trim();
		}
		const userId = record.userId.trim();
		if (expectedUserId !== undefined && userId !== expectedUserId) {
			return null;
		}
		return {
			userId,
			keyId,
			secret: record.secret.trim()
		};
	} catch {
		return null;
	}
}

/**
 * Loads the active node RPC token record from `sessionStorage` (never `localStorage`).
 */
export function loadActiveNodeSession(): ActiveNodeSession | null {
	if (typeof window === 'undefined') return null;
	try {
		return parseActiveNodeSession(window.sessionStorage.getItem(ACTIVE_NODE_STORAGE_KEY));
	} catch {
		return null;
	}
}

/**
 * Returns the tab-scoped plaintext RPC bearer token ONLY if it belongs to `nodeId`.
 * Clears any stale token stored for a different node.
 */
export function loadRpcTokenForNode(nodeId: string): string | null {
	const stored = loadActiveNodeSession();
	if (!stored) return null;
	if (stored.nodeId !== nodeId) {
		clearActiveNodeSession();
		return null;
	}
	return stored.token;
}

/**
 * Persists the active node RPC bearer token in `sessionStorage` for the current browser tab only.
 */
export function saveActiveNodeSession(session: ActiveNodeSession): void {
	if (typeof window === 'undefined') return;
	try {
		window.sessionStorage.setItem(ACTIVE_NODE_STORAGE_KEY, JSON.stringify(session));
	} catch {
		// Ignore quota / privacy mode failures; in-memory state still works for this page view.
	}
}

/**
 * Clears the active node RPC bearer token from `sessionStorage`.
 */
export function clearActiveNodeSession(): void {
	if (typeof window === 'undefined') return;
	try {
		window.sessionStorage.removeItem(ACTIVE_NODE_STORAGE_KEY);
	} catch {
		// Ignore storage access errors.
	}
}

/**
 * Loads the tab-scoped Pro RPC API key record (`{ userId, keyId, secret }`) from `sessionStorage`
 * ONLY if it is bound to `expectedUserId`. Discards legacy plain strings or mismatched records.
 */
export function loadSharedApiKeyRecord(
	expectedUserId: string | null | undefined
): StoredSharedApiKey | null {
	if (typeof window === 'undefined') return null;
	if (!expectedUserId) return null;
	try {
		const raw = window.sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY);
		if (!raw) return null;
		const parsed = parseStoredSharedApiKey(raw, expectedUserId);
		if (!parsed) {
			clearSharedApiKey();
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

/**
 * Loads the tab-scoped Pro RPC API key secret (`pyl_sk_…`) from `sessionStorage` (never `localStorage`)
 * ONLY if it is bound to `expectedUserId`.
 */
export function loadSharedApiKey(expectedUserId: string | null | undefined): string | null {
	return loadSharedApiKeyRecord(expectedUserId)?.secret ?? null;
}

/**
 * Stores a user-bound Pro RPC API key strictly in this tab's `sessionStorage` for immediate Playground use.
 */
export function saveSharedApiKey(record: StoredSharedApiKey): void {
	if (typeof window === 'undefined') return;
	try {
		const userId = record.userId.trim();
		const secret = record.secret.trim();
		const keyId =
			typeof record.keyId === 'string' && record.keyId.trim().length > 0
				? record.keyId.trim()
				: null;
		if (!userId || !secret) {
			window.sessionStorage.removeItem(SHARED_API_KEY_STORAGE_KEY);
			return;
		}
		const payload: StoredSharedApiKey = { userId, keyId, secret };
		window.sessionStorage.setItem(SHARED_API_KEY_STORAGE_KEY, JSON.stringify(payload));
	} catch {
		// Ignore quota / privacy mode failures; in-memory state still works for this page view.
	}
}

/**
 * Clears the tab-scoped Pro RPC API key from `sessionStorage`.
 */
export function clearSharedApiKey(): void {
	if (typeof window === 'undefined') return;
	try {
		window.sessionStorage.removeItem(SHARED_API_KEY_STORAGE_KEY);
	} catch {
		// Ignore storage access errors.
	}
}
