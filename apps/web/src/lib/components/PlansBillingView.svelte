<script lang="ts">
	import {
		BLOCKED_RPC_METHODS_LIST,
		DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
		MAX_RPC_BATCH_SIZE,
		MAX_RPC_BODY_BYTES,
		RPC_RATE_LIMIT_PER_MIN,
		RPC_UPSTREAM_TIMEOUT_MS,
		SHARED_RPC_ALLOWLIST_LIST,
		type BillingEvent,
		type NodeStatusResponse,
		type PlanSpec,
		type SharedPoolStatusResponse
	} from '@noid-cloud/shared';
	import {
		formatBytesCompact,
		truncateNodeId,
		type ConsoleView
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

	let {
		poolStatus,
		activeKeysCount,
		node,
		nodeStatus,
		billingEvents,
		planSpec,
		suspendedGraceDays,
		onNavigate
	}: {
		poolStatus: SharedPoolStatusResponse | null;
		activeKeysCount: number | null;
		node: ActiveNodeContext | null;
		nodeStatus: NodeStatusResponse | null;
		billingEvents: BillingEvent[];
		planSpec: PlanSpec;
		suspendedGraceDays: number;
		onNavigate: (view: ConsoleView) => void;
	} = $props();

	type PremiumEntitlement = 'active' | 'provisioning' | 'suspended' | 'not-launched';

	let poolDisplay = $derived.by((): { label: string; tone: StatusTone } => {
		if (poolStatus === null) {
			return { label: 'Checking…', tone: 'zinc' };
		}
		const tone = getSharedPoolStatusDisplay(poolStatus).tone;
		switch (poolStatus.status) {
			case 'healthy':
				return { label: `Healthy · ${poolStatus.healthyNodes}/${poolStatus.totalNodes}`, tone };
			case 'syncing':
				return { label: `Syncing · ${poolStatus.healthyNodes}/${poolStatus.totalNodes}`, tone };
			case 'degraded':
				return { label: `Degraded · ${poolStatus.healthyNodes}/${poolStatus.totalNodes}`, tone };
			case 'unavailable':
				return { label: `Unavailable · 0/${poolStatus.totalNodes}`, tone };
		}
	});

	let premiumState = $derived.by((): PremiumEntitlement => {
		if (node === null) return 'not-launched';
		const status = nodeStatus?.status ?? node.status;
		switch (status) {
			case 'active':
				return 'active';
			case 'provisioning':
				return 'provisioning';
			case 'suspended':
				return 'suspended';
			case 'deleted':
				return 'not-launched';
		}
	});

	let premiumDisplay = $derived.by((): { label: string; tone: StatusTone } => {
		switch (premiumState) {
			case 'active':
				return { label: 'Active', tone: 'emerald' };
			case 'provisioning':
				return { label: 'Provisioning', tone: 'amber' };
			case 'suspended':
				return { label: 'Suspended', tone: 'amber' };
			case 'not-launched':
				return { label: 'Not launched', tone: 'zinc' };
		}
	});

	let hasLiveNode = $derived(node !== null && premiumState !== 'not-launched');
	let effectivePaidUntil = $derived(nodeStatus?.paidUntil ?? node?.paidUntil ?? null);
	let effectiveSuspendedAt = $derived(nodeStatus?.suspendedAt ?? node?.suspendedAt ?? null);
	let graceDeadlineIso = $derived(
		premiumState === 'suspended'
			? computeGraceDeletionDate(effectiveSuspendedAt, suspendedGraceDays)
			: null
	);

	let maxBodyFormatted = $derived(formatBytesCompact(MAX_RPC_BODY_BYTES));
	let timeoutSeconds = $derived(Math.round(RPC_UPSTREAM_TIMEOUT_MS / 1000));

	let comparisonRows = $derived([
		{
			capability: 'Endpoint',
			pro: '/v1/rpc',
			premium: '/rpc/:nodeId'
		},
		{
			capability: 'Compute',
			pro: 'Shared pooled nodes',
			premium: `${planSpec.cpu} · ${planSpec.ram}`
		},
		{
			capability: 'Allowed RPC methods',
			pro: `${SHARED_RPC_ALLOWLIST_LIST.length} allowlisted (fail-closed)`,
			premium: `All except ${BLOCKED_RPC_METHODS_LIST.length} blocked`
		},
		{
			capability: 'Wallet & key RPC',
			pro: 'Blocked',
			premium: 'Enabled (per-node auth)'
		},
		{
			capability: 'Process & mining denylist',
			pro: `${BLOCKED_RPC_METHODS_LIST.length} blocked`,
			premium: `${BLOCKED_RPC_METHODS_LIST.length} blocked`
		},
		{
			capability: 'Rate limit',
			pro: `${DEFAULT_SHARED_KEY_RATE_LIMIT_RPM} rpm / key (batch-weighted)`,
			premium: `${RPC_RATE_LIMIT_PER_MIN} rpm / node`
		},
		{
			capability: 'Max batch size',
			pro: `${MAX_RPC_BATCH_SIZE} calls`,
			premium: `${MAX_RPC_BATCH_SIZE} calls`
		},
		{
			capability: 'Max payload size',
			pro: maxBodyFormatted,
			premium: maxBodyFormatted
		},
		{
			capability: 'Upstream timeout',
			pro: `${timeoutSeconds}s`,
			premium: `${timeoutSeconds}s`
		},
		{
			capability: 'Suspended grace window',
			pro: '—',
			premium: `${suspendedGraceDays} days`
		}
	]);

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

<div data-testid="plans-billing-view" class="space-y-5">
	<div class="space-y-1">
		<h1
			id="plans-billing-heading"
			tabindex="-1"
			class="text-lg font-semibold tracking-tight text-[var(--text)]"
		>
			Plans &amp; Billing
		</h1>
		<p class="text-xs text-[var(--text-muted)]">
			Current service entitlements, technical limits, and account billing history.
		</p>
	</div>

	<!-- Plan Entitlement Cards -->
	<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
		<!-- Pro (RPC API) -->
		<section
			data-testid="plan-card-pro"
			aria-labelledby="plan-pro-heading"
			class="card flex flex-col gap-4 p-5"
		>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="space-y-1">
					<div class="flex flex-wrap items-center gap-2">
						<Icon name="zap" class="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
						<h2 id="plan-pro-heading" class="text-base font-semibold text-[var(--text)]">
							Pro · RPC API
						</h2>
						<span class="tier-badge">Pro</span>
					</div>
					<p class="font-mono text-xs text-[var(--text-muted)]">/v1/rpc</p>
				</div>

				<span
					data-testid="pro-entitlement-pill"
					class="status-pill shrink-0 tone-emerald"
				>
					<span class="dot dot-emerald" aria-hidden="true"></span>
					<span>Included (beta)</span>
				</span>
			</div>

			<dl class="grid grid-cols-2 gap-3">
				<div class="inset-box min-w-0 px-3 py-2.5">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Active Keys
					</dt>
					<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
						{activeKeysCount !== null ? formatMetric(activeKeysCount) : '—'}
					</dd>
				</div>

				<div class="inset-box min-w-0 px-3 py-2.5">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Rate Limit
					</dt>
					<dd class="mt-1 font-mono text-xs font-semibold text-[var(--text)] tabular-nums sm:text-sm">
						{DEFAULT_SHARED_KEY_RATE_LIMIT_RPM} rpm / key
					</dd>
				</div>
			</dl>

			<div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
				<span>{SHARED_RPC_ALLOWLIST_LIST.length} allowlisted methods</span>
				<span class="status-pill tone-{poolDisplay.tone}">
					<span class="dot dot-{poolDisplay.tone}" aria-hidden="true"></span>
					<span>{poolDisplay.label}</span>
				</span>
			</div>

			<div class="mt-auto pt-1">
				<button
					type="button"
					data-testid="plan-open-rpc-api"
					onclick={() => onNavigate('rpc-api')}
					class="btn btn-primary btn-sm"
				>
					<span>Open RPC API</span>
					<Icon name="arrow-right" class="h-3.5 w-3.5" />
				</button>
			</div>
		</section>

		<!-- Premium (Dedicated Node) -->
		<section
			data-testid="plan-card-premium"
			aria-labelledby="plan-premium-heading"
			class="card flex flex-col gap-4 p-5"
		>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="space-y-1">
					<div class="flex flex-wrap items-center gap-2">
						<Icon name="server" class="h-4 w-4 shrink-0 text-[var(--sky-text)]" />
						<h2 id="plan-premium-heading" class="text-base font-semibold text-[var(--text)]">
							Premium · Dedicated Node
						</h2>
						<span class="tier-badge tier-badge-premium">Premium</span>
					</div>
					<p class="font-mono text-xs text-[var(--text-muted)]">
						{planSpec.cpu} · {planSpec.ram}
						{#if hasLiveNode && node}
							<span class="text-[var(--text-subtle)]"> · </span>
							<span title={node.nodeId}>{truncateNodeId(node.nodeId)}</span>
						{/if}
					</p>
				</div>

				<span
					data-testid="billing-status-pill"
					class="status-pill shrink-0 tone-{premiumDisplay.tone}"
				>
					<span class="dot dot-{premiumDisplay.tone}" aria-hidden="true"></span>
					<span>{premiumDisplay.label}</span>
				</span>
			</div>

			<dl class="grid grid-cols-2 gap-3">
				<div class="inset-box min-w-0 px-3 py-2.5">
					{#if premiumState === 'suspended'}
						<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
							Grace Ends
						</dt>
						<dd
							data-testid="billing-grace-deadline"
							class="mt-1 text-sm font-semibold text-[var(--amber-text)]"
						>
							{graceDeadlineIso ? formatDate(graceDeadlineIso) : '—'}
						</dd>
					{:else}
						<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
							Paid Until
						</dt>
						<dd
							data-testid="billing-paid-until"
							class="mt-1 text-sm font-semibold text-[var(--text)]"
						>
							{hasLiveNode ? formatDate(effectivePaidUntil) : '—'}
						</dd>
					{/if}
				</div>

				<div class="inset-box min-w-0 px-3 py-2.5">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Grace Retention
					</dt>
					<dd class="mt-1 text-sm font-semibold text-[var(--text)] tabular-nums">
						{suspendedGraceDays} days
					</dd>
				</div>
			</dl>

			<p class="text-xs text-[var(--text-muted)]">
				{#if premiumState === 'suspended' && effectiveSuspendedAt}
					Suspended since {formatDate(effectiveSuspendedAt)}. Keys remain sealed for {suspendedGraceDays} days.
				{:else if hasLiveNode}
					Full node isolation with wallet RPC and backups retained {suspendedGraceDays} days if suspended.
				{:else}
					Launch an isolated {planSpec.cpu} · {planSpec.ram} node with wallet RPC access.
				{/if}
			</p>

			<div class="mt-auto pt-1">
				<button
					type="button"
					data-testid="plan-open-dedicated"
					onclick={() => onNavigate('dedicated')}
					class="btn btn-primary btn-sm"
				>
					<span>{hasLiveNode ? 'Manage Dedicated Node' : 'Launch Dedicated Node'}</span>
					<Icon name="arrow-right" class="h-3.5 w-3.5" />
				</button>
			</div>
		</section>
	</div>

	<!-- Capability Comparison Table -->
	<section class="card overflow-hidden p-0" aria-labelledby="plan-comparison-heading">
		<div class="border-b border-[var(--border)] px-5 py-3.5">
			<h2 id="plan-comparison-heading" class="text-sm font-semibold text-[var(--text)]">
				Capability Comparison
			</h2>
		</div>

		<div class="overflow-x-auto">
			<table data-testid="plan-comparison-table" class="w-full min-w-[34rem] border-collapse text-left text-xs">
				<caption class="visually-hidden">Comparison of Pro RPC API and Premium Dedicated Node limits</caption>
				<thead
					class="bg-[var(--surface-inset)] text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]"
				>
					<tr>
						<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Capability</th>
						<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Pro (RPC API)</th>
						<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">
							Premium (Dedicated Node)
						</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-[var(--border)]">
					{#each comparisonRows as row (row.capability)}
						<tr>
							<th scope="row" class="px-5 py-2.5 font-medium text-[var(--text)]">
								{row.capability}
							</th>
							<td class="px-5 py-2.5 font-mono text-[var(--text-muted)]">
								{row.pro}
							</td>
							<td class="px-5 py-2.5 font-mono text-[var(--text)]">
								{row.premium}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</section>

	<!-- Billing Events -->
	<section class="card overflow-hidden p-0" aria-labelledby="billing-events-heading">
		<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-3.5">
			<h2 id="billing-events-heading" class="text-sm font-semibold text-[var(--text)]">
				Billing Events
			</h2>
			<span class="tag font-mono tabular-nums">{billingEvents.length}</span>
		</div>

		{#if billingEvents.length === 0}
			<div
				data-testid="billing-events-empty"
				class="px-5 py-8 text-center text-xs text-[var(--text-muted)]"
			>
				No billing events recorded for this account yet.
			</div>
		{:else}
			<div class="billing-table-wrap">
				<table data-testid="billing-events-table" class="billing-table w-full text-left text-xs">
					<caption class="visually-hidden">Account billing events</caption>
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
						{#each billingEvents as event (event.id)}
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
		{/if}

		<p class="border-t border-[var(--border)] bg-[var(--surface-inset)] px-5 py-2.5 text-xs text-[var(--text-subtle)]">
			Self-serve checkout is not enabled in this deployment.
		</p>
	</section>
</div>

<style>
	.billing-table-wrap {
		container-type: inline-size;
		max-inline-size: 100%;
		overflow-x: auto;
	}

	.billing-table {
		border-collapse: separate;
		border-spacing: 0;
	}

	@container (width < 600px) {
		.billing-table,
		.billing-table thead,
		.billing-table tbody,
		.billing-table tr,
		.billing-table th,
		.billing-table td {
			display: block;
		}

		.billing-table thead {
			display: none;
		}

		.billing-table tbody tr {
			display: flex;
			flex-direction: column;
			gap: 0.375rem;
			padding: 0.875rem 1.25rem;
			border-bottom: 1px solid var(--border);
		}

		.billing-table tbody tr:last-child {
			border-bottom: none;
		}

		.billing-table tbody th,
		.billing-table tbody td {
			padding: 0;
			white-space: normal;
		}

		.billing-table tbody th {
			font-size: 0.8125rem;
		}

		.billing-table tbody td {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 0.5rem;
		}

		.billing-table tbody td::before {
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
