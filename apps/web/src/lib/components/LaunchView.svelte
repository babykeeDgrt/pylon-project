<script lang="ts">
	import type { CreateNodeResponse, HealthResponse, PlanSpec } from '@noid-cloud/shared';
	import { ApiError, createNode, fetchHealth } from '$lib/api';
	import { isMockMode } from '$lib/format';
	import Icon from './Icon.svelte';

	let {
		accessToken,
		planSpec,
		configMockMode = false,
		onLaunched,
		onRefreshAccount,
		onUnauthorized,
		onAnnounce
	}: {
		accessToken: string;
		planSpec: PlanSpec;
		configMockMode?: boolean;
		onLaunched: (node: CreateNodeResponse) => void;
		onRefreshAccount: () => Promise<void>;
		onUnauthorized: () => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let health = $state<HealthResponse | null>(null);
	let healthLoading = $state(true);
	let healthError = $state<string | null>(null);

	let launching = $state(false);
	let launchError = $state<string | null>(null);

	let isFull = $derived(health !== null && health.activeNodes >= health.maxNodes);
	let dbFailed = $derived(health?.db === 'error');
	let hwFailed = $derived(health?.hardwareCheck === 'fail');
	let mockMode = $derived(configMockMode || isMockMode(health));
	let slotsPercent = $derived(
		health && health.maxNodes > 0
			? Math.min(100, Math.round((health.activeNodes / health.maxNodes) * 100))
			: 0
	);
	let canLaunch = $derived(!launching && !isFull && !dbFailed && !hwFailed);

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
		if (!canLaunch) return;

		launching = true;
		launchError = null;
		try {
			const created = await createNode(accessToken, { plan: 'dedicated' });
			onAnnounce(`Dedicated node ${created.nodeId} deployed.`);
			onLaunched(created);
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized();
				return;
			}
			const message =
				err instanceof ApiError
					? err.message
					: 'Unexpected error while deploying your dedicated node.';
			launchError = message;
			onAnnounce(message);
			if (err instanceof ApiError && err.status === 409) {
				await onRefreshAccount();
				return;
			}
			refreshHealth();
		} finally {
			launching = false;
		}
	}
</script>

<div data-testid="launch-view" class="space-y-6">
	<!-- Intro + Plan + Capacity card -->
	<section
		class="rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 sm:p-6"
		aria-labelledby="launch-heading"
	>
		<div class="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
			<div class="space-y-1.5">
				<h1
					id="launch-heading"
					tabindex="-1"
					class="text-xl font-semibold tracking-tight text-zinc-50 sm:text-2xl"
				>
					Deploy a Dedicated Parano1d Node
				</h1>
				<p class="max-w-xl text-sm leading-relaxed text-zinc-400">
					Provisions your isolated, single-tenant
					<code class="font-mono text-zinc-300">parano1d v2.1.0</code> node with an authenticated
					JSON-RPC gateway, wallet inspection, backup archives, and live container logs.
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

		<!-- Dedicated Plan Summary -->
		<div
			data-testid="dedicated-plan-card"
			class="mt-5 rounded-lg border border-emerald-500/30 bg-zinc-950 p-4 sm:p-5"
		>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div>
					<div class="flex items-center gap-2">
						<h2 class="text-sm font-semibold text-zinc-50">{planSpec.name}</h2>
						<span
							class="rounded-full border border-emerald-500/40 bg-emerald-950/70 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-200"
						>
							Single-tenant
						</span>
					</div>
					<p class="mt-1 font-mono text-xs text-emerald-300">
						{planSpec.cpu} · {planSpec.ram}
					</p>
				</div>
				<span class="text-xs font-medium text-zinc-400">One node per account</span>
			</div>

			<ul class="mt-4 grid gap-2 text-xs text-zinc-300 sm:grid-cols-3">
				<li class="flex items-center gap-2">
					<Icon name="check" class="h-3.5 w-3.5 shrink-0 text-emerald-400" />
					<span>No host ports published</span>
				</li>
				<li class="flex items-center gap-2">
					<Icon name="lock" class="h-3.5 w-3.5 shrink-0 text-emerald-400" />
					<span>AES-256-GCM key sealing on suspend</span>
				</li>
				<li class="flex items-center gap-2">
					<Icon name="shield" class="h-3.5 w-3.5 shrink-0 text-emerald-400" />
					<span>Bearer-authenticated RPC gateway</span>
				</li>
			</ul>
		</div>

		<!-- Capacity & Health readout -->
		<div class="mt-4 rounded-lg border border-zinc-800 bg-zinc-950 p-4">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div>
					<p class="text-xs font-semibold uppercase tracking-wider text-zinc-400">Cluster Capacity</p>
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
					{/if}

					{#if mockMode}
						<span
							data-testid="mock-mode-badge"
							class="inline-flex items-center gap-1.5 rounded-full border border-sky-500/40 bg-sky-950/60 px-2.5 py-1 text-sky-200"
						>
							<Icon name="terminal" class="h-3.5 w-3.5" />
							<span>Mock mode</span>
						</span>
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
					<span>All {health?.maxNodes} dedicated slots are currently occupied. Please try again later.</span>
				</p>
			{:else if health?.hardwareCheck === 'skipped' && health.hardwareCheckMessage}
				<p class="mt-3 text-xs text-zinc-400">{health.hardwareCheckMessage}</p>
			{/if}
		</div>

		<!-- Deploy Form -->
		<form onsubmit={handleSubmit} class="mt-6 space-y-4">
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

			<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
				<button
					type="submit"
					data-testid="launch-button"
					disabled={!canLaunch}
					class="inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-400/50 bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-800 disabled:text-zinc-400"
				>
					{#if launching}
						<Icon name="spinner" class="h-4 w-4" />
						<span>Deploying Dedicated Node…</span>
					{:else if isFull}
						<Icon name="stop" class="h-4 w-4" />
						<span>All Slots Full</span>
					{:else}
						<Icon name="server" class="h-4 w-4" />
						<span>Deploy Dedicated Node</span>
					{/if}
				</button>
				<p class="text-xs text-zinc-400">
					{planSpec.cpu} · {planSpec.ram} · Dedicated volume · Authenticated RPC
				</p>
			</div>
		</form>
	</section>

	<!-- Architecture summary -->
	<section class="grid gap-3 sm:grid-cols-3" aria-label="Node architecture">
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
			<h2 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
				AES-256-GCM Key Sealing
			</h2>
			<p class="mt-1 text-xs leading-relaxed text-zinc-400">
				When suspended, <code class="font-mono text-zinc-300">wallet.key</code> and
				<code class="font-mono text-zinc-300">p2p_identity.key</code> are sealed at rest while
				backups remain downloadable.
			</p>
		</div>
		<div class="rounded-lg border border-zinc-800/90 bg-zinc-900/50 p-4">
			<h2 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
				Tab-Scoped RPC Secret
			</h2>
			<p class="mt-1 text-xs leading-relaxed text-zinc-400">
				Your node RPC bearer token is stored hash-only on the server and cached solely in this
				tab's <code class="font-mono text-zinc-300">sessionStorage</code>.
			</p>
		</div>
	</section>
</div>
