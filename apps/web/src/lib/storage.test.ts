import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACTIVE_NODE_STORAGE_KEY } from './format';
import {
	SHARED_API_KEY_STORAGE_KEY,
	clearActiveNodeSession,
	clearSharedApiKey,
	loadActiveNodeSession,
	loadSharedApiKey,
	loadSharedApiKeyRecord,
	parseStoredSharedApiKey,
	saveActiveNodeSession,
	saveSharedApiKey
} from './storage';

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

describe('storage shared API key userId/keyId binding', () => {
	const originalWindow = globalThis.window;
	let sessionStorage: Storage;

	beforeEach(() => {
		sessionStorage = createFakeStorage();
		Object.defineProperty(globalThis, 'window', {
			value: { sessionStorage },
			configurable: true,
			writable: true
		});
	});

	afterEach(() => {
		clearActiveNodeSession();
		clearSharedApiKey();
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

	it('stores and loads userId, keyId, and secret in memory without writing cleartext to sessionStorage', () => {
		saveSharedApiKey({
			userId: 'user-1',
			keyId: 'key-abc',
			secret: '  pyl_sk_secret123  '
		});

		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();

		expect(loadSharedApiKeyRecord('user-1')).toEqual({
			userId: 'user-1',
			keyId: 'key-abc',
			secret: 'pyl_sk_secret123'
		});
		expect(loadSharedApiKey('user-1')).toBe('pyl_sk_secret123');
	});

	it('discards cached key when userId mismatches', () => {
		saveSharedApiKey({
			userId: 'user-1',
			keyId: 'key-abc',
			secret: 'pyl_sk_user1secret'
		});

		expect(loadSharedApiKeyRecord('user-2')).toBeNull();
		expect(loadSharedApiKeyRecord('user-1')).toBeNull();
		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();
	});

	it('scrubs legacy sessionStorage shared keys and never restores them', () => {
		sessionStorage.setItem(SHARED_API_KEY_STORAGE_KEY, 'pyl_sk_legacy_plain_string');

		expect(parseStoredSharedApiKey('pyl_sk_legacy_plain_string', 'user-1')).toBeNull();
		expect(loadSharedApiKeyRecord('user-1')).toBeNull();
		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();

		sessionStorage.setItem(
			SHARED_API_KEY_STORAGE_KEY,
			JSON.stringify({ userId: 'user-1', keyId: 'key-1', secret: 'pyl_sk_legacy_json' })
		);
		expect(loadSharedApiKeyRecord('user-1')).toBeNull();
		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();
	});

	it('rejects malformed records and supports null keyId for manually pasted secrets', () => {
		expect(
			parseStoredSharedApiKey(JSON.stringify({ secret: 'pyl_sk_no_user' }), 'user-1')
		).toBeNull();
		expect(
			parseStoredSharedApiKey(
				JSON.stringify({ userId: 'user-1', keyId: 123, secret: 'pyl_sk_bad_keyid' }),
				'user-1'
			)
		).toBeNull();

		saveSharedApiKey({
			userId: 'user-1',
			keyId: null,
			secret: 'pyl_sk_pasted'
		});
		expect(loadSharedApiKeyRecord('user-1')).toEqual({
			userId: 'user-1',
			keyId: null,
			secret: 'pyl_sk_pasted'
		});
		expect(loadSharedApiKey(null)).toBeNull();
		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();
	});

	it('holds active node session in memory without writing to sessionStorage and clears both cleanly', () => {
		sessionStorage.setItem(ACTIVE_NODE_STORAGE_KEY, JSON.stringify({ nodeId: 'stale', rpcUrl: '/rpc/stale', token: 'old' }));
		saveActiveNodeSession({
			nodeId: 'node-1',
			rpcUrl: '/rpc/node-1',
			token: 'ded-token'
		});
		saveSharedApiKey({
			userId: 'user-1',
			keyId: 'key-1',
			secret: 'pyl_sk_secret'
		});

		expect(sessionStorage.getItem(ACTIVE_NODE_STORAGE_KEY)).toBeNull();
		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();
		expect(loadActiveNodeSession()?.nodeId).toBe('node-1');

		clearActiveNodeSession();
		clearSharedApiKey();
		expect(loadActiveNodeSession()).toBeNull();
		expect(loadSharedApiKeyRecord('user-1')).toBeNull();
		expect(sessionStorage.getItem(ACTIVE_NODE_STORAGE_KEY)).toBeNull();
		expect(sessionStorage.getItem(SHARED_API_KEY_STORAGE_KEY)).toBeNull();
	});
});
