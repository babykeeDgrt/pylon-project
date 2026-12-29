<script lang="ts">
	import {
		MAX_RPC_ALLOWED_ORIGINS,
		PYLON_RPC_ERROR_CODES,
		type PlanSpec,
		type PublicNodeSummary
	} from '@noid-cloud/shared';
	import { ApiError, destroyNode, updateNodeAllowedOrigins } from '$lib/api';
	import {
		formatRpcAllowedOriginsInput,
		getRpcAllowedOriginsSummary,
		parseRpcAllowedOriginsInput
	} from '$lib/console-helpers';
	import type { ActiveNodeContext } from '$lib/format';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

	let {
		node,
		accessToken,
		planSpec,
		nodeGone,
		onNodeUpdated,
		onDeleted,
		onUnauthorized,
		onAnnounce
	}: {
		node: ActiveNodeContext;
		accessToken: string;
		planSpec: PlanSpec;
		nodeGone: boolean;
		onNodeUpdated?: (node: PublicNodeSummary) => void;
		onDeleted: (message: string) => void;
		onUnauthorized: (failedToken?: string) => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let savedOrigins = $derived(node.allowedOrigins ?? []);
	let originsInput = $state('');
	let originsError = $state<string | null>(null);
	let originsSaved = $state<string | null>(null);
	let savingOrigins = $state(false);
	let lastSyncedOriginsKey = '';

	let confirmingDestroy = $state(false);
	let destroying = $state(false);
	let destroyError = $state<string | null>(null);

	let originsSummary = $derived(getRpcAllowedOriginsSummary(savedOrigins));
	let originsDirty = $derived(
		originsInput.trim() !== formatRpcAllowedOriginsInput(savedOrigins).trim()
	);

	$effect(() => {
		const syncKey = `${node.nodeId}::${savedOrigins.join('|')}`;
		if (syncKey !== lastSyncedOriginsKey) {
			lastSyncedOriginsKey = syncKey;
			originsInput = formatRpcAllowedOriginsInput(savedOrigins);
			originsError = null;
		}
	});

	function handleWindowKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && confirmingDestroy && !destroying) {
			confirmingDestroy = false;
			destroyError = null;
		}
	}

	async function persistNodeOrigins(nextOrigins: string[], successMessage: string) {
		originsError = null;
		originsSaved = null;
		savingOrigins = true;
		const tokenUsed = accessToken;
		try {
			const res = await updateNodeAllowedOrigins(node.nodeId, tokenUsed, nextOrigins);
			const updatedOrigins = res.node.allowedOrigins ?? [];
			lastSyncedOriginsKey = `${res.node.nodeId}::${updatedOrigins.join('|')}`;
			originsInput = formatRpcAllowedOriginsInput(updatedOrigins);
			onNodeUpdated?.(res.node);
			originsSaved = successMessage;
			onAnnounce(successMessage);
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(tokenUsed);
				return;
			}
			const message =
				err instanceof ApiError
					? err.message
					: 'Failed to update allowed RPC origins. Try again.';
			originsError = message;
			onAnnounce(message);
		} finally {
			savingOrigins = false;
		}
	}

	async function handleSaveOrigins(event: SubmitEvent) {
		event.preventDefault();
		originsError = null;
		originsSaved = null;
		const parsed = parseRpcAllowedOriginsInput(originsInput);
		if (!parsed.ok) {
			originsError = parsed.error;
			onAnnounce(parsed.error);
			return;
		}
		const message =
			parsed.origins.length === 0
				? 'Allowed RPC origins cleared. Any origin can now call this node.'
				: `Saved ${parsed.origins.length} allowed RPC ${parsed.origins.length === 1 ? 'origin' : 'origins'}.`;
		await persistNodeOrigins(parsed.origins, message);
	}

	async function handleClearOrigins() {
		await persistNodeOrigins(
			[],
			'Allowed RPC origins cleared. Any origin can now call this node.'
		);
	}

	function handleResetOrigins() {
		originsInput = formatRpcAllowedOriginsInput(savedOrigins);
		originsError = null;
		originsSaved = null;
	}

	async function handleConfirmDestroy() {
		destroying = true;
		destroyError = null;
		try {
			await destroyNode(node.nodeId, accessToken);
			onDeleted(`Node ${node.nodeId} terminated and deleted.`);
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(accessToken);
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to terminate node. Try again.';
			destroyError = message;
			onAnnounce(message);
		} finally {
			destroying = false;
		}
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="space-y-4">
	<!-- Node Metadata Card -->
	<section class="card space-y-4 p-4 sm:p-5" aria-labelledby="node-metadata-heading">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 id="node-metadata-heading" class="text-sm font-semibold text-[var(--text)]">
				Node Metadata
			</h2>
			<span class="tier-badge tier-badge-premium">Premium</span>
		</div>

		<CopyField
			id="settings-node-id-field"
			label="Node ID"
			value={node.nodeId}
			wrap={true}
			valueTestId="settings-node-id"
			copyTestId="settings-copy-node-id-button"
			copyAriaLabel="Copy full Node ID"
			{onAnnounce}
		/>

		<div class="inset-box flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
			<span class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
				Resources
			</span>
			<span
				data-testid="settings-node-spec"
				class="font-mono text-xs font-medium text-[var(--text)]"
			>
				{planSpec.cpu} · {planSpec.ram}
			</span>
		</div>
	</section>

	<!-- Allowed RPC Origins Card -->
	<section
		data-testid="node-origins-card"
		class="card space-y-4 p-4 sm:p-5"
		aria-labelledby="node-origins-heading"
	>
		<div class="flex flex-wrap items-start justify-between gap-2">
			<div class="space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<h2 id="node-origins-heading" class="text-sm font-semibold text-[var(--text)]">
						Allowed RPC Origins
					</h2>
					<span
						data-testid="node-origins-badge"
						class="tag {savedOrigins.length === 0 ? 'tone-zinc' : 'tone-sky'}"
					>
						{originsSummary}
					</span>
				</div>
				<p class="text-xs leading-relaxed text-[var(--text-muted)]">
					Restrict browser origins allowed to call
					<code class="font-mono text-[var(--text)]">{node.rpcUrl}</code>. Leave empty to allow any
					origin (including curl and server clients).
				</p>
			</div>
		</div>

		{#if savedOrigins.length > 0}
			<ul
				data-testid="node-origins-list"
				class="flex flex-wrap gap-1.5"
				aria-label="Current allowed RPC origins"
			>
				{#each savedOrigins as origin (origin)}
					<li class="method-chip font-mono break-all text-[var(--sky-text)] border-[var(--sky-border)] bg-[var(--sky-soft)]">
						{origin}
					</li>
				{/each}
			</ul>
		{/if}

		<form class="space-y-3" onsubmit={handleSaveOrigins} novalidate>
			<div class="space-y-1.5">
				<label
					for="node-origins-input"
					class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]"
				>
					Origin Allowlist
				</label>
				<textarea
					id="node-origins-input"
					data-testid="node-origins-input"
					rows="3"
					spellcheck="false"
					disabled={nodeGone || savingOrigins}
					bind:value={originsInput}
					placeholder={"https://app.example.com\nhttp://127.0.0.1:5173"}
					aria-invalid={originsError ? 'true' : 'false'}
					aria-describedby="node-origins-help{originsError ? ' node-origins-error' : ''}"
					oninput={() => {
						if (originsError) originsError = null;
						if (originsSaved) originsSaved = null;
					}}
					class="textarea w-full text-xs"
				></textarea>
				<p id="node-origins-help" class="text-[11px] leading-relaxed text-[var(--text-subtle)]">
					One origin per line or comma-separated. Max {MAX_RPC_ALLOWED_ORIGINS} exact
					<code class="font-mono">http(s)://host[:port]</code> origins — no wildcards, paths, or
					trailing slashes. When set, requests without a matching
					<code class="font-mono">Origin</code> header (including CLI tools) return
					<code class="font-mono">{PYLON_RPC_ERROR_CODES.ORIGIN_DENIED}</code>.
				</p>
			</div>

			{#if originsError}
				<p
					id="node-origins-error"
					data-testid="node-origins-error"
					role="alert"
					class="flex items-start gap-1.5 text-xs text-[var(--rose-text)]"
				>
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{originsError}</span>
				</p>
			{/if}

			{#if originsSaved}
				<p
					data-testid="node-origins-saved"
					role="status"
					class="banner banner-emerald items-center justify-start gap-2 text-xs"
				>
					<Icon name="check" class="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" />
					<span>{originsSaved}</span>
				</p>
			{/if}

			<div class="flex flex-wrap items-center justify-end gap-2">
				{#if savedOrigins.length > 0}
					<button
						type="button"
						data-testid="node-origins-clear-button"
						disabled={nodeGone || savingOrigins}
						onclick={() => void handleClearOrigins()}
						class="btn btn-sm"
					>
						Allow Any Origin
					</button>
				{/if}
				{#if originsDirty}
					<button
						type="button"
						data-testid="node-origins-reset-button"
						disabled={nodeGone || savingOrigins}
						onclick={handleResetOrigins}
						class="btn btn-ghost btn-sm"
					>
						Reset
					</button>
				{/if}
				<button
					type="submit"
					data-testid="node-origins-save-button"
					disabled={nodeGone || savingOrigins}
					class="btn btn-primary btn-sm"
				>
					{#if savingOrigins}
						<Icon name="spinner" class="h-3.5 w-3.5" />
						<span>Saving…</span>
					{:else}
						<span>Save Origins</span>
					{/if}
				</button>
			</div>
		</form>
	</section>

	<!-- Danger Zone -->
	<section
		data-testid="danger-zone"
		aria-labelledby="danger-zone-heading"
		class="card space-y-4 border-[var(--rose-border)] p-4 sm:p-5"
		style="background: color-mix(in srgb, var(--rose-soft) 55%, var(--surface));"
	>
		<div class="flex items-start gap-2.5">
			<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-[var(--rose-text)]" />
			<div>
				<h2 id="danger-zone-heading" class="text-sm font-semibold text-[var(--rose-text)]">
					Danger Zone
				</h2>
				<p class="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
					Terminating permanently stops this container, removes its volume and keys, and frees your
					account slot. Download a backup in
					<strong class="font-medium text-[var(--text)]">Wallet &amp; Backup</strong> first — this
					action cannot be undone.
				</p>
			</div>
		</div>

		{#if confirmingDestroy}
			<div
				data-testid="destroy-confirm-panel"
				role="alert"
				class="banner banner-rose flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
			>
				<p class="text-xs leading-relaxed">
					Permanently terminate <code class="font-mono break-all">{node.nodeId}</code> and wipe its
					volume?
				</p>
				<div class="flex shrink-0 items-center gap-2">
					<button
						type="button"
						data-testid="confirm-destroy-button"
						disabled={destroying}
						onclick={handleConfirmDestroy}
						class="btn btn-danger-solid btn-sm"
					>
						{#if destroying}
							<Icon name="spinner" class="h-3.5 w-3.5" />
							<span>Terminating…</span>
						{:else}
							<Icon name="trash" class="h-3.5 w-3.5" />
							<span>Confirm Terminate</span>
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
						class="btn btn-sm"
					>
						Cancel
					</button>
				</div>
			</div>
		{:else}
			<div class="flex flex-wrap items-center justify-end">
				<button
					type="button"
					data-testid="destroy-button"
					disabled={nodeGone}
					onclick={() => {
						confirmingDestroy = true;
						destroyError = null;
					}}
					class="btn btn-danger btn-sm"
				>
					<Icon name="trash" class="h-3.5 w-3.5" />
					<span>Terminate Node</span>
				</button>
			</div>
		{/if}

		{#if destroyError}
			<p
				data-testid="destroy-error"
				role="alert"
				class="flex items-center gap-2 text-xs text-[var(--rose-text)]"
			>
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{destroyError}</span>
			</p>
		{/if}
	</section>
</div>
