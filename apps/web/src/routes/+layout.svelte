<script lang="ts">
	import '../app.css';
	import SafetyBanner from '$lib/components/SafetyBanner.svelte';

	let { children } = $props();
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
			<div class="flex items-center gap-3">
				<span
					class="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/50 bg-zinc-900 font-mono text-sm font-bold tracking-tighter text-emerald-300 shadow-[inset_0_1px_0_rgba(52,211,153,0.18)]"
					aria-hidden="true"
				>
					01
				</span>
				<div class="flex items-baseline gap-2.5">
					<span class="font-mono text-base font-bold tracking-tight text-zinc-50">01</span>
					<span class="hidden text-xs font-medium text-zinc-400 sm:inline">
						Parano1d NaaS Console
					</span>
				</div>
			</div>
			<div class="flex items-center gap-2">
				<span
					class="hidden rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-0.5 font-mono text-[11px] font-medium text-zinc-400 sm:inline-flex"
				>
					parano1d v2.1.0
				</span>
				<span
					class="rounded-full border border-emerald-500/30 bg-emerald-950/50 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-200"
				>
					dev / staging
				</span>
			</div>
		</div>
	</header>

	<SafetyBanner />

	<main id="main-content" class="mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
		{@render children()}
	</main>

	<footer class="border-t border-zinc-800/80 bg-zinc-950">
		<div
			class="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-xs text-zinc-500 sm:px-6"
		>
			<span>01 · Single-tenant ephemeral Parano1d nodes · Bearer-authenticated RPC gateway</span>
			<span class="font-mono">01 · parano1d v2.1.0</span>
		</div>
	</footer>
</div>
