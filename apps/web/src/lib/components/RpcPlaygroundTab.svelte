<script lang="ts">
	import { ApiError, sendNodeRpc, type SendNodeRpcResult } from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import {
		RPC_PLAYGROUND_PRESETS,
		formatJsonLossless,
		type ActiveNodeContext
	} from '$lib/format';
	import Icon from './Icon.svelte';

	let {
		node,
		absoluteRpcUrl,
		isSuspended,
		nodeGone,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		absoluteRpcUrl: string;
		isSuspended: boolean;
		nodeGone: boolean;
		onAnnounce: (message: string) => void;
	} = $props();

	const DEFAULT_PRESET = RPC_PLAYGROUND_PRESETS[0]!;

	let selectedPresetId = $state<string>(DEFAULT_PRESET.id);
	let requestBody = $state<string>(DEFAULT_PRESET.payload);
	let sending = $state(false);
	let sendError = $state<string | null>(null);
	let result = $state<SendNodeRpcResult | null>(null);
	let viewMode = $state<'pretty' | 'raw'>('pretty');
	let responseCopied = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	let hasRpcToken = $derived(node.rpcToken !== null && node.rpcToken.length > 0);
	let canSend = $derived(
		!sending && !nodeGone && !isSuspended && hasRpcToken && requestBody.trim().length > 0
	);

	let activePreset = $derived(
		RPC_PLAYGROUND_PRESETS.find((preset) => preset.id === selectedPresetId) ?? null
	);

	let jsonValid = $derived.by(() => {
		try {
			JSON.parse(requestBody);
			return true;
		} catch {
			return false;
		}
	});

	let byteLength = $derived(new TextEncoder().encode(requestBody).byteLength);

	let displayedResponse = $derived(
		result === null
			? ''
			: viewMode === 'pretty'
				? formatJsonLossless(result.bodyText)
				: result.bodyText
	);

	let statusBadgeClass = $derived(
		result === null
			? ''
			: result.status >= 200 && result.status < 300
				? 'border-emerald-500/40 bg-emerald-950/60 text-emerald-200'
				: result.status >= 400 && result.status < 500
					? 'border-amber-500/40 bg-amber-950/60 text-amber-200'
					: 'border-rose-500/40 bg-rose-950/60 text-rose-200'
	);

	$effect(() => {
		return () => {
			if (copyTimer) clearTimeout(copyTimer);
		};
	});

	function applyPreset(presetId: string) {
		const preset = RPC_PLAYGROUND_PRESETS.find((item) => item.id === presetId);
		if (!preset) return;
		selectedPresetId = preset.id;
		requestBody = preset.payload;
		sendError = null;
	}

	async function handleSend() {
		if (!canSend || !node.rpcToken) return;
		sending = true;
		sendError = null;
		try {
			const res = await sendNodeRpc(absoluteRpcUrl, node.rpcToken, requestBody);
			result = res;
			onAnnounce(`RPC response HTTP ${res.status} in ${res.durationMs} milliseconds.`);
		} catch (err) {
			const message = err instanceof ApiError ? err.message : 'Failed to send RPC request.';
			sendError = message;
			onAnnounce(message);
		} finally {
			sending = false;
		}
	}

	async function handleCopyResponse() {
		if (!result) return;
		const ok = await copyToClipboard(result.bodyText);
		if (copyTimer) clearTimeout(copyTimer);
		responseCopied = ok;
		onAnnounce(ok ? 'Raw RPC response copied.' : 'Could not copy RPC response.');
		copyTimer = setTimeout(() => {
			responseCopied = false;
		}, 2000);
	}
</script>

<div class="space-y-6">
	<section
		class="space-y-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="playground-heading"
	>
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div>
				<h2 id="playground-heading" class="text-base font-semibold text-zinc-100">
					RPC Playground
				</h2>
				<p class="mt-1 text-xs leading-relaxed text-zinc-400">
					Posts raw JSON verbatim to <code class="font-mono text-zinc-300">{absoluteRpcUrl}</code>
					and displays the raw response without re-parsing numbers, preserving full
					<code class="font-mono text-zinc-300">u64</code> precision.
				</p>
			</div>
		</div>

		{#if isSuspended}
			<div
				data-testid="playground-suspended-note"
				role="note"
				class="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-950/35 p-3.5 text-xs leading-relaxed text-amber-100"
			>
				<Icon name="lock" class="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
				<p>
					RPC gateway returns <code class="font-mono text-amber-200">402 Payment Required</code>
					while this node is suspended. Reactivate your node in Billing &amp; Settings to send RPC
					requests.
				</p>
			</div>
		{:else if !hasRpcToken}
			<div
				data-testid="playground-missing-token-note"
				role="note"
				class="flex items-start gap-2.5 rounded-lg border border-sky-500/35 bg-sky-950/30 p-3.5 text-xs leading-relaxed text-sky-100"
			>
				<Icon name="key" class="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
				<p>
					No plaintext RPC bearer token is stored in this browser tab. Open
					<strong class="font-semibold text-sky-200">Overview &amp; Connect</strong> and rotate
					your token to issue a session token for testing RPC requests here.
				</p>
			</div>
		{/if}

		<!-- Presets -->
		<div class="space-y-2">
			<span class="text-xs font-semibold uppercase tracking-wider text-zinc-400">Presets</span>
			<div class="flex flex-wrap gap-2" role="group" aria-label="RPC request presets">
				{#each RPC_PLAYGROUND_PRESETS as preset (preset.id)}
					<button
						type="button"
						data-testid="rpc-preset-{preset.id}"
						aria-pressed={selectedPresetId === preset.id}
						onclick={() => applyPreset(preset.id)}
						class="rounded-md border px-3 py-1.5 font-mono text-xs font-medium transition {selectedPresetId === preset.id
							? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
							: 'border-zinc-700 bg-zinc-800/80 text-zinc-300 hover:border-zinc-500 hover:bg-zinc-700'}"
					>
						{preset.label}
					</button>
				{/each}
			</div>
			{#if activePreset}
				<p class="text-xs text-zinc-400">{activePreset.description}</p>
			{/if}
		</div>

		<!-- Editable Request Body -->
		<div class="space-y-2">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<label
					for="rpc-payload-textarea"
					class="text-xs font-semibold uppercase tracking-wider text-zinc-300"
				>
					Request Payload (JSON-RPC 2.0)
				</label>
				<div class="flex items-center gap-3 font-mono text-[11px]">
					<span class="text-zinc-400">{byteLength.toLocaleString()} bytes</span>
					<span class={jsonValid ? 'text-emerald-300' : 'text-amber-300'}>
						{jsonValid ? 'Valid JSON' : 'Invalid JSON (sent verbatim)'}
					</span>
				</div>
			</div>
			<textarea
				id="rpc-payload-textarea"
				data-testid="rpc-playground-input"
				rows="9"
				spellcheck="false"
				bind:value={requestBody}
				class="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-3.5 font-mono text-xs leading-relaxed text-zinc-100 transition hover:border-zinc-500"
			></textarea>
		</div>

		{#if sendError}
			<p
				data-testid="rpc-playground-error"
				role="alert"
				class="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200"
			>
				<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
				<span>{sendError}</span>
			</p>
		{/if}

		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-xs text-zinc-400">
				Single object or batch array (up to 20 calls). Authenticated via your per-node RPC bearer
				token.
			</p>
			<button
				type="button"
				data-testid="rpc-send-button"
				disabled={!canSend}
				onclick={handleSend}
				class="inline-flex items-center justify-center gap-2 rounded-lg border border-emerald-400/50 bg-emerald-500 px-4 py-2 text-sm font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:border-zinc-700 disabled:bg-zinc-800 disabled:text-zinc-400"
			>
				{#if sending}
					<Icon name="spinner" class="h-4 w-4" />
					<span>Sending…</span>
				{:else}
					<Icon name="play" class="h-4 w-4" />
					<span>Send Request</span>
				{/if}
			</button>
		</div>
	</section>

	<!-- Response Viewer -->
	<section
		class="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="playground-response-heading"
	>
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="flex flex-wrap items-center gap-2.5">
				<h2 id="playground-response-heading" class="text-base font-semibold text-zinc-100">
					Response
				</h2>
				{#if result}
					<span
						data-testid="rpc-response-status"
						class="rounded-full border px-2.5 py-0.5 font-mono text-xs font-semibold {statusBadgeClass}"
					>
						HTTP {result.status}
					</span>
					<span
						data-testid="rpc-response-latency"
						class="rounded-full border border-zinc-700 bg-zinc-950 px-2.5 py-0.5 font-mono text-xs text-zinc-300 tabular-nums"
					>
						{result.durationMs} ms
					</span>
				{/if}
			</div>

			{#if result}
				<div class="flex items-center gap-2">
					<div
						role="group"
						aria-label="Response formatting"
						class="inline-flex overflow-hidden rounded-md border border-zinc-700 bg-zinc-950 text-xs"
					>
						<button
							type="button"
							aria-pressed={viewMode === 'pretty'}
							onclick={() => (viewMode = 'pretty')}
							class="px-2.5 py-1 font-medium transition {viewMode === 'pretty'
								? 'bg-zinc-800 text-zinc-100'
								: 'text-zinc-400 hover:text-zinc-200'}"
						>
							Lossless Pretty
						</button>
						<button
							type="button"
							aria-pressed={viewMode === 'raw'}
							onclick={() => (viewMode = 'raw')}
							class="border-l border-zinc-700 px-2.5 py-1 font-medium transition {viewMode === 'raw'
								? 'bg-zinc-800 text-zinc-100'
								: 'text-zinc-400 hover:text-zinc-200'}"
						>
							Raw
						</button>
					</div>

					<button
						type="button"
						data-testid="rpc-copy-response-button"
						aria-label="Copy raw RPC response"
						onclick={handleCopyResponse}
						class="inline-flex min-w-[5.5rem] items-center justify-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition {responseCopied
							? 'border-emerald-500/70 bg-emerald-950/70 text-emerald-200'
							: 'border-zinc-700 bg-zinc-800 text-zinc-100 hover:border-zinc-500 hover:bg-zinc-700'}"
					>
						<Icon name={responseCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
						<span>{responseCopied ? 'Copied' : 'Copy Raw'}</span>
					</button>
				</div>
			{/if}
		</div>

		{#if result}
			<pre
				data-testid="rpc-response-body"
				class="max-h-[28rem] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-200"><code>{displayedResponse}</code></pre>
		{:else}
			<div
				class="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/50 px-4 py-10 text-center text-xs text-zinc-400"
			>
				Select a preset or edit the JSON-RPC payload above, then click
				<strong class="font-medium text-zinc-200">Send Request</strong>.
			</div>
		{/if}
	</section>
</div>
