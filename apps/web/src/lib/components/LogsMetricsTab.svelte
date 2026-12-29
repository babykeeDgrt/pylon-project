<script lang="ts">
	import { untrack } from 'svelte';
	import type { NodeLogsResponse, NodeStatusResponse } from '@noid-cloud/shared';
	import { ApiError, fetchNodeLogs } from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import { formatMetric, formatTimestamp, type ActiveNodeContext } from '$lib/format';
	import Icon from './Icon.svelte';

	const TAIL_OPTIONS = [50, 100, 200] as const;

	let {
		node,
		accessToken,
		nodeStatus,
		isSuspended,
		nodeGone,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		nodeStatus: NodeStatusResponse | null;
		isSuspended: boolean;
		nodeGone: boolean;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let tail = $state<number>(100);
	let lineWrap = $state(true);
	let logsData = $state<NodeLogsResponse | null>(null);
	let loading = $state(false);
	let logsError = $state<string | null>(null);
	let logsCopied = $state(false);

	let activeController: AbortController | null = null;
	let requestSeq = 0;
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	let metrics = $derived(nodeStatus?.metrics);
	let hasLogs = $derived(!isSuspended && logsData !== null && logsData.lines.length > 0);

	async function loadLogs(externalSignal?: AbortSignal) {
		if (nodeGone || isSuspended) return;

		activeController?.abort();
		const controller = new AbortController();
		activeController = controller;
		const seq = ++requestSeq;

		const onExternalAbort = () => controller.abort();
		if (externalSignal) {
			if (externalSignal.aborted) {
				controller.abort();
				return;
			}
			externalSignal.addEventListener('abort', onExternalAbort, { once: true });
		}

		loading = true;
		logsError = null;
		const token = untrack(() => accessToken);
		try {
			const res = await fetchNodeLogs(node.nodeId, token, tail, {
				signal: controller.signal
			});
			if (seq !== requestSeq) return;
			logsData = res;
			onAnnounce(`Loaded ${res.lines.length} log lines.`);
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (seq !== requestSeq) return;
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(token);
				return;
			}
			if (err instanceof ApiError && err.status === 503) {
				logsError =
					err.serverMessage ??
					'Container logs are temporarily unavailable while the node is stopped.';
			} else {
				logsError = err instanceof ApiError ? err.message : 'Unable to fetch container logs.';
			}
		} finally {
			externalSignal?.removeEventListener('abort', onExternalAbort);
			if (seq === requestSeq) {
				loading = false;
				if (activeController === controller) {
					activeController = null;
				}
			}
		}
	}

	// Fetch immediately on mount and reset cleanly when switching between suspended/active or node changes.
	$effect(() => {
		void node.nodeId;
		if (isSuspended || nodeGone) {
			requestSeq++;
			activeController?.abort();
			activeController = null;
			loading = false;
			logsData = null;
			logsError = null;
			return;
		}
		const controller = new AbortController();
		untrack(() => {
			void loadLogs(controller.signal);
		});
		return () => {
			controller.abort();
			activeController?.abort();
		};
	});

	$effect(() => {
		return () => {
			if (copyTimer) clearTimeout(copyTimer);
		};
	});

	function handleTailChange() {
		if (!nodeGone && !isSuspended) {
			void loadLogs();
		}
	}

	async function handleCopyLogs() {
		if (!logsData || logsData.lines.length === 0 || isSuspended) return;
		const ok = await copyToClipboard(logsData.lines.join('\n'));
		if (copyTimer) clearTimeout(copyTimer);
		logsCopied = ok;
		onAnnounce(ok ? 'Container logs copied to clipboard.' : 'Could not copy container logs.');
		copyTimer = setTimeout(() => {
			logsCopied = false;
		}, 2000);
	}
</script>

<div class="space-y-4">
	<!-- Gateway Counters -->
	<section aria-label="RPC gateway metrics" class="grid grid-cols-1 gap-3 sm:grid-cols-3">
		<div class="card px-4 py-3">
			<p class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
				Total Requests
			</p>
			<p
				data-testid="metric-total-requests"
				class="mt-1 font-mono text-xl font-semibold tabular-nums text-[var(--text)]"
			>
				{formatMetric(metrics?.totalRequests)}
			</p>
		</div>

		<div class="card px-4 py-3">
			<p class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
				Error Count
			</p>
			<p
				data-testid="metric-error-count"
				class="mt-1 font-mono text-xl font-semibold tabular-nums {metrics && metrics.errorCount > 0
					? 'text-[var(--rose-text)]'
					: 'text-[var(--text)]'}"
			>
				{formatMetric(metrics?.errorCount)}
			</p>
		</div>

		<div class="card px-4 py-3">
			<p class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
				Last Request
			</p>
			<p
				data-testid="metric-last-request"
				class="mt-1 font-mono text-xs font-medium leading-snug text-[var(--text-muted)]"
			>
				{metrics?.lastRequestAt ? formatTimestamp(metrics.lastRequestAt) : '—'}
			</p>
		</div>
	</section>

	<!-- Container Logs Terminal -->
	<section class="card space-y-3 p-4 sm:p-5" aria-labelledby="logs-heading">
		<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div class="flex flex-wrap items-center gap-2">
				<h2 id="logs-heading" class="text-sm font-semibold text-[var(--text)]">Container Logs</h2>
				{#if logsData?.truncated && !isSuspended}
					<span data-testid="logs-truncated-badge" class="status-pill tone-amber">
						<span class="dot dot-amber"></span>
						<span>Truncated (last {logsData.tail})</span>
					</span>
				{/if}
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<label for="logs-tail-select" class="visually-hidden">Log tail line count</label>
				<select
					id="logs-tail-select"
					data-testid="logs-tail-select"
					bind:value={tail}
					onchange={handleTailChange}
					disabled={loading || nodeGone || isSuspended}
					class="select h-7 w-auto py-0 pr-7 pl-2 font-mono text-xs"
				>
					{#each TAIL_OPTIONS as option (option)}
						<option value={option}>{option} lines</option>
					{/each}
				</select>

				<button
					type="button"
					data-testid="logs-wrap-toggle"
					aria-pressed={lineWrap}
					onclick={() => (lineWrap = !lineWrap)}
					class="btn btn-sm {lineWrap
						? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
						: ''}"
				>
					<Icon name="wrap-text" class="h-3.5 w-3.5" />
					<span>Wrap</span>
				</button>

				<button
					type="button"
					data-testid="logs-copy-button"
					disabled={!hasLogs}
					onclick={handleCopyLogs}
					class="btn btn-sm"
				>
					<Icon name={logsCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
					<span>{logsCopied ? 'Copied' : 'Copy Logs'}</span>
				</button>

				<button
					type="button"
					data-testid="logs-refresh-button"
					disabled={loading || nodeGone || isSuspended}
					onclick={() => void loadLogs()}
					class="btn btn-sm"
				>
					<Icon name="refresh" class="h-3.5 w-3.5 {loading ? 'animate-spin' : ''}" />
					<span>{loading ? 'Refreshing…' : 'Refresh'}</span>
				</button>
			</div>
		</div>

		{#if isSuspended}
			<div
				data-testid="logs-suspended-notice"
				role="note"
				class="inset-box flex items-center justify-center gap-2 px-4 py-10 text-center text-xs text-[var(--amber-text)]"
			>
				<Icon name="lock" class="h-4 w-4 shrink-0" />
				<span>Node is stopped while suspended — logs resume when reactivated.</span>
			</div>
		{:else}
			{#if logsError}
				<div data-testid="logs-error" role="alert" class="banner banner-rose justify-start text-xs">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{logsError}</span>
				</div>
			{/if}

			{#if loading && !logsData}
				<div
					class="log-console flex items-center justify-center gap-2 px-4 py-12 text-xs text-[var(--text-muted)]"
				>
					<Icon name="spinner" class="h-4 w-4" />
					<span>Loading container logs…</span>
				</div>
			{:else if logsData && logsData.lines.length > 0}
				<pre
					data-testid="logs-output"
					class="log-console max-h-[28rem] overflow-y-auto p-3.5 text-xs leading-relaxed text-[var(--text)] {lineWrap
						? 'overflow-x-hidden whitespace-pre-wrap break-words'
						: 'overflow-x-auto whitespace-pre'}"><code>{logsData.lines.join('\n')}</code></pre>
			{:else if !logsError}
				<div
					data-testid="logs-empty"
					class="inset-box px-4 py-10 text-center text-xs text-[var(--text-subtle)]"
				>
					No container log lines returned yet.
				</div>
			{/if}
		{/if}
	</section>
</div>
