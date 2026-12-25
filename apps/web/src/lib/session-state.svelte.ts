import type { AccountUser, PublicConfigResponse } from '@noid-cloud/shared';

interface SessionState {
	ready: boolean;
	config: PublicConfigResponse | null;
	accessToken: string | null;
	user: AccountUser | null;
}

export const sessionState = $state<SessionState>({
	ready: false,
	config: null,
	accessToken: null,
	user: null
});

export function setAuthState(
	config: PublicConfigResponse,
	accessToken: string | null,
	user: AccountUser | null
): void {
	sessionState.config = config;
	sessionState.accessToken = accessToken;
	sessionState.user = user;
	sessionState.ready = true;
}

export function clearAuthSession(): void {
	sessionState.accessToken = null;
	sessionState.user = null;
	sessionState.ready = true;
}
