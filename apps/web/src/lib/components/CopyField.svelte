<script lang="ts">
	import { copyToClipboard } from '$lib/clipboard';
	import Icon from './Icon.svelte';

	let {
		id,
		label,
		value,
		description,
		secret = false,
		revealed = $bindable(false),
		valueTestId,
		copyTestId,
		toggleTestId,
		copyAriaLabel,
		onAnnounce
	}: {
		id: string;
		label: string;
		value: string;
		description?: string;
		secret?: boolean;
		revealed?: boolean;
		valueTestId: string;
		copyTestId: string;
		toggleTestId?: string;
		copyAriaLabel: string;
		onAnnounce?: (message: string) => void;
	} = $props();

	let copied = $state(false);
	let copyFailed = $state(false);
	let resetTimer: ReturnType<typeof setTimeout> | undefined;

	let displayedValue = $derived(secret && !revealed ? '•'.repeat(Math.min(Math.max(value.length, 24), 40)) : value);

	$effect(() => {
		return () => {
			if (resetTimer) clearTimeout(resetTimer);
		};
	});

	async function handleCopy() {
		const ok = await copyToClipboard(value);
		if (resetTimer) clearTimeout(resetTimer);
		if (ok) {
			copied = true;
			copyFailed = false;
			onAnnounce?.(`${label} copied to clipboard.`);
		} else {
			copied = false;
			copyFailed = true;
			onAnnounce?.(`Could not copy ${label} automatically.`);
		}
		resetTimer = setTimeout(() => {
			copied = false;
			copyFailed = false;
		}, 2000);
	}
</script>

<div class="space-y-1.5">
	<div class="flex flex-wrap items-baseline justify-between gap-2">
		<label for={id} class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
			{label}
		</label>
		{#if description}
			<span id="{id}-desc" class="text-xs text-zinc-400">{description}</span>
		{/if}
	</div>
	<div
		class="flex flex-col gap-2 rounded-lg border border-zinc-700 bg-zinc-950 p-2 sm:flex-row sm:items-center"
	>
		<output
			{id}
			data-testid={valueTestId}
			data-revealed={secret ? String(revealed) : 'true'}
			aria-describedby={description ? `${id}-desc` : undefined}
			class="min-w-0 flex-1 overflow-x-auto px-2 py-1 font-mono text-sm text-zinc-100 select-all whitespace-nowrap"
		>
			{displayedValue}
		</output>
		<div class="flex shrink-0 items-center justify-end gap-1.5">
			{#if secret}
				<button
					type="button"
					data-testid={toggleTestId}
					aria-pressed={revealed}
					aria-label={revealed ? `Hide ${label}` : `Show ${label}`}
					onclick={() => (revealed = !revealed)}
					class="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-800"
				>
					<Icon name={revealed ? 'eye-off' : 'eye'} class="h-3.5 w-3.5" />
					<span>{revealed ? 'Hide' : 'Show'}</span>
				</button>
			{/if}
			<button
				type="button"
				data-testid={copyTestId}
				aria-label={copyAriaLabel}
				onclick={handleCopy}
				class="inline-flex min-w-[5.25rem] items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition {copied
					? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
					: copyFailed
						? 'border-rose-500/70 bg-rose-950/70 text-rose-200'
						: 'border-zinc-700 bg-zinc-800 text-zinc-100 hover:border-zinc-500 hover:bg-zinc-700'}"
			>
				{#if copied}
					<Icon name="check" class="h-3.5 w-3.5 text-emerald-400" />
					<span>Copied</span>
				{:else if copyFailed}
					<Icon name="warning" class="h-3.5 w-3.5 text-rose-400" />
					<span>Failed</span>
				{:else}
					<Icon name="copy" class="h-3.5 w-3.5" />
					<span>Copy</span>
				{/if}
			</button>
		</div>
	</div>
</div>
