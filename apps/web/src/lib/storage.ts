import {
	ACTIVE_NODE_STORAGE_KEY,
	type ActiveNodeSession
} from './format';

/** Legacy `sessionStorage` key scrubbed on access so API keys are never persisted in cleartext. */
export const SHARED_API_KEY_STORAGE_KEY = 'noid-cloud:shared-api-key';

/**
 * In-memory, tab-scoped Pro RPC API key bound to a specific authenticated user (and optional key ID).
 */
export interface StoredSharedApiKey {
	userId: string;
	keyId: string | null;
	secret: string;
}

// Held strictly in browser tab memory (never written to sessionStorage/localStorage).
let memoryActiveNodeSession: ActiveNodeSession | null = null;
let memorySharedApiKey: StoredSharedApiKey | null = null;

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

function scrubLegacySessionStorage(key: string): void {
	if (typeof window === 'undefined') return;
	try {
		window.sessionStorage.removeItem(key);
	} catch {
		// Ignore storage access errors.
	}
}

/**
 * Safely parses a JSON string into a `StoredSharedApiKey`.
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
 * Loads the active node RPC token record from in-memory tab state and scrubs any legacy
 * cleartext `sessionStorage` entry.
 */
export function loadActiveNodeSession(): ActiveNodeSession | null {
	if (typeof window === 'undefined') return null;
	scrubLegacySessionStorage(ACTIVE_NODE_STORAGE_KEY);
	return memoryActiveNodeSession ? { ...memoryActiveNodeSession } : null;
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
 * Holds the active node RPC bearer token in browser tab memory only (never written to
 * `sessionStorage` or `localStorage`).
 */
export function saveActiveNodeSession(session: ActiveNodeSession): void {
	if (typeof window === 'undefined') return;
	scrubLegacySessionStorage(ACTIVE_NODE_STORAGE_KEY);
	if (
		!isNonEmptyString(session.nodeId) ||
		!isNonEmptyString(session.rpcUrl) ||
		!isNonEmptyString(session.token)
	) {
		memoryActiveNodeSession = null;
		return;
	}
	const next: ActiveNodeSession = {
		nodeId: session.nodeId,
		rpcUrl: session.rpcUrl,
		token: session.token
	};
	if (isNonEmptyString(session.paidUntil)) {
		next.paidUntil = session.paidUntil;
	}
	memoryActiveNodeSession = next;
}

/**
 * Clears the active node RPC bearer token from memory and scrubs any legacy `sessionStorage` entry.
 */
export function clearActiveNodeSession(): void {
	memoryActiveNodeSession = null;
	scrubLegacySessionStorage(ACTIVE_NODE_STORAGE_KEY);
}

/**
 * Loads the in-memory Pro RPC API key record (`{ userId, keyId, secret }`)
 * ONLY if it is bound to `expectedUserId`. Scrubs any legacy cleartext `sessionStorage` entry.
 */
export function loadSharedApiKeyRecord(
	expectedUserId: string | null | undefined
): StoredSharedApiKey | null {
	if (typeof window === 'undefined') return null;
	scrubLegacySessionStorage(SHARED_API_KEY_STORAGE_KEY);
	if (!expectedUserId) return null;
	if (!memorySharedApiKey) return null;
	if (memorySharedApiKey.userId !== expectedUserId) {
		clearSharedApiKey();
		return null;
	}
	return { ...memorySharedApiKey };
}

/**
 * Loads the in-memory Pro RPC API key secret (`pyl_sk_…`)
 * ONLY if it is bound to `expectedUserId`.
 */
export function loadSharedApiKey(expectedUserId: string | null | undefined): string | null {
	return loadSharedApiKeyRecord(expectedUserId)?.secret ?? null;
}

/**
 * Holds a user-bound Pro RPC API key strictly in browser tab memory for immediate Playground use
 * (never written in cleartext to `sessionStorage` or `localStorage`).
 */
export function saveSharedApiKey(record: StoredSharedApiKey): void {
	if (typeof window === 'undefined') return;
	scrubLegacySessionStorage(SHARED_API_KEY_STORAGE_KEY);
	const userId = record.userId.trim();
	const secret = record.secret.trim();
	const keyId =
		typeof record.keyId === 'string' && record.keyId.trim().length > 0
			? record.keyId.trim()
			: null;
	if (!userId || !secret) {
		memorySharedApiKey = null;
		return;
	}
	memorySharedApiKey = { userId, keyId, secret };
}

/**
 * Clears the in-memory Pro RPC API key and scrubs any legacy `sessionStorage` entry.
 */
export function clearSharedApiKey(): void {
	memorySharedApiKey = null;
	scrubLegacySessionStorage(SHARED_API_KEY_STORAGE_KEY);
}
