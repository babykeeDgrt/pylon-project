<script lang="ts">
	import { untrack } from 'svelte';
	import type { NodeLogsResponse, NodeStatusResponse } from '@noid-cloud/shared';
	import { ApiError, fetchNodeLogs } from '$lib/api';
	import { formatMetric, formatTimestamp, type ActiveNodeContext } from '$lib/format';
	import Icon from './Icon.svelte';

	const TAIL_OPTIONS = [50, 100, 200] as const;

	let {
		node,
		accessToken,
		nodeStatus,
		isSuspended,
		nodeGone,
		isActive,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		nodeStatus: NodeStatusResponse | null;
		isSuspended: boolean;
		nodeGone: boolean;
		isActive: boolean;
		onUnauthorized: () => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let tail = $state<number>(100);
	let logsData = $state<NodeLogsResponse | null>(null);
	let loading = $state(false);
	let logsError = $state<string | null>(null);
	let loadedOnce = $state(false);

	let metrics = $derived(nodeStatus?.metrics);

	async function loadLogs(signal?: AbortSignal) {
		if (nodeGone || isSuspended) return;
		loading = true;
		logsError = null;
		try {
			const res = await fetchNodeLogs(node.nodeId, accessToken, tail, { signal });
			logsData = res;
			loadedOnce = true;
			onAnnounce(`Loaded ${res.lines.length} log lines.`);
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized();
				return;
			}
			if (err instanceof ApiError && err.status === 503) {
				logsError =
					err.serverMessage ?? 'Container logs are temporarily unavailable while the node is stopped.';
			} else {
				logsError = err instanceof ApiError ? err.message : 'Unable to fetch container logs.';
			}
			loadedOnce = true;
		} finally {
			loading = false;
		}
	}

	// Auto-load logs when the tab is opened while active (and retry after reactivation from suspended)
	$effect(() => {
		if (isSuspended) {
			loadedOnce = false;
			logsError = null;
			return;
		}
		if (!isActive || loadedOnce || nodeGone) return;
		const controller = new AbortController();
		let completed = false;
		untrack(() => {
			void loadLogs(controller.signal).finally(() => {
				completed = true;
			});
		});
		return () => {
			if (!completed) {
				controller.abort();
			}
		};
	});

	function handleTailChange() {
		if (isActive && !nodeGone && !isSuspended) {
			loadLogs();
		}
	}
</script>

<div class="space-y-6">
	<!-- Per-node RPC Metrics -->
	<section aria-labelledby="metrics-heading" class="space-y-3">
		<div class="flex items-center justify-between gap-2">
			<h2 id="metrics-heading" class="text-base font-semibold text-zinc-100">
				RPC Gateway Metrics
			</h2>
			<span class="text-xs text-zinc-400">Updated with node status polling</span>
		</div>

		<div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
			<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
				<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
					Total Requests
				</p>
				<p
					data-testid="metric-total-requests"
					class="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-zinc-100"
				>
					{formatMetric(metrics?.totalRequests)}
				</p>
			</div>

			<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
				<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Error Count</p>
				<p
					data-testid="metric-error-count"
					class="mt-1.5 font-mono text-2xl font-semibold tabular-nums {metrics && metrics.errorCount > 0
						? 'text-rose-300'
						: 'text-zinc-100'}"
				>
					{formatMetric(metrics?.errorCount)}
				</p>
			</div>

			<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
				<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Last Request</p>
				<p
					data-testid="metric-last-request"
					class="mt-1.5 text-sm font-medium leading-snug text-zinc-200"
				>
					{metrics?.lastRequestAt ? formatTimestamp(metrics.lastRequestAt) : '—'}
				</p>
			</div>
		</div>
	</section>

	<!-- Container Logs -->
	<section
		class="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="logs-heading"
	>
		<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div class="flex flex-wrap items-center gap-2.5">
				<h2 id="logs-heading" class="text-base font-semibold text-zinc-100">Container Logs</h2>
				{#if logsData?.truncated && !isSuspended}
					<span
						data-testid="logs-truncated-badge"
						class="rounded-full border border-amber-500/40 bg-amber-950/50 px-2.5 py-0.5 font-mono text-[11px] font-medium text-amber-200"
					>
						Truncated (last {logsData.tail})
					</span>
				{/if}
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<label for="logs-tail-select" class="text-xs font-medium text-zinc-400">Tail</label>
				<select
					id="logs-tail-select"
					data-testid="logs-tail-select"
					bind:value={tail}
					onchange={handleTailChange}
					disabled={loading || nodeGone || isSuspended}
					class="rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100 disabled:opacity-50"
				>
					{#each TAIL_OPTIONS as option (option)}
						<option value={option}>{option} lines</option>
					{/each}
				</select>

				<button
					type="button"
					data-testid="logs-refresh-button"
					disabled={loading || nodeGone || isSuspended}
					onclick={() => loadLogs()}
					class="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition hover:border-zinc-500 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
				>
					<Icon name="refresh" class="h-3.5 w-3.5 {loading ? 'animate-spin' : ''}" />
					<span>{loading ? 'Refreshing…' : 'Refresh Logs'}</span>
				</button>
			</div>
		</div>

		{#if isSuspended}
			<div
				data-testid="logs-suspended-notice"
				role="note"
				class="flex items-center justify-center gap-2.5 rounded-lg border border-dashed border-amber-500/40 bg-amber-950/20 px-4 py-10 text-center text-xs text-amber-200"
			>
				<Icon name="lock" class="h-4 w-4 shrink-0 text-amber-400" />
				<span>Node is stopped while suspended — logs resume when reactivated.</span>
			</div>
		{:else}
			{#if logsError}
				<div
					data-testid="logs-error"
					role="alert"
					class="flex items-start gap-2.5 rounded-lg border border-rose-500/40 bg-rose-950/40 p-3.5 text-xs text-rose-200"
				>
					<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
					<span>{logsError}</span>
				</div>
			{/if}

			{#if loading && !logsData}
				<div
					class="flex items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950 px-4 py-12 text-xs text-zinc-400"
				>
					<Icon name="spinner" class="h-4 w-4" />
					<span>Loading container logs…</span>
				</div>
			{:else if logsData && logsData.lines.length > 0}
				<pre
					data-testid="logs-output"
					class="max-h-[28rem] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-200"><code>{logsData.lines.join('\n')}</code></pre>
			{:else if !logsError}
				<div
					data-testid="logs-empty"
					class="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/50 px-4 py-10 text-center text-xs text-zinc-400"
				>
					No container log lines returned yet.
				</div>
			{/if}
		{/if}
	</section>
</div>
