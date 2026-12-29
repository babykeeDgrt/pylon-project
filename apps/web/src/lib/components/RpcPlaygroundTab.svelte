<script lang="ts">
	import {
		MAX_RPC_BATCH_SIZE,
		MAX_RPC_BODY_BYTES,
		type NodeStatusResponse
	} from '@noid-cloud/shared';
	import { ApiError, rotateNodeToken, sendNodeRpc, type SendNodeRpcResult } from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import {
		buildCurlFromPayload,
		extractDecodedRpcError,
		formatBytesCompact,
		inspectRpcPayload,
		type ConsoleView,
		type PlaygroundTarget
	} from '$lib/console-helpers';
	import {
		RPC_PLAYGROUND_PRESETS,
		formatJsonLossless,
		resolveAbsoluteRpcUrl,
		type ActiveNodeContext
	} from '$lib/format';
	import Icon from './Icon.svelte';

	const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';
	const DEFAULT_PRESET = RPC_PLAYGROUND_PRESETS[0]!;
	const MAX_HISTORY = 5;
	const AUTO_RAW_THRESHOLD_BYTES = 256 * 1024;

	type InputTabId = 'payload' | 'curl';

	interface HistoryEntry {
		id: number;
		target: PlaygroundTarget;
		body: string;
		label: string;
		status: number;
		durationMs: number;
	}

	let {
		initialTarget,
		accessToken,
		node,
		nodeStatus,
		nodeGone,
		storedSharedApiKey,
		targetKeyNotice = null,
		onSharedApiKeyChange,
		onTokenRotated,
		onNavigate,
		onUnauthorized,
		onAnnounce
	}: {
		initialTarget: PlaygroundTarget;
		accessToken: string;
		node: ActiveNodeContext | null;
		nodeStatus: NodeStatusResponse | null;
		nodeGone: boolean;
		storedSharedApiKey: string | null;
		targetKeyNotice?: string | null;
		onSharedApiKeyChange: (secret: string | null) => void;
		onTokenRotated: (newToken: string) => void;
		onNavigate: (view: ConsoleView) => void;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let target = $state<PlaygroundTarget>('rpc-api');
	let inputTab = $state<InputTabId>('payload');
	let selectedPresetId = $state<string>(DEFAULT_PRESET.id);
	let requestBody = $state<string>(DEFAULT_PRESET.payload);

	let sharedKeyInput = $state('');
	let sharedKeyRevealed = $state(false);
	let dedicatedTokenRevealed = $state(false);
	let lastEmittedSharedKey: string | null = null;

	let confirmingRotate = $state(false);
	let rotating = $state(false);
	let rotateError = $state<string | null>(null);

	let sending = $state(false);
	let sendError = $state<string | null>(null);
	let sendAbortController: AbortController | null = null;
	let result = $state<SendNodeRpcResult | null>(null);
	let resultTarget = $state<PlaygroundTarget>('rpc-api');
	let resultBytes = $state(0);
	let viewMode = $state<'pretty' | 'raw'>('pretty');

	let responseCopied = $state(false);
	let curlCopied = $state(false);
	let responseCopyTimer: ReturnType<typeof setTimeout> | undefined;
	let curlCopyTimer: ReturnType<typeof setTimeout> | undefined;

	let history = $state<HistoryEntry[]>([]);
	let nextHistoryId = 1;

	const utf8Encoder = new TextEncoder();

	// Sync target whenever caller changes initialTarget.
	$effect(() => {
		target = initialTarget;
	});

	// Sync shared API key input from parent without echoing back local edits.
	$effect(() => {
		const incoming = storedSharedApiKey;
		if (incoming !== lastEmittedSharedKey) {
			lastEmittedSharedKey = incoming;
			sharedKeyInput = incoming ?? '';
		}
	});

	$effect(() => {
		return () => {
			sendAbortController?.abort();
			if (responseCopyTimer) clearTimeout(responseCopyTimer);
			if (curlCopyTimer) clearTimeout(curlCopyTimer);
		};
	});

	let origin = $derived(typeof window !== 'undefined' ? window.location.origin : '');
	let sharedRpcUrl = $derived(resolveAbsoluteRpcUrl('/v1/rpc', origin, DEFAULT_API_BASE));
	let dedicatedRpcUrl = $derived(
		node ? resolveAbsoluteRpcUrl(node.rpcUrl, origin, DEFAULT_API_BASE) : ''
	);
	let activeRpcUrl = $derived(target === 'rpc-api' ? sharedRpcUrl : dedicatedRpcUrl);

	let trimmedSharedKey = $derived(sharedKeyInput.trim());
	let effectiveNodeStatus = $derived(nodeGone ? 'deleted' : (nodeStatus?.status ?? node?.status ?? null));
	let hasActiveDedicatedNode = $derived(node !== null && !nodeGone && effectiveNodeStatus !== 'deleted');
	let isDedicatedSuspended = $derived(
		hasActiveDedicatedNode && effectiveNodeStatus === 'suspended'
	);
	let hasDedicatedToken = $derived(
		hasActiveDedicatedNode && node !== null && node.rpcToken !== null && node.rpcToken.length > 0
	);

	let activeAuthToken = $derived(
		target === 'rpc-api'
			? trimmedSharedKey.length > 0
				? trimmedSharedKey
				: null
			: hasDedicatedToken && !isDedicatedSuspended && node?.rpcToken
				? node.rpcToken
				: null
	);

	let isActiveKeyRevealed = $derived(
		target === 'rpc-api' ? sharedKeyRevealed : dedicatedTokenRevealed
	);

	let activePreset = $derived(
		RPC_PLAYGROUND_PRESETS.find((preset) => preset.id === selectedPresetId) ?? null
	);

	let inspection = $derived(inspectRpcPayload(requestBody));

	let canSend = $derived(
		!sending &&
			activeAuthToken !== null &&
			activeRpcUrl.length > 0 &&
			requestBody.trim().length > 0 &&
			!inspection.overBytes
	);

	let curlPlaceholder = $derived(target === 'rpc-api' ? '<pyl_sk_api_key>' : '<your-rpc-api-key>');
	let previewCurl = $derived(
		buildCurlFromPayload(
			activeRpcUrl || '/rpc/<nodeId>',
			activeAuthToken && isActiveKeyRevealed ? activeAuthToken : curlPlaceholder,
			requestBody
		)
	);
	let copyCurl = $derived(
		buildCurlFromPayload(
			activeRpcUrl || '/rpc/<nodeId>',
			activeAuthToken ?? curlPlaceholder,
			requestBody
		)
	);

	let responseBytes = $derived(resultBytes);

	let displayedResponse = $derived(
		result === null
			? ''
			: viewMode === 'pretty'
				? formatJsonLossless(result.bodyText)
				: result.bodyText
	);

	let decodedError = $derived(
		result === null
			? null
			: extractDecodedRpcError(result.bodyText, result.status, { consoleOrigin: origin })
	);

	let statusTone = $derived(
		result === null
			? 'zinc'
			: result.status >= 200 && result.status < 300
				? decodedError
					? 'amber'
					: 'emerald'
				: result.status >= 400 && result.status < 500
					? 'amber'
					: 'rose'
	);

	let errorBannerClass = $derived(
		result !== null &&
			((result.status >= 200 && result.status < 300) ||
				(result.status >= 400 && result.status < 500))
			? 'banner banner-amber'
			: 'banner banner-rose'
	);

	function buildHistoryLabel(raw: string): string {
		const info = inspectRpcPayload(raw);
		if (!info.valid) return 'invalid JSON';
		if (info.isBatch) return `batch (${info.count})`;
		const firstMethod = info.methods[0];
		if (!firstMethod) return 'payload';
		return firstMethod.replace(/^paranoid_/, '');
	}

	function selectTarget(next: PlaygroundTarget) {
		target = next;
		sendError = null;
		rotateError = null;
		confirmingRotate = false;
	}

	function handleWindowKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && confirmingRotate && !rotating) {
			confirmingRotate = false;
			rotateError = null;
		}
	}

	function handleSharedKeyInput(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		sharedKeyInput = input.value;
		const normalized = input.value.trim() || null;
		lastEmittedSharedKey = normalized;
		onSharedApiKeyChange(normalized);
	}

	function clearSharedKey() {
		sharedKeyInput = '';
		sharedKeyRevealed = false;
		lastEmittedSharedKey = null;
		onSharedApiKeyChange(null);
	}

	function applyPreset(presetId: string) {
		const preset = RPC_PLAYGROUND_PRESETS.find((item) => item.id === presetId);
		if (!preset) return;
		selectedPresetId = preset.id;
		requestBody = preset.payload;
		sendError = null;
	}

	function handleFormatPayload() {
		if (!inspection.valid) return;
		requestBody = formatJsonLossless(requestBody);
	}

	function handlePayloadInput() {
		const matched = RPC_PLAYGROUND_PRESETS.find((preset) => preset.payload === requestBody);
		selectedPresetId = matched?.id ?? '';
	}

	function handleTextareaKeydown(event: KeyboardEvent) {
		if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
			event.preventDefault();
			void handleSend();
		}
	}

	function restoreHistory(entry: HistoryEntry) {
		target = entry.target;
		requestBody = entry.body;
		inputTab = 'payload';
		sendError = null;
		const matched = RPC_PLAYGROUND_PRESETS.find((preset) => preset.payload === entry.body);
		selectedPresetId = matched?.id ?? '';
	}

	async function handleRotateDedicatedToken() {
		if (!node || isDedicatedSuspended || nodeGone) return;
		rotating = true;
		rotateError = null;
		try {
			const res = await rotateNodeToken(node.nodeId, accessToken);
			onTokenRotated(res.token);
			confirmingRotate = false;
			dedicatedTokenRevealed = false;
			onAnnounce('Dedicated RPC API Key rotated.');
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(accessToken);
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to rotate RPC API Key. Try again.';
			rotateError = message;
			onAnnounce(message);
		} finally {
			rotating = false;
		}
	}

	async function handleSend() {
		if (!canSend || !activeAuthToken) return;
		sendAbortController?.abort();
		const controller = new AbortController();
		sendAbortController = controller;
		sending = true;
		sendError = null;
		const reqTarget = target;
		const reqBody = requestBody;
		const reqUrl = activeRpcUrl;
		try {
			const res = await sendNodeRpc(reqUrl, activeAuthToken, reqBody, {
				signal: controller.signal
			});
			if (controller.signal.aborted) return;
			const nextBytes = utf8Encoder.encode(res.bodyText).byteLength;
			result = res;
			resultBytes = nextBytes;
			resultTarget = reqTarget;
			if (nextBytes > AUTO_RAW_THRESHOLD_BYTES) {
				viewMode = 'raw';
			}
			const entry: HistoryEntry = {
				id: nextHistoryId++,
				target: reqTarget,
				body: reqBody,
				label: buildHistoryLabel(reqBody),
				status: res.status,
				durationMs: res.durationMs
			};
			history = [entry, ...history].slice(0, MAX_HISTORY);
			onAnnounce(`RPC response HTTP ${res.status} in ${res.durationMs} milliseconds.`);
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			const message = err instanceof ApiError ? err.message : 'Failed to send RPC request.';
			sendError = message;
			onAnnounce(message);
		} finally {
			if (sendAbortController === controller) {
				sendAbortController = null;
			}
			if (!controller.signal.aborted) {
				sending = false;
			}
		}
	}

	async function handleCopyCurl() {
		const ok = await copyToClipboard(copyCurl);
		if (curlCopyTimer) clearTimeout(curlCopyTimer);
		curlCopied = ok;
		onAnnounce(ok ? 'cURL command copied.' : 'Could not copy cURL command.');
		curlCopyTimer = setTimeout(() => {
			curlCopied = false;
		}, 2000);
	}

	async function handleCopyResponse() {
		if (!result) return;
		const ok = await copyToClipboard(result.bodyText);
		if (responseCopyTimer) clearTimeout(responseCopyTimer);
		responseCopied = ok;
		onAnnounce(ok ? 'Raw RPC response copied.' : 'Could not copy RPC response.');
		responseCopyTimer = setTimeout(() => {
			responseCopied = false;
		}, 2000);
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div data-testid="rpc-playground-view" class="space-y-4">
	<!-- Top Target & Auth Bar -->
	<section class="card space-y-3 p-4 sm:p-5" aria-labelledby="playground-heading">
		<div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
			<div>
				<h1
					id="playground-heading"
					tabindex="-1"
					class="text-base font-semibold tracking-tight text-[var(--text)] sm:text-lg"
				>
					RPC Playground
				</h1>
				<p class="mt-0.5 text-xs text-[var(--text-muted)]">
					Posts JSON verbatim and preserves lossless <code class="font-mono text-[var(--text)]">u64</code> responses.
				</p>
			</div>

			<div class="seg-nav self-start" role="group" aria-label="RPC target">
				<button
					type="button"
					data-testid="playground-target-rpc-api"
					aria-pressed={target === 'rpc-api'}
					data-active={target === 'rpc-api'}
					onclick={() => selectTarget('rpc-api')}
					class="seg-btn"
				>
					RPC API
				</button>
				<button
					type="button"
					data-testid="playground-target-dedicated"
					aria-pressed={target === 'dedicated'}
					data-active={target === 'dedicated'}
					onclick={() => selectTarget('dedicated')}
					class="seg-btn"
				>
					Dedicated Node
				</button>
			</div>
		</div>

		<!-- Target Endpoint + Strict API-Key Auth -->
		{#if target === 'rpc-api'}
			<div class="inset-box space-y-2.5 p-3.5">
				<div class="flex flex-wrap items-center justify-between gap-2 text-xs">
					<span class="text-[var(--text-subtle)]">Endpoint</span>
					<code class="min-w-0 break-all font-mono text-[var(--text)]">{sharedRpcUrl}</code>
				</div>

				<form
					onsubmit={(event) => event.preventDefault()}
					class="flex flex-col gap-2 sm:flex-row sm:items-center"
				>
					<label for="playground-shared-key" class="visually-hidden">RPC API Key</label>
					<input
						id="playground-shared-key"
						data-testid="playground-shared-key-input"
						type={sharedKeyRevealed ? 'text' : 'password'}
						value={sharedKeyInput}
						oninput={handleSharedKeyInput}
						placeholder="pyl_sk_..."
						autocomplete="off"
						spellcheck="false"
						class="input min-w-0 flex-1 font-mono text-xs"
					/>
					<div class="flex shrink-0 items-center gap-1.5">
						<button
							type="button"
							data-testid="playground-toggle-shared-key"
							aria-pressed={sharedKeyRevealed}
							aria-label={sharedKeyRevealed ? 'Hide API key' : 'Show API key'}
							onclick={() => (sharedKeyRevealed = !sharedKeyRevealed)}
							class="btn btn-sm"
						>
							<Icon name={sharedKeyRevealed ? 'eye-off' : 'eye'} class="h-3.5 w-3.5" />
							<span>{sharedKeyRevealed ? 'Hide' : 'Show'}</span>
						</button>
						<button
							type="button"
							data-testid="playground-clear-shared-key"
							disabled={sharedKeyInput.length === 0}
							onclick={clearSharedKey}
							class="btn btn-sm"
						>
							<Icon name="x" class="h-3.5 w-3.5" />
							<span>Clear</span>
						</button>
					</div>
				</form>

				{#if trimmedSharedKey.length === 0}
					{#if targetKeyNotice}
						<p
							data-testid="playground-target-key-notice"
							role="status"
							class="banner banner-amber justify-start text-xs [overflow-wrap:anywhere]"
						>
							<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
							<span class="min-w-0">{targetKeyNotice}</span>
						</p>
					{/if}
					<div
						data-testid="playground-shared-key-missing"
						class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--amber-text)]"
					>
						<span class="flex items-start gap-1.5">
							<Icon name="key" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
							<span>
								Existing keys are hashed server-side — paste a <code class="font-mono">pyl_sk_</code>
								secret or create one in RPC API.
							</span>
						</span>
						<button
							type="button"
							onclick={() => onNavigate('rpc-api')}
							class="btn btn-ghost btn-sm text-[var(--text)]"
						>
							<span>Open RPC API</span>
							<Icon name="arrow-right" class="h-3 w-3" />
						</button>
					</div>
				{/if}
			</div>
		{:else if !hasActiveDedicatedNode}
			<div
				data-testid="playground-no-node-note"
				class="inset-box flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:justify-between"
			>
				<div class="flex items-start gap-2 text-xs text-[var(--text-muted)]">
					<Icon name="server" class="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-subtle)]" />
					<span>
						{nodeGone
							? 'Your dedicated node has been deleted. Launch a new node to send requests.'
							: 'No dedicated node is deployed on this account yet.'}
					</span>
				</div>
				<button
					type="button"
					data-testid="playground-launch-node-button"
					onclick={() => onNavigate('dedicated')}
					class="btn btn-primary btn-sm shrink-0 self-start sm:self-center"
				>
					<span>Launch Node</span>
					<Icon name="arrow-right" class="h-3.5 w-3.5" />
				</button>
			</div>
		{:else if isDedicatedSuspended}
			<div
				data-testid="playground-suspended-note"
				role="note"
				class="banner banner-amber justify-start text-xs"
			>
				<Icon name="lock" class="mt-0.5 h-4 w-4 shrink-0" />
				<span>
					Dedicated node is suspended —
					<code class="font-mono break-all">{dedicatedRpcUrl}</code> returns HTTP 402 until
					reactivated.
				</span>
			</div>
		{:else if !hasDedicatedToken}
			<div class="space-y-2">
				<div
					data-testid="playground-missing-token-note"
					role="note"
					class="banner banner-amber flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
				>
					<div class="flex items-start gap-2 text-xs leading-relaxed">
						<Icon name="key" class="mt-0.5 h-4 w-4 shrink-0" />
						<span>
							No RPC API Key is cached in this browser tab. Rotate to issue a session key for
							<code class="font-mono break-all">{dedicatedRpcUrl}</code>.
						</span>
					</div>
					{#if !confirmingRotate}
						<button
							type="button"
							data-testid="playground-rotate-token-button"
							disabled={rotating}
							onclick={() => {
								confirmingRotate = true;
								rotateError = null;
							}}
							class="btn btn-primary btn-sm shrink-0 self-start sm:self-center"
						>
							<Icon name="refresh" class="h-3.5 w-3.5" />
							<span>Rotate API Key</span>
						</button>
					{/if}
				</div>
				{#if confirmingRotate}
					<div
						data-testid="playground-rotate-token-confirm-panel"
						role="alert"
						class="banner banner-amber flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
					>
						<p class="text-xs leading-relaxed">
							Rotating immediately invalidates the current RPC API Key for all clients.
						</p>
						<div class="flex shrink-0 items-center gap-2">
							<button
								type="button"
								data-testid="playground-confirm-rotate-token-button"
								disabled={rotating}
								onclick={handleRotateDedicatedToken}
								class="btn btn-danger-solid btn-sm"
							>
								{#if rotating}
									<Icon name="spinner" class="h-3.5 w-3.5" />
									<span>Rotating…</span>
								{:else}
									<span>Confirm Rotate</span>
								{/if}
							</button>
							<button
								type="button"
								data-testid="playground-cancel-rotate-token-button"
								disabled={rotating}
								onclick={() => {
									confirmingRotate = false;
									rotateError = null;
								}}
								class="btn btn-sm"
							>
								Cancel
							</button>
						</div>
					</div>
				{/if}
				{#if rotateError}
					<p role="alert" class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]">
						<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
						<span>{rotateError}</span>
					</p>
				{/if}
			</div>
		{:else}
			<div class="inset-box flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
				<div class="min-w-0 truncate">
					<span class="mr-2 text-[var(--text-subtle)]">Endpoint</span>
					<code class="font-mono text-[var(--text)]" title={dedicatedRpcUrl}>{dedicatedRpcUrl}</code>
				</div>
				<div class="flex items-center gap-2">
					<span class="status-pill tone-emerald">
						<span class="dot dot-emerald"></span>
						<span>Key ready</span>
					</span>
					<button
						type="button"
						aria-pressed={dedicatedTokenRevealed}
						aria-label={dedicatedTokenRevealed
							? 'Hide RPC API Key in cURL preview'
							: 'Show RPC API Key in cURL preview'}
						title="Controls key visibility in the cURL tab"
						onclick={() => (dedicatedTokenRevealed = !dedicatedTokenRevealed)}
						class="btn btn-sm h-6 px-2 text-[11px]"
					>
						<Icon name={dedicatedTokenRevealed ? 'eye-off' : 'eye'} class="h-3 w-3" />
						<span>{dedicatedTokenRevealed ? 'Hide' : 'Show'}</span>
					</button>
				</div>
			</div>
		{/if}
	</section>

	<!-- Split-Pane Request / Response Grid -->
	<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
		<!-- Left Pane: Request Composer -->
		<section class="card min-w-0 flex flex-col gap-3 p-4 sm:p-5" aria-label="Request composer">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="seg-nav" role="group" aria-label="Request view">
					<button
						type="button"
						data-testid="playground-input-tab-payload"
						aria-pressed={inputTab === 'payload'}
						data-active={inputTab === 'payload'}
						onclick={() => (inputTab = 'payload')}
						class="seg-btn"
					>
						Payload
					</button>
					<button
						type="button"
						data-testid="playground-input-tab-curl"
						aria-pressed={inputTab === 'curl'}
						data-active={inputTab === 'curl'}
						onclick={() => (inputTab = 'curl')}
						class="seg-btn"
					>
						cURL
					</button>
				</div>

				{#if inputTab === 'payload'}
					<button
						type="button"
						data-testid="rpc-format-button"
						disabled={!inspection.valid}
						onclick={handleFormatPayload}
						class="btn btn-sm"
					>
						Format
					</button>
				{:else}
					<button
						type="button"
						data-testid="playground-copy-curl-button"
						onclick={handleCopyCurl}
						class="btn btn-sm"
					>
						<Icon name={curlCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
						<span>{curlCopied ? 'Copied' : 'Copy'}</span>
					</button>
				{/if}
			</div>

			<!-- Preset Chips -->
			<div class="space-y-1.5">
				<div class="flex flex-wrap gap-1.5" role="group" aria-label="RPC request presets">
					{#each RPC_PLAYGROUND_PRESETS as preset (preset.id)}
						<button
							type="button"
							data-testid="rpc-preset-{preset.id}"
							aria-pressed={selectedPresetId === preset.id}
							onclick={() => applyPreset(preset.id)}
							class="method-chip cursor-pointer transition {selectedPresetId === preset.id
								? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
								: 'hover:border-[var(--border-strong)] hover:text-[var(--text)]'}"
						>
							{preset.label}
						</button>
					{/each}
				</div>
				{#if activePreset}
					<p class="text-[11px] text-[var(--text-subtle)]">{activePreset.description}</p>
				{/if}
			</div>

			{#if inputTab === 'payload'}
				<div class="space-y-2">
					<label for="rpc-payload-textarea" class="visually-hidden">
						JSON-RPC 2.0 request payload
					</label>
					<textarea
						id="rpc-payload-textarea"
						data-testid="rpc-playground-input"
						rows="12"
						spellcheck="false"
						bind:value={requestBody}
						oninput={handlePayloadInput}
						onkeydown={handleTextareaKeydown}
						class="textarea min-h-[16rem] w-full font-mono text-xs leading-relaxed"
					></textarea>

					<!-- Live Payload Telemetry -->
					<div class="flex flex-wrap items-center gap-2 font-mono text-[11px]">
						<span class={inspection.overBytes ? 'text-[var(--rose-text)]' : 'text-[var(--text-muted)]'}>
							{formatBytesCompact(inspection.bytes)} / {formatBytesCompact(MAX_RPC_BODY_BYTES)}
						</span>

						<span class="tag {inspection.valid ? 'tone-emerald' : 'tone-amber'}">
							{inspection.valid ? 'Valid JSON' : 'Invalid JSON'}
						</span>

						{#if inspection.isBatch}
							<span
								class="tag {inspection.overBatch || inspection.emptyBatch
									? 'tone-rose'
									: 'tone-zinc'}"
							>
								{#if inspection.emptyBatch}
									Empty batch (0 / {MAX_RPC_BATCH_SIZE})
								{:else if inspection.overBatch}
									Over batch ({inspection.count} / {MAX_RPC_BATCH_SIZE})
								{:else}
									Batch {inspection.count} / {MAX_RPC_BATCH_SIZE}
								{/if}
							</span>
						{/if}

						{#if target === 'rpc-api' && inspection.valid && !inspection.emptyBatch}
							<span class="tag {inspection.overBatch ? 'tone-rose' : 'tone-sky'}">
								Cost: {inspection.count} {inspection.count === 1 ? 'token' : 'tokens'}
							</span>
						{/if}
					</div>
				</div>
			{:else}
				<div class="space-y-2">
					<pre
						data-testid="playground-curl-preview"
						class="log-console min-h-[16rem] overflow-x-auto p-3.5 text-xs leading-relaxed text-[var(--text)]"><code>{previewCurl}</code></pre>
					{#if activeAuthToken && !isActiveKeyRevealed}
						<p class="text-[11px] text-[var(--text-subtle)]">
							API key masked in preview — Copy includes the full key.
						</p>
					{/if}
				</div>
			{/if}

			{#if sendError}
				<p
					data-testid="rpc-playground-error"
					role="alert"
					class="banner banner-rose justify-start text-xs"
				>
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{sendError}</span>
				</p>
			{/if}

			<div class="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">
				<span class="text-[11px] text-[var(--text-subtle)]">Ctrl/Cmd + Enter to send</span>
				<button
					type="button"
					data-testid="rpc-send-button"
					disabled={!canSend}
					onclick={handleSend}
					class="btn btn-primary"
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

		<!-- Right Pane: Response Inspector -->
		<section
			class="card min-w-0 flex flex-col gap-3 p-4 sm:p-5"
			aria-labelledby="playground-response-heading"
		>
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-center gap-2">
					<h2 id="playground-response-heading" class="text-sm font-semibold text-[var(--text)]">
						Response
					</h2>
					{#if result}
						<span data-testid="rpc-response-status" class="status-pill tone-{statusTone} font-mono">
							HTTP {result.status}
						</span>
						<span class="tag">{resultTarget === 'rpc-api' ? 'RPC API' : 'Dedicated'}</span>
						<span
							data-testid="rpc-response-latency"
							class="font-mono text-[11px] tabular-nums text-[var(--text-muted)]"
						>
							{result.durationMs} ms
						</span>
						<span
							data-testid="rpc-response-bytes"
							class="font-mono text-[11px] tabular-nums text-[var(--text-subtle)]"
						>
							{formatBytesCompact(responseBytes)}
						</span>
					{/if}
				</div>

				{#if result}
					<div class="flex items-center gap-2">
						<div class="seg-nav" role="group" aria-label="Response formatting">
							<button
								type="button"
								aria-pressed={viewMode === 'pretty'}
								data-active={viewMode === 'pretty'}
								onclick={() => (viewMode = 'pretty')}
								class="seg-btn"
							>
								Pretty
							</button>
							<button
								type="button"
								aria-pressed={viewMode === 'raw'}
								data-active={viewMode === 'raw'}
								onclick={() => (viewMode = 'raw')}
								class="seg-btn"
							>
								Raw
							</button>
						</div>

						<button
							type="button"
							data-testid="rpc-copy-response-button"
							aria-label="Copy raw RPC response"
							onclick={handleCopyResponse}
							class="btn btn-sm"
						>
							<Icon name={responseCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
							<span>{responseCopied ? 'Copied' : 'Copy Raw'}</span>
						</button>
					</div>
				{/if}
			</div>

			{#if decodedError}
				<div
					data-testid="rpc-decoded-error"
					role="alert"
					class="{errorBannerClass} justify-start text-xs"
				>
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<div class="min-w-0 space-y-1">
						<p class="font-medium [overflow-wrap:anywhere]">
							{decodedError.label}{#if decodedError.code !== null}
								<span class="font-mono opacity-80"> ({decodedError.code})</span>{/if}:
							{decodedError.message}
						</p>
						<p class="opacity-85 [overflow-wrap:anywhere]">{decodedError.hint}</p>
						{#if decodedError.reason === 'origin-denied'}
							<div class="pt-1">
								<button
									type="button"
									data-testid="rpc-origin-denied-action"
									onclick={() => onNavigate(resultTarget === 'rpc-api' ? 'rpc-api' : 'dedicated')}
									class="btn btn-sm"
								>
									<span>
										{resultTarget === 'rpc-api'
											? 'Manage Origins in RPC API'
											: 'Manage Origins in Dedicated Node'}
									</span>
									<Icon name="arrow-right" class="h-3 w-3" />
								</button>
							</div>
						{/if}
					</div>
				</div>
			{/if}

			{#if result}
				<pre
					data-testid="rpc-response-body"
					class="log-console max-h-[26rem] min-h-[16rem] flex-1 overflow-auto p-3.5 text-xs leading-relaxed text-[var(--text)]"><code>{displayedResponse}</code></pre>
			{:else}
				<div
					class="inset-box flex min-h-[16rem] flex-1 items-center justify-center px-4 py-10 text-center text-xs text-[var(--text-subtle)]"
				>
					Send a request to inspect the raw JSON-RPC response.
				</div>
			{/if}

			{#if history.length > 0}
				<div class="space-y-1.5 border-t border-[var(--border)] pt-3">
					<div class="flex items-center gap-1.5 text-[11px] text-[var(--text-subtle)]">
						<Icon name="clock" class="h-3 w-3" />
						<span>Recent requests (session)</span>
					</div>
					<div class="flex flex-wrap gap-1.5">
						{#each history as item (item.id)}
							<button
								type="button"
								data-testid="playground-history-item"
								onclick={() => restoreHistory(item)}
								class="method-chip inline-flex cursor-pointer items-center gap-1.5 transition hover:border-[var(--border-strong)] hover:text-[var(--text)]"
							>
								<span class="text-[10px] text-[var(--text-subtle)]">
									{item.target === 'rpc-api' ? 'Pro' : 'Ded'}
								</span>
								<span>{item.label}</span>
								<span
									class="font-mono text-[10px] {item.status >= 200 && item.status < 300
										? 'text-[var(--accent-text)]'
										: item.status >= 400 && item.status < 500
											? 'text-[var(--amber-text)]'
											: 'text-[var(--rose-text)]'}"
								>
									{item.status}
								</span>
							</button>
						{/each}
					</div>
				</div>
			{/if}
		</section>
	</div>
</div>
