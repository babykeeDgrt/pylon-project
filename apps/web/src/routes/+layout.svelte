<script lang="ts">
	import '../app.css';
	import { getAuthSession } from '$lib/auth';
	import { sessionState, setAuthState } from '$lib/session-state.svelte';
	import { clearActiveNodeSession, clearSharedApiKey } from '$lib/storage';
	import { getSupabaseClient } from '$lib/supabase';

	let { children } = $props();

	$effect(() => {
		let active = true;
		let unsubscribe: (() => void) | null = null;

		void getAuthSession()
			.then((state) => {
				if (!active) return;
				let previousUserId = state.user?.id ?? null;
				if (!state.accessToken || !state.user) {
					clearActiveNodeSession();
					clearSharedApiKey();
				}
				setAuthState(state.config, state.accessToken, state.user);

				if (state.config.authMode === 'supabase') {
					const client = getSupabaseClient(state.config);
					if (client) {
						const { data } = client.auth.onAuthStateChange((event, session) => {
							if (!active) return;
							const nextUserId = session?.user.id ?? null;
							if (
								event === 'SIGNED_OUT' ||
								!session ||
								(previousUserId !== null && nextUserId !== previousUserId)
							) {
								clearActiveNodeSession();
								clearSharedApiKey();
							}
							previousUserId = nextUserId;
							setAuthState(
								state.config,
								event === 'SIGNED_OUT' ? null : (session?.access_token ?? null),
								event === 'SIGNED_OUT' || !session
									? null
									: { id: session.user.id, email: session.user.email ?? null }
							);
						});
						unsubscribe = () => data.subscription.unsubscribe();
					}
				}
			})
			.catch(() => {
				if (!active) return;
				sessionState.ready = true;
			});

		return () => {
			active = false;
			unsubscribe?.();
		};
	});
</script>

<div class="min-h-screen bg-[var(--bg)] text-[var(--text)]">
	<a
		href="#main-content"
		class="visually-hidden focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-[var(--radius-sm)] focus:bg-[var(--accent)] focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-[var(--accent-ink)]"
	>
		Skip to main content
	</a>

	<div class="min-h-screen">
		{@render children()}
	</div>
</div>
