<script lang="ts">
	import type { BillingEvent, NodeStatusResponse, PlanSpec } from '@noid-cloud/shared';
	import { ApiError, destroyNode } from '$lib/api';
	import {
		computeGraceDeletionDate,
		formatBillingEventType,
		formatDate,
		formatTimestamp,
		type ActiveNodeContext
	} from '$lib/format';
	import Icon from './Icon.svelte';

	let {
		node,
		accessToken,
		nodeStatus,
		billingEvents,
		planSpec,
		suspendedGraceDays,
		nodeGone,
		onDeleted,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		nodeStatus: NodeStatusResponse | null;
		billingEvents: BillingEvent[];
		planSpec: PlanSpec;
		suspendedGraceDays: number;
		nodeGone: boolean;
		onDeleted: (message: string) => void;
		onUnauthorized: () => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let confirmingDestroy = $state(false);
	let destroying = $state(false);
	let destroyError = $state<string | null>(null);

	let effectiveStatus = $derived(nodeGone ? 'deleted' : (nodeStatus?.status ?? node.status));
	let effectivePaidUntil = $derived(nodeStatus?.paidUntil ?? node.paidUntil);
	let effectiveSuspendedAt = $derived(nodeStatus?.suspendedAt ?? node.suspendedAt);
	let graceDeletionIso = $derived(
		effectiveStatus === 'suspended'
			? computeGraceDeletionDate(effectiveSuspendedAt, suspendedGraceDays)
			: null
	);

	let statusLabel = $derived(
		effectiveStatus === 'active'
			? 'Active'
			: effectiveStatus === 'suspended'
				? 'Suspended'
				: effectiveStatus === 'provisioning'
					? 'Provisioning'
					: 'Deleted'
	);

	let statusClass = $derived(
		effectiveStatus === 'active'
			? 'border-emerald-500/40 bg-emerald-950/60 text-emerald-200'
			: effectiveStatus === 'suspended'
				? 'border-amber-500/40 bg-amber-950/60 text-amber-200'
				: effectiveStatus === 'provisioning'
					? 'border-sky-500/40 bg-sky-950/60 text-sky-200'
					: 'border-zinc-700 bg-zinc-800 text-zinc-300'
	);

	async function handleConfirmDestroy() {
		destroying = true;
		destroyError = null;
		try {
			await destroyNode(node.nodeId, accessToken);
			onDeleted(`Node ${node.nodeId} terminated and deleted.`);
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized();
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to terminate node. Try again.';
			destroyError = message;
			onAnnounce(message);
		} finally {
			destroying = false;
		}
	}
</script>

<div class="space-y-6">
	<!-- Billing Section -->
	<section
		data-testid="billing-section"
		aria-labelledby="billing-heading"
		class="space-y-5 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
	>
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div>
				<div class="flex flex-wrap items-center gap-2.5">
					<h2 id="billing-heading" class="text-base font-semibold text-zinc-100">Billing</h2>
					<span
						data-testid="payment-rails-badge"
						class="inline-flex items-center gap-1.5 rounded-full border border-sky-500/40 bg-sky-950/60 px-2.5 py-0.5 text-[11px] font-medium text-sky-200"
					>
						<Icon name="credit-card" class="h-3 w-3" />
						<span>Payment rails coming soon</span>
					</span>
				</div>
				<p class="mt-1 text-xs leading-relaxed text-zinc-400">
					Subscription status and history for your dedicated Parano1d node.
				</p>
			</div>

			<span
				data-testid="billing-status-pill"
				class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold {statusClass}"
			>
				{statusLabel}
			</span>
		</div>

		<!-- Plan & Renewal Readout -->
		<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
				<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Plan</p>
				<p class="mt-1.5 text-sm font-semibold text-zinc-100">{planSpec.name}</p>
				<p class="mt-0.5 font-mono text-xs text-zinc-400">
					{planSpec.cpu} · {planSpec.ram}
				</p>
			</div>

			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
				<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Paid Until</p>
				<p data-testid="billing-paid-until" class="mt-1.5 text-sm font-semibold text-zinc-100">
					{formatDate(effectivePaidUntil)}
				</p>
				<p class="mt-0.5 text-xs text-zinc-500">
					{formatTimestamp(effectivePaidUntil)}
				</p>
			</div>

			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-4 sm:col-span-2 lg:col-span-1">
				<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
					{effectiveStatus === 'suspended' ? 'Grace Retention Deadline' : 'Grace Policy'}
				</p>
				{#if effectiveStatus === 'suspended' && effectiveSuspendedAt}
					<p data-testid="billing-grace-deadline" class="mt-1.5 text-sm font-semibold text-amber-300">
						{graceDeletionIso ? formatDate(graceDeletionIso) : '—'}
					</p>
					<p class="mt-0.5 text-xs text-zinc-400">
						Suspended since {formatDate(effectiveSuspendedAt)} ({suspendedGraceDays}-day retention)
					</p>
				{:else}
					<p class="mt-1.5 text-sm font-semibold text-zinc-100">
						{suspendedGraceDays} days sealed
					</p>
					<p class="mt-0.5 text-xs text-zinc-400">
						Keys sealed with AES-256-GCM if suspended
					</p>
				{/if}
			</div>
		</div>

		<!-- Coming-Soon Payment Actions -->
		<div class="flex flex-wrap items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4">
			<button
				type="button"
				data-testid="pay-noid-button"
				disabled
				title="NOID payments coming soon"
				class="inline-flex cursor-not-allowed items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-500"
			>
				<Icon name="wallet" class="h-4 w-4" />
				<span>Pay with NOID</span>
			</button>

			<button
				type="button"
				data-testid="pay-card-button"
				disabled
				title="Card payments coming soon"
				class="inline-flex cursor-not-allowed items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm font-medium text-zinc-500"
			>
				<Icon name="credit-card" class="h-4 w-4" />
				<span>Pay with Card</span>
			</button>

			<p class="text-xs text-zinc-400">
				Automated renewal checkout is rolling out soon. Backups remain accessible even if a node
				is suspended.
			</p>
		</div>

		<!-- Billing Events History -->
		<div class="space-y-2.5">
			<h3 id="billing-events-caption" class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
				Recent Billing Events
			</h3>

			{#if billingEvents.length === 0}
				<div
					data-testid="billing-events-empty"
					class="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/50 px-4 py-8 text-center text-xs text-zinc-400"
				>
					No billing events recorded for this account yet.
				</div>
			{:else}
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<div
					tabindex="0"
					role="region"
					aria-labelledby="billing-events-caption"
					class="billing-table-wrapper rounded-lg border border-zinc-800 bg-zinc-950"
				>
					<table data-testid="billing-events-table" class="billing-table w-full text-left text-xs">
						<caption class="visually-hidden">Recent billing events</caption>
						<thead class="bg-zinc-900/95 text-[11px] uppercase tracking-wider text-zinc-400">
							<tr>
								<th scope="col" class="border-b border-zinc-800 px-4 py-2.5 font-semibold">Event</th>
								<th scope="col" class="border-b border-zinc-800 px-4 py-2.5 font-semibold">Amount</th>
								<th scope="col" class="border-b border-zinc-800 px-4 py-2.5 font-semibold">Status</th>
								<th scope="col" class="border-b border-zinc-800 px-4 py-2.5 font-semibold">Date</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-zinc-800/80 text-zinc-200">
							{#each billingEvents as event (event.id)}
								<tr>
									<th scope="row" class="px-4 py-3 font-medium text-zinc-100">
										{formatBillingEventType(event.eventType)}
									</th>
									<td data-label="Amount" class="px-4 py-3 font-mono tabular-nums text-zinc-300">
										{event.amountDisplay}
									</td>
									<td data-label="Status" class="px-4 py-3">
										<span
											class="inline-flex rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-200"
										>
											{event.status}
										</span>
									</td>
									<td data-label="Date" class="px-4 py-3 text-zinc-400 whitespace-nowrap">
										{formatTimestamp(event.createdAt)}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			{/if}
		</div>
	</section>

	<!-- Danger Zone -->
	<section
		data-testid="danger-zone"
		aria-labelledby="danger-zone-heading"
		class="space-y-4 rounded-xl border border-rose-500/40 bg-rose-950/20 p-5 sm:p-6"
	>
		<div class="flex items-start gap-3">
			<Icon name="warning" class="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
			<div>
				<h2 id="danger-zone-heading" class="text-base font-semibold text-rose-100">Danger Zone</h2>
				<p class="mt-1 text-xs leading-relaxed text-rose-200/80">
					Terminating this node permanently stops the container, removes its volume and any sealed
					keys, and frees your account slot. Download a <code class="font-mono">.tar.gz</code>
					backup in <strong class="font-medium text-rose-100">Node Wallet &amp; Backup</strong>
					before continuing — this action cannot be undone.
				</p>
			</div>
		</div>

		{#if confirmingDestroy}
			<div
				data-testid="destroy-confirm-panel"
				role="alert"
				class="flex flex-col gap-3 rounded-lg border border-rose-500/60 bg-rose-950/60 p-4 sm:flex-row sm:items-center sm:justify-between"
			>
				<p class="text-xs font-medium text-rose-100">
					Permanently terminate <code class="font-mono text-rose-200">{node.nodeId}</code> and wipe
					its volume?
				</p>
				<div class="flex shrink-0 items-center gap-2">
					<button
						type="button"
						data-testid="confirm-destroy-button"
						disabled={destroying}
						onclick={handleConfirmDestroy}
						class="inline-flex items-center gap-1.5 rounded-md border border-rose-400/70 bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-60"
					>
						{#if destroying}
							<Icon name="spinner" class="h-3.5 w-3.5" />
							<span>Terminating…</span>
						{:else}
							<Icon name="trash" class="h-3.5 w-3.5" />
							<span>Confirm Terminate</span>
						{/if}
					</button>
					<button
						type="button"
						data-testid="cancel-destroy-button"
						disabled={destroying}
						onclick={() => {
							confirmingDestroy = false;
							destroyError = null;
						}}
						class="rounded-md border border-zinc-600 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:border-zinc-400 hover:bg-zinc-800 disabled:opacity-50"
					>
						Cancel
					</button>
				</div>
			</div>
		{:else}
			<div class="flex flex-wrap items-center justify-between gap-3 pt-1">
				<span class="text-xs text-rose-200/80">Node ID: <code class="font-mono">{node.nodeId}</code></span>
				<button
					type="button"
					data-testid="destroy-button"
					disabled={nodeGone}
					onclick={() => {
						confirmingDestroy = true;
						destroyError = null;
					}}
					class="inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-500/60 bg-rose-950/70 px-4 py-2 text-xs font-semibold text-rose-100 transition hover:border-rose-400 hover:bg-rose-900/80 disabled:cursor-not-allowed disabled:opacity-50"
				>
					<Icon name="trash" class="h-3.5 w-3.5" />
					<span>Terminate Node</span>
				</button>
			</div>
		{/if}

		{#if destroyError}
			<p
				data-testid="destroy-error"
				role="alert"
				class="flex items-center gap-2 text-xs text-rose-300"
			>
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{destroyError}</span>
			</p>
		{/if}
	</section>
</div>

<style>
	.billing-table-wrapper {
		overflow: auto;
		max-inline-size: 100%;
		max-block-size: min(420px, 70vh);
		container-type: inline-size;
	}

	.billing-table {
		border-collapse: separate;
		border-spacing: 0;
	}

	.billing-table thead {
		position: sticky;
		inset-block-start: 0;
		z-index: 1;
	}

	.billing-table tbody th {
		position: sticky;
		inset-inline-start: 0;
		background: #09090b;
	}

	@container (width < 560px) {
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
			border-bottom: 1px solid #27272a;
			padding-block: 0.5rem;
		}

		.billing-table tbody tr:last-child {
			border-bottom: none;
		}

		.billing-table tbody th {
			position: static;
			background: transparent;
			padding-block: 0.375rem;
		}

		.billing-table tbody td {
			padding-block: 0.25rem;
		}

		.billing-table tbody td::before {
			content: attr(data-label) ': ';
			color: #a1a1aa;
			font-family: ui-sans-serif, system-ui, sans-serif;
			font-weight: 600;
		}
	}
</style>
