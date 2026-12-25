<script lang="ts">
	import { goto } from '$app/navigation';
	import type { PublicConfigResponse } from '@noid-cloud/shared';
	import { ApiError } from '$lib/api';
	import {
		getAuthSession,
		signInWithOAuth,
		signUpWithPassword,
		validatePasswordStrength
	} from '$lib/auth';
	import AuthOAuthButtons from '$lib/components/AuthOAuthButtons.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import { fetchPublicConfig } from '$lib/config';
	import { sessionState, setAuthState } from '$lib/session-state.svelte';

	let config = $state<PublicConfigResponse | null>(sessionState.config);
	let email = $state('');
	let password = $state('');
	let confirmPassword = $state('');
	let showPassword = $state(false);
	let showConfirm = $state(false);

	let touchedEmail = $state(false);
	let touchedPassword = $state(false);
	let touchedConfirm = $state(false);
	let submitted = $state(false);

	let submitting = $state(false);
	let oauthBusy = $state<'google' | 'github' | null>(null);
	let serverError = $state<string | null>(null);
	let confirmationNotice = $state<string | null>(null);
	let checkingSession = $state(true);

	const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

	let strength = $derived(validatePasswordStrength(password));
	let emailError = $derived(
		(touchedEmail || submitted) && !EMAIL_RE.test(email.trim())
			? 'Enter a valid email address (for example, you@example.com).'
			: null
	);
	let passwordError = $derived(
		(touchedPassword || submitted) && !strength.valid ? strength.message : null
	);
	let confirmError = $derived(
		(touchedConfirm || submitted) && confirmPassword !== password
			? 'Passwords do not match.'
			: (touchedConfirm || submitted) && confirmPassword.length === 0
				? 'Confirm your password.'
				: null
	);

	let strengthBarColor = $derived(
		strength.label === 'Strong'
			? 'bg-emerald-400'
			: strength.label === 'Fair'
				? 'bg-amber-400'
				: 'bg-rose-400'
	);
	let strengthTextColor = $derived(
		strength.label === 'Strong'
			? 'text-emerald-300'
			: strength.label === 'Fair'
				? 'text-amber-300'
				: 'text-rose-300'
	);
	let strengthWidth = $derived(
		strength.score === 0 ? '0%' : strength.score === 1 ? '33%' : strength.score === 2 ? '66%' : '100%'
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
		confirmationNotice = null;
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
		confirmationNotice = null;

		if (!EMAIL_RE.test(email.trim())) {
			serverError = 'Enter a valid email address (for example, you@example.com).';
			return;
		}
		if (!strength.valid) {
			serverError = strength.message;
			return;
		}
		if (confirmPassword !== password) {
			serverError = 'Passwords do not match.';
			return;
		}

		submitting = true;
		try {
			const resolvedConfig = config ?? (await fetchPublicConfig());
			config = resolvedConfig;
			const result = await signUpWithPassword(email, password, { config: resolvedConfig });

			if (result.emailConfirmationRequired || !result.session) {
				confirmationNotice = `Account created for ${email.trim()}. Check your inbox to confirm your email address, then sign in.`;
				password = '';
				confirmPassword = '';
				return;
			}

			setAuthState(resolvedConfig, result.session.accessToken, result.session.user);
			await goto('/', { replaceState: true });
		} catch (err) {
			serverError =
				err instanceof ApiError ? err.message : 'Registration failed. Please try again.';
		} finally {
			submitting = false;
		}
	}
</script>

<div class="mx-auto flex max-w-md flex-col justify-center py-6 sm:py-10">
	<section
		aria-labelledby="register-heading"
		class="space-y-6 rounded-2xl border border-zinc-800 bg-zinc-900/80 p-6 shadow-xl sm:p-8"
	>
		<div class="space-y-2 text-center">
			<span
				class="mx-auto flex h-11 w-11 items-center justify-center rounded-lg border border-emerald-500/50 bg-zinc-950 font-mono text-lg font-bold tracking-tighter text-emerald-300 shadow-[inset_0_1px_0_rgba(52,211,153,0.18)]"
				aria-hidden="true"
			>
				01
			</span>
			<h1 id="register-heading" class="text-xl font-semibold tracking-tight text-zinc-50 sm:text-2xl">
				Create your 01 account
			</h1>
			<p class="text-xs leading-relaxed text-zinc-400">
				Deploy a dedicated single-tenant Parano1d node with authenticated RPC and AES-256-GCM key
				sealing.
			</p>
		</div>

		{#if checkingSession}
			<div class="flex items-center justify-center gap-2 py-8 text-xs text-zinc-400">
				<Icon name="spinner" class="h-4 w-4 text-emerald-400" />
				<span>Checking session…</span>
			</div>
		{:else if confirmationNotice}
			<div
				data-testid="register-notice"
				role="status"
				class="space-y-4 rounded-xl border border-emerald-500/40 bg-emerald-950/35 p-5 text-center text-sm text-emerald-100"
			>
				<Icon name="mail" class="mx-auto h-7 w-7 text-emerald-400" />
				<p class="leading-relaxed">{confirmationNotice}</p>
				<a
					href="/login"
					data-testid="login-link"
					class="inline-flex items-center justify-center rounded-lg border border-emerald-400/50 bg-emerald-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400"
				>
					Go to Sign In
				</a>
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
					<label for="register-email" class="block text-xs font-semibold uppercase tracking-wider text-zinc-300">
						Email Address
					</label>
					<input
						id="register-email"
						data-testid="register-email-input"
						name="email"
						type="email"
						autocomplete="username"
						spellcheck="false"
						enterkeyhint="next"
						required
						bind:value={email}
						onblur={() => (touchedEmail = true)}
						aria-invalid={emailError ? 'true' : 'false'}
						aria-describedby={emailError ? 'register-email-error' : undefined}
						placeholder="you@example.com"
						class="w-full rounded-lg border bg-zinc-950 px-3.5 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 transition {emailError
							? 'border-rose-500'
							: 'border-zinc-700 hover:border-zinc-500'}"
					/>
					{#if emailError}
						<p id="register-email-error" class="flex items-center gap-1.5 text-xs text-rose-300">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{emailError}</span>
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<label for="register-password" class="block text-xs font-semibold uppercase tracking-wider text-zinc-300">
						Password
					</label>
					<p id="register-password-rules" class="text-[11px] text-zinc-400">
						Minimum 8 characters with at least one letter and one number.
					</p>
					<div class="relative flex items-center">
						<input
							id="register-password"
							data-testid="register-password-input"
							name="new-password"
							type={showPassword ? 'text' : 'password'}
							autocomplete="new-password"
							minlength={8}
							enterkeyhint="next"
							required
							bind:value={password}
							onblur={() => (touchedPassword = true)}
							aria-invalid={passwordError ? 'true' : 'false'}
							aria-describedby="register-password-rules{passwordError ? ' register-password-error' : ''}"
							placeholder="Create a strong password"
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

					<!-- Live password strength readout -->
					<div data-testid="password-strength" class="space-y-1.5 pt-1">
						<div class="flex items-center justify-between text-[11px]">
							<span class="text-zinc-400">Password strength</span>
							<span class="font-semibold {password.length > 0 ? strengthTextColor : 'text-zinc-500'}">
								{password.length > 0 ? strength.label : '—'}
							</span>
						</div>
						<div class="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
							<div
								class="h-full rounded-full transition-all {strengthBarColor}"
								style="width: {strengthWidth}"
							></div>
						</div>
					</div>

					{#if passwordError}
						<p id="register-password-error" class="flex items-center gap-1.5 text-xs text-rose-300">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{passwordError}</span>
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<label for="register-confirm" class="block text-xs font-semibold uppercase tracking-wider text-zinc-300">
						Confirm Password
					</label>
					<div class="relative flex items-center">
						<input
							id="register-confirm"
							data-testid="register-confirm-input"
							name="confirm-password"
							type={showConfirm ? 'text' : 'password'}
							autocomplete="new-password"
							enterkeyhint="done"
							required
							bind:value={confirmPassword}
							onblur={() => (touchedConfirm = true)}
							aria-invalid={confirmError ? 'true' : 'false'}
							aria-describedby={confirmError ? 'register-confirm-error' : undefined}
							placeholder="Re-enter your password"
							class="w-full rounded-lg border bg-zinc-950 py-2.5 pr-11 pl-3.5 text-sm text-zinc-100 placeholder:text-zinc-500 transition {confirmError
								? 'border-rose-500'
								: 'border-zinc-700 hover:border-zinc-500'}"
						/>
						<button
							type="button"
							aria-pressed={showConfirm}
							aria-label={showConfirm ? 'Hide confirmation password' : 'Show confirmation password'}
							onclick={() => (showConfirm = !showConfirm)}
							class="absolute right-2 rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
						>
							<Icon name={showConfirm ? 'eye-off' : 'eye'} class="h-4 w-4" />
						</button>
					</div>
					{#if confirmError}
						<p id="register-confirm-error" class="flex items-center gap-1.5 text-xs text-rose-300">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{confirmError}</span>
						</p>
					{/if}
				</div>

				{#if serverError}
					<div
						data-testid="register-error"
						role="alert"
						class="flex items-start gap-2 rounded-lg border border-rose-500/50 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-100"
					>
						<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
						<span>{serverError}</span>
					</div>
				{/if}

				<button
					type="submit"
					data-testid="register-submit-button"
					disabled={submitting || oauthBusy !== null}
					class="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-400/50 bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
				>
					{#if submitting}
						<Icon name="spinner" class="h-4 w-4" />
						<span>Creating Account…</span>
					{:else}
						<span>Create Account</span>
					{/if}
				</button>
			</form>

			<p class="text-center text-xs text-zinc-400">
				Already have an account?
				<a
					href="/login"
					data-testid="login-link"
					class="font-semibold text-emerald-300 hover:text-emerald-200 hover:underline"
				>
					Sign in
				</a>
			</p>
		{/if}
	</section>
</div>
