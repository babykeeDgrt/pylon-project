<script lang="ts">
	import '../app.css';
	import { goto } from '$app/navigation';
	import { getAuthSession, signOut } from '$lib/auth';
	import Icon from '$lib/components/Icon.svelte';
	import { clearAuthSession, sessionState, setAuthState } from '$lib/session-state.svelte';
	import { getSupabaseClient } from '$lib/supabase';

	let { children } = $props();
	let signingOut = $state(false);

	$effect(() => {
		let active = true;
		let unsubscribe: (() => void) | null = null;

		void getAuthSession()
			.then((state) => {
				if (!active) return;
				setAuthState(state.config, state.accessToken, state.user);

				if (state.config.authMode === 'supabase') {
					const client = getSupabaseClient(state.config);
					if (client) {
						const { data } = client.auth.onAuthStateChange((_event, session) => {
							if (!active) return;
							setAuthState(
								state.config,
								session?.access_token ?? null,
								session
									? { id: session.user.id, email: session.user.email ?? null }
									: null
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

	async function handleSignOut() {
		signingOut = true;
		try {
			await signOut({ config: sessionState.config ?? undefined });
		} finally {
			clearAuthSession();
			signingOut = false;
			await goto('/login', { replaceState: true });
		}
	}
</script>

<div class="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
	<a
		href="#main-content"
		class="visually-hidden focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-emerald-500 focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-zinc-950"
	>
		Skip to main content
	</a>

	<header class="border-b border-zinc-800 bg-zinc-950/95">
		<div class="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
			<a href="/" class="flex items-center gap-3 rounded-md focus-visible:outline-offset-4">
				<span
					class="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/50 bg-zinc-900 font-mono text-sm font-bold tracking-tighter text-emerald-300 shadow-[inset_0_1px_0_rgba(52,211,153,0.18)]"
					aria-hidden="true"
				>
					01
				</span>
				<div class="flex items-baseline gap-2.5">
					<span class="font-mono text-base font-bold tracking-tight text-zinc-50">01</span>
					<span class="hidden text-xs font-medium text-zinc-400 sm:inline">Parano1d NaaS</span>
				</div>
			</a>

			<div class="flex items-center gap-2.5">
				<span
					class="hidden rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-0.5 font-mono text-[11px] font-medium text-zinc-400 sm:inline-flex"
				>
					parano1d v2.1.0
				</span>

				{#if sessionState.user}
					<span
						data-testid="header-user-email"
						class="hidden max-w-[14rem] truncate text-xs font-medium text-zinc-300 md:inline"
					>
						{sessionState.user.email ?? 'Signed in'}
					</span>
					<button
						type="button"
						data-testid="sign-out-button"
						disabled={signingOut}
						onclick={handleSignOut}
						class="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
					>
						<Icon name="log-out" class="h-3.5 w-3.5" />
						<span>{signingOut ? 'Signing out…' : 'Sign Out'}</span>
					</button>
				{/if}
			</div>
		</div>
	</header>

	<main id="main-content" class="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
		{@render children()}
	</main>

	<footer class="border-t border-zinc-800/80 bg-zinc-950">
		<div
			class="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-zinc-500 sm:px-6"
		>
			<span>
				01 · Dedicated single-tenant Parano1d nodes · AES-256-GCM key sealing · Authenticated RPC gateway
			</span>
			<span class="font-mono">01 · parano1d v2.1.0</span>
		</div>
	</footer>
</div>
