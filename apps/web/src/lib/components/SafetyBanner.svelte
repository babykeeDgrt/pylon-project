<script lang="ts">
	import Icon from './Icon.svelte';
</script>

<aside
	data-testid="safety-banner"
	aria-label="Safety notice"
	class="border-b border-amber-500/40 bg-amber-950/60 text-amber-100"
>
	<div
		class="mx-auto flex max-w-5xl items-center gap-2.5 px-4 py-2.5 text-sm font-medium sm:px-6"
	>
		<Icon name="warning" class="h-4 w-4 shrink-0 text-amber-400" />
		<p>
			<strong class="font-semibold text-amber-200">01 Ephemeral Dev/Staging Node</strong>
			<span class="text-amber-100/90"> — do not fund with mainnet or production funds.</span>
		</p>
	</div>
</aside>
