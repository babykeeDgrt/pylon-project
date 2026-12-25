<script lang="ts">
	import type { NodeStatusResponse } from '@noid-cloud/shared';
	import { ApiError, destroyNode, fetchNodeStatus } from '$lib/api';
	import {
		formatCountdown,
		getStatusDisplay,
		resolveAbsoluteRpcUrl,
		type ActiveNodeSession
	} from '$lib/format';
	import Icon from './Icon.svelte';
	import LogsMetricsTab from './LogsMetricsTab.svelte';
	import OverviewTab from './OverviewTab.svelte';
	import RpcPlaygroundTab from './RpcPlaygroundTab.svelte';
	import WalletBackupTab from './WalletBackupTab.svelte';

	const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';

	type TabId = 'overview' | 'wallet' | 'playground' | 'logs';

	const TABS: readonly {
		id: TabId;
		label: string;
		icon: 'layers' | 'wallet' | 'code' | 'activity';
	}[] = [
		{ id: 'overview', label: 'Overview & Connect', icon: 'layers' },
		{ id: 'wallet', label: 'Node Wallet & Backup', icon: 'wallet' },
		{ id: 'playground', label: 'RPC Playground', icon: 'code' },
		{ id: 'logs', label: 'Logs & Metrics', icon: 'activity' }
	] as const;

	let {
		session,
		onReturnToLaunch,
		onTokenRotated,
		onAnnounce
	}: {
		session: ActiveNodeSession;
		onReturnToLaunch: (message?: string) => void;
		onTokenRotated: (newToken: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let activeTab = $state<TabId>('overview');
	let tabButtons = $state<Record<TabId, HTMLButtonElement | undefined>>({
		overview: undefined,
		wallet: undefined,
		playground: undefined,
		logs: undefined
	});

	let nodeStatus = $state<NodeStatusResponse | null>(null);
	let statusError = $state<string | null>(null);
	let nodeGone = $state(false);
	let nodeGoneReason = $state('');
	let nowMs = $state(Date.now());

	let confirmingDestroy = $state(false);
	let destroying = $state(false);
	let destroyError = $state<string | null>(null);

	let tokenRevealed = $state(false);

	let effectiveExpiresAt = $derived(nodeStatus?.expiresAt ?? session.expiresAt);
	let countdown = $derived(formatCountdown(effectiveExpiresAt, nowMs));
	let displayStatus = $derived(
		nodeGone
			? getStatusDisplay('destroyed', false)
			: nodeStatus
				? getStatusDisplay(
						nodeStatus.status,
						nodeStatus.synced,
						nodeStatus.blockHeight,
						nodeStatus.peers
					)
				: getStatusDisplay('provisioning', false)
	);
	let absoluteRpcUrl = $derived(
		resolveAbsoluteRpcUrl(
			session.rpcUrl,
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
			const res = await fetchNodeStatus(session.nodeId, session.token, { signal });
			nodeStatus = res;
			statusError = null;
			if (res.status === 'destroyed') {
				nodeGone = true;
				nodeGoneReason = 'This node has been destroyed and its volume removed.';
				onAnnounce('Node has been destroyed.');
			}
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (err instanceof ApiError && err.status === 404) {
				nodeGone = true;
				nodeGoneReason =
					'This node is no longer available (it may have been destroyed or its TTL expired).';
				statusError = null;
				onAnnounce('Node not found. It was destroyed or expired.');
				return;
			}
			if (err instanceof ApiError && err.status === 401) {
				statusError =
					'Bearer token rejected (HTTP 401). This tab may hold a stale token after rotation or replacement.';
				return;
			}
			statusError = err instanceof ApiError ? err.message : 'Unable to refresh node status.';
		}
	}

	// Poll status every 5 seconds; restarts cleanly if session.token rotates
	$effect(() => {
		const controller = new AbortController();
		void session.token;
		pollStatus(controller.signal);
		const pollTimer = setInterval(() => {
			if (!nodeGone) pollStatus(controller.signal);
		}, 5000);
		return () => {
			controller.abort();
			clearInterval(pollTimer);
		};
	});

	// Tick TTL countdown every second
	$effect(() => {
		const tickTimer = setInterval(() => {
			nowMs = Date.now();
		}, 1000);
		return () => clearInterval(tickTimer);
	});

	async function handleConfirmDestroy() {
		destroying = true;
		destroyError = null;
		try {
			await destroyNode(session.nodeId, session.token);
			onReturnToLaunch(`Node ${session.nodeId} destroyed.`);
		} catch (err) {
			const message =
				err instanceof ApiError ? err.message : 'Failed to destroy node. Try again.';
			destroyError = message;
			onAnnounce(message);
		} finally {
			destroying = false;
		}
	}
</script>

<div data-testid="active-node-view" class="space-y-5">
	<!-- Copy-now warning -->
	<div
		data-testid="copy-now-warning"
		role="note"
		class="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-950/35 px-4 py-3 text-sm text-amber-100"
	>
		<Icon name="key" class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
		<p>
			<strong class="font-semibold text-amber-200">Copy your bearer token now.</strong>
			It is shown only once (or until rotated) and lives only in this browser tab's
			<code class="font-mono text-amber-200">sessionStorage</code>. Closing this tab clears it.
		</p>
	</div>

	<!-- Node destroyed / expired notice -->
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
				onclick={() => onReturnToLaunch('Returned to Launch View.')}
				class="shrink-0 rounded-md border border-zinc-600 bg-zinc-900 px-3.5 py-1.5 text-xs font-semibold text-zinc-100 hover:border-zinc-400 hover:bg-zinc-800"
			>
				Return to Launch View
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
							{session.nodeId}
						</code>
					</span>
					<span class="hidden text-zinc-700 sm:inline" aria-hidden="true">·</span>
					<span>{displayStatus.description}</span>
				</div>
			</div>

			<div class="flex flex-wrap items-center gap-3 lg:justify-end">
				<!-- TTL Countdown -->
				<div
					class="flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2"
				>
					<Icon
						name="clock"
						class="h-4 w-4 shrink-0 {countdown.urgent ? 'text-amber-400' : 'text-zinc-500'}"
					/>
					<div class="leading-none">
						<p class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">TTL</p>
						<p
							data-testid="ttl-countdown"
							class="mt-0.5 font-mono text-sm font-semibold tabular-nums {countdown.urgent
								? 'text-amber-300'
								: 'text-zinc-100'}"
						>
							{countdown.label}
						</p>
					</div>
				</div>

				<!-- Two-step Destroy Node -->
				{#if confirmingDestroy}
					<div
						data-testid="destroy-confirm-panel"
						role="alert"
						class="flex flex-wrap items-center gap-2 rounded-lg border border-rose-500/50 bg-rose-950/60 px-3 py-2"
					>
						<span class="text-xs font-medium text-rose-100">Destroy &amp; wipe volume?</span>
						<button
							type="button"
							data-testid="confirm-destroy-button"
							disabled={destroying}
							onclick={handleConfirmDestroy}
							class="inline-flex items-center gap-1.5 rounded-md border border-rose-400/70 bg-rose-600 px-2.5 py-1 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-60"
						>
							{#if destroying}
								<Icon name="spinner" class="h-3.5 w-3.5" />
								<span>Destroying…</span>
							{:else}
								<Icon name="trash" class="h-3.5 w-3.5" />
								<span>Confirm Destroy</span>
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
							class="rounded-md border border-zinc-600 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 hover:border-zinc-400 hover:bg-zinc-800 disabled:opacity-50"
						>
							Cancel
						</button>
					</div>
				{:else}
					<button
						type="button"
						data-testid="destroy-button"
						disabled={nodeGone}
						onclick={() => {
							confirmingDestroy = true;
							destroyError = null;
						}}
						class="inline-flex items-center justify-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-950/60 px-3.5 py-2 text-xs font-semibold text-rose-200 transition hover:border-rose-400 hover:bg-rose-900/70 disabled:cursor-not-allowed disabled:opacity-50"
					>
						<Icon name="trash" class="h-3.5 w-3.5" />
						<span>Destroy Node</span>
					</button>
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

		{#if destroyError}
			<p
				data-testid="destroy-error"
				role="alert"
				class="mt-2 flex items-center gap-2 text-xs text-rose-300"
			>
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{destroyError}</span>
			</p>
		{/if}
	</section>

	<!-- Accessible 4-Tab Bar -->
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
				{session}
				{nodeStatus}
				{absoluteRpcUrl}
				{effectiveExpiresAt}
				{nodeGone}
				bind:tokenRevealed
				{onTokenRotated}
				{onAnnounce}
			/>
		</div>

		<div role="tabpanel" aria-labelledby="tab-wallet" hidden={activeTab !== 'wallet'}>
			<WalletBackupTab {session} {nodeStatus} {nodeGone} {onAnnounce} />
		</div>

		<div role="tabpanel" aria-labelledby="tab-playground" hidden={activeTab !== 'playground'}>
			<RpcPlaygroundTab {session} {absoluteRpcUrl} {nodeGone} {onAnnounce} />
		</div>

		<div role="tabpanel" aria-labelledby="tab-logs" hidden={activeTab !== 'logs'}>
			<LogsMetricsTab
				{session}
				{nodeStatus}
				{nodeGone}
				isActive={activeTab === 'logs'}
				{onAnnounce}
			/>
		</div>
	</div>
</div>
