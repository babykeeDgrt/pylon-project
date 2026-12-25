<script lang="ts">
	import type { NodeStatusResponse } from '@noid-cloud/shared';
	import {
		ApiError,
		destroyNode,
		downloadNodeBackup,
		fetchNodeStatus,
		triggerBlobDownload
	} from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import {
		buildCurlSnippet,
		formatCountdown,
		formatMetric,
		formatTimestamp,
		getStatusDisplay,
		resolveAbsoluteRpcUrl,
		type ActiveNodeSession
	} from '$lib/format';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

	const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';

	let {
		session,
		onReturnToLaunch,
		onAnnounce
	}: {
		session: ActiveNodeSession;
		onReturnToLaunch: (message?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let nodeStatus = $state<NodeStatusResponse | null>(null);
	let statusError = $state<string | null>(null);
	let nodeGone = $state(false);
	let nodeGoneReason = $state('');
	let nowMs = $state(Date.now());

	let includeWallet = $state(false);
	let backingUp = $state(false);
	let backupError = $state<string | null>(null);
	let backupNotice = $state<string | null>(null);

	let confirmingDestroy = $state(false);
	let destroying = $state(false);
	let destroyError = $state<string | null>(null);

	let tokenRevealed = $state(false);
	let curlCopied = $state(false);
	let curlResetTimer: ReturnType<typeof setTimeout> | undefined;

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
	let curlSnippet = $derived(buildCurlSnippet(absoluteRpcUrl, session.token));
	let displayedCurlSnippet = $derived(
		buildCurlSnippet(absoluteRpcUrl, tokenRevealed ? session.token : '<your-bearer-token>')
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
					'Bearer token rejected (HTTP 401). This tab may hold a stale token for a replaced node.';
				return;
			}
			statusError = err instanceof ApiError ? err.message : 'Unable to refresh node status.';
		}
	}

	// Poll status every 5 seconds
	$effect(() => {
		const controller = new AbortController();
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

	$effect(() => {
		return () => {
			if (curlResetTimer) clearTimeout(curlResetTimer);
		};
	});

	async function handleCopyCurl() {
		const ok = await copyToClipboard(curlSnippet);
		if (curlResetTimer) clearTimeout(curlResetTimer);
		curlCopied = ok;
		onAnnounce(ok ? 'curl snippet copied to clipboard.' : 'Could not copy curl snippet.');
		curlResetTimer = setTimeout(() => {
			curlCopied = false;
		}, 2000);
	}

	async function handleBackup() {
		backingUp = true;
		backupError = null;
		backupNotice = null;
		try {
			const { blob, filename, includesWallet, isEmpty } = await downloadNodeBackup(
				session.nodeId,
				session.token,
				includeWallet
			);
			triggerBlobDownload(blob, filename);
			if (!includesWallet && isEmpty) {
				const notice =
					'No receipts, labels, or contract state exist on this node yet — the downloaded archive is empty.';
				backupNotice = notice;
				onAnnounce(notice);
			} else {
				onAnnounce(`Backup download started: ${filename}`);
			}
		} catch (err) {
			const message =
				err instanceof ApiError ? err.message : 'Failed to download backup archive.';
			backupError = message;
			onAnnounce(message);
		} finally {
			backingUp = false;
		}
	}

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

<div data-testid="active-node-view" class="space-y-6">
	<!-- Copy-now warning -->
	<div
		data-testid="copy-now-warning"
		role="note"
		class="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-950/35 px-4 py-3 text-sm text-amber-100"
	>
		<Icon name="key" class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
		<p>
			<strong class="font-semibold text-amber-200">Copy your bearer token now.</strong>
			It is shown only once and lives only in this browser tab's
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

	<!-- Live Status Header Card -->
	<section
		class="rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 sm:p-6"
		aria-labelledby="active-node-heading"
	>
		<div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
			<div class="min-w-0 space-y-1">
				<div class="flex flex-wrap items-center gap-2.5">
					<h1 id="active-node-heading" tabindex="-1" class="text-xl font-semibold tracking-tight text-zinc-50">
						Active Dev Node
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
				<p class="text-xs text-zinc-400">
					Node ID:
					<code data-testid="node-id" class="font-mono text-zinc-200 select-all">{session.nodeId}</code>
				</p>
			</div>

			<p class="text-xs text-zinc-400">{displayStatus.description}</p>
		</div>

		<!-- Live Metrics -->
		<div class="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
				<p class="text-xs font-medium uppercase tracking-wider text-zinc-400">Block Height</p>
				<p data-testid="block-height" class="mt-1 font-mono text-2xl font-semibold text-zinc-100">
					{formatMetric(nodeStatus?.blockHeight)}
				</p>
			</div>

			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
				<p class="text-xs font-medium uppercase tracking-wider text-zinc-400">Peers</p>
				<p data-testid="peer-count" class="mt-1 font-mono text-2xl font-semibold text-zinc-100">
					{formatMetric(nodeStatus?.peers)}
				</p>
			</div>

			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
				<div class="flex items-center justify-between gap-2">
					<p class="text-xs font-medium uppercase tracking-wider text-zinc-400">TTL Remaining</p>
					<Icon
						name="clock"
						class="h-3.5 w-3.5 {countdown.urgent ? 'text-amber-400' : 'text-zinc-500'}"
					/>
				</div>
				<p
					data-testid="ttl-countdown"
					class="mt-1 font-mono text-2xl font-semibold tabular-nums {countdown.urgent
						? 'text-amber-300'
						: 'text-zinc-100'}"
				>
					{countdown.label}
				</p>
				<p class="mt-0.5 text-[11px] text-zinc-500">
					Expires {formatTimestamp(effectiveExpiresAt)}
				</p>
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

	<!-- Credentials Card -->
	<section
		class="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 sm:p-6"
		aria-labelledby="credentials-heading"
	>
		<h2 id="credentials-heading" class="text-base font-semibold text-zinc-100">
			RPC Connection Credentials
		</h2>

		<CopyField
			id="rpc-url-field"
			label="RPC Endpoint URL"
			value={absoluteRpcUrl}
			description="CORS-enabled JSON-RPC 2.0 gateway"
			valueTestId="rpc-url"
			copyTestId="copy-rpc-url-button"
			copyAriaLabel="Copy RPC endpoint URL"
			{onAnnounce}
		/>

		<CopyField
			id="bearer-token-field"
			label="Bearer Token"
			value={session.token}
			description="Send as Authorization: Bearer <token>"
			secret={true}
			bind:revealed={tokenRevealed}
			valueTestId="bearer-token"
			copyTestId="copy-token-button"
			toggleTestId="toggle-token-visibility-button"
			copyAriaLabel="Copy bearer token"
			{onAnnounce}
		/>
	</section>

	<!-- Clause IDE & curl Quick-Connect -->
	<section
		class="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/80 p-5 sm:p-6"
		aria-labelledby="connect-heading"
	>
		<h2 id="connect-heading" class="text-base font-semibold text-zinc-100">Quick Connect</h2>

		<div
			data-testid="clause-instructions"
			class="rounded-lg border border-zinc-800 bg-zinc-950 p-4 text-sm text-zinc-300"
		>
			<h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">Clause IDE</h3>
			<ol class="mt-2 list-decimal space-y-1.5 pl-5 text-xs leading-relaxed text-zinc-400">
				<li>
					Open <strong class="font-medium text-zinc-200">Clause IDE</strong> and go to the RPC /
					Export connection settings.
				</li>
				<li>
					Paste the <strong class="font-medium text-zinc-200">RPC Endpoint URL</strong> above as
					your remote Parano1d RPC target.
				</li>
				<li>
					Configure the <code class="font-mono text-zinc-200">Authorization</code> header with
					<code class="font-mono text-zinc-200">Bearer &lt;token&gt;</code> using your copied
					Bearer Token.
				</li>
				<li>
					Click <strong class="font-medium text-zinc-200">Test Connection</strong> (calls
					<code class="font-mono text-zinc-200">paranoid_getContractProtocol</code>).
				</li>
			</ol>
		</div>

		<div class="space-y-2">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-baseline gap-2">
					<h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
						Verify with <code class="font-mono">curl</code>
					</h3>
					{#if !tokenRevealed}
						<span class="text-xs text-zinc-400">Token masked — Copy includes full token</span>
					{/if}
				</div>
				<button
					type="button"
					data-testid="copy-curl-button"
					aria-label="Copy curl command"
					onclick={handleCopyCurl}
					class="inline-flex min-w-[5.25rem] items-center justify-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition {curlCopied
						? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
						: 'border-zinc-700 bg-zinc-800 text-zinc-100 hover:border-zinc-500 hover:bg-zinc-700'}"
				>
					<Icon name={curlCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
					<span>{curlCopied ? 'Copied' : 'Copy'}</span>
				</button>
			</div>
			<pre
				data-testid="curl-snippet"
				data-revealed={String(tokenRevealed)}
				class="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-200"><code>{displayedCurlSnippet}</code></pre>
		</div>
	</section>

	<!-- Backup & Destroy Card -->
	<section
		class="grid gap-4 md:grid-cols-2"
		aria-label="Node backup and teardown actions"
	>
		<!-- Backup -->
		<div class="flex flex-col justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/80 p-5">
			<div class="space-y-3">
				<div>
					<h2 class="text-base font-semibold text-zinc-100">Backup Archive</h2>
					<p class="mt-1 text-xs leading-relaxed text-zinc-400">
						Downloads a <code class="font-mono text-zinc-300">.tar.gz</code> snapshot containing
						contract journals and receipts using an authenticated header request. Transient sync
						caches and lockfiles (<code class="font-mono text-zinc-300">snapshot-header-staging</code>,
						<code class="font-mono text-zinc-300">snapshot-staging</code>,
						<code class="font-mono text-zinc-300">snapshot-exports</code>,
						<code class="font-mono text-zinc-300">mdbx.lck</code>) are excluded.
					</p>
				</div>

				<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-3">
					<div class="flex items-start gap-2.5">
						<input
							id="include-wallet-checkbox"
							data-testid="include-wallet-toggle"
							type="checkbox"
							bind:checked={includeWallet}
							onchange={() => {
								backupNotice = null;
								backupError = null;
							}}
							aria-describedby={includeWallet ? 'include-wallet-warning-text' : undefined}
							class="mt-0.5 h-4 w-4 rounded border-zinc-600 bg-zinc-900 accent-amber-400"
						/>
						<label for="include-wallet-checkbox" class="text-xs leading-snug text-zinc-200">
							Include wallet keys (<code class="font-mono text-zinc-100">wallet.key</code>)
						</label>
					</div>

					{#if includeWallet}
						<p
							id="include-wallet-warning-text"
							data-testid="include-wallet-warning"
							role="alert"
							class="mt-2.5 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-950/50 p-2 text-xs text-amber-100"
						>
							<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
							<span>
								<strong>Unencrypted spending secret:</strong> store this archive securely and do
								not share it. Transient sync caches and lockfiles remain excluded.
							</span>
						</p>
					{/if}
				</div>

				{#if backupNotice}
					<p
						data-testid="backup-notice"
						role="status"
						class="flex items-start gap-2 rounded-md border border-sky-500/40 bg-sky-950/40 p-2.5 text-xs text-sky-100"
					>
						<Icon name="pulse" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
						<span>{backupNotice}</span>
					</p>
				{/if}

				{#if backupError}
					<p
						data-testid="backup-error"
						role="alert"
						class="flex items-start gap-2 text-xs text-rose-300"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{backupError}</span>
					</p>
				{/if}
			</div>

			<button
				type="button"
				data-testid="backup-button"
				disabled={backingUp || nodeGone}
				onclick={handleBackup}
				class="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-600 bg-zinc-800 px-4 py-2.5 text-sm font-semibold text-zinc-100 transition hover:border-zinc-400 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
			>
				{#if backingUp}
					<Icon name="spinner" class="h-4 w-4" />
					<span>Preparing Backup…</span>
				{:else}
					<Icon name="download" class="h-4 w-4" />
					<span>Download Backup (.tar.gz)</span>
				{/if}
			</button>
		</div>

		<!-- Destroy -->
		<div class="flex flex-col justify-between gap-4 rounded-xl border border-rose-900/60 bg-zinc-900/80 p-5">
			<div class="space-y-3">
				<div>
					<h2 class="text-base font-semibold text-rose-200">Destroy Node</h2>
					<p class="mt-1 text-xs leading-relaxed text-zinc-400">
						Stops and removes the container and permanently deletes its Docker volume. Download a
						backup first if you need receipts or state.
					</p>
				</div>

				{#if destroyError}
					<p
						data-testid="destroy-error"
						role="alert"
						class="flex items-start gap-2 text-xs text-rose-300"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{destroyError}</span>
					</p>
				{/if}
			</div>

			{#if confirmingDestroy}
				<div
					data-testid="destroy-confirm-panel"
					role="alert"
					class="space-y-3 rounded-lg border border-rose-500/50 bg-rose-950/50 p-3"
				>
					<p class="text-xs font-medium text-rose-100">
						Permanently destroy <code class="font-mono text-rose-200">{session.nodeId}</code> and
						wipe its volume?
					</p>
					<div class="flex flex-wrap gap-2">
						<button
							type="button"
							data-testid="confirm-destroy-button"
							disabled={destroying}
							onclick={handleConfirmDestroy}
							class="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-rose-400/70 bg-rose-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-60"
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
							class="rounded-md border border-zinc-600 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:border-zinc-400 hover:bg-zinc-800 disabled:opacity-50"
						>
							Cancel
						</button>
					</div>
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
					class="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-rose-500/50 bg-rose-950/60 px-4 py-2.5 text-sm font-semibold text-rose-200 transition hover:border-rose-400 hover:bg-rose-900/70 disabled:cursor-not-allowed disabled:opacity-50"
				>
					<Icon name="trash" class="h-4 w-4" />
					<span>Destroy Node</span>
				</button>
			{/if}
		</div>
	</section>
</div>
