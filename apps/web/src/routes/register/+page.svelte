<script lang="ts">
	import { untrack } from 'svelte';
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
	import PylonLogo from '$lib/components/PylonLogo.svelte';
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
			? 'bg-[var(--accent)]'
			: strength.label === 'Fair'
				? 'bg-[var(--amber)]'
				: 'bg-[var(--rose)]'
	);
	let strengthTextColor = $derived(
		strength.label === 'Strong'
			? 'text-[var(--accent-text)]'
			: strength.label === 'Fair'
				? 'text-[var(--amber-text)]'
				: 'text-[var(--rose-text)]'
	);
	let strengthWidth = $derived(
		strength.score === 0 ? '0%' : strength.score === 1 ? '33%' : strength.score === 2 ? '66%' : '100%'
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

<main
	id="main-content"
	tabindex="-1"
	class="mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-10 outline-none sm:px-6"
>
	<section
		aria-labelledby="register-heading"
		class="card space-y-6 rounded-[var(--radius-lg)] p-6 sm:p-8"
	>
		<div class="space-y-2 text-center">
			<PylonLogo size={40} class="mx-auto" />
			<h1
				id="register-heading"
				class="text-xl font-semibold tracking-tight text-[var(--text)] sm:text-[22px]"
			>
				Create your Pylon account
			</h1>
			<p class="text-xs leading-relaxed text-[var(--text-muted)]">
				Deploy a dedicated single-tenant Parano1d node with authenticated RPC and AES-256-GCM key
				sealing.
			</p>
		</div>

		{#if checkingSession}
			<div class="flex items-center justify-center gap-2 py-8 text-xs text-[var(--text-muted)]">
				<Icon name="spinner" class="h-4 w-4 text-[var(--accent-text)]" />
				<span>Checking session…</span>
			</div>
		{:else if confirmationNotice}
			<div
				data-testid="register-notice"
				role="status"
				class="banner banner-emerald flex-col items-center justify-center gap-4 p-5 text-center text-sm"
			>
				<Icon name="mail" class="h-7 w-7 text-[var(--accent-text)]" />
				<p class="leading-relaxed text-[var(--text)]">{confirmationNotice}</p>
				<a
					href="/login"
					data-testid="login-link"
					class="btn btn-primary rounded-[var(--radius)] px-4 py-2 text-xs"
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
					<label for="register-email" class="block text-xs font-medium text-[var(--text-muted)]">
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
						oninput={() => {
							if (serverError) serverError = null;
						}}
						onblur={() => (touchedEmail = true)}
						aria-invalid={emailError ? 'true' : 'false'}
						aria-describedby={emailError ? 'register-email-error' : undefined}
						placeholder="you@example.com"
						class="input py-2.5 text-sm"
					/>
					{#if emailError}
						<p id="register-email-error" class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{emailError}</span>
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<label for="register-password" class="block text-xs font-medium text-[var(--text-muted)]">
						Password
					</label>
					<p id="register-password-rules" class="text-[11px] text-[var(--text-subtle)]">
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
							oninput={() => {
								if (serverError) serverError = null;
							}}
							onblur={() => (touchedPassword = true)}
							aria-invalid={passwordError ? 'true' : 'false'}
							aria-describedby="register-password-rules{passwordError ? ' register-password-error' : ''}"
							placeholder="Create a strong password"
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

					<!-- Live password strength readout -->
					<div data-testid="password-strength" class="space-y-1.5 pt-1">
						<div class="flex items-center justify-between text-[11px]">
							<span class="text-[var(--text-muted)]">Password strength</span>
							<span class="font-medium {password.length > 0 ? strengthTextColor : 'text-[var(--text-subtle)]'}">
								{password.length > 0 ? strength.label : '—'}
							</span>
						</div>
						<div class="h-1.5 w-full overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface-inset)]">
							<div
								class="h-full rounded-full transition-all {strengthBarColor}"
								style="width: {strengthWidth}"
							></div>
						</div>
					</div>

					{#if passwordError}
						<p id="register-password-error" class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{passwordError}</span>
						</p>
					{/if}
				</div>

				<div class="space-y-1.5">
					<label for="register-confirm" class="block text-xs font-medium text-[var(--text-muted)]">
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
							oninput={() => {
								if (serverError) serverError = null;
							}}
							onblur={() => (touchedConfirm = true)}
							aria-invalid={confirmError ? 'true' : 'false'}
							aria-describedby={confirmError ? 'register-confirm-error' : undefined}
							placeholder="Re-enter your password"
							class="input py-2.5 pr-11 text-sm"
						/>
						<button
							type="button"
							aria-pressed={showConfirm}
							aria-label={showConfirm ? 'Hide confirmation password' : 'Show confirmation password'}
							onclick={() => (showConfirm = !showConfirm)}
							class="btn btn-ghost icon-btn absolute right-1.5"
						>
							<Icon name={showConfirm ? 'eye-off' : 'eye'} class="h-4 w-4" />
						</button>
					</div>
					{#if confirmError}
						<p id="register-confirm-error" class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]">
							<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
							<span>{confirmError}</span>
						</p>
					{/if}
				</div>

				{#if serverError}
					<div
						data-testid="register-error"
						role="alert"
						class="banner banner-rose justify-start gap-2 text-xs"
					>
						<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
						<span>{serverError}</span>
					</div>
				{/if}

				<button
					type="submit"
					data-testid="register-submit-button"
					disabled={submitting || oauthBusy !== null}
					class="btn btn-primary w-full rounded-[var(--radius)] py-2.5 text-sm"
				>
					{#if submitting}
						<Icon name="spinner" class="h-4 w-4" />
						<span>Creating Account…</span>
					{:else}
						<span>Create Account</span>
					{/if}
				</button>
			</form>

			<p class="text-center text-xs text-[var(--text-muted)]">
				Already have an account?
				<a
					href="/login"
					data-testid="login-link"
					class="font-medium text-[var(--accent-text)] hover:underline"
				>
					Sign in
				</a>
			</p>
		{/if}
	</section>
</main>
