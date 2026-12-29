import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicConfigResponse } from '@noid-cloud/shared';

const mockCreateClient = vi.fn((..._args: unknown[]) => ({ auth: {} }));

vi.mock('@supabase/supabase-js', () => ({
	createClient: mockCreateClient
}));

const { getSupabaseClient, resetSupabaseClient } = await import('./supabase');

const SUPABASE_CONFIG: PublicConfigResponse = {
	authMode: 'supabase',
	supabaseUrl: 'https://proj.supabase.co',
	supabaseAnonKey: 'anon-key',
	suspendedGraceDays: 7,
	planSpec: {
		name: 'Dedicated Node',
		cpu: '1 vCPU',
		ram: '2 GiB RAM',
		memoryLimit: '2g',
		cpuLimit: '1'
	}
};

function createFakeStorage(): Storage {
	const store = new Map<string, string>();
	return {
		get length() {
			return store.size;
		},
		clear: () => store.clear(),
		getItem: (key) => store.get(key) ?? null,
		key: (index) => Array.from(store.keys())[index] ?? null,
		removeItem: (key) => {
			store.delete(key);
		},
		setItem: (key, value) => {
			store.set(key, value);
		}
	};
}

describe('getSupabaseClient', () => {
	const originalWindow = globalThis.window;

	beforeEach(() => {
		resetSupabaseClient();
		mockCreateClient.mockClear();
	});

	afterEach(() => {
		if (originalWindow === undefined) {
			delete (globalThis as { window?: unknown }).window;
		} else {
			Object.defineProperty(globalThis, 'window', {
				value: originalWindow,
				configurable: true,
				writable: true
			});
		}
	});

	it('configures window.sessionStorage (not localStorage) for Supabase auth tokens', () => {
		const sessionStorage = createFakeStorage();
		const localStorage = createFakeStorage();
		Object.defineProperty(globalThis, 'window', {
			value: { sessionStorage, localStorage },
			configurable: true,
			writable: true
		});

		const client = getSupabaseClient(SUPABASE_CONFIG);
		expect(client).not.toBeNull();
		expect(mockCreateClient).toHaveBeenCalledTimes(1);
		expect(mockCreateClient).toHaveBeenCalledWith('https://proj.supabase.co', 'anon-key', {
			auth: {
				persistSession: true,
				autoRefreshToken: true,
				detectSessionInUrl: true,
				storage: sessionStorage
			}
		});
		const passedOptions = mockCreateClient.mock.calls[0]?.[2] as
			| { auth?: { storage?: Storage } }
			| undefined;
		expect(passedOptions?.auth?.storage).toBe(sessionStorage);
		expect(passedOptions?.auth?.storage).not.toBe(localStorage);
	});

	it('returns null when authMode is not supabase or credentials are missing', () => {
		expect(
			getSupabaseClient({
				...SUPABASE_CONFIG,
				authMode: 'local-test'
			})
		).toBeNull();
		expect(
			getSupabaseClient({
				...SUPABASE_CONFIG,
				supabaseUrl: '   '
			})
		).toBeNull();
		expect(mockCreateClient).not.toHaveBeenCalled();
	});
});
