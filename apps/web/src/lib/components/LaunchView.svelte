<script lang="ts">
	import type { CreateNodeResponse, HealthResponse, PlanSpec } from '@noid-cloud/shared';
	import { ApiError, createNode, fetchHealth } from '$lib/api';
	import Icon from './Icon.svelte';

	let {
		accessToken,
		planSpec,
		onLaunched,
		onRefreshAccount,
		onUnauthorized,
		onAnnounce
	}: {
		accessToken: string;
		planSpec: PlanSpec;
		onLaunched: (node: CreateNodeResponse) => void;
		onRefreshAccount: () => Promise<void>;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let health = $state<HealthResponse | null>(null);
	let healthLoading = $state(true);
	let healthError = $state<string | null>(null);

	let launching = $state(false);
	let launchError = $state<string | null>(null);

	let healthSeq = 0;

	let isFull = $derived(health !== null && health.activeNodes >= health.maxNodes);
	let dbFailed = $derived(health?.db === 'error');
	let hwFailed = $derived(health?.hardwareCheck === 'fail');
	let slotsPercent = $derived(
		health && health.maxNodes > 0
			? Math.min(100, Math.round((health.activeNodes / health.maxNodes) * 100))
			: 0
	);
	let canLaunch = $derived(!launching && !isFull && !dbFailed && !hwFailed);

	let hwTone = $derived(
		health?.hardwareCheck === 'pass'
			? 'emerald'
			: health?.hardwareCheck === 'fail'
				? 'rose'
				: 'amber'
	);

	let hwLabel = $derived(
		health?.hardwareCheck === 'pass'
			? 'Pass'
			: health?.hardwareCheck === 'fail'
				? 'Fail'
				: 'Pending'
	);

	async function refreshHealth(signal?: AbortSignal) {
		const seq = ++healthSeq;
		try {
			const result = await fetchHealth({ signal });
			if (seq !== healthSeq) return;
			health = result;
			healthError = null;
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (seq !== healthSeq) return;
			healthError =
				err instanceof ApiError ? err.message : 'Unable to fetch control-plane health.';
		} finally {
			if (seq === healthSeq) {
				healthLoading = false;
			}
		}
	}

	$effect(() => {
		const controller = new AbortController();
		void refreshHealth(controller.signal);
		const timer = setInterval(() => {
			void refreshHealth(controller.signal);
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
				onUnauthorized(accessToken);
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
			void refreshHealth();
		} finally {
			launching = false;
		}
	}
</script>

<div data-testid="launch-view" class="mx-auto max-w-2xl">
	<section class="card p-5 sm:p-6" aria-labelledby="launch-heading">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div class="space-y-1.5">
				<div class="flex flex-wrap items-center gap-2">
					<h1
						id="launch-heading"
						tabindex="-1"
						class="text-lg font-semibold tracking-tight text-[var(--text)] sm:text-xl"
					>
						Deploy Dedicated Node
					</h1>
					<span class="tier-badge tier-badge-premium">Premium</span>
				</div>
				<p class="max-w-xl text-sm leading-relaxed text-[var(--text-muted)]">
					Single-tenant isolated node with authenticated JSON-RPC, wallet inspection, backups, and
					container logs. One node per account.
				</p>
			</div>

			<button
				type="button"
				data-testid="health-refresh-button"
				onclick={() => {
					healthLoading = true;
					void refreshHealth();
				}}
				aria-label="Refresh cluster capacity"
				class="btn btn-sm shrink-0"
			>
				<Icon name="refresh" class="h-3.5 w-3.5 {healthLoading ? 'animate-spin' : ''}" />
				<span>Refresh</span>
			</button>
		</div>

		<!-- Plan Spec -->
		<div
			data-testid="dedicated-plan-card"
			class="inset-box mt-5 flex flex-wrap items-center justify-between gap-3 px-4 py-3"
		>
			<div class="space-y-0.5">
				<p class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Instance Spec
				</p>
				<p class="font-mono text-sm font-medium text-[var(--text)]">
					{planSpec.cpu} · {planSpec.ram}
				</p>
			</div>
			<span class="font-mono text-xs text-[var(--text-muted)]">Dedicated volume · No host ports</span>
		</div>

		<!-- Capacity & Health -->
		<div class="inset-box mt-3 p-4">
			<div class="flex flex-wrap items-center justify-between gap-3">
				<div>
					<p class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Cluster Capacity
					</p>
					<p
						data-testid="capacity-readout"
						aria-live="polite"
						class="mt-1 font-mono text-base font-semibold tabular-nums text-[var(--text)]"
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

				{#if health}
					<div class="flex flex-wrap items-center gap-2">
						<span
							data-testid="health-db-status"
							class="status-pill {health.db === 'ok' ? 'tone-emerald' : 'tone-rose'}"
						>
							<span class="dot {health.db === 'ok' ? 'dot-emerald' : 'dot-rose'}"></span>
							<span>DB: {health.db === 'ok' ? 'OK' : 'Error'}</span>
						</span>

						<span data-testid="health-hw-status" class="status-pill tone-{hwTone}">
							<span class="dot dot-{hwTone}"></span>
							<span>HW: {hwLabel}</span>
						</span>
					</div>
				{/if}
			</div>

			{#if health}
				<div
					class="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]"
					role="progressbar"
					aria-label="Active node slots"
					aria-valuemin={0}
					aria-valuemax={health.maxNodes}
					aria-valuenow={health.activeNodes}
				>
					<div
						class="h-full rounded-full transition-all"
						style="width: {slotsPercent}%; background: {isFull
							? 'var(--rose)'
							: slotsPercent >= 80
								? 'var(--amber)'
								: 'var(--accent)'};"
					></div>
				</div>
			{/if}

			{#if healthError}
				<p role="alert" class="mt-3 flex items-start gap-2 text-xs text-[var(--rose-text)]">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{healthError}</span>
				</p>
			{:else if dbFailed}
				<p role="alert" class="mt-3 flex items-start gap-2 text-xs text-[var(--rose-text)]">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>Control-plane database is unreachable. Deployment is paused until it recovers.</span>
				</p>
			{:else if hwFailed}
				<p role="alert" class="mt-3 flex items-start gap-2 text-xs text-[var(--rose-text)]">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>
						Host hardware check failed{health?.hardwareCheckMessage
							? `: ${health.hardwareCheckMessage}`
							: '.'}
					</span>
				</p>
			{:else if isFull}
				<p role="alert" class="mt-3 flex items-start gap-2 text-xs text-[var(--amber-text)]">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>All {health?.maxNodes} dedicated slots are occupied. Try again later.</span>
				</p>
			{/if}
		</div>

		<!-- Deploy Action -->
		<form onsubmit={handleSubmit} class="mt-5 space-y-3">
			{#if launchError}
				<div data-testid="launch-error" role="alert" class="banner banner-rose justify-start text-xs">
					<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
					<span>{launchError}</span>
				</div>
			{/if}

			<div class="flex flex-wrap items-center justify-between gap-3">
				<button
					type="submit"
					data-testid="launch-button"
					disabled={!canLaunch}
					class="btn btn-primary"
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
				<span class="font-mono text-xs text-[var(--text-subtle)]">
					{planSpec.cpu} · {planSpec.ram}
				</span>
			</div>
		</form>
	</section>
</div>
