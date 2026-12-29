import type { AccountUser, PublicConfigResponse } from '@noid-cloud/shared';
import { ApiError, localLogin, localLogout, localRegister } from './api';
import { fetchPublicConfig } from './config';
import { clearActiveNodeSession, clearSharedApiKey } from './storage';
import { getSupabaseClient } from './supabase';

export const AUTH_SESSION_STORAGE_KEY = 'noid-cloud:auth-session';

export interface StoredAuthSession {
	accessToken: string;
	user: AccountUser;
}

export interface AuthState {
	config: PublicConfigResponse;
	accessToken: string | null;
	user: AccountUser | null;
}

export interface SignUpResult {
	session: StoredAuthSession | null;
	emailConfirmationRequired: boolean;
	user: AccountUser | null;
}

export type PasswordStrengthLabel = 'Weak' | 'Fair' | 'Strong';

export interface PasswordStrengthResult {
	valid: boolean;
	score: 0 | 1 | 2 | 3;
	label: PasswordStrengthLabel;
	message: string;
	checks: {
		minLength: boolean;
		hasLetter: boolean;
		hasNumber: boolean;
	};
}

export interface AuthOptions {
	config?: PublicConfigResponse;
	apiBaseUrl?: string;
	fetchImpl?: typeof fetch;
}

/**
 * Validates password strength for registration:
 * minimum 8 characters, at least 1 letter (Unicode-aware), and at least 1 number.
 */
export function validatePasswordStrength(password: string): PasswordStrengthResult {
	const minLength = password.length >= 8;
	const hasLetter = /\p{L}/u.test(password);
	const hasNumber = /\d/.test(password);
	const valid = minLength && hasLetter && hasNumber;

	if (!valid) {
		const missing: string[] = [];
		if (!minLength) missing.push('at least 8 characters');
		if (!hasLetter) missing.push('a letter');
		if (!hasNumber) missing.push('a number');

		let message: string;
		if (missing.length === 1) {
			message = `Password must include ${missing[0]}.`;
		} else if (missing.length === 2) {
			message = `Password must include ${missing[0]} and ${missing[1]}.`;
		} else {
			message = `Password must include ${missing[0]}, ${missing[1]}, and ${missing[2]}.`;
		}

		return {
			valid: false,
			score: password.length === 0 ? 0 : 1,
			label: 'Weak',
			message,
			checks: { minLength, hasLetter, hasNumber }
		};
	}

	const hasUpperAndLower = /\p{Ll}/u.test(password) && /\p{Lu}/u.test(password);
	const hasSymbol = /[^\p{L}\d\s]/u.test(password);
	const isStrong =
		(password.length >= 12 && (hasUpperAndLower || hasSymbol)) ||
		(password.length >= 10 && hasUpperAndLower && hasSymbol);

	if (isStrong) {
		return {
			valid: true,
			score: 3,
			label: 'Strong',
			message: 'Strong password.',
			checks: { minLength, hasLetter, hasNumber }
		};
	}

	return {
		valid: true,
		score: 2,
		label: 'Fair',
		message: 'Meets minimum requirements. Use 12+ characters with mixed case or a symbol for stronger security.',
		checks: { minLength, hasLetter, hasNumber }
	};
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Safely parses a stored `local-test` auth session from `sessionStorage`.
 */
export function parseStoredAuthSession(raw: string | null): StoredAuthSession | null {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		if (!isNonEmptyString(record.accessToken)) {
			return null;
		}
		if (typeof record.user !== 'object' || record.user === null || Array.isArray(record.user)) {
			return null;
		}
		const user = record.user as Record<string, unknown>;
		if (!isNonEmptyString(user.id)) {
			return null;
		}
		if (user.email !== null && user.email !== undefined && typeof user.email !== 'string') {
			return null;
		}
		return {
			accessToken: record.accessToken,
			user: {
				id: user.id,
				email: typeof user.email === 'string' ? user.email : null
			}
		};
	} catch {
		return null;
	}
}

export function loadLocalAuthSession(): StoredAuthSession | null {
	if (typeof window === 'undefined') return null;
	try {
		return parseStoredAuthSession(window.sessionStorage.getItem(AUTH_SESSION_STORAGE_KEY));
	} catch {
		return null;
	}
}

export function saveLocalAuthSession(session: StoredAuthSession): void {
	if (typeof window === 'undefined') return;
	try {
		window.sessionStorage.setItem(AUTH_SESSION_STORAGE_KEY, JSON.stringify(session));
	} catch {
		// Ignore storage quota or privacy-mode failures.
	}
}

export function clearLocalAuthSession(): void {
	if (typeof window === 'undefined') return;
	try {
		window.sessionStorage.removeItem(AUTH_SESSION_STORAGE_KEY);
	} catch {
		// Ignore storage access errors.
	}
}

async function resolveConfig(options: AuthOptions): Promise<PublicConfigResponse> {
	if (options.config) return options.config;
	return fetchPublicConfig({
		apiBaseUrl: options.apiBaseUrl,
		fetchImpl: options.fetchImpl
	});
}

function requireSupabase(config: PublicConfigResponse) {
	const client = getSupabaseClient(config);
	if (!client) {
		throw new ApiError(500, 'Supabase Auth is misconfigured (missing URL or anon key).');
	}
	return client;
}

/**
 * Loads runtime config and resolves the current authenticated session, if any.
 */
export async function getAuthSession(options: AuthOptions = {}): Promise<AuthState> {
	const config = await resolveConfig(options);

	if (config.authMode === 'supabase') {
		const client = requireSupabase(config);
		const { data, error } = await client.auth.getSession();
		if (error || !data.session) {
			return { config, accessToken: null, user: null };
		}
		return {
			config,
			accessToken: data.session.access_token,
			user: {
				id: data.session.user.id,
				email: data.session.user.email ?? null
			}
		};
	}

	const stored = loadLocalAuthSession();
	return {
		config,
		accessToken: stored?.accessToken ?? null,
		user: stored?.user ?? null
	};
}

/**
 * Signs in using email and password via Supabase Auth or the `local-test` backend endpoint.
 */
export async function signInWithPassword(
	email: string,
	password: string,
	options: AuthOptions = {}
): Promise<StoredAuthSession> {
	const config = await resolveConfig(options);
	const normalizedEmail = email.trim();

	if (config.authMode === 'supabase') {
		const client = requireSupabase(config);
		const { data, error } = await client.auth.signInWithPassword({
			email: normalizedEmail,
			password
		});
		if (error) {
			throw new ApiError(401, error.message, error.message);
		}
		if (!data.session || !data.user) {
			throw new ApiError(401, 'Sign-in did not return an active session.');
		}
		return {
			accessToken: data.session.access_token,
			user: {
				id: data.user.id,
				email: data.user.email ?? null
			}
		};
	}

	const res = await localLogin(normalizedEmail, password, {
		apiBaseUrl: options.apiBaseUrl,
		fetchImpl: options.fetchImpl
	});
	const session: StoredAuthSession = {
		accessToken: res.accessToken,
		user: res.user
	};
	saveLocalAuthSession(session);
	return session;
}

/**
 * Registers a new user via Supabase Auth or the `local-test` backend endpoint.
 * In `supabase` mode, handles email confirmation cleanly when `session === null`.
 */
export async function signUpWithPassword(
	email: string,
	password: string,
	options: AuthOptions = {}
): Promise<SignUpResult> {
	const config = await resolveConfig(options);
	const normalizedEmail = email.trim();

	if (config.authMode === 'supabase') {
		const client = requireSupabase(config);
		const { data, error } = await client.auth.signUp({
			email: normalizedEmail,
			password
		});
		if (error) {
			throw new ApiError(400, error.message, error.message);
		}
		const user: AccountUser | null = data.user
			? { id: data.user.id, email: data.user.email ?? null }
			: null;
		if (!data.session) {
			return {
				session: null,
				emailConfirmationRequired: true,
				user
			};
		}
		return {
			session: {
				accessToken: data.session.access_token,
				user: {
					id: data.session.user.id,
					email: data.session.user.email ?? null
				}
			},
			emailConfirmationRequired: false,
			user
		};
	}

	const res = await localRegister(normalizedEmail, password, {
		apiBaseUrl: options.apiBaseUrl,
		fetchImpl: options.fetchImpl
	});
	const session: StoredAuthSession = {
		accessToken: res.accessToken,
		user: res.user
	};
	saveLocalAuthSession(session);
	return {
		session,
		emailConfirmationRequired: false,
		user: res.user
	};
}

/**
 * Initiates Google or GitHub OAuth sign-in in `supabase` mode.
 */
export async function signInWithOAuth(
	provider: 'google' | 'github',
	options: AuthOptions = {}
): Promise<void> {
	const config = await resolveConfig(options);
	if (config.authMode !== 'supabase') {
		throw new ApiError(400, 'OAuth requires Supabase Auth.');
	}
	const client = requireSupabase(config);
	const redirectTo =
		typeof window !== 'undefined' ? `${window.location.origin}/` : undefined;
	const { error } = await client.auth.signInWithOAuth({
		provider,
		options: redirectTo ? { redirectTo } : undefined
	});
	if (error) {
		throw new ApiError(400, error.message, error.message);
	}
}

export type RefreshAuthResult =
	| { status: 'refreshed'; config: PublicConfigResponse; session: StoredAuthSession }
	| { status: 'transient_error' }
	| { status: 'invalid' };

let inFlightRefresh: Promise<RefreshAuthResult> | null = null;

function isTransientAuthError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) {
		return false;
	}
	const record = error as { name?: unknown; status?: unknown };
	if (record.name === 'AuthRetryableFetchError') {
		return true;
	}
	if (typeof record.status === 'number') {
		return record.status === 0 || record.status === 429 || record.status >= 500;
	}
	return false;
}

/**
 * Attempts a single-flight session refresh before treating a `401` as a true logout.
 * Distinguishes transient network/5xx errors from genuinely invalid/revoked sessions
 * so brief outages or sleeping browser tabs never kick users out of the dashboard.
 */
export async function refreshAuthSession(options: AuthOptions = {}): Promise<RefreshAuthResult> {
	if (inFlightRefresh) {
		return inFlightRefresh;
	}

	const task = (async (): Promise<RefreshAuthResult> => {
		let config: PublicConfigResponse;
		try {
			config = await resolveConfig(options);
		} catch {
			return { status: 'transient_error' };
		}

		if (config.authMode !== 'supabase') {
			return { status: 'invalid' };
		}

		let client: ReturnType<typeof requireSupabase>;
		try {
			client = requireSupabase(config);
		} catch {
			return { status: 'invalid' };
		}

		try {
			const { data, error } = await client.auth.refreshSession();
			if (error) {
				if (isTransientAuthError(error)) {
					return { status: 'transient_error' };
				}
				return { status: 'invalid' };
			}
			if (!data.session || !data.user) {
				return { status: 'invalid' };
			}
			return {
				status: 'refreshed',
				config,
				session: {
					accessToken: data.session.access_token,
					user: {
						id: data.user.id,
						email: data.user.email ?? null
					}
				}
			};
		} catch {
			return { status: 'transient_error' };
		}
	})();

	inFlightRefresh = task;
	try {
		return await task;
	} finally {
		if (inFlightRefresh === task) {
			inFlightRefresh = null;
		}
	}
}

/**
 * Signs out of the current session and clears tab-scoped RPC bearer secrets.
 * Pass `scope: 'local'` when recovering from an expired session so other tabs/devices stay signed in.
 */
export async function signOut(
	options: AuthOptions & { scope?: 'global' | 'local' } = {}
): Promise<void> {
	try {
		const config = await resolveConfig(options);

		if (config.authMode === 'supabase') {
			const client = getSupabaseClient(config);
			if (client) {
				await client.auth.signOut(options.scope ? { scope: options.scope } : undefined);
			}
		} else {
			const stored = loadLocalAuthSession();
			if (stored?.accessToken) {
				try {
					await localLogout(stored.accessToken, {
						apiBaseUrl: options.apiBaseUrl,
						fetchImpl: options.fetchImpl
					});
				} catch {
					// Always complete local logout even if token expired or server is unreachable.
				}
			}
		}
	} finally {
		clearLocalAuthSession();
		clearActiveNodeSession();
		clearSharedApiKey();
	}
}
