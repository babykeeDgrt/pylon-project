<script lang="ts">
	import type { AuthMode } from '@noid-cloud/shared';
	import Icon from './Icon.svelte';

	let {
		authMode,
		busyProvider = null,
		disabled = false,
		onSelectProvider
	}: {
		authMode: AuthMode | null;
		busyProvider?: 'google' | 'github' | null;
		disabled?: boolean;
		onSelectProvider: (provider: 'google' | 'github') => void;
	} = $props();

	let oauthSupported = $derived(authMode === 'supabase');
	let isDisabled = $derived(disabled || !oauthSupported || busyProvider !== null);
	let disabledTitle = $derived(
		authMode === 'local-test' ? 'OAuth requires Supabase Auth' : undefined
	);
</script>

<div class="space-y-2.5">
	<div class="grid gap-2.5 sm:grid-cols-2">
		<button
			type="button"
			data-testid="oauth-google-button"
			disabled={isDisabled}
			title={disabledTitle}
			onclick={() => onSelectProvider('google')}
			class="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 text-sm font-medium text-zinc-100 transition hover:border-zinc-500 hover:bg-zinc-900 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-950/60 disabled:text-zinc-500"
		>
			{#if busyProvider === 'google'}
				<Icon name="spinner" class="h-4 w-4" />
			{:else}
				<svg class="h-4 w-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
					<path
						fill="#4285F4"
						d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3.01h3.88c2.27-2.09 3.54-5.17 3.54-8.88Z"
					/>
					<path
						fill="#34A853"
						d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.01c-1.08.72-2.45 1.15-4.05 1.15-3.12 0-5.77-2.11-6.72-4.96H1.29v3.11A12 12 0 0 0 12 24Z"
					/>
					<path
						fill="#FBBC05"
						d="M5.28 14.27a7.2 7.2 0 0 1 0-4.54V6.62H1.29a12 12 0 0 0 0 10.76l3.99-3.11Z"
					/>
					<path
						fill="#EA4335"
						d="M12 4.77c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.29 6.62l3.99 3.11c.95-2.85 3.6-4.96 6.72-4.96Z"
					/>
				</svg>
			{/if}
			<span>Continue with Google</span>
		</button>

		<button
			type="button"
			data-testid="oauth-github-button"
			disabled={isDisabled}
			title={disabledTitle}
			onclick={() => onSelectProvider('github')}
			class="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-700 bg-zinc-950 px-3.5 py-2.5 text-sm font-medium text-zinc-100 transition hover:border-zinc-500 hover:bg-zinc-900 disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-950/60 disabled:text-zinc-500"
		>
			{#if busyProvider === 'github'}
				<Icon name="spinner" class="h-4 w-4" />
			{:else}
				<svg class="h-4 w-4 shrink-0 fill-current" viewBox="0 0 24 24" aria-hidden="true">
					<path
						d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.69-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.02 1.76 2.69 1.25 3.34.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.29 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.16 1.18a10.97 10.97 0 0 1 5.76 0c2.2-1.49 3.16-1.18 3.16-1.18.63 1.59.23 2.76.11 3.05.74.8 1.18 1.83 1.18 3.09 0 4.41-2.69 5.39-5.26 5.67.41.36.78 1.06.78 2.13 0 1.54-.01 2.78-.01 3.16 0 .31.21.68.8.56A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"
					/>
				</svg>
			{/if}
			<span>Continue with GitHub</span>
		</button>
	</div>

	{#if authMode === 'local-test'}
		<p class="text-center text-xs text-zinc-500">OAuth requires Supabase Auth.</p>
	{/if}
</div>
