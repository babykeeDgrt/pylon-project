<script lang="ts">
	import {
		DEFAULT_NODE_TTL_HOURS,
		MAX_NODE_TTL_HOURS,
		MIN_NODE_TTL_HOURS,
		type CreateNodeResponse,
		type HealthResponse
	} from '@noid-cloud/shared';
	import { ApiError, createNode, fetchHealth } from '$lib/api';
	import { isMockMode, TTL_PRESETS, validateTtlInput } from '$lib/format';
	import Icon from './Icon.svelte';

	let {
		onLaunched,
		onAnnounce
	}: {
		onLaunched: (node: CreateNodeResponse) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let health = $state<HealthResponse | null>(null);
	let healthLoading = $state(true);
	let healthError = $state<string | null>(null);

	let ttlRaw = $state(String(DEFAULT_NODE_TTL_HOURS));
	let adminApiKey = $state('');
	let showAdminKey = $state(false);
	let launching = $state(false);
	let launchError = $state<string | null>(null);

	let ttlValidation = $derived(validateTtlInput(ttlRaw));
	let isFull = $derived(health !== null && health.activeNodes >= health.maxNodes);
	let dbFailed = $derived(health?.db === 'error');
	let hwFailed = $derived(health?.hardwareCheck === 'fail');
	let mockMode = $derived(isMockMode(health));
	let slotsPercent = $derived(
		health && health.maxNodes > 0
			? Math.min(100, Math.round((health.activeNodes / health.maxNodes) * 100))
			: 0
	);
	let canLaunch = $derived(!launching && !isFull && !dbFailed && !hwFailed && ttlValidation.valid);

	async function refreshHealth(signal?: AbortSignal) {
		try {
			const result = await fetchHealth({ signal });
			health = result;
			healthError = null;
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			healthError =
				err instanceof ApiError ? err.message : 'Unable to fetch control-plane health.';
		} finally {
			healthLoading = false;
		}
	}

	$effect(() => {
		const controller = new AbortController();
		refreshHealth(controller.signal);
		const timer = setInterval(() => {
			refreshHealth(controller.signal);
		}, 10_000);
		return () => {
			controller.abort();
			clearInterval(timer);
		};
	});

	async function handleSubmit(event: SubmitEvent) {
		event.preventDefault();
		if (!canLaunch || ttlValidation.value === null) return;

		launching = true;
		launchError = null;
		try {
			const created = await createNode({
				ttlHours: ttlValidation.value,
				adminApiKey: adminApiKey.trim() || undefined
			});
			// Clear sensitive key from memory immediately after successful launch.
			adminApiKey = '';
			showAdminKey = false;
			onAnnounce(`Dev node ${created.nodeId} launched.`);
			onLaunched(created);
		} catch (err) {
			const message =
				err instanceof ApiError
					? err.message
					: 'Unexpected error while launching the dev node.';
			launchError = message;
			onAnnounce(message);
			// Refresh capacity after failures like 429/503.
			refreshHealth();
		} finally {
			launching = false;
		}
	}
</script>

<div data-testid="launch-view" class="space-y-6">
	<!-- Intro + Capacity card -->
	<section
		class="rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 sm:p-6"
		aria-labelledby="launch-heading"
	>
		<div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
			<div class="space-y-1.5">
				<h1 id="launch-heading" tabindex="-1" class="text-xl font-semibold tracking-tight text-zinc-50 sm:text-2xl">
					Launch a 01 Parano1d Node
				</h1>
				<p class="max-w-xl text-sm leading-relaxed text-zinc-400">
					Spins up an ephemeral, single-tenant <code class="font-mono text-zinc-300">parano1d v2.1.0</code>
					node with a bearer-authenticated CORS JSON-RPC gateway, built-in wallet inspection,
					playground, and container logs.
				</p>
			</div>

			<button
				type="button"
				data-testid="health-refresh-button"
				onclick={() => {
					healthLoading = true;
					refreshHealth();
				}}
				aria-label="Refresh cluster capacity"
				class="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-md border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 hover:bg-zinc-700"
			>
				<Icon name="refresh" class="h-3.5 w-3.5 {healthLoading ? 'animate-spin' : ''}" />
				<span>Refresh</span>
			</button>
		</div>

		<!-- Capacity & Health readout -->
		<div class="mt-5 rounded-lg border border-zinc-800 bg-zinc-950 p-4">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div>
					<p class="text-xs font-semibold uppercase tracking-wider text-zinc-400">Capacity</p>
					<p
						data-testid="capacity-readout"
						aria-live="polite"
						class="mt-1 font-mono text-lg font-semibold text-zinc-100"
					>
						{#if health}
							{health.activeNodes} / {health.maxNodes} slots active
						{:else if healthError}
							Capacity unavailable
						{:else}
							Checking slots…
						{/if}
					</p>
				</div>

				<div class="flex flex-wrap items-center gap-2 text-xs font-medium">
					{#if health}
						<span
							data-testid="health-db-status"
							class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 {health.db === 'ok'
								? 'border-emerald-500/40 bg-emerald-950/60 text-emerald-200'
								: 'border-rose-500/40 bg-rose-950/60 text-rose-200'}"
						>
							<Icon name={health.db === 'ok' ? 'check' : 'warning'} class="h-3.5 w-3.5" />
							<span>DB: {health.db === 'ok' ? 'OK' : 'Error'}</span>
						</span>

						<span
							data-testid="health-hw-status"
							class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 {health.hardwareCheck === 'pass'
								? 'border-emerald-500/40 bg-emerald-950/60 text-emerald-200'
								: health.hardwareCheck === 'fail'
									? 'border-rose-500/40 bg-rose-950/60 text-rose-200'
									: 'border-amber-500/40 bg-amber-950/60 text-amber-200'}"
						>
							<Icon
								name={health.hardwareCheck === 'pass'
									? 'check'
									: health.hardwareCheck === 'fail'
										? 'warning'
										: 'pulse'}
								class="h-3.5 w-3.5"
							/>
							<span>
								HW:
								{health.hardwareCheck === 'pass'
									? 'Pass'
									: health.hardwareCheck === 'fail'
										? 'Fail'
										: health.hardwareCheck === 'skipped'
											? 'Skipped'
											: 'Pending'}
							</span>
						</span>

						{#if mockMode}
							<span
								data-testid="mock-mode-badge"
								class="inline-flex items-center gap-1.5 rounded-full border border-sky-500/40 bg-sky-950/60 px-2.5 py-1 text-sky-200"
							>
								<Icon name="terminal" class="h-3.5 w-3.5" />
								<span>Mock mode</span>
							</span>
						{/if}
					{/if}
				</div>
			</div>

			{#if health}
				<div
					class="mt-3 h-2 w-full overflow-hidden rounded-full bg-zinc-800"
					role="progressbar"
					aria-label="Active node slots"
					aria-valuemin={0}
					aria-valuemax={health.maxNodes}
					aria-valuenow={health.activeNodes}
				>
					<div
						class="h-full rounded-full transition-all {isFull
							? 'bg-rose-400'
							: slotsPercent >= 80
								? 'bg-amber-400'
								: 'bg-emerald-400'}"
						style="width: {slotsPercent}%"
					></div>
				</div>
			{/if}

			{#if healthError}
				<p role="alert" class="mt-3 flex items-center gap-2 text-xs text-rose-300">
					<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
					<span>{healthError}</span>
				</p>
			{:else if hwFailed}
				<p role="alert" class="mt-3 flex items-center gap-2 text-xs text-rose-300">
					<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
					<span>
						Host hardware check failed{health?.hardwareCheckMessage
							? `: ${health.hardwareCheckMessage}`
							: '.'}
					</span>
				</p>
			{:else if isFull}
				<p role="alert" class="mt-3 flex items-center gap-2 text-xs text-amber-300">
					<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
					<span>All {health?.maxNodes} slots are currently occupied. Destroy a node or wait for a TTL to expire.</span>
				</p>
			{:else if health?.hardwareCheck === 'skipped' && health.hardwareCheckMessage}
				<p class="mt-3 text-xs text-zinc-400">{health.hardwareCheckMessage}</p>
			{/if}
		</div>

		<!-- Launch Form -->
		<form onsubmit={handleSubmit} class="mt-6 space-y-5" novalidate>
			<!-- TTL Selector -->
			<div class="space-y-2">
				<div class="flex flex-wrap items-baseline justify-between gap-2">
					<label for="node-ttl-hours" class="text-sm font-medium text-zinc-200">
						Node Lifetime (TTL in hours)
					</label>
					<span id="node-ttl-hint" class="text-xs text-zinc-400">
						Auto-destroyed after {MIN_NODE_TTL_HOURS}–{MAX_NODE_TTL_HOURS} hours (default {DEFAULT_NODE_TTL_HOURS}h)
					</span>
				</div>

				<div class="flex flex-wrap items-center gap-2">
					<div class="relative flex items-center">
						<input
							id="node-ttl-hours"
							data-testid="ttl-input"
							type="number"
							inputmode="numeric"
							min={MIN_NODE_TTL_HOURS}
							max={MAX_NODE_TTL_HOURS}
							step="1"
							bind:value={ttlRaw}
							aria-describedby="node-ttl-hint{ttlValidation.error ? ' node-ttl-error' : ''}"
							aria-invalid={!ttlValidation.valid}
							class="w-24 rounded-md border bg-zinc-950 px-3 py-2 font-mono text-sm text-zinc-100 transition {ttlValidation.valid
								? 'border-zinc-700 hover:border-zinc-500'
								: 'border-rose-500 text-rose-200'}"
						/>
						<span class="ml-2 text-sm text-zinc-400">hours</span>
					</div>

					<div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Quick TTL presets">
						{#each TTL_PRESETS as preset (preset)}
							<button
								type="button"
								data-testid="ttl-preset-{preset}"
								aria-pressed={ttlValidation.valid && ttlValidation.value === preset}
								onclick={() => (ttlRaw = String(preset))}
								class="rounded-md border px-2.5 py-1.5 font-mono text-xs font-medium transition {ttlValidation.valid && ttlValidation.value === preset
									? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
									: 'border-zinc-700 bg-zinc-800/70 text-zinc-300 hover:border-zinc-500 hover:bg-zinc-700'}"
							>
								{preset}h
							</button>
						{/each}
					</div>
				</div>

				{#if ttlValidation.error}
					<p id="node-ttl-error" role="alert" class="text-xs text-rose-300">
						{ttlValidation.error}
					</p>
				{/if}
			</div>

			<!-- Collapsible Admin API Key -->
			<details
				data-testid="admin-key-details"
				class="rounded-lg border border-zinc-800 bg-zinc-950/70"
			>
				<summary
					class="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-medium text-zinc-300 transition hover:text-zinc-100"
				>
					<Icon name="chevron" class="details-chevron h-4 w-4 text-zinc-400 transition-transform" />
					<Icon name="key" class="h-4 w-4 text-zinc-400" />
					<span>Admin API Key</span>
					<span class="ml-auto text-xs font-normal text-zinc-500">Optional</span>
				</summary>
				<div class="space-y-2 border-t border-zinc-800 px-4 py-3">
					<p id="admin-key-hint" class="text-xs text-zinc-400">
						Only required when the control plane enforces <code class="font-mono text-zinc-300">ADMIN_API_KEY</code>. Held in memory only for this launch request and never saved to browser storage.
					</p>
					<label for="admin-api-key" class="visually-hidden">Admin API Key</label>
					<div class="flex items-center gap-2">
						<input
							id="admin-api-key"
							data-testid="admin-key-input"
							type={showAdminKey ? 'text' : 'password'}
							autocomplete="off"
							spellcheck="false"
							placeholder="Bearer key (if required)"
							bind:value={adminApiKey}
							aria-describedby="admin-key-hint"
							class="min-w-0 flex-1 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 font-mono text-sm text-zinc-100 placeholder:text-zinc-500"
						/>
						<button
							type="button"
							aria-pressed={showAdminKey}
							aria-label={showAdminKey ? 'Hide Admin API Key' : 'Show Admin API Key'}
							onclick={() => (showAdminKey = !showAdminKey)}
							class="inline-flex items-center justify-center rounded-md border border-zinc-700 bg-zinc-800 p-2 text-zinc-200 hover:border-zinc-500 hover:bg-zinc-700"
						>
							<Icon name={showAdminKey ? 'eye-off' : 'eye'} class="h-4 w-4" />
						</button>
					</div>
				</div>
			</details>

			<!-- Error alert -->
			{#if launchError}
				<div
					data-testid="launch-error"
					role="alert"
					class="flex items-start gap-2.5 rounded-lg border border-rose-500/50 bg-rose-950/60 px-4 py-3 text-sm text-rose-100"
				>
					<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
					<span>{launchError}</span>
				</div>
			{/if}

			<!-- Primary CTA -->
			<div class="flex flex-col gap-3 pt-1 sm:flex-row sm:items-center sm:justify-between">
				<button
					type="submit"
					data-testid="launch-button"
					disabled={!canLaunch}
					class="inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-400/50 bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-800 disabled:text-zinc-400"
				>
					{#if launching}
						<Icon name="spinner" class="h-4 w-4" />
						<span>Launching Dev Node…</span>
					{:else if isFull}
						<Icon name="stop" class="h-4 w-4" />
						<span>All Slots Full</span>
					{:else}
						<Icon name="server" class="h-4 w-4" />
						<span>Launch Dev Node</span>
					{/if}
				</button>
				<p class="text-xs text-zinc-400">
					1 CPU · 2 GiB RAM · No host ports published · Bearer-auth RPC
				</p>
			</div>
		</form>
	</section>

	<!-- Brief engineering summary -->
	<section class="grid gap-3 sm:grid-cols-3" aria-label="Node constraints">
		<div class="rounded-lg border border-zinc-800/90 bg-zinc-900/50 p-4">
			<h2 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
				Denylisted RPC Gateway
			</h2>
			<p class="mt-1 text-xs leading-relaxed text-zinc-400">
				Allows all <code class="font-mono text-zinc-300">parano1d v2.1.0</code> methods (and
				batches up to 20). Blocks <code class="font-mono text-zinc-300">stop</code> and mining
				methods.
			</p>
		</div>
		<div class="rounded-lg border border-zinc-800/90 bg-zinc-900/50 p-4">
			<h2 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">Tab-Scoped Secret</h2>
			<p class="mt-1 text-xs leading-relaxed text-zinc-400">
				The bearer token is returned once and stored only in this browser tab's <code class="font-mono text-zinc-300">sessionStorage</code>.
			</p>
		</div>
		<div class="rounded-lg border border-zinc-800/90 bg-zinc-900/50 p-4">
			<h2 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">Backup &amp; Destroy</h2>
			<p class="mt-1 text-xs leading-relaxed text-zinc-400">
				Export a <code class="font-mono text-zinc-300">.tar.gz</code> backup anytime, and destroy containers and volumes with one click.
			</p>
		</div>
	</section>
</div>
