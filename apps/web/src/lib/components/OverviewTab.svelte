<script lang="ts">
	import {
		BLOCKED_RPC_METHODS_LIST,
		MAX_RPC_BATCH_SIZE,
		MAX_RPC_BODY_BYTES,
		RPC_RATE_LIMIT_PER_MIN,
		RPC_UPSTREAM_TIMEOUT_MS,
		type NodeStatusResponse
	} from '@noid-cloud/shared';
	import { ApiError, rotateNodeToken } from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import { formatBytesCompact } from '$lib/console-helpers';
	import {
		buildCurlSnippet,
		buildTypeScriptSnippet,
		getStatusDisplay,
		type ActiveNodeContext
	} from '$lib/format';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

	type SnippetTabId = 'curl' | 'ts' | 'clause';

	const SNIPPET_TABS: readonly { id: SnippetTabId; label: string }[] = [
		{ id: 'curl', label: 'curl' },
		{ id: 'ts', label: 'fetch (TS)' },
		{ id: 'clause', label: 'Clause IDE' }
	] as const;

	let {
		node,
		accessToken,
		nodeStatus,
		absoluteRpcUrl,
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
		isSuspended: boolean;
		nodeGone: boolean;
		tokenRevealed: boolean;
		onTokenRotated: (newToken: string) => void;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let confirmingRotate = $state(false);
	let rotating = $state(false);
	let rotateError = $state<string | null>(null);
	let rotateSuccess = $state<string | null>(null);

	let activeSnippetTab = $state<SnippetTabId>('curl');
	let snippetButtons = $state<Record<SnippetTabId, HTMLButtonElement | undefined>>({
		curl: undefined,
		ts: undefined,
		clause: undefined
	});
	let snippetCopied = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	let hasPlaintextToken = $derived(node.rpcToken !== null && node.rpcToken.length > 0);
	let rpcControlsEnabled = $derived(!isSuspended && !nodeGone && hasPlaintextToken);

	let statusNote = $derived(
		nodeStatus && !isSuspended && !nodeGone && nodeStatus.status === 'active' && !nodeStatus.synced
			? getStatusDisplay(
					nodeStatus.status,
					nodeStatus.synced,
					nodeStatus.blockHeight,
					nodeStatus.peers
				).description
			: null
	);

	let maskedPlaceholder = '<your-rpc-api-key>';
	let previewToken = $derived(
		!isSuspended && hasPlaintextToken && tokenRevealed && node.rpcToken
			? node.rpcToken
			: maskedPlaceholder
	);
	let copyToken = $derived(node.rpcToken ?? maskedPlaceholder);

	let displayedCurlSnippet = $derived(buildCurlSnippet(absoluteRpcUrl, previewToken));
	let fullCurlSnippet = $derived(buildCurlSnippet(absoluteRpcUrl, copyToken));
	let displayedTsSnippet = $derived(buildTypeScriptSnippet(absoluteRpcUrl, previewToken));
	let fullTsSnippet = $derived(buildTypeScriptSnippet(absoluteRpcUrl, copyToken));

	$effect(() => {
		return () => {
			if (copyTimer) clearTimeout(copyTimer);
		};
	});

	function handleWindowKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && confirmingRotate && !rotating) {
			confirmingRotate = false;
			rotateError = null;
		}
	}

	function handleSnippetKeydown(event: KeyboardEvent, currentIndex: number) {
		let nextIndex: number | null = null;
		switch (event.key) {
			case 'ArrowRight':
				nextIndex = (currentIndex + 1) % SNIPPET_TABS.length;
				break;
			case 'ArrowLeft':
				nextIndex = (currentIndex - 1 + SNIPPET_TABS.length) % SNIPPET_TABS.length;
				break;
			case 'Home':
				nextIndex = 0;
				break;
			case 'End':
				nextIndex = SNIPPET_TABS.length - 1;
				break;
			case 'Enter':
			case ' ': {
				event.preventDefault();
				const item = SNIPPET_TABS[currentIndex];
				if (item) {
					activeSnippetTab = item.id;
					snippetCopied = false;
				}
				return;
			}
		}
		if (nextIndex !== null) {
			event.preventDefault();
			const target = SNIPPET_TABS[nextIndex];
			if (target) snippetButtons[target.id]?.focus();
		}
	}

	async function handleCopySnippet() {
		if (!rpcControlsEnabled || activeSnippetTab === 'clause') return;
		const text = activeSnippetTab === 'curl' ? fullCurlSnippet : fullTsSnippet;
		const label = activeSnippetTab === 'curl' ? 'curl snippet' : 'TypeScript snippet';
		const ok = await copyToClipboard(text);
		if (copyTimer) clearTimeout(copyTimer);
		snippetCopied = ok;
		onAnnounce(ok ? `${label} copied to clipboard.` : `Could not copy ${label}.`);
		copyTimer = setTimeout(() => {
			snippetCopied = false;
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
			rotateSuccess = 'RPC API Key rotated. Previous key is now invalid.';
			onAnnounce('RPC API Key rotated. Copy your new key now.');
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
</script>

<svelte:window onkeydown={handleWindowKeydown} />

{#snippet rotateConfirmPanel()}
	<div
		data-testid="rotate-token-confirm-panel"
		role="alert"
		class="banner banner-amber flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
	>
		<p class="text-xs leading-relaxed">
			Rotating immediately invalidates the current RPC API Key for all clients.
		</p>
		<div class="flex shrink-0 items-center gap-2">
			<button
				type="button"
				data-testid="confirm-rotate-token-button"
				disabled={rotating}
				onclick={executeRotate}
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
				data-testid="cancel-rotate-token-button"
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
{/snippet}

<div class="space-y-4">
	<!-- Credentials Card -->
	<section class="card space-y-4 p-4 sm:p-5" aria-labelledby="credentials-heading">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 id="credentials-heading" class="text-sm font-semibold text-[var(--text)]">
				RPC Connection
			</h2>
			<span class="font-mono text-[11px] text-[var(--text-subtle)]">
				JSON-RPC 2.0 · Bearer auth
			</span>
		</div>

		{#if statusNote}
			<p class="text-xs text-[var(--sky-text)]">{statusNote}</p>
		{/if}

		<CopyField
			id="rpc-url-field"
			label="RPC Endpoint"
			value={absoluteRpcUrl}
			wrap={true}
			valueTestId="rpc-url"
			copyTestId="copy-rpc-url-button"
			copyAriaLabel="Copy RPC endpoint URL"
			{onAnnounce}
		/>

		{#if isSuspended}
			<div
				data-testid="rpc-suspended-note"
				class="inset-box flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs text-[var(--text-muted)]"
			>
				<div class="flex items-center gap-2">
					<Icon name="lock" class="h-3.5 w-3.5 shrink-0 text-[var(--amber-text)]" />
					<span>RPC API Key access paused while suspended (HTTP 402).</span>
				</div>
				<button
					type="button"
					data-testid="rotate-token-button"
					disabled
					class="btn btn-sm shrink-0"
				>
					<Icon name="refresh" class="h-3.5 w-3.5" />
					<span>Rotate API Key</span>
				</button>
			</div>
		{:else if !hasPlaintextToken}
			<div class="space-y-2.5">
				<div
					data-testid="rpc-token-missing-note"
					role="note"
					class="banner banner-amber flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
				>
					<div class="flex items-start gap-2 text-xs leading-relaxed">
						<Icon name="key" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>
							RPC API Key is stored hashed and cannot be viewed in a new tab. Rotate to issue a new
							key.
						</span>
					</div>
					{#if !confirmingRotate}
						<button
							type="button"
							data-testid="rotate-token-button"
							disabled={rotating || nodeGone}
							onclick={() => {
								confirmingRotate = true;
								rotateError = null;
								rotateSuccess = null;
							}}
							class="btn btn-primary btn-sm shrink-0 self-start sm:self-center"
						>
							<Icon name="refresh" class="h-3.5 w-3.5" />
							<span>Rotate API Key</span>
						</button>
					{/if}
				</div>

				{#if confirmingRotate}
					{@render rotateConfirmPanel()}
				{/if}

				{#if rotateError}
					<p
						data-testid="rotate-token-error"
						role="alert"
						class="flex items-start gap-2 text-xs text-[var(--rose-text)]"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{rotateError}</span>
					</p>
				{/if}
			</div>
		{:else if node.rpcToken}
			<div class="space-y-2.5">
				<CopyField
					id="rpc-api-key-field"
					label="RPC API Key"
					value={node.rpcToken}
					description="Authorization: Bearer <key>"
					secret={true}
					bind:revealed={tokenRevealed}
					valueTestId="bearer-token"
					copyTestId="copy-token-button"
					toggleTestId="toggle-token-visibility-button"
					copyAriaLabel="Copy RPC API Key"
					{onAnnounce}
				/>

				{#if confirmingRotate}
					{@render rotateConfirmPanel()}
				{:else}
					<div class="flex flex-wrap items-center justify-between gap-2">
						<p class="text-xs text-[var(--text-subtle)]">
							Cached only in this tab's <code class="font-mono text-[var(--text-muted)]">sessionStorage</code> — copy now or rotate later.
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
							class="btn btn-sm shrink-0"
						>
							<Icon name="refresh" class="h-3.5 w-3.5" />
							<span>Rotate API Key</span>
						</button>
					</div>
				{/if}

				{#if rotateSuccess}
					<p
						data-testid="rotate-token-success"
						role="status"
						class="flex items-center gap-2 text-xs text-[var(--accent-text)]"
					>
						<Icon name="check" class="h-3.5 w-3.5 shrink-0" />
						<span>{rotateSuccess}</span>
					</p>
				{/if}

				{#if rotateError}
					<p
						data-testid="rotate-token-error"
						role="alert"
						class="flex items-start gap-2 text-xs text-[var(--rose-text)]"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{rotateError}</span>
					</p>
				{/if}
			</div>
		{/if}
	</section>

	<!-- Quick Connect Switcher -->
	<section class="card space-y-3 p-4 sm:p-5" aria-labelledby="connect-heading">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 id="connect-heading" class="order-1 text-sm font-semibold text-[var(--text)]">
				Quick Connect
			</h2>

			<div
				class="seg-nav order-3 w-full overflow-x-auto sm:order-2 sm:w-auto"
				role="tablist"
				aria-label="Quick connect client snippets"
			>
				{#each SNIPPET_TABS as tab, index (tab.id)}
					<button
						type="button"
						role="tab"
						id="snippet-tab-{tab.id}"
						data-testid="snippet-tab-{tab.id}"
						aria-selected={activeSnippetTab === tab.id}
						aria-controls="snippet-panel-{tab.id}"
						tabindex={activeSnippetTab === tab.id ? 0 : -1}
						bind:this={snippetButtons[tab.id]}
						onclick={() => {
							activeSnippetTab = tab.id;
							snippetCopied = false;
						}}
						onkeydown={(event) => handleSnippetKeydown(event, index)}
						class="seg-btn"
						data-active={activeSnippetTab === tab.id}
					>
						{tab.label}
					</button>
				{/each}
			</div>

			{#if activeSnippetTab !== 'clause'}
				<button
					type="button"
					data-testid={activeSnippetTab === 'curl' ? 'copy-curl-button' : 'copy-ts-button'}
					aria-label={activeSnippetTab === 'curl'
						? 'Copy curl command'
						: 'Copy TypeScript fetch snippet'}
					disabled={!rpcControlsEnabled}
					onclick={handleCopySnippet}
					class="btn btn-sm order-2 shrink-0 sm:order-3"
				>
					<Icon name={snippetCopied ? 'check' : 'copy'} class="h-3.5 w-3.5" />
					<span>{snippetCopied ? 'Copied' : 'Copy'}</span>
				</button>
			{/if}
		</div>

		<div
			role="tabpanel"
			id="snippet-panel-{activeSnippetTab}"
			aria-labelledby="snippet-tab-{activeSnippetTab}"
		>
			{#if activeSnippetTab === 'curl'}
				<pre
					data-testid="curl-snippet"
					data-revealed={String(rpcControlsEnabled && tokenRevealed)}
					class="log-console overflow-x-auto p-3.5 text-xs leading-relaxed {rpcControlsEnabled
						? 'text-[var(--text)]'
						: 'text-[var(--text-subtle)]'}"><code>{displayedCurlSnippet}</code></pre>
			{:else if activeSnippetTab === 'ts'}
				<pre
					data-testid="ts-snippet"
					data-revealed={String(rpcControlsEnabled && tokenRevealed)}
					class="log-console overflow-x-auto p-3.5 text-xs leading-relaxed {rpcControlsEnabled
						? 'text-[var(--text)]'
						: 'text-[var(--text-subtle)]'}"><code>{displayedTsSnippet}</code></pre>
			{:else}
				<div data-testid="clause-instructions" class="inset-box p-4">
					<ol class="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed text-[var(--text-muted)]">
						<li>
							Open <strong class="font-medium text-[var(--text)]">Clause IDE</strong> and open the RPC
							/ Export connection settings.
						</li>
						<li>
							Paste the <strong class="font-medium text-[var(--text)]">RPC Endpoint</strong> above as
							your remote Parano1d target.
						</li>
						<li>
							Set the <code class="font-mono text-[var(--text)]">Authorization</code> header to
							<code class="font-mono text-[var(--text)]">Bearer &lt;RPC API Key&gt;</code>.
						</li>
						<li>
							Click <strong class="font-medium text-[var(--text)]">Test Connection</strong> (calls
							<code class="font-mono text-[var(--text)]">paranoid_getContractProtocol</code>).
						</li>
					</ol>
				</div>
			{/if}
		</div>

		{#if activeSnippetTab !== 'clause'}
			<p class="text-[11px] text-[var(--text-subtle)]">
				{#if isSuspended}
					Disabled while node is suspended.
				{:else if !hasPlaintextToken}
					Rotate API Key above to enable live snippets.
				{:else if !tokenRevealed}
					Key masked in preview — Copy includes the full key.{#if activeSnippetTab === 'ts'}
						{' '}Reads raw response text to preserve exact <code class="font-mono">u64</code> integers.
					{/if}
				{:else if activeSnippetTab === 'ts'}
					Key visible in preview. Reads raw response text to preserve exact <code class="font-mono">u64</code> integers.
				{:else}
					Key visible in preview — treat this command as a secret.
				{/if}
			</p>
		{/if}
	</section>

	<!-- Gateway Limits & Collapsible Denylist -->
	<section class="card space-y-3 p-4 sm:p-5" aria-label="Gateway limits">
		<div class="grid grid-cols-2 gap-2 sm:grid-cols-4">
			<div class="inset-box px-3 py-2">
				<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Rate Limit
				</p>
				<p class="mt-0.5 font-mono text-xs font-semibold text-[var(--text)]">
					{RPC_RATE_LIMIT_PER_MIN} rpm
				</p>
			</div>
			<div class="inset-box px-3 py-2">
				<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Max Body
				</p>
				<p class="mt-0.5 font-mono text-xs font-semibold text-[var(--text)]">
					{formatBytesCompact(MAX_RPC_BODY_BYTES)}
				</p>
			</div>
			<div class="inset-box px-3 py-2">
				<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Batch Limit
				</p>
				<p class="mt-0.5 font-mono text-xs font-semibold text-[var(--text)]">
					{MAX_RPC_BATCH_SIZE} calls
				</p>
			</div>
			<div class="inset-box px-3 py-2">
				<p class="text-[10px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Timeout
				</p>
				<p class="mt-0.5 font-mono text-xs font-semibold text-[var(--text)]">
					{RPC_UPSTREAM_TIMEOUT_MS / 1000}s
				</p>
			</div>
		</div>

		<details data-testid="gateway-policy-note" class="inset-box px-3.5 py-2.5">
			<summary
				class="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-[var(--text-muted)]"
			>
				<span>Blocked RPC methods ({BLOCKED_RPC_METHODS_LIST.length})</span>
				<Icon
					name="chevron"
					class="details-chevron h-3.5 w-3.5 text-[var(--text-subtle)] transition-transform"
				/>
			</summary>
			<div class="mt-3 space-y-2 border-t border-[var(--border)] pt-2.5">
				<p class="text-xs text-[var(--text-subtle)]">
					All other <code class="font-mono text-[var(--text-muted)]">paranoid_*</code> methods are
					permitted on your dedicated node.
				</p>
				<div class="flex flex-wrap gap-1.5">
					{#each BLOCKED_RPC_METHODS_LIST as method (method)}
						<code class="method-chip text-[11px] text-[var(--rose-text)]">{method}</code>
					{/each}
				</div>
			</div>
		</details>
	</section>
</div>
