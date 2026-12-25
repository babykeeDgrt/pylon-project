import {
	ACTIVE_NODE_STORAGE_KEY,
	parseActiveNodeSession,
	type ActiveNodeSession
} from './format';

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
