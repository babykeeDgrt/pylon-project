<script lang="ts">
	import type { BillingEvent, NodeStatusResponse, PlanSpec } from '@noid-cloud/shared';
	import { ApiError, fetchNodeStatus } from '$lib/api';
	import {
		computeGraceDeletionDate,
		formatDate,
		getStatusDisplay,
		resolveAbsoluteRpcUrl,
		type ActiveNodeContext
	} from '$lib/format';
	import BillingSettingsTab from './BillingSettingsTab.svelte';
	import Icon from './Icon.svelte';
	import LogsMetricsTab from './LogsMetricsTab.svelte';
	import OverviewTab from './OverviewTab.svelte';
	import RpcPlaygroundTab from './RpcPlaygroundTab.svelte';
	import WalletBackupTab from './WalletBackupTab.svelte';

	const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';

	type TabId = 'overview' | 'wallet' | 'playground' | 'logs' | 'billing';

	const TABS: readonly {
		id: TabId;
		label: string;
		icon: 'layers' | 'wallet' | 'code' | 'activity' | 'credit-card';
	}[] = [
		{ id: 'overview', label: 'Overview & Connect', icon: 'layers' },
		{ id: 'wallet', label: 'Node Wallet & Backup', icon: 'wallet' },
		{ id: 'playground', label: 'RPC Playground', icon: 'code' },
		{ id: 'logs', label: 'Logs & Metrics', icon: 'activity' },
		{ id: 'billing', label: 'Billing & Settings', icon: 'credit-card' }
	] as const;

	let {
		node,
		accessToken,
		billingEvents,
		planSpec,
		suspendedGraceDays,
		onTokenRotated,
		onDeleted,
		onStatusUpdate,
		onReturnToLaunch,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		billingEvents: BillingEvent[];
		planSpec: PlanSpec;
		suspendedGraceDays: number;
		onTokenRotated: (newToken: string) => void;
		onDeleted: (message: string) => void;
		onStatusUpdate: (status: NodeStatusResponse) => void;
		onReturnToLaunch: (message?: string) => void;
		onUnauthorized: () => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let activeTab = $state<TabId>('overview');
	let tabButtons = $state<Record<TabId, HTMLButtonElement | undefined>>({
		overview: undefined,
		wallet: undefined,
		playground: undefined,
		logs: undefined,
		billing: undefined
	});

	let nodeStatus = $state<NodeStatusResponse | null>(null);
	let statusError = $state<string | null>(null);
	let nodeGone = $state(false);
	let nodeGoneReason = $state('');
	let tokenRevealed = $state(false);

	let effectiveStatus = $derived(nodeGone ? 'deleted' : (nodeStatus?.status ?? node.status));
	let effectivePaidUntil = $derived(nodeStatus?.paidUntil ?? node.paidUntil);
	let effectiveSuspendedAt = $derived(nodeStatus?.suspendedAt ?? node.suspendedAt);
	let isSuspended = $derived(!nodeGone && effectiveStatus === 'suspended');
	let graceDeletionIso = $derived(
		isSuspended ? computeGraceDeletionDate(effectiveSuspendedAt, suspendedGraceDays) : null
	);

	let displayStatus = $derived(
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

	let absoluteRpcUrl = $derived(
		resolveAbsoluteRpcUrl(
			node.rpcUrl,
			typeof window !== 'undefined' ? window.location.origin : '',
			DEFAULT_API_BASE
		)
	);

	function badgeClasses(tone: ReturnType<typeof getStatusDisplay>['tone']): string {
		switch (tone) {
			case 'emerald':
				return 'border-emerald-500/50 bg-emerald-950/70 text-emerald-200';
			case 'sky':
				return 'border-sky-500/50 bg-sky-950/70 text-sky-200';
			case 'amber':
				return 'border-amber-500/50 bg-amber-950/70 text-amber-200';
			case 'rose':
				return 'border-rose-500/50 bg-rose-950/70 text-rose-200';
			case 'zinc':
				return 'border-zinc-600 bg-zinc-800/80 text-zinc-200';
		}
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

	async function pollStatus(signal?: AbortSignal) {
		if (nodeGone) return;
		try {
			const res = await fetchNodeStatus(node.nodeId, accessToken, { signal });
			nodeStatus = res;
			statusError = null;
			onStatusUpdate(res);
			if (res.status === 'deleted') {
				nodeGone = true;
				nodeGoneReason = 'This node has been deleted and its volume removed.';
				onAnnounce('Node has been deleted.');
			}
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (err instanceof ApiError && err.status === 404) {
				nodeGone = true;
				nodeGoneReason = 'This node is no longer available (it may have been deleted).';
				statusError = null;
				onAnnounce('Node not found. It was deleted.');
				return;
			}
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized();
				return;
			}
			statusError = err instanceof ApiError ? err.message : 'Unable to refresh node status.';
		}
	}

	// Poll status every 5 seconds using the authenticated user JWT (works for active, provisioning, and suspended)
	$effect(() => {
		const controller = new AbortController();
		void node.nodeId;
		void accessToken;
		pollStatus(controller.signal);
		const pollTimer = setInterval(() => {
			if (!nodeGone) pollStatus(controller.signal);
		}, 5000);
		return () => {
			controller.abort();
			clearInterval(pollTimer);
		};
	});
</script>

<div data-testid="active-node-view" class="space-y-5">
	<!-- Suspended Reactivation Banner -->
	{#if isSuspended}
		<div
			data-testid="suspended-banner"
			role="alert"
			class="flex flex-col gap-3 rounded-xl border border-rose-500/45 bg-gradient-to-r from-amber-950/60 to-rose-950/55 p-4 text-sm text-amber-50 sm:flex-row sm:items-start sm:justify-between"
		>
			<div class="flex items-start gap-3">
				<Icon name="lock" class="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
				<div class="space-y-1 text-xs leading-relaxed sm:text-sm">
					<p class="font-semibold text-amber-200">
						Node suspended — payment required to reactivate
					</p>
					<p class="text-amber-100/90">
						Your container is stopped and <code class="font-mono text-amber-200">/rpc/{node.nodeId}</code>
						returns <code class="font-mono text-amber-200">402 Payment Required</code>.
						<code class="font-mono text-amber-200">wallet.key</code> and
						<code class="font-mono text-amber-200">p2p_identity.key</code> are sealed with
						AES-256-GCM at rest. Backup downloads remain available, and data is retained for
						{suspendedGraceDays} days after suspension{graceDeletionIso
							? ` (until ${formatDate(graceDeletionIso)})`
							: ''} before permanent deletion.
					</p>
				</div>
			</div>
			<button
				type="button"
				data-testid="go-to-billing-button"
				onclick={() => selectTab('billing')}
				class="inline-flex shrink-0 items-center justify-center gap-1.5 self-start rounded-md border border-amber-400/60 bg-amber-500/20 px-3.5 py-2 text-xs font-semibold text-amber-100 transition hover:bg-amber-500/30"
			>
				<Icon name="credit-card" class="h-3.5 w-3.5" />
				<span>Billing &amp; Settings</span>
			</button>
		</div>
	{/if}

	<!-- Node deleted notice -->
	{#if nodeGone}
		<div
			data-testid="node-gone-notice"
			role="alert"
			class="flex flex-col gap-3 rounded-xl border border-rose-500/50 bg-rose-950/50 p-4 text-sm text-rose-100 sm:flex-row sm:items-center sm:justify-between"
		>
			<div class="flex items-start gap-2.5">
				<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
				<span>{nodeGoneReason}</span>
			</div>
			<button
				type="button"
				data-testid="return-to-launch-button"
				onclick={() => onReturnToLaunch('Returned to deployment console.')}
				class="shrink-0 rounded-md border border-zinc-600 bg-zinc-900 px-3.5 py-1.5 text-xs font-semibold text-zinc-100 hover:border-zinc-400 hover:bg-zinc-800"
			>
				Deploy New Node
			</button>
		</div>
	{/if}

	<!-- Persistent Header Strip -->
	<section
		class="rounded-xl border border-zinc-800 bg-zinc-900/80 p-4 sm:p-5"
		aria-labelledby="active-node-heading"
	>
		<div class="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
			<div class="min-w-0 space-y-1">
				<div class="flex flex-wrap items-center gap-2.5">
					<h1
						id="active-node-heading"
						tabindex="-1"
						class="text-lg font-semibold tracking-tight text-zinc-50 sm:text-xl"
					>
						01 Node Console
					</h1>
					<span
						data-testid="status-badge"
						aria-live="polite"
						class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold {badgeClasses(displayStatus.tone)}"
					>
						<Icon name={displayStatus.icon} class="h-3.5 w-3.5" />
						<span>{displayStatus.label}</span>
					</span>
				</div>
				<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-400">
					<span>
						ID:
						<code data-testid="node-id" class="font-mono text-zinc-200 select-all">
							{node.nodeId}
						</code>
					</span>
					<span class="hidden text-zinc-700 sm:inline" aria-hidden="true">·</span>
					<span>{displayStatus.description}</span>
				</div>
			</div>

			<div class="flex flex-wrap items-center gap-3 lg:justify-end">
				{#if isSuspended}
					<div
						data-testid="suspended-grace-header"
						class="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-950/35 px-3 py-2"
					>
						<Icon name="clock" class="h-4 w-4 shrink-0 text-amber-400" />
						<div class="leading-none">
							<p class="text-[10px] font-semibold uppercase tracking-wider text-amber-300/80">
								Grace Retention
							</p>
							<p class="mt-0.5 font-mono text-xs font-semibold text-amber-200">
								{graceDeletionIso ? `Until ${formatDate(graceDeletionIso)}` : `${suspendedGraceDays} days`}
							</p>
						</div>
					</div>
				{:else}
					<div
						data-testid="paid-until-header"
						class="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2"
					>
						<Icon name="clock" class="h-4 w-4 shrink-0 text-zinc-500" />
						<div class="leading-none">
							<p class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
								Paid Until
							</p>
							<p class="mt-0.5 font-mono text-xs font-semibold text-zinc-100">
								{formatDate(effectivePaidUntil)}
							</p>
						</div>
					</div>
				{/if}
			</div>
		</div>

		{#if statusError}
			<p
				data-testid="status-error"
				role="alert"
				class="mt-3 flex items-center gap-2 text-xs text-amber-300"
			>
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{statusError}</span>
			</p>
		{/if}
	</section>

	<!-- Accessible 5-Tab Bar -->
	<div class="space-y-5">
		<div
			role="tablist"
			aria-label="Node console sections"
			class="flex gap-1 overflow-x-auto border-b border-zinc-800"
		>
			{#each TABS as tab, index (tab.id)}
				<button
					type="button"
					role="tab"
					id="tab-{tab.id}"
					data-testid="tab-{tab.id}"
					aria-selected={activeTab === tab.id}
					tabindex={activeTab === tab.id ? 0 : -1}
					bind:this={tabButtons[tab.id]}
					onclick={() => selectTab(tab.id)}
					onkeydown={(event) => handleTabKeydown(event, index)}
					class="relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap px-4 py-2.5 text-sm font-medium transition {activeTab === tab.id
						? 'text-emerald-300'
						: 'text-zinc-400 hover:text-zinc-200'}"
				>
					<Icon name={tab.icon} class="h-4 w-4 shrink-0" />
					<span>{tab.label}</span>
					{#if activeTab === tab.id}
						<span
							aria-hidden="true"
							class="pointer-events-none absolute inset-x-0 bottom-0 border-b-2 border-emerald-400"
						></span>
					{/if}
				</button>
			{/each}
		</div>

		<!-- Tab Panels -->
		<div role="tabpanel" aria-labelledby="tab-overview" hidden={activeTab !== 'overview'}>
			<OverviewTab
				{node}
				{accessToken}
				{nodeStatus}
				{absoluteRpcUrl}
				{effectivePaidUntil}
				{isSuspended}
				{nodeGone}
				bind:tokenRevealed
				{onTokenRotated}
				{onUnauthorized}
				{onAnnounce}
			/>
		</div>

		<div role="tabpanel" aria-labelledby="tab-wallet" hidden={activeTab !== 'wallet'}>
			<WalletBackupTab
				{node}
				{accessToken}
				{nodeStatus}
				{isSuspended}
				{nodeGone}
				{onUnauthorized}
				{onAnnounce}
			/>
		</div>

		<div role="tabpanel" aria-labelledby="tab-playground" hidden={activeTab !== 'playground'}>
			<RpcPlaygroundTab {node} {absoluteRpcUrl} {isSuspended} {nodeGone} {onAnnounce} />
		</div>

		<div role="tabpanel" aria-labelledby="tab-logs" hidden={activeTab !== 'logs'}>
			<LogsMetricsTab
				{node}
				{accessToken}
				{nodeStatus}
				{isSuspended}
				{nodeGone}
				isActive={activeTab === 'logs'}
				{onUnauthorized}
				{onAnnounce}
			/>
		</div>

		<div role="tabpanel" aria-labelledby="tab-billing" hidden={activeTab !== 'billing'}>
			<BillingSettingsTab
				{node}
				{accessToken}
				{nodeStatus}
				{billingEvents}
				{planSpec}
				{suspendedGraceDays}
				{nodeGone}
				{onDeleted}
				{onUnauthorized}
				{onAnnounce}
			/>
		</div>
	</div>
</div>
