<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import type { PublicConfigResponse } from '@noid-cloud/shared';
	import { ApiError } from '$lib/api';
	import { getAuthSession, signInWithOAuth, signInWithPassword } from '$lib/auth';
	import AuthOAuthButtons from '$lib/components/AuthOAuthButtons.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import PylonLogo from '$lib/components/PylonLogo.svelte';
	import { fetchPublicConfig } from '$lib/config';
	import { sessionState, setAuthState } from '$lib/session-state.svelte';

	let config = $state<PublicConfigResponse | null>(sessionState.config);
	let email = $state('');
	let password = $state('');
	let showPassword = $state(false);
	let touchedEmail = $state(false);
	let touchedPassword = $state(false);
	let submitted = $state(false);

	let submitting = $state(false);
	let oauthBusy = $state<'google' | 'github' | null>(null);
	let serverError = $state<string | null>(null);
	let checkingSession = $state(true);

	const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

	let emailError = $derived(
		(touchedEmail || submitted) && !EMAIL_RE.test(email.trim())
			? 'Enter a valid email address (for example, you@example.com).'
			: null
	);
	let passwordError = $derived(
		(touchedPassword || submitted) && password.length === 0 ? 'Enter your password.' : null
	);

	$effect(() => {
		let active = true;

		void (async () => {
			try {
				const auth = await getAuthSession({
					config: untrack(() => sessionState.config ?? undefined)
				});
				if (!active) return;
				config = auth.config;
				setAuthState(auth.config, auth.accessToken, auth.user);
				if (auth.accessToken) {
					await goto('/', { replaceState: true });
					return;
				}
			} catch (err) {
				if (!active) return;
				serverError =
					err instanceof ApiError ? err.message : 'Unable to load authentication settings.';
			} finally {
				if (active) checkingSession = false;
			}
		})();

		return () => {
			active = false;
		};
	});

	async function handleOAuth(provider: 'google' | 'github') {
		serverError = null;
		oauthBusy = provider;
		try {
			const resolvedConfig = config ?? (await fetchPublicConfig());
			config = resolvedConfig;
			await signInWithOAuth(provider, { config: resolvedConfig });
		} catch (err) {
			serverError =
				err instanceof ApiError ? err.message : `Unable to continue with ${provider}.`;
			oauthBusy = null;
		}
	}

	async function handleSubmit(event: SubmitEvent) {
		event.preventDefault();
		submitted = true;
		serverError = null;

		if (!EMAIL_RE.test(email.trim())) {
			serverError = 'Enter a valid email address (for example, you@example.com).';
			return;
		}
		if (password.length === 0) {
			serverError = 'Enter your password.';
			return;
		}

		submitting = true;
		try {
			const resolvedConfig = config ?? (await fetchPublicConfig());
			config = resolvedConfig;
			const session = await signInWithPassword(email, password, { config: resolvedConfig });
			setAuthState(resolvedConfig, session.accessToken, session.user);
			await goto('/', { replaceState: true });
		} catch (err) {
			serverError =
				err instanceof ApiError ? err.message : 'Sign-in failed. Verify your credentials.';
		} finally {
			submitting = false;
		}
	}
</script>

<main
	id="main-content"
	tabindex="-1"
	class="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-10 outline-none sm:px-6"
>
	<section
		aria-labelledby="login-heading"
		class="card space-y-6 rounded-[var(--radius-lg)] p-6 sm:p-8"
	>
		<div class="space-y-2 text-center">
			<PylonLogo size={40} class="mx-auto" />
			<h1
				id="login-heading"
				class="text-xl font-semibold tracking-tight text-[var(--text)] sm:text-[22px]"
			>
				Sign in to Pylon Console
			</h1>
			<p class="text-xs leading-relaxed text-[var(--text-muted)]">
				Access your dedicated Parano1d node, RPC credentials, backups, and billing settings.
			</p>
		</div>

		{#if checkingSession}
			<div class="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]">
				<Icon name="spinner" class="h-4 w-4 text-[var(--accent-text)]" />
				<span>Checking session…</span>
			</div>
		{:else}
			<AuthOAuthButtons
				authMode={config?.authMode ?? null}
				busyProvider={oauthBusy}
				disabled={submitting}
				onSelectProvider={handleOAuth}
			/>

			{#if config?.authMode === 'supabase'}
				<div class="relative flex items-center" aria-hidden="true">
					<div class="flex-1 border-t border-[var(--border)]"></div>
					<span class="px-3 text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						or email
					</span>
					<div class="flex-1 border-t border-[var(--border)]"></div>
				</div>
			{/if}

			<form onsubmit={handleSubmit} class="space-y-4" novalidate>
				<div class="space-y-1.5">
					<label for="login-email" class="block text-xs font-medium text-[var(--text-muted)]">
						Email Address
					</label>
					<input
						id="login-email"
						data-testid="login-email-input"
						name="email"
						type="email"
						autocomplete="username"
						spellcheck="false"
						enterkeyhint="next"
						required
						bind:value={email}
						oninput={() => {
							if (serverError) serverError = null;
						}}
						onblur={() => (touchedEmail = true)}
						aria-invalid={emailError ? 'true' : 'false'}
						aria-describedby={emailError ? 'login-email-error' : undefined}
						placeholder="you@example.com"
						class="input py-2.5 text-sm"
					/>
					{#if emailError}
						<p id="login-email-error" class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{emailError}</span>
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<label for="login-password" class="block text-xs font-medium text-[var(--text-muted)]">
						Password
					</label>
					<div class="relative flex items-center">
						<input
							id="login-password"
							data-testid="login-password-input"
							name="password"
							type={showPassword ? 'text' : 'password'}
							autocomplete="current-password"
							enterkeyhint="done"
							required
							bind:value={password}
							oninput={() => {
								if (serverError) serverError = null;
							}}
							onblur={() => (touchedPassword = true)}
							aria-invalid={passwordError ? 'true' : 'false'}
							aria-describedby={passwordError ? 'login-password-error' : undefined}
							placeholder="Enter your password"
							class="input py-2.5 pr-11 text-sm"
						/>
						<button
							type="button"
							aria-pressed={showPassword}
							aria-label={showPassword ? 'Hide password' : 'Show password'}
							onclick={() => (showPassword = !showPassword)}
							class="btn btn-ghost icon-btn absolute right-1.5"
						>
							<Icon name={showPassword ? 'eye-off' : 'eye'} class="h-4 w-4" />
						</button>
					</div>
					{#if passwordError}
						<p id="login-password-error" class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{passwordError}</span>
						</p>
					{/if}
				</div>

				{#if serverError}
					<div
						data-testid="login-error"
						role="alert"
						class="banner banner-rose justify-start gap-2 text-xs"
					>
						<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
						<span>{serverError}</span>
					</div>
				{/if}

				<button
					type="submit"
					data-testid="login-submit-button"
					disabled={submitting || oauthBusy !== null}
					class="btn btn-primary w-full rounded-[var(--radius)] py-2.5 text-sm"
				>
					{#if submitting}
						<Icon name="spinner" class="h-4 w-4" />
						<span>Signing In…</span>
					{:else}
						<span>Sign In</span>
					{/if}
				</button>
			</form>

			<p class="text-center text-xs text-[var(--text-muted)]">
				New to Pylon?
				<a
					href="/register"
					data-testid="register-link"
					class="font-medium text-[var(--accent-text)] hover:underline"
				>
					Create an account
				</a>
			</p>
		{/if}
	</section>
</main>
