<script lang="ts">
	import type { NodeStatusResponse, PlanSpec, PublicNodeSummary } from '@noid-cloud/shared';
	import { copyToClipboard } from '$lib/clipboard';
	import { truncateNodeId } from '$lib/console-helpers';
	import {
		computeGraceDeletionDate,
		formatDate,
		formatMetric,
		getStatusDisplay,
		getSyncStateLabel,
		resolveAbsoluteRpcUrl,
		type ActiveNodeContext
	} from '$lib/format';
	import BillingSettingsTab from './BillingSettingsTab.svelte';
	import Icon from './Icon.svelte';
	import LogsMetricsTab from './LogsMetricsTab.svelte';
	import OverviewTab from './OverviewTab.svelte';
	import WalletBackupTab from './WalletBackupTab.svelte';

	const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';

	type TabId = 'overview' | 'wallet' | 'logs' | 'settings';

	const TABS: readonly {
		id: TabId;
		label: string;
		icon: 'layers' | 'wallet' | 'activity' | 'settings';
	}[] = [
		{ id: 'overview', label: 'Overview', icon: 'layers' },
		{ id: 'wallet', label: 'Wallet & Backup', icon: 'wallet' },
		{ id: 'logs', label: 'Logs & Metrics', icon: 'activity' },
		{ id: 'settings', label: 'Settings', icon: 'settings' }
	] as const;

	let {
		node,
		accessToken,
		nodeStatus,
		statusError,
		nodeGone,
		nodeGoneReason,
		planSpec,
		suspendedGraceDays,
		onTokenRotated,
		onNodeUpdated,
		onDeleted,
		onReturnToLaunch,
		onNavigatePlans,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		nodeStatus: NodeStatusResponse | null;
		statusError: string | null;
		nodeGone: boolean;
		nodeGoneReason: string;
		planSpec: PlanSpec;
		suspendedGraceDays: number;
		onTokenRotated: (newToken: string) => void;
		onNodeUpdated?: (node: PublicNodeSummary) => void;
		onDeleted: (message: string) => void;
		onReturnToLaunch: (message?: string) => void;
		onNavigatePlans: () => void;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let activeTab = $state<TabId>('overview');
	let tablistEl = $state<HTMLDivElement | undefined>(undefined);
	let tabScrollRight = $state(false);
	let tabButtons = $state<Record<TabId, HTMLButtonElement | undefined>>({
		overview: undefined,
		wallet: undefined,
		logs: undefined,
		settings: undefined
	});
	let tokenRevealed = $state(false);
	let idCopied = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	let effectiveStatus = $derived(nodeGone ? 'deleted' : (nodeStatus?.status ?? node.status));
	let effectivePaidUntil = $derived(nodeStatus?.paidUntil ?? node.paidUntil);
	let effectiveSuspendedAt = $derived(nodeStatus?.suspendedAt ?? node.suspendedAt);
	let isSuspended = $derived(!nodeGone && effectiveStatus === 'suspended');
	let graceDeletionIso = $derived(
		isSuspended ? computeGraceDeletionDate(effectiveSuspendedAt, suspendedGraceDays) : null
	);

	let statusDisplay = $derived(
		nodeGone
			? getStatusDisplay('deleted', false)
			: nodeStatus
				? getStatusDisplay(
						nodeStatus.status,
						nodeStatus.synced,
						nodeStatus.blockHeight,
						nodeStatus.peers
					)
				: getStatusDisplay(node.status, false)
	);

	let statusLabel = $derived(
		effectiveStatus === 'active'
			? 'Active'
			: effectiveStatus === 'provisioning'
				? 'Provisioning'
				: effectiveStatus === 'suspended'
					? 'Suspended'
					: 'Deleted'
	);

	let syncLabel = $derived(getSyncStateLabel(nodeStatus, nodeGone));
	let syncColorClass = $derived(
		syncLabel === 'Synced'
			? 'text-[var(--accent-text)]'
			: syncLabel === 'Suspended' || syncLabel === 'Provisioning'
				? 'text-[var(--amber-text)]'
				: syncLabel === 'Deleted'
					? 'text-[var(--text-subtle)]'
					: 'text-[var(--sky-text)]'
	);

	let shortNodeId = $derived(truncateNodeId(node.nodeId));
	let absoluteRpcUrl = $derived(
		resolveAbsoluteRpcUrl(
			node.rpcUrl,
			typeof window !== 'undefined' ? window.location.origin : '',
			DEFAULT_API_BASE
		)
	);

	function updateTabScrollState() {
		if (!tablistEl) {
			tabScrollRight = false;
			return;
		}
		tabScrollRight = tablistEl.scrollWidth - tablistEl.scrollLeft - tablistEl.clientWidth > 2;
	}

	$effect(() => {
		const el = tablistEl;
		if (!el) return;
		updateTabScrollState();
		if (typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(updateTabScrollState);
		observer.observe(el);
		return () => observer.disconnect();
	});

	$effect(() => {
		return () => {
			if (copyTimer) clearTimeout(copyTimer);
		};
	});

	async function handleCopyNodeId() {
		const ok = await copyToClipboard(node.nodeId);
		if (copyTimer) clearTimeout(copyTimer);
		idCopied = ok;
		onAnnounce(ok ? 'Node ID copied to clipboard.' : 'Could not copy Node ID.');
		copyTimer = setTimeout(() => {
			idCopied = false;
		}, 2000);
	}

	function selectTab(id: TabId) {
		activeTab = id;
		tabButtons[id]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	function handleTabKeydown(event: KeyboardEvent, currentIndex: number) {
		let nextIndex: number | null = null;
		switch (event.key) {
			case 'ArrowRight':
				nextIndex = (currentIndex + 1) % TABS.length;
				break;
			case 'ArrowLeft':
				nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
				break;
			case 'Home':
				nextIndex = 0;
				break;
			case 'End':
				nextIndex = TABS.length - 1;
				break;
			case 'Enter':
			case ' ': {
				event.preventDefault();
				const currentTab = TABS[currentIndex];
				if (currentTab) selectTab(currentTab.id);
				return;
			}
		}
		if (nextIndex !== null) {
			event.preventDefault();
			const targetTab = TABS[nextIndex];
			if (targetTab) tabButtons[targetTab.id]?.focus();
		}
	}
</script>

<div data-testid="active-node-view" class="space-y-4">
	<!-- Suspended HTTP 402 Banner -->
	{#if isSuspended}
		<div
			data-testid="suspended-banner"
			role="alert"
			class="banner banner-amber flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
		>
			<div class="flex items-start gap-2.5">
				<Icon name="lock" class="mt-0.5 h-4 w-4 shrink-0" />
				<p class="text-xs leading-relaxed">
					<strong>Suspended (HTTP 402):</strong>
					<code class="font-mono break-all">/rpc/{node.nodeId}</code> is paused. Backups remain
					downloadable until
					<strong class="font-mono">
						{graceDeletionIso ? formatDate(graceDeletionIso) : `${suspendedGraceDays} days`}
					</strong>
					before permanent deletion.
				</p>
			</div>
			<button
				type="button"
				data-testid="go-to-plans-button"
				onclick={onNavigatePlans}
				class="btn btn-sm shrink-0 self-start sm:self-center"
			>
				<span>Plans &amp; Billing</span>
				<Icon name="arrow-right" class="h-3.5 w-3.5" />
			</button>
		</div>
	{/if}

	<!-- Deleted Recovery Banner -->
	{#if nodeGone}
		<div
			data-testid="node-gone-notice"
			role="alert"
			class="banner banner-rose flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
		>
			<div class="flex items-start gap-2.5">
				<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
				<span class="text-xs leading-relaxed">{nodeGoneReason}</span>
			</div>
			<button
				type="button"
				data-testid="return-to-launch-button"
				onclick={() => onReturnToLaunch('Returned to deployment console.')}
				class="btn btn-sm shrink-0 self-start sm:self-center"
			>
				Deploy New Node
			</button>
		</div>
	{/if}

	<!-- Compact Node Header -->
	<section class="card p-4 sm:p-5" aria-labelledby="active-node-heading">
		<div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
			<div class="min-w-0 space-y-1.5">
				<div class="flex flex-wrap items-center gap-2">
					<h1
						id="active-node-heading"
						tabindex="-1"
						class="text-base font-semibold tracking-tight text-[var(--text)] sm:text-lg"
					>
						Dedicated Node
					</h1>
					<span class="tier-badge tier-badge-premium">Premium</span>
					<span
						data-testid="status-badge"
						aria-live="polite"
						class="status-pill tone-{statusDisplay.tone}"
					>
						<span class="dot dot-{statusDisplay.tone}"></span>
						<span>{statusLabel}</span>
					</span>
				</div>

				<div class="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
					<code
						data-testid="node-id"
						title={node.nodeId}
						class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-inset)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text)]"
					>
						{shortNodeId}
					</code>
					<button
						type="button"
						data-testid="copy-node-id-button"
						aria-label="Copy full Node ID {node.nodeId}"
						onclick={handleCopyNodeId}
						class="btn btn-ghost btn-sm h-6 px-1.5 text-[11px]"
					>
						<Icon name={idCopied ? 'check' : 'copy'} class="h-3 w-3" />
						<span>{idCopied ? 'Copied' : 'Copy ID'}</span>
					</button>
				</div>
			</div>

			<div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
				<div class="inset-box px-3 py-2">
					<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Tip #
					</p>
					<p
						data-testid="block-height"
						class="mt-0.5 font-mono text-xs font-semibold tabular-nums text-[var(--text)]"
					>
						{formatMetric(nodeStatus?.blockHeight)}
					</p>
				</div>

				<div class="inset-box px-3 py-2">
					<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Peers
					</p>
					<p
						data-testid="peer-count"
						class="mt-0.5 font-mono text-xs font-semibold tabular-nums text-[var(--text)]"
					>
						{formatMetric(nodeStatus?.peers)}
					</p>
				</div>

				<div class="inset-box px-3 py-2">
					<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Sync
					</p>
					<p data-testid="sync-state" class="mt-0.5 font-mono text-xs font-semibold {syncColorClass}">
						{syncLabel}
					</p>
				</div>

				{#if isSuspended}
					<div data-testid="suspended-grace-header" class="inset-box px-3 py-2">
						<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--amber-text)]">
							Grace Date
						</p>
						<p class="mt-0.5 font-mono text-xs font-semibold text-[var(--amber-text)]">
							{graceDeletionIso ? formatDate(graceDeletionIso) : `${suspendedGraceDays}d`}
						</p>
					</div>
				{:else}
					<div data-testid="paid-until-header" class="inset-box px-3 py-2">
						<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
							Paid Until
						</p>
						<p
							data-testid="paid-until"
							class="mt-0.5 font-mono text-xs font-semibold text-[var(--text)]"
						>
							{formatDate(effectivePaidUntil)}
						</p>
					</div>
				{/if}
			</div>
		</div>

		{#if statusError}
			<p
				data-testid="status-error"
				role="alert"
				class="mt-3 flex items-center gap-2 border-t border-[var(--border)] pt-2.5 text-xs text-[var(--amber-text)]"
			>
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{statusError}</span>
			</p>
		{/if}
	</section>

	<!-- 4 Operational Sub-Tabs -->
	<div class="space-y-4">
		<div class="relative">
			<div
				bind:this={tablistEl}
				onscroll={updateTabScrollState}
				role="tablist"
				aria-label="Dedicated node sections"
				class="underline-tabs overflow-x-auto"
			>
				{#each TABS as tab, index (tab.id)}
					<button
						type="button"
						role="tab"
						id="tab-{tab.id}"
						data-testid="tab-{tab.id}"
						aria-selected={activeTab === tab.id}
						aria-controls={activeTab === tab.id ? `panel-${tab.id}` : undefined}
						tabindex={activeTab === tab.id ? 0 : -1}
						bind:this={tabButtons[tab.id]}
						onclick={() => selectTab(tab.id)}
						onkeydown={(event) => handleTabKeydown(event, index)}
						class="tab-btn inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
					>
						<Icon name={tab.icon} class="h-3.5 w-3.5 shrink-0" />
						<span>{tab.label}</span>
					</button>
				{/each}
			</div>
			{#if tabScrollRight}
				<div
					aria-hidden="true"
					class="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-[var(--bg)] to-transparent"
				></div>
			{/if}
		</div>

		<div role="tabpanel" id="panel-{activeTab}" aria-labelledby="tab-{activeTab}">
			{#if activeTab === 'overview'}
				<OverviewTab
					{node}
					{accessToken}
					{nodeStatus}
					{absoluteRpcUrl}
					{isSuspended}
					{nodeGone}
					bind:tokenRevealed
					{onTokenRotated}
					{onUnauthorized}
					{onAnnounce}
				/>
			{:else if activeTab === 'wallet'}
				<WalletBackupTab
					{node}
					{accessToken}
					{nodeStatus}
					{isSuspended}
					{nodeGone}
					{onUnauthorized}
					{onAnnounce}
				/>
			{:else if activeTab === 'logs'}
				<LogsMetricsTab
					{node}
					{accessToken}
					{nodeStatus}
					{isSuspended}
					{nodeGone}
					{onUnauthorized}
					{onAnnounce}
				/>
			{:else}
				<BillingSettingsTab
					{node}
					{accessToken}
					{planSpec}
					{nodeGone}
					{onNodeUpdated}
					{onDeleted}
					{onUnauthorized}
					{onAnnounce}
				/>
			{/if}
		</div>
	</div>
</div>
