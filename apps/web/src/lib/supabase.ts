import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { PublicConfigResponse } from '@noid-cloud/shared';

let cachedClient: SupabaseClient | null = null;
let cachedKey: string | null = null;

/**
 * Lazily creates and caches a Supabase browser client using runtime `/api/config` values.
 * Returns `null` when `authMode` is not `'supabase'` or credentials are absent.
 */
export function getSupabaseClient(config: PublicConfigResponse): SupabaseClient | null {
	if (config.authMode !== 'supabase') {
		return null;
	}
	const url = config.supabaseUrl?.trim();
	const anonKey = config.supabaseAnonKey?.trim();
	if (!url || !anonKey) {
		return null;
	}

	const key = `${url}::${anonKey}`;
	if (cachedClient && cachedKey === key) {
		return cachedClient;
	}

	cachedClient = createClient(url, anonKey, {
		auth: {
			persistSession: true,
			autoRefreshToken: true,
			detectSessionInUrl: true,
			storage: typeof window !== 'undefined' ? window.sessionStorage : undefined
		}
	});
	cachedKey = key;
	return cachedClient;
}

/**
 * Clears the cached Supabase client instance (used in tests).
 */
export function resetSupabaseClient(): void {
	cachedClient = null;
	cachedKey = null;
}
