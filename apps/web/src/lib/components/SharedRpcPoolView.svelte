<script lang="ts">
	import {
		BLOCKED_RPC_METHODS_LIST,
		DEFAULT_SHARED_KEY_RATE_LIMIT_RPM,
		MAX_RPC_ALLOWED_ORIGINS,
		PYLON_RPC_ERROR_CODES,
		SHARED_API_KEY_PREFIX,
		SHARED_RPC_ALLOWLIST_LIST,
		type SharedApiKeySummary,
		type SharedPoolStatusResponse
	} from '@noid-cloud/shared';
	import { tick } from 'svelte';
	import {
		ApiError,
		createSharedApiKey,
		revokeSharedApiKey,
		updateSharedApiKeyOrigins
	} from '$lib/api';
	import { copyToClipboard } from '$lib/clipboard';
	import {
		SHARED_RPC_ALLOWLIST_CATEGORIES,
		formatRpcAllowedOriginsInput,
		parseRpcAllowedOriginsInput,
		type AllowlistCategory
	} from '$lib/console-helpers';
	import {
		buildSharedRpcCurlSnippet,
		buildTypeScriptSnippet,
		formatMetric,
		formatTimestamp,
		getSharedPoolStatusDisplay,
		resolveAbsoluteRpcUrl,
		type StatusTone
	} from '$lib/format';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

	const DEFAULT_API_BASE = import.meta.env?.VITE_API_BASE_URL ?? '';
	const MIN_LABEL_LENGTH = 1;
	const MAX_LABEL_LENGTH = 80;

	type QuickConnectLang = 'curl' | 'ts';
	type AllowlistFilter = 'all' | AllowlistCategory['id'];

	let {
		accessToken,
		poolStatus,
		poolError,
		poolRefreshing,
		onRefreshPool,
		keys,
		keysLoading,
		keysError,
		onReloadKeys,
		onKeysChange,
		storedSharedApiKey,
		storedSharedKeyId,
		onSharedKeyCreated,
		onSharedKeyRevoked,
		onTestInPlayground,
		onUnauthorized,
		onAnnounce
	}: {
		accessToken: string;
		poolStatus: SharedPoolStatusResponse | null;
		poolError: string | null;
		poolRefreshing: boolean;
		onRefreshPool: () => Promise<void>;
		keys: SharedApiKeySummary[];
		keysLoading: boolean;
		keysError: string | null;
		onReloadKeys: () => Promise<void>;
		onKeysChange: (updater: (prev: SharedApiKeySummary[]) => SharedApiKeySummary[]) => void;
		storedSharedApiKey: string | null;
		storedSharedKeyId: string | null;
		onSharedKeyCreated: (key: SharedApiKeySummary, secret: string) => void;
		onSharedKeyRevoked?: () => void;
		onTestInPlayground: (options?: { secret?: string; key?: SharedApiKeySummary }) => void;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let labelInput = $state('');
	let labelValidationError = $state<string | null>(null);
	let originsInput = $state('');
	let originsValidationError = $state<string | null>(null);
	let createError = $state<string | null>(null);
	let creating = $state(false);

	let editingOriginsKeyId = $state<string | null>(null);
	let editOriginsInput = $state('');
	let editOriginsError = $state<string | null>(null);
	let savingOriginsId = $state<string | null>(null);
	let originsSavedKeyId = $state<string | null>(null);
	let originsSavedTimer: ReturnType<typeof setTimeout> | undefined;

	let revealedKey = $state<{ key: SharedApiKeySummary; secret: string } | null>(null);
	let revealPanelEl = $state<HTMLDivElement | undefined>(undefined);
	let labelInputEl = $state<HTMLInputElement | undefined>(undefined);

	let curlCopied = $state(false);
	let curlCopyFailed = $state(false);
	let curlResetTimer: ReturnType<typeof setTimeout> | undefined;

	let quickConnectLang = $state<QuickConnectLang>('curl');
	let quickConnectRevealed = $state(false);
	let snippetCopied = $state(false);
	let snippetCopyFailed = $state(false);
	let snippetResetTimer: ReturnType<typeof setTimeout> | undefined;

	let confirmingRevokeId = $state<string | null>(null);
	let revokingId = $state<string | null>(null);
	let revokeError = $state<string | null>(null);

	let allowlistSearch = $state('');
	let allowlistCategory = $state<AllowlistFilter>('all');

	let sharedRpcUrl = $derived(
		resolveAbsoluteRpcUrl(
			'/v1/rpc',
			typeof window !== 'undefined' ? window.location.origin : '',
			DEFAULT_API_BASE
		)
	);

	let statusDisplay = $derived.by((): { label: string; tone: StatusTone } => {
		if (poolStatus === null) {
			return { label: 'Checking…', tone: 'zinc' };
		}
		const tone = getSharedPoolStatusDisplay(poolStatus).tone;
		switch (poolStatus.status) {
			case 'healthy':
				return { label: 'Healthy', tone };
			case 'syncing':
				return { label: 'Syncing', tone };
			case 'degraded':
				return { label: 'Degraded', tone };
			case 'unavailable':
				return { label: 'Unavailable', tone };
		}
	});

	let activeKeysCount = $derived(keys.filter((k) => k.revokedAt === null).length);

	let keyPlaceholder = `<${SHARED_API_KEY_PREFIX}key>`;
	let maskedStoredKey = `${SHARED_API_KEY_PREFIX}${'•'.repeat(16)}`;

	let quickConnectCopyValue = $derived.by(() => {
		const tokenForCopy = storedSharedApiKey ?? keyPlaceholder;
		return quickConnectLang === 'curl'
			? buildSharedRpcCurlSnippet(sharedRpcUrl, tokenForCopy)
			: buildTypeScriptSnippet(sharedRpcUrl, tokenForCopy);
	});

	let quickConnectDisplayValue = $derived.by(() => {
		const tokenForDisplay = storedSharedApiKey
			? quickConnectRevealed
				? storedSharedApiKey
				: maskedStoredKey
			: keyPlaceholder;
		return quickConnectLang === 'curl'
			? buildSharedRpcCurlSnippet(sharedRpcUrl, tokenForDisplay)
			: buildTypeScriptSnippet(sharedRpcUrl, tokenForDisplay);
	});

	let revealedCurlSnippet = $derived(
		revealedKey ? buildSharedRpcCurlSnippet(sharedRpcUrl, revealedKey.secret) : ''
	);

	let filteredMethods = $derived.by((): readonly string[] => {
		const baseMethods: readonly string[] =
			allowlistCategory === 'all'
				? SHARED_RPC_ALLOWLIST_LIST
				: (SHARED_RPC_ALLOWLIST_CATEGORIES.find((cat) => cat.id === allowlistCategory)
						?.methods ?? []);
		const query = allowlistSearch.trim().toLowerCase();
		if (!query) return baseMethods;
		return baseMethods.filter((method) => method.toLowerCase().includes(query));
	});

	$effect(() => {
		if (
			confirmingRevokeId !== null &&
			!keys.some((item) => item.id === confirmingRevokeId && item.revokedAt === null)
		) {
			confirmingRevokeId = null;
		}
	});

	$effect(() => {
		if (
			editingOriginsKeyId !== null &&
			!keys.some((item) => item.id === editingOriginsKeyId && item.revokedAt === null)
		) {
			editingOriginsKeyId = null;
			editOriginsInput = '';
			editOriginsError = null;
		}
	});

	$effect(() => {
		return () => {
			if (curlResetTimer) clearTimeout(curlResetTimer);
			if (snippetResetTimer) clearTimeout(snippetResetTimer);
			if (originsSavedTimer) clearTimeout(originsSavedTimer);
		};
	});

	function validateLabel(raw: string): string | null {
		const trimmed = raw.trim();
		if (trimmed.length < MIN_LABEL_LENGTH) {
			return 'Enter a label for this API key (1–80 characters).';
		}
		if (trimmed.length > MAX_LABEL_LENGTH) {
			return `Label must be at most ${MAX_LABEL_LENGTH} characters.`;
		}
		return null;
	}

	async function handleCreateKey(event: SubmitEvent) {
		event.preventDefault();
		createError = null;
		const validation = validateLabel(labelInput);
		if (validation) {
			labelValidationError = validation;
			labelInputEl?.focus();
			return;
		}

		const parsedOrigins = parseRpcAllowedOriginsInput(originsInput);
		if (!parsedOrigins.ok) {
			originsValidationError = parsedOrigins.error;
			onAnnounce(parsedOrigins.error);
			return;
		}

		labelValidationError = null;
		originsValidationError = null;
		creating = true;
		const tokenUsed = accessToken;
		try {
			const trimmed = labelInput.trim();
			const created = await createSharedApiKey(
				tokenUsed,
				trimmed,
				parsedOrigins.origins.length > 0 ? { allowedOrigins: parsedOrigins.origins } : {}
			);
			onKeysChange((prev) => [created.key, ...prev.filter((k) => k.id !== created.key.id)]);
			onSharedKeyCreated(created.key, created.secret);
			revealedKey = { key: created.key, secret: created.secret };
			curlCopied = false;
			curlCopyFailed = false;
			labelInput = '';
			originsInput = '';
			onAnnounce(
				`API key "${created.key.label}" created. Copy your secret now — it is shown only once.`
			);
			await tick();
			revealPanelEl?.focus();
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(tokenUsed);
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to create API key. Please try again.';
			createError = message;
			onAnnounce(message);
		} finally {
			creating = false;
		}
	}

	function openEditOrigins(key: SharedApiKeySummary) {
		if (key.revokedAt !== null) return;
		if (editingOriginsKeyId === key.id) {
			closeEditOrigins();
			return;
		}
		confirmingRevokeId = null;
		revokeError = null;
		editingOriginsKeyId = key.id;
		editOriginsInput = formatRpcAllowedOriginsInput(key.allowedOrigins ?? []);
		editOriginsError = null;
	}

	function closeEditOrigins() {
		editingOriginsKeyId = null;
		editOriginsInput = '';
		editOriginsError = null;
	}

	async function persistKeyOrigins(key: SharedApiKeySummary, nextOrigins: string[]) {
		savingOriginsId = key.id;
		editOriginsError = null;
		const tokenUsed = accessToken;
		try {
			const res = await updateSharedApiKeyOrigins(tokenUsed, key.id, nextOrigins);
			onKeysChange((prev) => prev.map((item) => (item.id === key.id ? res.key : item)));
			if (revealedKey?.key.id === key.id) {
				revealedKey = { ...revealedKey, key: res.key };
			}
			editingOriginsKeyId = null;
			editOriginsInput = '';
			if (originsSavedTimer) clearTimeout(originsSavedTimer);
			originsSavedKeyId = key.id;
			originsSavedTimer = setTimeout(() => {
				if (originsSavedKeyId === key.id) originsSavedKeyId = null;
			}, 3000);
			onAnnounce(
				nextOrigins.length === 0
					? `Cleared origin restrictions for "${key.label}".`
					: `Updated allowed origins for "${key.label}" (${nextOrigins.length}).`
			);
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(tokenUsed);
				return;
			}
			const message =
				err instanceof ApiError
					? err.message
					: 'Failed to update allowed origins. Please try again.';
			editOriginsError = message;
			onAnnounce(message);
		} finally {
			savingOriginsId = null;
		}
	}

	async function handleSaveKeyOrigins(event: SubmitEvent, key: SharedApiKeySummary) {
		event.preventDefault();
		editOriginsError = null;
		const parsed = parseRpcAllowedOriginsInput(editOriginsInput);
		if (!parsed.ok) {
			editOriginsError = parsed.error;
			onAnnounce(parsed.error);
			return;
		}
		await persistKeyOrigins(key, parsed.origins);
	}

	function handleDismissReveal() {
		revealedKey = null;
		curlCopied = false;
		curlCopyFailed = false;
		if (curlResetTimer) clearTimeout(curlResetTimer);
		onAnnounce('API key secret dismissed.');
		void tick().then(() => {
			labelInputEl?.focus();
		});
	}

	function handleRevealKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape') {
			event.preventDefault();
			handleDismissReveal();
		}
	}

	function handleWindowKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		if (editingOriginsKeyId !== null && savingOriginsId === null) {
			event.preventDefault();
			closeEditOrigins();
			onAnnounce('Origin editing cancelled.');
			return;
		}
		if (confirmingRevokeId !== null && revokingId === null) {
			event.preventDefault();
			confirmingRevokeId = null;
			revokeError = null;
			onAnnounce('Revoke cancelled.');
			return;
		}
		if (revealedKey !== null) {
			event.preventDefault();
			handleDismissReveal();
		}
	}

	function handleTestRevealedKey() {
		if (!revealedKey) return;
		onTestInPlayground({ secret: revealedKey.secret, key: revealedKey.key });
	}

	async function handleCopyCurl() {
		if (!revealedCurlSnippet) return;
		const ok = await copyToClipboard(revealedCurlSnippet);
		if (curlResetTimer) clearTimeout(curlResetTimer);
		curlCopied = ok;
		curlCopyFailed = !ok;
		onAnnounce(
			ok ? 'curl snippet copied to clipboard.' : 'Could not copy curl snippet automatically.'
		);
		curlResetTimer = setTimeout(() => {
			curlCopied = false;
			curlCopyFailed = false;
		}, 2000);
	}

	async function handleCopyQuickConnect() {
		const ok = await copyToClipboard(quickConnectCopyValue);
		if (snippetResetTimer) clearTimeout(snippetResetTimer);
		snippetCopied = ok;
		snippetCopyFailed = !ok;
		onAnnounce(
			ok
				? `${quickConnectLang === 'curl' ? 'curl' : 'TypeScript fetch'} snippet copied to clipboard.`
				: 'Could not copy snippet automatically.'
		);
		snippetResetTimer = setTimeout(() => {
			snippetCopied = false;
			snippetCopyFailed = false;
		}, 2000);
	}

	async function handleConfirmRevoke(key: SharedApiKeySummary) {
		if (key.revokedAt !== null) return;
		revokingId = key.id;
		revokeError = null;
		const tokenUsed = accessToken;
		try {
			const res = await revokeSharedApiKey(tokenUsed, key.id);
			onKeysChange((prev) =>
				prev.map((item) => (item.id === key.id ? { ...item, revokedAt: res.revokedAt } : item))
			);
			if (revealedKey?.key.id === key.id) {
				revealedKey = null;
				curlCopied = false;
				curlCopyFailed = false;
				if (curlResetTimer) clearTimeout(curlResetTimer);
			}
			if (storedSharedKeyId !== null && storedSharedKeyId === key.id) {
				quickConnectRevealed = false;
				onSharedKeyRevoked?.();
			}
			confirmingRevokeId = null;
			onAnnounce(`API key "${key.label}" has been revoked.`);
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(tokenUsed);
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to revoke API key. Please try again.';
			revokeError = message;
			onAnnounce(message);
		} finally {
			revokingId = null;
		}
	}

	function resetAllowlistFilters() {
		allowlistSearch = '';
		allowlistCategory = 'all';
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div data-testid="shared-rpc-pool-view" class="space-y-5">
	<!-- Header & Endpoint Card -->
	<section class="card space-y-4 p-5" aria-labelledby="rpc-api-heading">
		<div class="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
			<div class="min-w-0 space-y-1.5">
				<div class="flex flex-wrap items-center gap-2">
					<h1
						id="rpc-api-heading"
						tabindex="-1"
						class="text-lg font-semibold tracking-tight text-[var(--text)]"
					>
						RPC API
					</h1>
					<span class="tier-badge">Pro</span>
					<span
						data-testid="shared-pool-status-badge"
						aria-live="polite"
						class="status-pill tone-{statusDisplay.tone}"
					>
						<span class="dot dot-{statusDisplay.tone}" aria-hidden="true"></span>
						<span>{statusDisplay.label}</span>
					</span>
				</div>
				<p class="text-xs leading-relaxed text-[var(--text-muted)]">
					Managed JSON-RPC 2.0 endpoint at
					<code class="font-mono text-[var(--text)]">/v1/rpc</code>. Authenticate with
					per-key <code class="font-mono text-[var(--text)]">{SHARED_API_KEY_PREFIX}…</code>
					bearer tokens.
				</p>
			</div>

			<div class="flex flex-wrap items-center gap-2.5 lg:justify-end">
				{#if poolStatus?.lastPolledAt}
					<span class="text-xs text-[var(--text-subtle)]">
						Checked {formatTimestamp(poolStatus.lastPolledAt)}
					</span>
				{/if}
				<button
					type="button"
					data-testid="refresh-shared-pool-button"
					disabled={poolRefreshing}
					onclick={() => void onRefreshPool()}
					class="btn btn-sm shrink-0"
				>
					<Icon name={poolRefreshing ? 'spinner' : 'refresh'} class="h-3.5 w-3.5" />
					<span>{poolRefreshing ? 'Refreshing…' : 'Refresh Status'}</span>
				</button>
			</div>
		</div>

		<!-- Live Status Metrics -->
		<dl class="grid grid-cols-1 gap-3 sm:grid-cols-3">
			<div class="inset-box min-w-0 px-3 py-2.5">
				<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Healthy Nodes
				</dt>
				<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
					{poolStatus ? `${poolStatus.healthyNodes}/${poolStatus.totalNodes}` : '—'}
				</dd>
			</div>

			<div class="inset-box min-w-0 px-3 py-2.5">
				<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Highest Tip
				</dt>
				<dd class="mt-1 font-mono text-sm font-semibold text-[var(--text)] tabular-nums">
					{poolStatus?.highestTip !== null && poolStatus?.highestTip !== undefined
						? `#${formatMetric(poolStatus.highestTip)}`
						: '—'}
				</dd>
			</div>

			<div class="inset-box min-w-0 px-3 py-2.5">
				<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Rate Limit
				</dt>
				<dd class="mt-1 font-mono text-xs font-semibold text-[var(--text)] sm:text-sm">
					{DEFAULT_SHARED_KEY_RATE_LIMIT_RPM} rpm / key · batch-weighted
				</dd>
			</div>
		</dl>

		{#if poolError}
			<p
				data-testid="shared-pool-status-error"
				role="alert"
				class="banner banner-amber items-center justify-start gap-2 text-xs"
			>
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{poolError}</span>
			</p>
		{/if}

		<CopyField
			id="shared-rpc-endpoint"
			label="Public RPC Endpoint"
			value={sharedRpcUrl}
			description="POST with Authorization: Bearer {keyPlaceholder}"
			valueTestId="shared-rpc-url"
			copyTestId="copy-shared-rpc-url-button"
			copyAriaLabel="Copy RPC API endpoint URL"
			wrap={true}
			{onAnnounce}
		/>

		<!-- Collapsible Quick Connect -->
		<details data-testid="rpc-quick-connect" class="inset-box overflow-hidden p-0">
			<summary
				class="flex cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-[var(--text)] hover:bg-[var(--surface-hover)]"
			>
				<span class="flex items-center gap-2">
					<Icon name="chevron" class="details-chevron h-3.5 w-3.5 text-[var(--text-subtle)] transition-transform" />
					<span>Quick Connect</span>
				</span>
				<span class="font-mono text-[11px] text-[var(--text-subtle)]">
					curl · fetch (TS)
				</span>
			</summary>

			<div class="space-y-3 border-t border-[var(--border)] p-3.5">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<div class="seg-nav" role="group" aria-label="Snippet language">
						<button
							type="button"
							data-testid="quick-connect-curl-tab"
							aria-pressed={quickConnectLang === 'curl'}
							onclick={() => (quickConnectLang = 'curl')}
							class="seg-btn"
						>
							curl
						</button>
						<button
							type="button"
							data-testid="quick-connect-ts-tab"
							aria-pressed={quickConnectLang === 'ts'}
							onclick={() => (quickConnectLang = 'ts')}
							class="seg-btn"
						>
							fetch (TS)
						</button>
					</div>

					<div class="flex flex-wrap items-center gap-1.5">
						{#if storedSharedApiKey}
							<button
								type="button"
								data-testid="quick-connect-toggle-key"
								aria-pressed={quickConnectRevealed}
								onclick={() => (quickConnectRevealed = !quickConnectRevealed)}
								class="btn btn-ghost btn-sm"
							>
								<Icon name={quickConnectRevealed ? 'eye-off' : 'eye'} class="h-3.5 w-3.5" />
								<span>{quickConnectRevealed ? 'Hide key' : 'Show key'}</span>
							</button>
						{/if}
						<button
							type="button"
							data-testid="quick-connect-copy-button"
							onclick={() => void handleCopyQuickConnect()}
							class="btn btn-sm min-w-[5.5rem]"
						>
							{#if snippetCopied}
								<Icon name="check" class="h-3.5 w-3.5 text-[var(--accent-text)]" />
								<span>Copied</span>
							{:else if snippetCopyFailed}
								<Icon name="warning" class="h-3.5 w-3.5 text-[var(--rose-text)]" />
								<span>Failed</span>
							{:else}
								<Icon name="copy" class="h-3.5 w-3.5" />
								<span>Copy</span>
							{/if}
						</button>
					</div>
				</div>

				<pre
					data-testid="quick-connect-snippet"
					class="overflow-x-auto rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] p-3 font-mono text-xs leading-relaxed text-[var(--text)]"
				><code>{quickConnectDisplayValue}</code></pre>

				<p class="text-[11px] text-[var(--text-subtle)]">
					{#if storedSharedApiKey}
						Using your active tab-scoped key (masked in preview; Copy includes the full secret).
					{:else}
						Create a key below or replace <code class="font-mono">{keyPlaceholder}</code> with your secret.
					{/if}
				</p>
			</div>
		</details>
	</section>

	<!-- One-time Secret Reveal Panel -->
	{#if revealedKey}
		<div
			bind:this={revealPanelEl}
			data-testid="shared-key-reveal"
			role="dialog"
			aria-modal="false"
			aria-labelledby="shared-key-reveal-heading"
			tabindex="-1"
			onkeydown={handleRevealKeydown}
			class="card space-y-4 border-[var(--amber-border)] p-5 focus:outline-2 focus:outline-offset-2 focus:outline-[var(--amber)]"
		>
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0 flex-1 space-y-1">
					<h2
						id="shared-key-reveal-heading"
						class="flex min-w-0 items-start gap-2 text-sm font-semibold text-[var(--amber-text)]"
					>
						<Icon name="key" class="mt-0.5 h-4 w-4 shrink-0" />
						<span class="min-w-0 [overflow-wrap:anywhere]">Save your API key: {revealedKey.key.label}</span>
					</h2>
					<p role="alert" class="text-xs leading-relaxed text-[var(--text-muted)]">
						This <code class="font-mono text-[var(--amber-text)]">{SHARED_API_KEY_PREFIX}…</code>
						secret is shown <strong class="text-[var(--text)]">only once</strong> and stored as a
						SHA-256 hash on the server. If you lose it, revoke it and create a new one.
					</p>
				</div>
				<span class="status-pill tone-amber shrink-0">Shown once</span>
			</div>

			<CopyField
				id="shared-key-secret-field"
				label="API Key Secret"
				value={revealedKey.secret}
				description="Use as Bearer token in Authorization header"
				secret={false}
				valueTestId="shared-key-secret"
				copyTestId="copy-shared-key-secret-button"
				copyAriaLabel="Copy API key secret"
				wrap={true}
				{onAnnounce}
			/>

			<div class="flex flex-wrap items-center gap-2 text-xs">
				<span class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
					Allowed Origins
				</span>
				{#if revealedKey.key.allowedOrigins.length === 0}
					<span class="tag tone-zinc">Any origin</span>
				{:else}
					{#each revealedKey.key.allowedOrigins as origin (origin)}
						<span class="tag tone-sky font-mono text-[11px]">{origin}</span>
					{/each}
				{/if}
			</div>

			<div class="space-y-1.5">
				<div class="flex flex-wrap items-center justify-between gap-2">
					<span class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
						Quick Test (curl)
					</span>
					<button
						type="button"
						data-testid="copy-shared-key-curl-button"
						onclick={() => void handleCopyCurl()}
						class="btn btn-sm min-w-[5.75rem]"
					>
						{#if curlCopied}
							<Icon name="check" class="h-3.5 w-3.5 text-[var(--accent-text)]" />
							<span>Copied</span>
						{:else if curlCopyFailed}
							<Icon name="warning" class="h-3.5 w-3.5 text-[var(--rose-text)]" />
							<span>Failed</span>
						{:else}
							<Icon name="copy" class="h-3.5 w-3.5" />
							<span>Copy curl</span>
						{/if}
					</button>
				</div>
				<pre
					data-testid="shared-key-curl-snippet"
					class="overflow-x-auto rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--bg)] p-3 font-mono text-xs leading-relaxed text-[var(--text)] select-all"
				><code>{revealedCurlSnippet}</code></pre>
			</div>

			<div class="flex flex-wrap items-center justify-end gap-2 pt-1">
				<button
					type="button"
					data-testid="test-new-key-playground-button"
					onclick={handleTestRevealedKey}
					class="btn btn-sm"
				>
					<Icon name="terminal" class="h-3.5 w-3.5" />
					<span>Test in Playground</span>
				</button>
				<button
					type="button"
					data-testid="dismiss-shared-key-reveal-button"
					onclick={handleDismissReveal}
					class="btn btn-primary btn-sm"
				>
					<Icon name="check" class="h-3.5 w-3.5" />
					<span>Dismiss</span>
				</button>
			</div>
		</div>
	{/if}

	<!-- API Keys Card (with merged inline Create Key form) -->
	<section class="card overflow-hidden p-0" aria-labelledby="shared-keys-list-heading">
		<div class="space-y-3 border-b border-[var(--border)] p-5">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex flex-wrap items-center gap-2">
					<h2
						id="shared-keys-list-heading"
						class="text-base font-semibold text-[var(--text)]"
					>
						API Keys
					</h2>
					<span class="tag font-mono tabular-nums">{activeKeysCount} active</span>
				</div>

				<button
					type="button"
					data-testid="refresh-shared-keys-button"
					disabled={keysLoading}
					onclick={() => void onReloadKeys()}
					class="btn btn-ghost btn-sm"
				>
					<Icon name={keysLoading ? 'spinner' : 'refresh'} class="h-3.5 w-3.5" />
					<span>Refresh</span>
				</button>
			</div>

			<form class="space-y-2" onsubmit={handleCreateKey} novalidate>
				<div class="flex flex-col gap-2 sm:flex-row sm:items-center">
					<label for="shared-key-label-input" class="visually-hidden">Key Label</label>
					<input
						bind:this={labelInputEl}
						id="shared-key-label-input"
						data-testid="shared-key-label-input"
						type="text"
						bind:value={labelInput}
						maxlength={MAX_LABEL_LENGTH}
						placeholder="New key label (e.g. Clause IDE, CI verifier)"
						autocomplete="off"
						aria-invalid={labelValidationError ? 'true' : 'false'}
						aria-describedby={labelValidationError ? 'shared-key-label-error' : undefined}
						oninput={() => {
							if (labelValidationError) labelValidationError = null;
							if (createError) createError = null;
						}}
						class="input min-w-0 flex-1 {labelValidationError ? 'border-[var(--rose)]' : ''}"
					/>
					<button
						type="submit"
						data-testid="create-shared-key-button"
						disabled={creating}
						class="btn btn-primary shrink-0"
					>
						{#if creating}
							<Icon name="spinner" class="h-4 w-4" />
							<span>Creating…</span>
						{:else}
							<Icon name="plus" class="h-4 w-4" />
							<span>Create Key</span>
						{/if}
					</button>
				</div>

				{#if labelValidationError}
					<p
						id="shared-key-label-error"
						data-testid="shared-key-label-error"
						role="alert"
						class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]"
					>
						<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
						<span>{labelValidationError}</span>
					</p>
				{/if}

				<div class="space-y-1.5 pt-1">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<label
							for="shared-key-origins-input"
							class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]"
						>
							Allowed Origins
						</label>
						<span class="text-[11px] text-[var(--text-subtle)]">Optional · empty = any origin</span>
					</div>
					<textarea
						id="shared-key-origins-input"
						data-testid="shared-key-origins-input"
						rows="2"
						spellcheck="false"
						bind:value={originsInput}
						placeholder={"https://app.example.com, http://127.0.0.1:5174"}
						aria-invalid={originsValidationError ? 'true' : 'false'}
						aria-describedby="shared-key-origins-help{originsValidationError ? ' shared-key-origins-error' : ''}"
						oninput={() => {
							if (originsValidationError) originsValidationError = null;
							if (createError) createError = null;
						}}
						class="textarea w-full text-xs {originsValidationError ? 'border-[var(--rose)]' : ''}"
					></textarea>
					<p id="shared-key-origins-help" class="text-[11px] leading-relaxed text-[var(--text-subtle)]">
						One origin per line or comma-separated. Leave empty to allow any origin, or specify up to
						{MAX_RPC_ALLOWED_ORIGINS} exact <code class="font-mono">http(s)://host[:port]</code>
						origins (no wildcards, paths, or trailing slashes).
					</p>
				</div>

				{#if originsValidationError}
					<p
						id="shared-key-origins-error"
						data-testid="shared-key-origins-error"
						role="alert"
						class="flex items-start gap-1.5 text-xs text-[var(--rose-text)]"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>{originsValidationError}</span>
					</p>
				{/if}

				{#if createError}
					<p
						data-testid="create-shared-key-error"
						role="alert"
						class="flex items-center gap-1.5 text-xs text-[var(--rose-text)]"
					>
						<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
						<span>{createError}</span>
					</p>
				{/if}
			</form>
		</div>

		{#if revokeError}
			<div class="border-b border-[var(--border)] px-5 py-3">
				<p
					data-testid="revoke-shared-key-error"
					role="alert"
					class="banner banner-rose items-center justify-start gap-2 text-xs"
				>
					<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
					<span>{revokeError}</span>
				</p>
			</div>
		{/if}

		{#if keysLoading && keys.length === 0}
			<div
				data-testid="shared-keys-loading"
				class="flex items-center justify-center gap-2.5 px-5 py-10 text-sm text-[var(--text-muted)]"
			>
				<Icon name="spinner" class="h-4 w-4 text-[var(--accent-text)]" />
				<span>Loading API keys…</span>
			</div>
		{:else if keysError}
			<div
				data-testid="shared-keys-error"
				role="alert"
				class="flex flex-col gap-3 p-5 text-xs text-[var(--rose-text)] sm:flex-row sm:items-center sm:justify-between"
			>
				<div class="flex items-start gap-2">
					<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
					<span>{keysError}</span>
				</div>
				<button
					type="button"
					onclick={() => void onReloadKeys()}
					class="btn btn-sm shrink-0"
				>
					<Icon name="refresh" class="h-3.5 w-3.5" />
					<span>Retry</span>
				</button>
			</div>
		{:else if keys.length === 0}
			<div
				data-testid="shared-keys-empty"
				class="px-5 py-10 text-center"
			>
				<Icon name="key" class="mx-auto h-5 w-5 text-[var(--text-subtle)]" />
				<p class="mt-2 text-sm font-medium text-[var(--text)]">No API keys yet</p>
				<p class="mt-1 text-xs text-[var(--text-muted)]">
					Create a <code class="font-mono">{SHARED_API_KEY_PREFIX}…</code> key above to call
					<code class="font-mono text-[var(--text)]">/v1/rpc</code>.
				</p>
			</div>
		{:else}
			<div data-testid="shared-keys-list" class="keys-table-wrap">
				<table class="keys-table w-full text-left text-xs">
					<caption class="visually-hidden">RPC API keys</caption>
					<thead
						class="bg-[var(--surface-inset)] text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]"
					>
						<tr>
							<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5">Label</th>
							<th scope="col" class="border-b border-[var(--border)] px-4 py-2.5">Prefix</th>
							<th scope="col" class="border-b border-[var(--border)] px-4 py-2.5">Origins</th>
							<th scope="col" class="border-b border-[var(--border)] px-4 py-2.5">Limit</th>
							<th scope="col" class="border-b border-[var(--border)] px-4 py-2.5">Last Used</th>
							<th scope="col" class="border-b border-[var(--border)] px-4 py-2.5">Status</th>
							<th scope="col" class="border-b border-[var(--border)] px-5 py-2.5 text-right">
								Actions
							</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-[var(--border)]">
						{#each keys as key (key.id)}
							<tr
								data-testid="shared-key-row-{key.id}"
								class={key.revokedAt !== null ? 'text-[var(--text-subtle)]' : 'text-[var(--text-muted)]'}
							>
								<th
									scope="row"
									class="min-w-0 px-5 py-3 font-medium {key.revokedAt !== null ? 'text-[var(--text-subtle)]' : 'text-[var(--text)]'}"
								>
									<span class="block min-w-0 [overflow-wrap:anywhere]">{key.label}</span>
								</th>
								<td data-label="Prefix" class="px-4 py-3 whitespace-nowrap">
									<code class="font-mono {key.revokedAt !== null ? 'text-[var(--text-subtle)]' : 'text-[var(--text)]'}">
										{key.keyPrefix}
									</code>
								</td>
								<td data-label="Origins" class="px-4 py-3">
									{#if key.allowedOrigins.length === 0}
										<span data-testid="shared-key-origins-{key.id}" class="tag tone-zinc">
											Any origin
										</span>
									{:else}
										<div
											data-testid="shared-key-origins-{key.id}"
											class="flex flex-wrap items-center gap-1"
											title={key.allowedOrigins.join(', ')}
										>
											<span class="tag tone-sky max-w-[12.5rem] truncate font-mono text-[11px]">
												{key.allowedOrigins[0]}
											</span>
											{#if key.allowedOrigins.length > 1}
												<span class="tag tone-sky font-mono text-[10px] tabular-nums">
													+{key.allowedOrigins.length - 1}
												</span>
											{/if}
										</div>
									{/if}
									{#if originsSavedKeyId === key.id}
										<span
											data-testid="shared-key-origins-saved-{key.id}"
											role="status"
											class="ml-1.5 text-[11px] text-[var(--accent-text)]"
										>
											Saved
										</span>
									{/if}
								</td>
								<td data-label="Limit" class="px-4 py-3 font-mono tabular-nums whitespace-nowrap">
									{key.rateLimitRpm} rpm
								</td>
								<td data-label="Last Used" class="px-4 py-3 whitespace-nowrap">
									{key.lastUsedAt ? formatTimestamp(key.lastUsedAt) : 'Never'}
								</td>
								<td data-label="Status" class="px-4 py-3 whitespace-nowrap">
									{#if key.revokedAt !== null}
										<span class="status-pill tone-zinc">
											<span class="dot dot-zinc" aria-hidden="true"></span>
											<span>Revoked</span>
										</span>
									{:else if storedSharedKeyId !== null && storedSharedKeyId === key.id}
										<span class="status-pill tone-emerald">
											<span class="dot dot-emerald" aria-hidden="true"></span>
											<span>Active</span>
										</span>
										<span
											data-testid="active-tab-key-badge-{key.id}"
											class="ml-1.5 tag tone-sky text-[10px]"
											title="Cached in this browser tab's sessionStorage"
										>
											In tab
										</span>
									{:else}
										<span class="status-pill tone-emerald">
											<span class="dot dot-emerald" aria-hidden="true"></span>
											<span>Active</span>
										</span>
									{/if}
								</td>
								<td data-label="Actions" class="keys-actions-cell px-5 py-3 whitespace-nowrap">
									{#if key.revokedAt !== null}
										<div class="inline-flex items-center gap-1.5">
											<button
												type="button"
												data-testid="revoke-key-{key.id}"
												disabled
												class="btn btn-sm cursor-not-allowed opacity-50"
											>
												Revoke
											</button>
										</div>
									{:else if confirmingRevokeId === key.id}
										<div class="inline-flex flex-wrap items-center gap-1.5">
											<button
												type="button"
												data-testid="confirm-revoke-key-{key.id}"
												disabled={revokingId === key.id}
												onclick={() => void handleConfirmRevoke(key)}
												class="btn btn-danger-solid btn-sm"
											>
												{#if revokingId === key.id}
													<Icon name="spinner" class="h-3 w-3" />
													<span>Revoking…</span>
												{:else}
													<span>Confirm Revoke</span>
												{/if}
											</button>
											<button
												type="button"
												data-testid="cancel-revoke-key-{key.id}"
												disabled={revokingId === key.id}
												onclick={() => {
													confirmingRevokeId = null;
													revokeError = null;
												}}
												class="btn btn-sm"
											>
												Cancel
											</button>
										</div>
									{:else}
										<div class="inline-flex flex-wrap items-center gap-1.5">
											<button
												type="button"
												data-testid="edit-key-origins-{key.id}"
												aria-expanded={editingOriginsKeyId === key.id}
												aria-controls="edit-key-origins-panel-{key.id}"
												disabled={savingOriginsId !== null && savingOriginsId !== key.id}
												onclick={() => openEditOrigins(key)}
												class="btn btn-ghost btn-sm"
											>
												<span>Origins</span>
											</button>
											<button
												type="button"
												data-testid="test-key-{key.id}"
												title={storedSharedKeyId !== null && storedSharedKeyId === key.id
													? 'Test this active tab-scoped key in Playground'
													: 'Secret is not cached in this tab — opens Playground so you can paste it'}
												onclick={() => onTestInPlayground({ key })}
												class="btn btn-ghost btn-sm"
											>
												<Icon name="play" class="h-3 w-3" />
												<span>Test</span>
											</button>
											<button
												type="button"
												data-testid="revoke-key-{key.id}"
												disabled={revokingId !== null}
												onclick={() => {
													closeEditOrigins();
													confirmingRevokeId = key.id;
													revokeError = null;
												}}
												class="btn btn-danger btn-sm"
											>
												Revoke
											</button>
										</div>
									{/if}
								</td>
							</tr>
							{#if key.revokedAt === null && editingOriginsKeyId === key.id}
								<tr
									id="edit-key-origins-panel-{key.id}"
									data-testid="edit-key-origins-panel-{key.id}"
									class="origins-edit-row bg-[var(--surface-inset)]"
								>
									<td colspan="7" class="origins-edit-cell px-5 py-3.5">
										<form
											class="space-y-2.5"
											onsubmit={(event) => void handleSaveKeyOrigins(event, key)}
											novalidate
										>
											<div class="flex flex-wrap items-center justify-between gap-2">
												<label
													for="edit-key-origins-input-{key.id}"
													class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]"
												>
													Allowed Origins for {key.label}
												</label>
												<span class="text-[11px] text-[var(--text-subtle)]">
													Empty = any origin · max {MAX_RPC_ALLOWED_ORIGINS}
												</span>
											</div>
											<textarea
												id="edit-key-origins-input-{key.id}"
												data-testid="edit-key-origins-input-{key.id}"
												rows="3"
												spellcheck="false"
												disabled={savingOriginsId === key.id}
												bind:value={editOriginsInput}
												placeholder={"https://app.example.com\nhttp://127.0.0.1:5174"}
												aria-invalid={editOriginsError ? 'true' : 'false'}
												aria-describedby={editOriginsError
													? `edit-key-origins-error-${key.id}`
													: undefined}
												oninput={() => {
													if (editOriginsError) editOriginsError = null;
												}}
												class="textarea w-full text-xs {editOriginsError ? 'border-[var(--rose)]' : ''}"
											></textarea>
											<p class="text-[11px] leading-relaxed text-[var(--text-subtle)]">
												One origin per line or comma-separated. Exact
												<code class="font-mono">http(s)://host[:port]</code> only (no wildcards,
												paths, or trailing slashes). Restricted keys reject requests without a
												matching <code class="font-mono">Origin</code> header with
												<code class="font-mono">{PYLON_RPC_ERROR_CODES.ORIGIN_DENIED}</code>.
											</p>
											{#if editOriginsError}
												<p
													id="edit-key-origins-error-{key.id}"
													data-testid="edit-key-origins-error-{key.id}"
													role="alert"
													class="flex items-start gap-1.5 text-xs text-[var(--rose-text)]"
												>
													<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
													<span>{editOriginsError}</span>
												</p>
											{/if}
											<div class="flex flex-wrap items-center justify-end gap-2">
												{#if key.allowedOrigins.length > 0}
													<button
														type="button"
														data-testid="clear-key-origins-{key.id}"
														disabled={savingOriginsId === key.id}
														onclick={() => void persistKeyOrigins(key, [])}
														class="btn btn-sm"
													>
														Allow Any Origin
													</button>
												{/if}
												<button
													type="button"
													data-testid="cancel-key-origins-{key.id}"
													disabled={savingOriginsId === key.id}
													onclick={closeEditOrigins}
													class="btn btn-sm"
												>
													Cancel
												</button>
												<button
													type="submit"
													data-testid="save-key-origins-{key.id}"
													disabled={savingOriginsId === key.id}
													class="btn btn-primary btn-sm"
												>
													{#if savingOriginsId === key.id}
														<Icon name="spinner" class="h-3 w-3" />
														<span>Saving…</span>
													{:else}
														<span>Save Origins</span>
													{/if}
												</button>
											</div>
										</form>
									</td>
								</tr>
							{/if}
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</section>

	<!-- Searchable 42-method Allowlist Panel -->
	<section
		data-testid="shared-rpc-scope-card"
		class="card space-y-4 p-5"
		aria-labelledby="shared-rpc-scope-heading"
	>
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div class="flex items-start gap-2.5">
				<Icon name="shield" class="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-text)]" />
				<div class="space-y-1">
					<h2 id="shared-rpc-scope-heading" class="text-base font-semibold text-[var(--text)]">
						Method Allowlist
					</h2>
					<p class="text-xs leading-relaxed text-[var(--text-muted)]">
						<code class="font-mono text-[var(--text)]">/v1/rpc</code> enforces a fail-closed
						allowlist. Any batch containing a non-allowlisted method is rejected in full.
					</p>
				</div>
			</div>

			<span
				data-testid="allowlist-count"
				class="tag font-mono tabular-nums shrink-0"
			>
				{filteredMethods.length} / {SHARED_RPC_ALLOWLIST_LIST.length}
			</span>
		</div>

		<!-- Search & Category Filter Controls -->
		<div class="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
			<div class="relative w-full lg:max-w-xs">
				<Icon
					name="search"
					class="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-subtle)]"
				/>
				<label for="allowlist-search-input" class="visually-hidden">
					Filter allowlisted RPC methods
				</label>
				<input
					id="allowlist-search-input"
					data-testid="allowlist-search-input"
					type="text"
					role="searchbox"
					bind:value={allowlistSearch}
					placeholder="Search method name…"
					class="input w-full pl-8 pr-8 text-xs"
				/>
				{#if allowlistSearch}
					<button
						type="button"
						aria-label="Clear search"
						onclick={() => (allowlistSearch = '')}
						class="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-[var(--text-subtle)] hover:text-[var(--text)]"
					>
						<Icon name="x" class="h-3.5 w-3.5" />
					</button>
				{/if}
			</div>

			<div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Allowlist category">
				<button
					type="button"
					data-testid="allowlist-filter-all"
					aria-pressed={allowlistCategory === 'all'}
					onclick={() => (allowlistCategory = 'all')}
					class="filter-pill inline-flex items-center gap-1.5"
				>
					<span>All</span>
					<span class="font-mono text-[10px] opacity-80">{SHARED_RPC_ALLOWLIST_LIST.length}</span>
				</button>
				{#each SHARED_RPC_ALLOWLIST_CATEGORIES as category (category.id)}
					<button
						type="button"
						data-testid="allowlist-filter-{category.id}"
						aria-pressed={allowlistCategory === category.id}
						onclick={() => (allowlistCategory = category.id)}
						class="filter-pill inline-flex items-center gap-1.5"
					>
						<span>{category.label}</span>
						<span class="font-mono text-[10px] opacity-80">{category.methods.length}</span>
					</button>
				{/each}
			</div>
		</div>

		{#if filteredMethods.length === 0}
			<div class="inset-box flex flex-col items-center gap-2 px-4 py-8 text-center">
				<p class="text-xs text-[var(--text-muted)]">
					No allowlisted methods match <code class="font-mono text-[var(--text)]">"{allowlistSearch.trim()}"</code>.
				</p>
				<button type="button" onclick={resetAllowlistFilters} class="btn btn-sm">
					Reset filters
				</button>
			</div>
		{:else}
			<ul
				data-testid="allowlist-methods-grid"
				class="flex flex-wrap gap-1.5"
				aria-label="Allowlisted RPC methods"
			>
				{#each filteredMethods as method (method)}
					<li class="method-chip font-mono break-all">{method}</li>
				{/each}
			</ul>
		{/if}

		<!-- Collapsed Blocked Methods -->
		<details data-testid="blocked-methods-details" class="inset-box overflow-hidden p-0">
			<summary
				class="flex cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-[var(--text-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
			>
				<span class="flex items-center gap-2">
					<Icon name="chevron" class="details-chevron h-3.5 w-3.5 text-[var(--text-subtle)] transition-transform" />
					<Icon name="stop" class="h-3.5 w-3.5 text-[var(--rose-text)]" />
					<span>Blocked methods</span>
				</span>
				<span class="font-mono text-[11px] text-[var(--text-subtle)]">
					wallet* + {BLOCKED_RPC_METHODS_LIST.length} denied
				</span>
			</summary>

			<div class="space-y-2.5 border-t border-[var(--border)] p-3.5 text-xs">
				<p class="text-[var(--text-muted)]">
					All <code class="font-mono text-[var(--rose-text)]">wallet*</code> and private key
					methods, plus the process and mining methods below, are rejected on
					<code class="font-mono text-[var(--text)]">/v1/rpc</code>.
				</p>
				<ul class="flex flex-wrap gap-1.5" aria-label="Blocked RPC methods">
					<li class="method-chip font-mono border-[var(--rose-border)] bg-[var(--rose-soft)] text-[var(--rose-text)]">
						wallet*
					</li>
					{#each BLOCKED_RPC_METHODS_LIST as method (method)}
						<li
							class="method-chip font-mono border-[var(--rose-border)] bg-[var(--rose-soft)] text-[var(--rose-text)]"
						>
							{method}
						</li>
					{/each}
				</ul>
				<p class="text-[11px] text-[var(--text-subtle)]">
					Need wallet RPC or full node isolation? Use a <strong class="text-[var(--text-muted)]">Dedicated Node</strong>.
				</p>
			</div>
		</details>
	</section>
</div>

<style>
	.keys-table-wrap {
		container-type: inline-size;
		max-inline-size: 100%;
		overflow-x: auto;
	}

	.keys-table {
		border-collapse: separate;
		border-spacing: 0;
	}

	.keys-actions-cell {
		text-align: right;
	}

	@container (width < 768px) {
		.keys-table,
		.keys-table thead,
		.keys-table tbody,
		.keys-table tr,
		.keys-table th,
		.keys-table td {
			display: block;
		}

		.keys-table thead {
			display: none;
		}

		.keys-table tbody tr {
			display: flex;
			flex-direction: column;
			gap: 0.45rem;
			padding: 0.875rem 1.25rem;
			border-bottom: 1px solid var(--border);
		}

		.keys-table tbody tr:last-child {
			border-bottom: none;
		}

		.keys-table tbody th,
		.keys-table tbody td {
			padding: 0;
			white-space: normal;
		}

		.keys-table tbody th {
			font-size: 0.8125rem;
		}

		.keys-table tbody td {
			display: flex;
			flex-wrap: wrap;
			align-items: center;
			gap: 0.5rem;
		}

		.keys-table tbody td::before {
			content: attr(data-label);
			min-inline-size: 4.75rem;
			font-family: ui-sans-serif, system-ui, sans-serif;
			font-size: 0.6875rem;
			font-weight: 600;
			text-transform: uppercase;
			letter-spacing: 0.05em;
			color: var(--text-subtle);
		}

		.keys-actions-cell {
			text-align: left;
			padding-top: 0.25rem;
		}

		.keys-actions-cell::before {
			display: none;
		}

		.keys-table tbody td.origins-edit-cell {
			display: block;
		}

		.keys-table tbody td.origins-edit-cell::before {
			display: none;
		}
	}
</style>
