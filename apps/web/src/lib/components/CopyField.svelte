<script lang="ts">
	import { copyToClipboard } from '$lib/clipboard';
	import Icon from './Icon.svelte';

	let {
		id,
		label = '',
		value,
		description,
		secret = false,
		revealed = $bindable(false),
		wrap = false,
		valueTestId,
		copyTestId,
		toggleTestId,
		copyAriaLabel,
		onAnnounce
	}: {
		id: string;
		label?: string;
		value: string;
		description?: string;
		secret?: boolean;
		revealed?: boolean;
		wrap?: boolean;
		valueTestId: string;
		copyTestId: string;
		toggleTestId?: string;
		copyAriaLabel: string;
		onAnnounce?: (message: string) => void;
	} = $props();

	let copied = $state(false);
	let copyFailed = $state(false);
	let resetTimer: ReturnType<typeof setTimeout> | undefined;

	let displayedValue = $derived(
		secret && !revealed ? '•'.repeat(Math.min(Math.max(value.length, 24), 40)) : value
	);

	$effect(() => {
		return () => {
			if (resetTimer) clearTimeout(resetTimer);
		};
	});

	async function handleCopy() {
		const ok = await copyToClipboard(value);
		const subject = label || 'Value';
		if (resetTimer) clearTimeout(resetTimer);
		if (ok) {
			copied = true;
			copyFailed = false;
			onAnnounce?.(`${subject} copied to clipboard.`);
		} else {
			copied = false;
			copyFailed = true;
			onAnnounce?.(`Could not copy ${subject} automatically.`);
		}
		resetTimer = setTimeout(() => {
			copied = false;
			copyFailed = false;
		}, 2000);
	}
</script>

<div class="space-y-1.5">
	{#if label || description}
		<div class="flex flex-wrap items-baseline justify-between gap-2">
			{#if label}
				<label for={id} class="text-xs font-medium text-[var(--text-muted)]">
					{label}
				</label>
			{/if}
			{#if description}
				<span id="{id}-desc" class="text-xs text-[var(--text-subtle)]">{description}</span>
			{/if}
		</div>
	{/if}
	<div
		class="copy-row flex-col items-stretch sm:flex-row {wrap
			? 'sm:items-start'
			: 'sm:items-center'}"
	>
		<output
			{id}
			data-testid={valueTestId}
			data-revealed={secret ? String(revealed) : 'true'}
			aria-describedby={description ? `${id}-desc` : undefined}
			class="min-w-0 flex-1 py-0.5 font-mono text-[12.5px] text-[var(--text)] select-all {wrap
				? 'whitespace-normal break-all overflow-visible'
				: 'overflow-x-auto whitespace-nowrap [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'}"
		>
			{displayedValue}
		</output>
		<div class="flex shrink-0 items-center justify-end gap-1.5">
			{#if secret}
				<button
					type="button"
					data-testid={toggleTestId}
					aria-pressed={revealed}
					aria-label={revealed ? `Hide ${label || 'value'}` : `Show ${label || 'value'}`}
					onclick={() => (revealed = !revealed)}
					class="btn btn-sm"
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
				class="btn btn-sm min-w-[4.75rem] {copied
					? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
					: copyFailed
						? 'border-[var(--rose-border)] bg-[var(--rose-soft)] text-[var(--rose-text)]'
						: ''}"
			>
				{#if copied}
					<Icon name="check" class="h-3.5 w-3.5" />
					<span>Copied</span>
				{:else if copyFailed}
					<Icon name="warning" class="h-3.5 w-3.5" />
					<span>Failed</span>
				{:else}
					<Icon name="copy" class="h-3.5 w-3.5" />
					<span>Copy</span>
				{/if}
			</button>
		</div>
	</div>
</div>
