<script lang="ts">
	import {
		DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
		type BillingEvent,
		type NodeStatusResponse,
		type PlanSpec,
		type SharedPoolStatusResponse
	} from '@noid-cloud/shared';
	import {
		truncateNodeId,
		type ConsoleView,
		type PlaygroundTarget
	} from '$lib/console-helpers';
	import {
		computeGraceDeletionDate,
		formatBillingEventType,
		formatDate,
		formatMetric,
		formatTimestamp,
		getSharedPoolStatusDisplay,
		type ActiveNodeContext,
		type StatusTone
	} from '$lib/format';
	import Icon from './Icon.svelte';
	import PrunedBlockProofWidget from './PrunedBlockProofWidget.svelte';

	let {
		poolStatus,
		poolError,
		activeKeysCount,
		node,
		nodeStatus,
		billingEvents,
		planSpec,
		suspendedGraceDays,
		onNavigate
	}: {
		poolStatus: SharedPoolStatusResponse | null;
		poolError: string | null;
		activeKeysCount: number | null;
		node: ActiveNodeContext | null;
		nodeStatus: NodeStatusResponse | null;
		billingEvents: BillingEvent[];
		planSpec: PlanSpec;
		suspendedGraceDays: number;
		onNavigate: (view: ConsoleView, playgroundTarget?: PlaygroundTarget) => void;
	} = $props();

	const RECENT_EVENTS_LIMIT = 6;

	type DedicatedState = 'not-launched' | 'provisioning' | 'active' | 'suspended' | 'deleted';

	let poolDisplay = $derived.by((): { label: string; tone: StatusTone } => {
		if (poolStatus === null) {
			return { label: 'Checking…', tone: 'zinc' };
		}
		const tone = getSharedPoolStatusDisplay(poolStatus).tone;
		switch (poolStatus.status) {
			case 'healthy':
				return { label: 'Healthy', tone };
			case 'syncing':
				return { label: 'Syncing', tone };
			case 'degraded':
				return { label: 'Degraded', tone };
			case 'unavailable':
				return { label: 'Unavailable', tone };
		}
	});

	let dedicatedState = $derived<DedicatedState>(
		node === null ? 'not-launched' : (nodeStatus?.status ?? node.status)
	);

	let dedicatedDisplay = $derived.by((): { label: string; tone: StatusTone } => {
		switch (dedicatedState) {
			case 'active':
				return { label: 'Active', tone: nodeStatus?.synced ? 'emerald' : 'sky' };
			case 'provisioning':
				return { label: 'Provisioning', tone: 'amber' };
			case 'suspended':
				return { label: 'Suspended', tone: 'amber' };
			case 'deleted':
				return { label: 'Deleted', tone: 'zinc' };
			case 'not-launched':
				return { label: 'Not launched', tone: 'zinc' };
		}
	});

	let isDedicatedLive = $derived(
		node !== null && dedicatedState !== 'deleted' && dedicatedState !== 'suspended'
	);

	let hasExistingNode = $derived(node !== null && dedicatedState !== 'deleted');

	let effectivePaidUntil = $derived(nodeStatus?.paidUntil ?? node?.paidUntil ?? null);
	let effectiveSuspendedAt = $derived(nodeStatus?.suspendedAt ?? node?.suspendedAt ?? null);
	let graceDeadlineIso = $derived(
		dedicatedState === 'suspended'
			? computeGraceDeletionDate(effectiveSuspendedAt, suspendedGraceDays)
			: null
	);

	let recentEvents = $derived(billingEvents.slice(0, RECENT_EVENTS_LIMIT));

	function eventStatusTone(status: string): StatusTone {
		const normalized = status.trim().toLowerCase();
		if (
			normalized === 'paid' ||
			normalized === 'completed' ||
			normalized === 'succeeded' ||
			normalized === 'active' ||
			normalized === 'confirmed'
		) {
			return 'emerald';
		}
		if (normalized === 'pending' || normalized === 'processing' || normalized === 'open') {
			return 'amber';
		}
		if (
			normalized === 'failed' ||
			normalized === 'error' ||
			normalized === 'declined' ||
			normalized === 'void' ||
			normalized === 'canceled' ||
			normalized === 'cancelled'
		) {
			return 'rose';
		}
		return 'zinc';
	}
</script>

<div data-testid="overview-view" class="space-y-5">
	<h1 id="overview-heading" tabindex="-1" class="visually-hidden">Overview</h1>

	<!-- Service Cards -->
	<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
		<!-- RPC API (Pro) Card -->
		<section
			data-testid="overview-rpc-api-card"
			aria-labelledby="overview-rpc-api-heading"
			class="card flex flex-col gap-4 p-5"
		>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<div class="flex flex-wrap items-center gap-2">
						<Icon name="zap" class="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
						<h2
							id="overview-rpc-api-heading"
							class="text-base font-semibold tracking-tight text-[var(--text)]"
						>
							RPC API
						</h2>
						<span class="tier-badge">Pro</span>
					</div>
					<p class="font-mono text-xs text-[var(--text-muted)]">/v1/rpc</p>
				</div>

				<span
					data-testid="overview-pool-status-pill"
					aria-live="polite"
					class="status-pill shrink-0 tone-{poolDisplay.tone}"
				>
					<span class="dot dot-{poolDisplay.tone}" aria-hidden="true"></span>
					<span>{poolDisplay.label}</span>
				</span>
			</div>

			{#if poolError}
				<p
					data-testid="overview-pool-error"
					role="alert"
					class="flex items-start gap-2 rounded-[var(--radius-sm)] border border-[var(--amber-border)] bg-[var(--amber-soft)] px-3 py-2 text-xs text-[var(--amber-text)]"
				>
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{poolError}</span>
				</p>
			{/if}

			<dl
				class="grid grid-cols-2 gap-3 {activeKeysCount !== null ? 'sm:grid-cols-3' : ''}"
			>
				<div class="inset-box min-w-0 px-3 py-2.5">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Nodes
					</dt>
					<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
						{poolStatus ? `${poolStatus.healthyNodes}/${poolStatus.totalNodes}` : '—'}
					</dd>
				</div>

				<div class="inset-box min-w-0 px-3 py-2.5">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Highest Tip
					</dt>
					<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
						{poolStatus?.highestTip !== null && poolStatus?.highestTip !== undefined
							? `#${formatMetric(poolStatus.highestTip)}`
							: '—'}
					</dd>
				</div>

				{#if activeKeysCount !== null}
					<div class="inset-box col-span-2 min-w-0 px-3 py-2.5 sm:col-span-1">
						<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
							Active Keys
						</dt>
						<dd
							data-testid="overview-active-keys-count"
							class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums"
						>
							{formatMetric(activeKeysCount)}
						</dd>
					</div>
				{/if}
			</dl>

			<p class="text-xs text-[var(--text-muted)]">
				{DEFAULT_SHARED_KEY_RATE_LIMIT_RPM} rpm / key · batch-weighted
			</p>

			<div class="mt-auto flex flex-wrap items-center gap-2 pt-1">
				<button
					type="button"
					data-testid="overview-open-rpc-api"
					onclick={() => onNavigate('rpc-api')}
					class="btn btn-primary btn-sm"
				>
					<span>Open RPC API</span>
					<Icon name="arrow-right" class="h-3.5 w-3.5" />
				</button>
				<button
					type="button"
					data-testid="overview-rpc-playground"
					onclick={() => onNavigate('playground', 'rpc-api')}
					class="btn btn-ghost btn-sm"
				>
					<Icon name="terminal" class="h-3.5 w-3.5" />
					<span>Playground</span>
				</button>
			</div>
		</section>

		<!-- Dedicated Node (Premium) Card -->
		<section
			data-testid="overview-dedicated-card"
			aria-labelledby="overview-dedicated-heading"
			class="card flex flex-col gap-4 p-5"
		>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<div class="flex flex-wrap items-center gap-2">
						<Icon name="server" class="h-4 w-4 shrink-0 text-[var(--sky-text)]" />
						<h2
							id="overview-dedicated-heading"
							class="text-base font-semibold tracking-tight text-[var(--text)]"
						>
							Dedicated Node
						</h2>
						<span class="tier-badge tier-badge-premium">Premium</span>
					</div>
					<p class="font-mono text-xs text-[var(--text-muted)]">
						{#if node && dedicatedState !== 'deleted'}
							<span title={node.nodeId}>{truncateNodeId(node.nodeId)}</span>
							<span class="text-[var(--text-subtle)]"> · </span>
						{/if}
						<span>{planSpec.cpu} · {planSpec.ram}</span>
					</p>
				</div>

				<span
					data-testid="overview-dedicated-status-pill"
					aria-live="polite"
					class="status-pill shrink-0 tone-{dedicatedDisplay.tone}"
				>
					<span class="dot dot-{dedicatedDisplay.tone}" aria-hidden="true"></span>
					<span>{dedicatedDisplay.label}</span>
				</span>
			</div>

			{#if hasExistingNode}
				<dl class="grid grid-cols-2 gap-3 sm:grid-cols-3">
					<div class="inset-box min-w-0 px-3 py-2.5">
						<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
							Tip #
						</dt>
						<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
							{nodeStatus?.blockHeight !== null && nodeStatus?.blockHeight !== undefined
								? formatMetric(nodeStatus.blockHeight)
								: '—'}
						</dd>
					</div>

					<div class="inset-box min-w-0 px-3 py-2.5">
						<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
							Peers
						</dt>
						<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
							{formatMetric(nodeStatus?.peers)}
						</dd>
					</div>

					<div class="inset-box col-span-2 min-w-0 px-3 py-2.5 sm:col-span-1">
						{#if dedicatedState === 'suspended'}
							<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
								Grace Ends
							</dt>
							<dd
								data-testid="overview-grace-deadline"
								class="mt-1 text-xs font-semibold text-[var(--amber-text)] sm:text-sm"
							>
								{graceDeadlineIso ? formatDate(graceDeadlineIso) : '—'}
							</dd>
						{:else}
							<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
								Paid Until
							</dt>
							<dd
								data-testid="overview-paid-until"
								class="mt-1 text-xs font-semibold text-[var(--text)] sm:text-sm"
							>
								{formatDate(effectivePaidUntil)}
							</dd>
						{/if}
					</div>
				</dl>
				<p class="text-xs text-[var(--text-muted)]">
					{#if dedicatedState === 'suspended'}
						Suspended · {suspendedGraceDays}-day key &amp; volume retention window.
					{:else if dedicatedState === 'provisioning'}
						Container starting · RPC endpoint warming up.
					{:else}
						Isolated single-tenant endpoint with wallet RPC access.
					{/if}
				</p>
			{:else}
				<div class="inset-box flex flex-1 flex-col justify-center gap-1 px-3.5 py-3">
					<p class="text-sm font-medium text-[var(--text)]">No dedicated node running</p>
					<p class="text-xs leading-relaxed text-[var(--text-muted)]">
						Provision an isolated {planSpec.cpu} · {planSpec.ram} Parano1d container with dedicated RPC and wallet access.
					</p>
				</div>
			{/if}

			<div class="mt-auto flex flex-wrap items-center gap-2 pt-1">
				<button
					type="button"
					data-testid="overview-dedicated-action"
					onclick={() => onNavigate('dedicated')}
					class="btn btn-primary btn-sm"
				>
					<span>{hasExistingNode ? 'Manage Node' : 'Launch Node'}</span>
					<Icon name="arrow-right" class="h-3.5 w-3.5" />
				</button>
				{#if isDedicatedLive}
					<button
						type="button"
						data-testid="overview-dedicated-playground"
						onclick={() => onNavigate('playground', 'dedicated')}
						class="btn btn-ghost btn-sm"
					>
						<Icon name="terminal" class="h-3.5 w-3.5" />
						<span>Playground</span>
					</button>
				{/if}
			</div>
		</section>
	</div>

	<!-- Public Historical Indexer / Pruned Block Proof Widget -->
	<PrunedBlockProofWidget />

	<!-- Recent Node Activity (shown only when billingEvents is non-empty) -->
	{#if recentEvents.length > 0}
		<section
			data-testid="overview-recent-activity"
			aria-labelledby="overview-activity-heading"
			class="card overflow-hidden p-0"
		>
			<div
				class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3.5"
			>
				<div class="flex items-center gap-2">
					<Icon name="activity" class="h-4 w-4 shrink-0 text-[var(--text-subtle)]" />
					<h2
						id="overview-activity-heading"
						class="text-sm font-semibold text-[var(--text)]"
					>
						Recent Node Activity
					</h2>
				</div>
				{#if billingEvents.length > RECENT_EVENTS_LIMIT}
					<button
						type="button"
						onclick={() => onNavigate('plans')}
						class="btn btn-ghost btn-sm"
					>
						<span>View all ({billingEvents.length})</span>
						<Icon name="arrow-right" class="h-3.5 w-3.5" />
					</button>
				{/if}
			</div>

			<div class="activity-table-wrap">
				<table class="activity-table w-full text-left text-xs">
					<caption class="visually-hidden">Recent node activity</caption>
					<thead
						class="bg-[var(--surface-inset)] text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]"
					>
						<tr>
							<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Event</th>
							<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Amount</th>
							<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Status</th>
							<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Date</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-[var(--border)] text-[var(--text-muted)]">
						{#each recentEvents as event (event.id)}
							<tr>
								<th scope="row" class="px-5 py-3 font-medium text-[var(--text)]">
									{formatBillingEventType(event.eventType)}
								</th>
								<td data-label="Amount" class="px-5 py-3 font-mono tabular-nums text-[var(--text)]">
									{event.amountDisplay}
								</td>
								<td data-label="Status" class="px-5 py-3">
									<span class="status-pill tone-{eventStatusTone(event.status)}">
										<span class="dot dot-{eventStatusTone(event.status)}" aria-hidden="true"></span>
										<span>{event.status}</span>
									</span>
								</td>
								<td data-label="Date" class="px-5 py-3 text-[var(--text-subtle)] whitespace-nowrap">
									{formatTimestamp(event.createdAt)}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</section>
	{/if}
</div>

<style>
	.activity-table-wrap {
		container-type: inline-size;
		max-inline-size: 100%;
		overflow-x: auto;
	}

	.activity-table {
		border-collapse: separate;
		border-spacing: 0;
	}

	@container (width < 600px) {
		.activity-table,
		.activity-table thead,
		.activity-table tbody,
		.activity-table tr,
		.activity-table th,
		.activity-table td {
			display: block;
		}

		.activity-table thead {
			display: none;
		}

		.activity-table tbody tr {
			display: flex;
			flex-direction: column;
			gap: 0.375rem;
			padding: 0.875rem 1.25rem;
			border-bottom: 1px solid var(--border);
		}

		.activity-table tbody tr:last-child {
			border-bottom: none;
		}

		.activity-table tbody th,
		.activity-table tbody td {
			padding: 0;
			white-space: normal;
		}

		.activity-table tbody th {
			font-size: 0.8125rem;
		}

		.activity-table tbody td {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 0.5rem;
		}

		.activity-table tbody td::before {
			content: attr(data-label);
			min-inline-size: 4rem;
			font-family: ui-sans-serif, system-ui, sans-serif;
			font-size: 0.6875rem;
			font-weight: 600;
			text-transform: uppercase;
			letter-spacing: 0.05em;
			color: var(--text-subtle);
		}
	}
</style>
