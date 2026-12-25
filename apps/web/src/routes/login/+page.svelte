<script lang="ts">
	import { goto } from '$app/navigation';
	import type { PublicConfigResponse } from '@noid-cloud/shared';
	import { ApiError } from '$lib/api';
	import { getAuthSession, signInWithOAuth, signInWithPassword } from '$lib/auth';
	import AuthOAuthButtons from '$lib/components/AuthOAuthButtons.svelte';
	import Icon from '$lib/components/Icon.svelte';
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
		(touchedPassword || submitted) && password.length === 0
			? 'Enter your password.'
			: null
	);

	$effect(() => {
		let active = true;

		void (async () => {
			try {
				const auth = await getAuthSession({ config: sessionState.config ?? undefined });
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

<div class="mx-auto flex max-w-md flex-col justify-center py-6 sm:py-10">
	<section
		aria-labelledby="login-heading"
		class="space-y-6 rounded-2xl border border-zinc-800 bg-zinc-900/80 p-6 shadow-xl sm:p-8"
	>
		<div class="space-y-2 text-center">
			<span
				class="mx-auto flex h-11 w-11 items-center justify-center rounded-lg border border-emerald-500/50 bg-zinc-950 font-mono text-lg font-bold tracking-tighter text-emerald-300 shadow-[inset_0_1px_0_rgba(52,211,153,0.18)]"
				aria-hidden="true"
			>
				01
			</span>
			<h1 id="login-heading" class="text-xl font-semibold tracking-tight text-zinc-50 sm:text-2xl">
				Sign in to 01 Console
			</h1>
			<p class="text-xs leading-relaxed text-zinc-400">
				Access your dedicated Parano1d node, RPC credentials, backups, and billing settings.
			</p>
		</div>

		{#if checkingSession}
			<div class="flex items-center justify-center gap-2 py-8 text-xs text-zinc-400">
				<Icon name="spinner" class="h-4 w-4 text-emerald-400" />
				<span>Checking session…</span>
			</div>
		{:else}
			<AuthOAuthButtons
				authMode={config?.authMode ?? null}
				busyProvider={oauthBusy}
				disabled={submitting}
				onSelectProvider={handleOAuth}
			/>

			<div class="relative flex items-center" aria-hidden="true">
				<div class="flex-1 border-t border-zinc-800"></div>
				<span class="px-3 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
					or email
				</span>
				<div class="flex-1 border-t border-zinc-800"></div>
			</div>

			<form onsubmit={handleSubmit} class="space-y-4" novalidate>
				<div class="space-y-1.5">
					<label for="login-email" class="block text-xs font-semibold uppercase tracking-wider text-zinc-300">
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
						onblur={() => (touchedEmail = true)}
						aria-invalid={emailError ? 'true' : 'false'}
						aria-describedby={emailError ? 'login-email-error' : undefined}
						placeholder="you@example.com"
						class="w-full rounded-lg border bg-zinc-950 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 transition {emailError
							? 'border-rose-500'
							: 'border-zinc-700 hover:border-zinc-500'}"
					/>
					{#if emailError}
						<p id="login-email-error" class="flex items-center gap-1.5 text-xs text-rose-300">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{emailError}</span>
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<label for="login-password" class="block text-xs font-semibold uppercase tracking-wider text-zinc-300">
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
							onblur={() => (touchedPassword = true)}
							aria-invalid={passwordError ? 'true' : 'false'}
							aria-describedby={passwordError ? 'login-password-error' : undefined}
							placeholder="Enter your password"
							class="w-full rounded-lg border bg-zinc-950 py-2.5 pr-11 pl-3.5 text-sm text-zinc-100 placeholder:text-zinc-500 transition {passwordError
								? 'border-rose-500'
								: 'border-zinc-700 hover:border-zinc-500'}"
						/>
						<button
							type="button"
							aria-pressed={showPassword}
							aria-label={showPassword ? 'Hide password' : 'Show password'}
							onclick={() => (showPassword = !showPassword)}
							class="absolute right-2 rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
						>
							<Icon name={showPassword ? 'eye-off' : 'eye'} class="h-4 w-4" />
						</button>
					</div>
					{#if passwordError}
						<p id="login-password-error" class="flex items-center gap-1.5 text-xs text-rose-300">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{passwordError}</span>
						</p>
					{/if}
				</div>

				{#if serverError}
					<div
						data-testid="login-error"
						role="alert"
						class="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-100"
					>
						<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
						<span>{serverError}</span>
					</div>
				{/if}

				<button
					type="submit"
					data-testid="login-submit-button"
					disabled={submitting || oauthBusy !== null}
					class="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-400/50 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
				>
					{#if submitting}
						<Icon name="spinner" class="h-4 w-4" />
						<span>Signing In…</span>
					{:else}
						<span>Sign In</span>
					{/if}
				</button>
			</form>

			<p class="text-center text-xs text-zinc-400">
				New to 01?
				<a
					href="/register"
					data-testid="register-link"
					class="font-semibold text-emerald-300 hover:text-emerald-200 hover:underline"
				>
					Create an account
				</a>
			</p>
		{/if}
	</section>
</div>
