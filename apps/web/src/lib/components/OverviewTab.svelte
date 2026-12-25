<script lang="ts">
	import type { NodeStatusResponse } from '@noid-cloud/shared';
	import { ApiError, rotateNodeToken } from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import {
		buildCurlSnippet,
		buildTypeScriptSnippet,
		formatDate,
		formatMetric,
		getSyncStateLabel,
		type ActiveNodeContext
	} from '$lib/format';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

	let {
		node,
		accessToken,
		nodeStatus,
		absoluteRpcUrl,
		effectivePaidUntil,
		isSuspended,
		nodeGone,
		tokenRevealed = $bindable(false),
		onTokenRotated,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		nodeStatus: NodeStatusResponse | null;
		absoluteRpcUrl: string;
		effectivePaidUntil: string;
		isSuspended: boolean;
		nodeGone: boolean;
		tokenRevealed: boolean;
		onTokenRotated: (newToken: string) => void;
		onUnauthorized: () => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let confirmingRotate = $state(false);
	let rotating = $state(false);
	let rotateError = $state<string | null>(null);
	let rotateSuccess = $state<string | null>(null);

	let curlCopied = $state(false);
	let tsCopied = $state(false);
	let curlResetTimer: ReturnType<typeof setTimeout> | undefined;
	let tsResetTimer: ReturnType<typeof setTimeout> | undefined;

	let hasPlaintextToken = $derived(node.rpcToken !== null && node.rpcToken.length > 0);
	let rpcControlsEnabled = $derived(!isSuspended && !nodeGone && hasPlaintextToken);
	let syncLabel = $derived(getSyncStateLabel(nodeStatus, nodeGone));

	let syncToneClass = $derived(
		syncLabel === 'Synced'
			? 'text-emerald-300'
			: syncLabel === 'Suspended'
				? 'text-amber-300'
				: syncLabel === 'Provisioning'
					? 'text-amber-300'
					: syncLabel === 'Deleted'
						? 'text-zinc-400'
						: 'text-sky-300'
	);

	let snippetTokenForCopy = $derived(node.rpcToken ?? '<your-rpc-bearer-token>');
	let displayedCurlSnippet = $derived(
		buildCurlSnippet(
			absoluteRpcUrl,
			!isSuspended && hasPlaintextToken && tokenRevealed && node.rpcToken
				? node.rpcToken
				: '<your-rpc-bearer-token>'
		)
	);
	let curlSnippet = $derived(buildCurlSnippet(absoluteRpcUrl, snippetTokenForCopy));

	let displayedTsSnippet = $derived(
		buildTypeScriptSnippet(
			absoluteRpcUrl,
			!isSuspended && hasPlaintextToken && tokenRevealed && node.rpcToken
				? node.rpcToken
				: '<your-rpc-bearer-token>'
		)
	);
	let tsSnippet = $derived(buildTypeScriptSnippet(absoluteRpcUrl, snippetTokenForCopy));

	$effect(() => {
		return () => {
			if (curlResetTimer) clearTimeout(curlResetTimer);
			if (tsResetTimer) clearTimeout(tsResetTimer);
		};
	});

	async function handleCopyCurl() {
		if (!rpcControlsEnabled) return;
		const ok = await copyToClipboard(curlSnippet);
		if (curlResetTimer) clearTimeout(curlResetTimer);
		curlCopied = ok;
		onAnnounce(ok ? 'curl snippet copied to clipboard.' : 'Could not copy curl snippet.');
		curlResetTimer = setTimeout(() => {
			curlCopied = false;
		}, 2000);
	}

	async function handleCopyTs() {
		if (!rpcControlsEnabled) return;
		const ok = await copyToClipboard(tsSnippet);
		if (tsResetTimer) clearTimeout(tsResetTimer);
		tsCopied = ok;
		onAnnounce(
			ok ? 'TypeScript snippet copied to clipboard.' : 'Could not copy TypeScript snippet.'
		);
		tsResetTimer = setTimeout(() => {
			tsCopied = false;
		}, 2000);
	}

	async function executeRotate() {
		if (isSuspended || nodeGone) return;
		rotating = true;
		rotateError = null;
		rotateSuccess = null;
		try {
			const res = await rotateNodeToken(node.nodeId, accessToken);
			onTokenRotated(res.token);
			confirmingRotate = false;
			tokenRevealed = false;
			rotateSuccess =
				'RPC bearer token rotated. The previous token is now invalid — copy your new token above.';
			onAnnounce('RPC bearer token rotated. Copy the new token now.');
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized();
				return;
			}
			const message =
				err instanceof ApiError
					? err.message
					: 'Failed to rotate RPC bearer token. Try again.';
			rotateError = message;
			onAnnounce(message);
		} finally {
			rotating = false;
		}
	}
</script>

<div class="space-y-6">
	<!-- Metric Strip -->
	<section aria-label="Node telemetry" class="grid grid-cols-2 gap-3 sm:grid-cols-4">
		<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
			<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Block Height</p>
			<p
				data-testid="block-height"
				class="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-zinc-100"
			>
				{formatMetric(nodeStatus?.blockHeight)}
			</p>
		</div>

		<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
			<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Peers</p>
			<p
				data-testid="peer-count"
				class="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-zinc-100"
			>
				{formatMetric(nodeStatus?.peers)}
			</p>
		</div>

		<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
			<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Sync State</p>
			<p data-testid="sync-state" class="mt-1.5 font-mono text-lg font-semibold {syncToneClass}">
				{syncLabel}
			</p>
		</div>

		<div class="rounded-lg border border-zinc-800 bg-zinc-900/70 p-4">
			<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Paid Until</p>
			<p data-testid="paid-until" class="mt-1.5 text-sm font-medium leading-snug text-zinc-200">
				{formatDate(effectivePaidUntil)}
			</p>
		</div>
	</section>

	<!-- Credentials & Token Rotation -->
	<section
		class="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="credentials-heading"
	>
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 id="credentials-heading" class="text-base font-semibold text-zinc-100">
				RPC Connection Credentials
			</h2>
			<span class="font-mono text-[11px] text-zinc-400">JSON-RPC 2.0 · CORS enabled</span>
		</div>

		<CopyField
			id="rpc-url-field"
			label="RPC Endpoint URL"
			value={absoluteRpcUrl}
			description="Authenticated gateway endpoint"
			valueTestId="rpc-url"
			copyTestId="copy-rpc-url-button"
			copyAriaLabel="Copy RPC endpoint URL"
			{onAnnounce}
		/>

		{#if isSuspended}
			<div
				data-testid="rpc-suspended-note"
				role="note"
				class="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-950/35 p-3.5 text-xs leading-relaxed text-amber-100"
			>
				<Icon name="lock" class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
				<div>
					<p class="font-semibold text-amber-200">RPC access paused while suspended</p>
					<p class="mt-0.5 text-amber-100/90">
						Requests to <code class="font-mono text-amber-200">/rpc/{node.nodeId}</code> return
						<code class="font-mono text-amber-200">402 Payment Required</code>. Token rotation and
						copy controls are disabled until your node is reactivated in Billing &amp; Settings.
					</p>
				</div>
			</div>

			<div class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
				<span class="font-mono text-xs text-zinc-500">Bearer Token: ••••••••••••••••••••••••</span>
				<button
					type="button"
					data-testid="rotate-token-button"
					disabled
					class="inline-flex shrink-0 cursor-not-allowed items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-500"
				>
					<Icon name="refresh" class="h-3.5 w-3.5" />
					<span>Rotate Token</span>
				</button>
			</div>
		{:else if !hasPlaintextToken}
			<div
				data-testid="rpc-token-missing-note"
				role="note"
				class="space-y-3 rounded-lg border border-sky-500/35 bg-sky-950/30 p-4 text-xs leading-relaxed text-sky-100"
			>
				<div class="flex items-start gap-2.5">
					<Icon name="key" class="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
					<div>
						<p class="font-semibold text-sky-200">RPC bearer token is stored hash-only</p>
						<p class="mt-1 text-sky-100/90">
							For security, the server cannot display an existing RPC token in a fresh browser tab
							or session. Issue a new token below to copy credentials and use the RPC Playground.
						</p>
					</div>
				</div>

				<div class="flex flex-wrap items-center justify-between gap-2 pt-1">
					<span class="font-mono text-zinc-400">Token masked until rotated</span>
					<button
						type="button"
						data-testid="rotate-token-button"
						disabled={rotating || nodeGone}
						onclick={executeRotate}
						class="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-emerald-400/50 bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
					>
						{#if rotating}
							<Icon name="spinner" class="h-3.5 w-3.5" />
							<span>Rotating…</span>
						{:else}
							<Icon name="refresh" class="h-3.5 w-3.5" />
							<span>Rotate Token</span>
						{/if}
					</button>
				</div>

				{#if rotateError}
					<p data-testid="rotate-token-error" role="alert" class="flex items-start gap-2 text-rose-300">
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{rotateError}</span>
					</p>
				{/if}
			</div>
		{:else if node.rpcToken}
			<div class="space-y-3">
				<div
					data-testid="copy-now-warning"
					role="note"
					class="flex items-start gap-2.5 rounded-lg border border-amber-500/35 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-100"
				>
					<Icon name="key" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
					<p>
						<strong class="font-semibold text-amber-200">Copy your RPC bearer token now.</strong>
						It is kept only in this tab's <code class="font-mono text-amber-200">sessionStorage</code>
						and cannot be retrieved after closing the tab unless you rotate it.
					</p>
				</div>

				<CopyField
					id="bearer-token-field"
					label="RPC Bearer Token"
					value={node.rpcToken}
					description="Send as Authorization: Bearer <token> to /rpc"
					secret={true}
					bind:revealed={tokenRevealed}
					valueTestId="bearer-token"
					copyTestId="copy-token-button"
					toggleTestId="toggle-token-visibility-button"
					copyAriaLabel="Copy RPC bearer token"
					{onAnnounce}
				/>

				<!-- Token Rotation Control (two-step when active token is present) -->
				<div class="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
					{#if confirmingRotate}
						<div
							data-testid="rotate-token-confirm-panel"
							role="alert"
							class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
						>
							<p class="text-xs leading-relaxed text-amber-100">
								Rotating immediately invalidates the current RPC bearer token for all clients and IDEs.
							</p>
							<div class="flex shrink-0 items-center gap-2">
								<button
									type="button"
									data-testid="confirm-rotate-token-button"
									disabled={rotating}
									onclick={executeRotate}
									class="inline-flex items-center gap-1.5 rounded-md border border-amber-400/60 bg-amber-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
								>
									{#if rotating}
										<Icon name="spinner" class="h-3.5 w-3.5" />
										<span>Rotating…</span>
									{:else}
										<Icon name="key" class="h-3.5 w-3.5" />
										<span>Confirm Rotate</span>
									{/if}
								</button>
								<button
									type="button"
									data-testid="cancel-rotate-token-button"
									disabled={rotating}
									onclick={() => {
										confirmingRotate = false;
										rotateError = null;
									}}
									class="rounded-md border border-zinc-600 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:border-zinc-400 hover:bg-zinc-800 disabled:opacity-50"
								>
									Cancel
								</button>
							</div>
						</div>
					{:else}
						<div class="flex flex-wrap items-center justify-between gap-2">
							<p class="text-xs text-zinc-400">
								Compromised or leaked RPC token? Issue a new token and revoke the old one.
							</p>
							<button
								type="button"
								data-testid="rotate-token-button"
								disabled={nodeGone}
								onclick={() => {
									confirmingRotate = true;
									rotateError = null;
									rotateSuccess = null;
								}}
								class="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 transition hover:border-amber-500/60 hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50"
							>
								<Icon name="refresh" class="h-3.5 w-3.5" />
								<span>Rotate Token</span>
							</button>
						</div>
					{/if}

					{#if rotateSuccess}
						<p
							data-testid="rotate-token-success"
							role="status"
							class="mt-2.5 flex items-start gap-2 rounded-md border border-emerald-500/40 bg-emerald-950/40 p-2 text-xs text-emerald-100"
						>
							<Icon name="check" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
							<span>{rotateSuccess}</span>
						</p>
					{/if}

					{#if rotateError}
						<p
							data-testid="rotate-token-error"
							role="alert"
							class="mt-2.5 flex items-start gap-2 text-xs text-rose-300"
						>
							<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
							<span>{rotateError}</span>
						</p>
					{/if}
				</div>
			</div>
		{/if}

		{#if rotateSuccess && !hasPlaintextToken}
			<p data-testid="rotate-token-success" role="status" class="text-xs text-emerald-300">
				{rotateSuccess}
			</p>
		{/if}
	</section>

	<!-- Quick Connect -->
	<section
		class="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="connect-heading"
	>
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 id="connect-heading" class="text-base font-semibold text-zinc-100">Quick Connect</h2>
			{#if isSuspended}
				<span class="text-xs text-amber-300">Disabled while node is suspended</span>
			{:else if !hasPlaintextToken}
				<span class="text-xs text-zinc-400">Rotate token above to enable live snippets</span>
			{/if}
		</div>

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
					<code class="font-mono text-zinc-200">Bearer &lt;token&gt;</code> using your copied RPC
					Bearer Token.
				</li>
				<li>
					Click <strong class="font-medium text-zinc-200">Test Connection</strong> (calls
					<code class="font-mono text-zinc-200">paranoid_getContractProtocol</code>).
				</li>
			</ol>
		</div>

		<!-- curl snippet -->
		<div class="space-y-2">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-baseline gap-2">
					<h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
						Verify with <code class="font-mono">curl</code>
					</h3>
					{#if rpcControlsEnabled && !tokenRevealed}
						<span class="text-xs text-zinc-400">Token masked — Copy includes full token</span>
					{/if}
				</div>
				<button
					type="button"
					data-testid="copy-curl-button"
					aria-label="Copy curl command"
					disabled={!rpcControlsEnabled}
					onclick={handleCopyCurl}
					class="inline-flex min-w-[5.25rem] items-center justify-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-500 {curlCopied
						? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
						: 'border-zinc-700 bg-zinc-800 text-zinc-100 hover:border-zinc-500 hover:bg-zinc-700'}"
				>
					<Icon name={curlCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
					<span>{curlCopied ? 'Copied' : 'Copy'}</span>
				</button>
			</div>
			<pre
				data-testid="curl-snippet"
				data-revealed={String(rpcControlsEnabled && tokenRevealed)}
				class="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed {rpcControlsEnabled ? 'text-zinc-200' : 'text-zinc-500'}"><code>{displayedCurlSnippet}</code></pre>
		</div>

		<!-- TypeScript fetch snippet -->
		<div class="space-y-2">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-baseline gap-2">
					<h3 class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
						TypeScript <code class="font-mono">fetch</code>
					</h3>
					<span class="text-xs text-zinc-400">Reads raw text for lossless u64 precision</span>
				</div>
				<button
					type="button"
					data-testid="copy-ts-button"
					aria-label="Copy TypeScript fetch snippet"
					disabled={!rpcControlsEnabled}
					onclick={handleCopyTs}
					class="inline-flex min-w-[5.25rem] items-center justify-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:border-zinc-800 disabled:bg-zinc-900 disabled:text-zinc-500 {tsCopied
						? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
						: 'border-zinc-700 bg-zinc-800 text-zinc-100 hover:border-zinc-500 hover:bg-zinc-700'}"
				>
					<Icon name={tsCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
					<span>{tsCopied ? 'Copied' : 'Copy'}</span>
				</button>
			</div>
			<pre
				data-testid="ts-snippet"
				data-revealed={String(rpcControlsEnabled && tokenRevealed)}
				class="overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed {rpcControlsEnabled ? 'text-zinc-200' : 'text-zinc-500'}"><code>{displayedTsSnippet}</code></pre>
		</div>

		<!-- Gateway policy note -->
		<div
			data-testid="gateway-policy-note"
			class="flex items-start gap-2.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3.5 text-xs leading-relaxed text-zinc-400"
		>
			<Icon name="shield" class="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
			<p>
				The 01 gateway allows all <code class="font-mono text-zinc-200">parano1d v2.1.0</code>
				<code class="font-mono text-zinc-200">paranoid_*</code> RPC methods (including batch arrays
				up to 20 calls) except process control
				(<code class="font-mono text-zinc-200">stop</code>,
				<code class="font-mono text-zinc-200">paranoid_stop</code>) and mining
				(<code class="font-mono text-zinc-200">getBlockTemplate</code>,
				<code class="font-mono text-zinc-200">submitBlock</code>,
				<code class="font-mono text-zinc-200">paranoid_getBlockTemplate</code>,
				<code class="font-mono text-zinc-200">paranoid_submitBlock</code>).
			</p>
		</div>
	</section>
</div>
