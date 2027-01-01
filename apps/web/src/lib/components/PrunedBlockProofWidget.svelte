<script lang="ts">
	import {
		ApiError,
		fetchPublicIndexerProof,
		fetchPublicIndexerStatus,
		verifyPublicIndexerReceipt,
		type PublicIndexerProofResponse,
		type PublicIndexerStatusResponse,
		type VerifyReceiptResponse
	} from '$lib/api';
	import {
		PRUNING_WINDOW_BLOCKS,
		computePruningHeadroom,
		extractHeaderProof,
		extractProofOpening,
		extractProofReceipts,
		extractProofTx,
		formatIntegerString,
		getIndexerHealthDisplay,
		getIndexerLag,
		getProofWindowBadge,
		toBool,
		truncateHex
	} from '$lib/indexer-helpers';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

	let {
		onAnnounce
	}: {
		onAnnounce?: (message: string) => void;
	} = $props();

	let status = $state<PublicIndexerStatusResponse | null>(null);
	let statusLoading = $state(true);
	let statusError = $state<string | null>(null);

	let queryInput = $state('');
	let proofLoading = $state(false);
	let proofError = $state<string | null>(null);
	let proof = $state<PublicIndexerProofResponse | null>(null);

	let receiptKind = $state<'payment' | 'object'>('payment');
	let receiptHex = $state('');
	let verifyLoading = $state(false);
	let verifyError = $state<string | null>(null);
	let verifyResult = $state<VerifyReceiptResponse | null>(null);

	let healthDisplay = $derived(getIndexerHealthDisplay(status, statusError));
	let indexerLag = $derived(getIndexerLag(status));
	let headroom = $derived(computePruningHeadroom(status));
	let headerProof = $derived(proof ? extractHeaderProof(proof) : null);
	let proofOpening = $derived(proof ? extractProofOpening(proof) : null);
	let proofTx = $derived(proof ? extractProofTx(proof) : null);
	let proofReceipts = $derived(proof ? extractProofReceipts(proof) : []);
	let windowBadge = $derived(proof ? getProofWindowBadge(proof.pruned_on_node_estimate === true) : null);
	let blockBodyAvailable = $derived(
		proof?.body_available !== undefined ? proof.body_available : headerProof?.body_available
	);
	let blockSummaryTxCount = $derived.by(() => {
		if (!proof) return null;
		if (typeof proof.tx_count === 'number') return proof.tx_count;
		if (headerProof?.tx_count !== undefined && headerProof.tx_count !== null) {
			return headerProof.tx_count;
		}
		if (Array.isArray(proof.transactions)) return proof.transactions.length;
		if (Array.isArray(proof.txs)) return proof.txs.length;
		if (proof.block && typeof proof.block.tx_count === 'number') {
			return proof.block.tx_count;
		}
		return null;
	});

	let activeProofAbort: AbortController | null = null;

	async function loadStatus(signal?: AbortSignal) {
		statusLoading = true;
		try {
			const res = await fetchPublicIndexerStatus({ signal });
			if (signal?.aborted) return;
			status = res;
			statusError = null;
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			status = null;
			statusError =
				err instanceof ApiError ? err.message : 'Indexer offline / syncing.';
		} finally {
			if (!signal?.aborted) {
				statusLoading = false;
			}
		}
	}

	$effect(() => {
		const controller = new AbortController();
		void loadStatus(controller.signal);
		return () => {
			controller.abort();
			activeProofAbort?.abort();
		};
	});

	async function handleLookup(event?: SubmitEvent) {
		event?.preventDefault();
		const q = queryInput.trim();
		if (!q) {
			proofError = 'Enter a block height, block hash, txid, or opening hash.';
			proof = null;
			return;
		}
		activeProofAbort?.abort();
		const controller = new AbortController();
		activeProofAbort = controller;

		proofLoading = true;
		proofError = null;
		try {
			const res = await fetchPublicIndexerProof(q, { signal: controller.signal });
			if (controller.signal.aborted) return;
			proof = res;
			const badge = getProofWindowBadge(res.pruned_on_node_estimate === true);
			onAnnounce?.(`Loaded archived proof for ${q}: ${badge.label}.`);
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			proof = null;
			proofError =
				err instanceof ApiError
					? err.message
					: 'Unable to fetch proof from the historical indexer.';
		} finally {
			if (!controller.signal.aborted) {
				proofLoading = false;
			}
		}
	}

	function handleUseFinalizedHeight() {
		if (!status) return;
		const h = String(status.finalized_height ?? '').trim();
		if (!h || h === '-1') return;
		queryInput = h;
		void handleLookup();
	}

	async function handleVerifyReceipt(event: SubmitEvent) {
		event.preventDefault();
		const hex = receiptHex.trim();
		if (!hex) {
			verifyError = 'Paste a portable receipt hex payload to verify.';
			verifyResult = null;
			return;
		}
		verifyLoading = true;
		verifyError = null;
		verifyResult = null;
		try {
			const res = await verifyPublicIndexerReceipt({
				receipt_hex: hex,
				kind: receiptKind
			});
			verifyResult = res;
			onAnnounce?.(
				res.valid
					? 'Portable receipt verified against canonical headers.'
					: 'Portable receipt failed verification.'
			);
		} catch (err) {
			verifyError =
				err instanceof ApiError ? err.message : 'Unable to verify portable receipt.';
		} finally {
			verifyLoading = false;
		}
	}
</script>

<section
	data-testid="pruned-block-proof-widget"
	aria-labelledby="pruned-proof-heading"
	class="card flex flex-col gap-4 p-5"
>
	<!-- Header + Health Pill -->
	<div class="flex flex-wrap items-start justify-between gap-3">
		<div class="min-w-0 space-y-1">
			<div class="flex flex-wrap items-center gap-2">
				<Icon name="shield" class="h-4 w-4 shrink-0 text-[var(--accent-text)]" />
				<h2
					id="pruned-proof-heading"
					class="text-base font-semibold tracking-tight text-[var(--text)]"
				>
					Pruned Block Proof
				</h2>
				<span class="tier-badge">Public Demo</span>
			</div>
			<p class="text-xs text-[var(--text-muted)]">
				Historical blocks, transactions &amp; 699-byte contract openings retained past Parano1d's
				{PRUNING_WINDOW_BLOCKS}-block body pruning window.
			</p>
		</div>

		<div class="flex shrink-0 items-center gap-2">
			<span
				data-testid="indexer-health-pill"
				aria-live="polite"
				class="status-pill tone-{healthDisplay.tone}"
			>
				<span class="dot dot-{healthDisplay.tone}" aria-hidden="true"></span>
				<span>{healthDisplay.label}</span>
			</span>
			<button
				type="button"
				data-testid="indexer-refresh-status"
				onclick={() => loadStatus()}
				disabled={statusLoading}
				aria-label="Refresh indexer status"
				title="Refresh indexer status"
				class="btn btn-ghost icon-btn"
			>
				<Icon name={statusLoading ? 'spinner' : 'refresh'} class="h-3.5 w-3.5" />
			</button>
		</div>
	</div>

	<!-- Compact Indexer Health Readout -->
	{#if statusError}
		<div
			data-testid="indexer-status-error"
			role="status"
			class="banner banner-amber items-center py-2.5 text-xs"
		>
			<div class="flex items-center gap-2">
				<Icon name="warning" class="h-3.5 w-3.5 shrink-0" />
				<span>{statusError}</span>
			</div>
			<span class="font-mono text-[11px] opacity-80">/api/public/indexer/status</span>
		</div>
	{:else}
		<div class="space-y-2.5">
			<dl class="grid grid-cols-2 gap-3 sm:grid-cols-3">
				<div class="inset-box min-w-0 px-3 py-2">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Lag
					</dt>
					<dd
						data-testid="indexer-stat-lag"
						class="mt-0.5 font-mono text-sm font-semibold text-[var(--text)] tabular-nums"
					>
						{indexerLag !== null ? `${formatIntegerString(indexerLag)} blk` : '—'}
					</dd>
				</div>

				<div class="inset-box min-w-0 px-3 py-2">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Headroom
					</dt>
					<dd
						data-testid="indexer-stat-headroom"
						class="mt-0.5 font-mono text-sm font-semibold tabular-nums {headroom !== null &&
						headroom <= 10
							? 'text-[var(--amber-text)]'
							: 'text-[var(--accent-text)]'}"
					>
						{headroom !== null
							? `${formatIntegerString(headroom)} / ${PRUNING_WINDOW_BLOCKS}`
							: '—'}
					</dd>
				</div>

				<div class="inset-box col-span-2 min-w-0 px-3 py-2 sm:col-span-1">
					<dt class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
						Finalized
					</dt>
					<dd
						data-testid="indexer-stat-finalized"
						class="mt-0.5 font-mono text-sm font-semibold text-[var(--text)] tabular-nums"
					>
						{status && String(status.finalized_height) !== '-1'
							? `#${formatIntegerString(status.finalized_height)}`
							: '—'}
					</dd>
				</div>
			</dl>

			{#if status?.counts}
				<div
					data-testid="indexer-counts"
					class="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]"
				>
					<span class="tag font-mono tabular-nums">
						blocks: <strong class="text-[var(--text)]">{formatIntegerString(status.counts.blocks)}</strong>
					</span>
					<span class="tag font-mono tabular-nums">
						txs: <strong class="text-[var(--text)]">{formatIntegerString(status.counts.txs)}</strong>
					</span>
					<span
						class="tag font-mono tabular-nums"
						title="Mempool-only 699-byte contract openings captured before pruning. Zero until a contract transaction is broadcast."
					>
						openings: <strong class="text-[var(--text)]">{formatIntegerString(status.counts.openings)}</strong>
					</span>
					<span
						class="tag font-mono tabular-nums"
						title="Portable payment/object receipts verified through this indexer."
					>
						receipts: <strong class="text-[var(--text)]">{formatIntegerString(status.counts.receipts)}</strong>
					</span>
					<span class="tag font-mono tabular-nums">
						reorgs: <strong class="text-[var(--text)]">{formatIntegerString(status.counts.reorgs)}</strong>
					</span>
					<span
						class="tag font-mono tabular-nums"
						title="Includes the one-time cold-start jump to the active pruning window on boot, plus any downtime longer than {PRUNING_WINDOW_BLOCKS} blocks."
					>
						sync gaps: <strong class="text-[var(--text)]">{formatIntegerString(status.counts.gaps)}</strong>
					</span>
				</div>
				{#if Number(status.counts.gaps) >= 1}
					<p class="text-[11px] text-[var(--text-subtle)]">
						{#if Number(status.counts.gaps) === 1}
							1 sync gap is expected on first boot (cold-start jump to the active {PRUNING_WINDOW_BLOCKS}-block pruning window, not missed live blocks).
						{:else}
							Includes the initial cold-start jump to the active {PRUNING_WINDOW_BLOCKS}-block pruning window plus any later downtime longer than {PRUNING_WINDOW_BLOCKS} blocks.
						{/if}
					</p>
				{/if}
			{/if}

			{#if status?.halted_reason}
				<div role="alert" class="banner banner-rose py-2 text-xs">
					<span><strong>Indexer halted:</strong> {status.halted_reason}</span>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Proof Lookup Form -->
	<form onsubmit={handleLookup} class="space-y-2">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<label for="pruned-proof-query" class="text-xs font-medium text-[var(--text-muted)]">
				Lookup by block height, block hash, txid, or opening hash
			</label>
			{#if status && String(status.finalized_height) !== '-1'}
				<button
					type="button"
					data-testid="indexer-use-finalized"
					onclick={handleUseFinalizedHeight}
					class="btn btn-ghost btn-sm font-mono text-[11px]"
				>
					Try #{formatIntegerString(status.finalized_height)}
				</button>
			{/if}
		</div>

		<div class="flex flex-col gap-2 sm:flex-row">
			<div class="relative min-w-0 flex-1">
				<input
					id="pruned-proof-query"
					data-testid="proof-query-input"
					type="text"
					bind:value={queryInput}
					placeholder="e.g. 12345 or 64-char hex hash / txid / opening_hash"
					autocomplete="off"
					spellcheck="false"
					class="input font-mono text-xs"
				/>
			</div>
			<button
				type="submit"
				data-testid="proof-lookup-submit"
				disabled={proofLoading}
				class="btn btn-primary shrink-0"
			>
				{#if proofLoading}
					<Icon name="spinner" class="h-3.5 w-3.5" />
					<span>Looking up…</span>
				{:else}
					<Icon name="search" class="h-3.5 w-3.5" />
					<span>Lookup Proof</span>
				{/if}
			</button>
		</div>
	</form>

	{#if proofError}
		<div data-testid="proof-lookup-error" role="alert" class="banner banner-rose py-2.5 text-xs">
			<div class="flex items-start gap-2">
				<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
				<span>{proofError}</span>
			</div>
		</div>
	{/if}

	<!-- Proof Result -->
	{#if proof}
		<div data-testid="proof-result" class="inset-box space-y-3.5 p-3.5">
			<div class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-2.5">
				<div class="flex flex-wrap items-center gap-2">
					{#if windowBadge}
						<span
							data-testid="proof-window-badge"
							class="status-pill tone-{windowBadge.tone}"
						>
							<span class="dot dot-{windowBadge.tone}" aria-hidden="true"></span>
							<span>{windowBadge.label}</span>
						</span>
					{/if}
					{#if proof.kind}
						<span class="tag font-mono uppercase">{proof.kind}</span>
					{/if}
				</div>
				{#if headerProof}
					<div class="flex items-center gap-1.5 text-[11px]">
						<span
							class="tag {toBool(headerProof.canonical)
								? 'border-[var(--accent-border)] text-[var(--accent-text)]'
								: 'border-[var(--amber-border)] text-[var(--amber-text)]'}"
						>
							{toBool(headerProof.canonical) ? 'Canonical' : 'Orphaned'}
						</span>
						<span
							class="tag {toBool(headerProof.finalized)
								? 'border-[var(--accent-border)] text-[var(--accent-text)]'
								: ''}"
						>
							{toBool(headerProof.finalized) ? 'Finalized' : 'Tentative'}
						</span>
					</div>
				{/if}
			</div>

			{#if headerProof}
				<div class="space-y-2">
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
						Canonical Header Proof
					</h3>
					<dl class="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
						<div class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2">
							<dt class="text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">Height</dt>
							<dd class="mt-0.5 font-mono font-semibold text-[var(--text)] tabular-nums">
								#{formatIntegerString(headerProof.height)}
							</dd>
						</div>

						<div class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2">
							<dt class="text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">Block Hash</dt>
							<dd class="mt-0.5 font-mono text-[var(--text)]" title={headerProof.hash}>
								{truncateHex(headerProof.hash)}
							</dd>
						</div>

						<div class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2">
							<dt class="text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">Parent Hash</dt>
							<dd class="mt-0.5 font-mono text-[var(--text-muted)]" title={headerProof.parent_hash}>
								{truncateHex(headerProof.parent_hash)}
							</dd>
						</div>

						<div class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2">
							<dt class="text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">State Root</dt>
							<dd class="mt-0.5 font-mono text-[var(--text-muted)]" title={headerProof.state_root ?? undefined}>
								{truncateHex(headerProof.state_root)}
							</dd>
						</div>

						<div class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 sm:col-span-2">
							<dt class="text-[10px] uppercase tracking-wider text-[var(--text-subtle)]">History Terminal</dt>
							<dd class="mt-0.5 break-all font-mono text-[11px] text-[var(--text-muted)]">
								{headerProof.history_terminal ?? '—'}
							</dd>
						</div>
					</dl>
				</div>
			{/if}

			{#if proofTx}
				<div class="space-y-1.5 border-t border-[var(--border)] pt-3">
					<div class="flex flex-wrap items-center justify-between gap-2">
						<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
							Archived Transaction
						</h3>
						<span class="tag font-mono">
							{proofTx.contract_kind ? `contract: ${proofTx.contract_kind}` : 'payment'}
						</span>
					</div>
					<CopyField
						id="proof-txid"
						label="Transaction ID"
						value={proofTx.txid}
						valueTestId="proof-txid-value"
						copyTestId="proof-txid-copy"
						copyAriaLabel="Copy transaction ID"
						{onAnnounce}
					/>
					{#if proofTx.fee_micronoid}
						<p class="font-mono text-[11px] text-[var(--text-muted)]">
							Fee: <span class="text-[var(--text)]">{proofTx.fee_micronoid}</span> micronoid
						</p>
					{/if}
				</div>
			{:else if blockSummaryTxCount !== null}
				<div class="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3 text-xs text-[var(--text-muted)]">
					<span>Archived block summary:</span>
					<span class="tag font-mono tabular-nums">
						{formatIntegerString(blockSummaryTxCount)} tx{blockSummaryTxCount === 1 ? '' : 's'}
					</span>
					{#if blockBodyAvailable !== undefined}
						<span class="tag">
							{toBool(blockBodyAvailable) ? 'Body archived' : 'Header only'}
						</span>
					{/if}
				</div>
			{/if}

			{#if proofOpening}
				<div
					data-testid="proof-opening-section"
					class="space-y-2.5 border-t border-[var(--border)] pt-3"
				>
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
						Captured Contract Opening
					</h3>
					<CopyField
						id="proof-opening-hash"
						label="Opening Hash"
						value={proofOpening.opening_hash}
						valueTestId="proof-opening-hash-value"
						copyTestId="proof-opening-hash-copy"
						copyAriaLabel="Copy opening hash"
						{onAnnounce}
					/>
					<CopyField
						id="proof-opening-hex"
						label="contract_opening_hex"
						description={`${Math.floor(proofOpening.contract_opening_hex.length / 2)} bytes`}
						value={proofOpening.contract_opening_hex}
						valueTestId="proof-opening-hex-value"
						copyTestId="proof-opening-hex-copy"
						copyAriaLabel="Copy contract opening hex"
						wrap={true}
						{onAnnounce}
					/>
				</div>
			{/if}

			{#if proofReceipts.length > 0}
				<div class="space-y-1.5 border-t border-[var(--border)] pt-3">
					<h3 class="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
						Stored Portable Receipts ({proofReceipts.length})
					</h3>
					<div class="space-y-1">
						{#each proofReceipts as receipt (receipt.receipt_hash)}
							<div class="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 font-mono text-[11px]">
								<span class="text-[var(--text-muted)]" title={receipt.receipt_hash}>
									{truncateHex(receipt.receipt_hash, 12, 10)}
								</span>
								<span class="flex items-center gap-1.5">
									{#if receipt.receipt_kind}
										<span class="tag text-[10px] uppercase">{receipt.receipt_kind}</span>
									{/if}
									<span class="status-pill text-[10px] tone-{toBool(receipt.valid) ? 'emerald' : 'rose'}">
										{toBool(receipt.valid) ? 'Valid' : 'Invalid'}
									</span>
								</span>
							</div>
						{/each}
					</div>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Optional Collapsible Portable Receipt Verifier -->
	<details class="rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--surface-inset)]">
		<summary class="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--text)]">
			<span class="flex items-center gap-2">
				<Icon name="chevron" class="details-chevron h-3.5 w-3.5 transition-transform duration-150" />
				<span>Verify Portable Receipt</span>
			</span>
			<span class="font-mono text-[10px] text-[var(--text-subtle)]">POST /api/public/indexer/receipts/verify</span>
		</summary>

		<form
			onsubmit={handleVerifyReceipt}
			class="space-y-3 border-t border-[var(--border)] px-3.5 py-3"
		>
			<div class="flex flex-col gap-2 sm:flex-row sm:items-center">
				<label for="receipt-kind-select" class="text-xs text-[var(--text-muted)] shrink-0">
					Receipt kind
				</label>
				<select
					id="receipt-kind-select"
					data-testid="receipt-kind-select"
					bind:value={receiptKind}
					class="select sm:max-w-[10rem]"
				>
					<option value="payment">Payment</option>
					<option value="object">Object</option>
				</select>
			</div>

			<div class="space-y-1">
				<label for="receipt-hex-input" class="text-xs text-[var(--text-muted)]">
					Receipt hex payload
				</label>
				<textarea
					id="receipt-hex-input"
					data-testid="receipt-hex-input"
					rows={3}
					bind:value={receiptHex}
					placeholder="Paste exported portable receipt hex…"
					spellcheck="false"
					class="textarea"
				></textarea>
			</div>

			<div class="flex items-center justify-end gap-2">
				<button
					type="submit"
					data-testid="receipt-verify-submit"
					disabled={verifyLoading}
					class="btn btn-primary btn-sm"
				>
					{#if verifyLoading}
						<Icon name="spinner" class="h-3.5 w-3.5" />
						<span>Verifying…</span>
					{:else}
						<Icon name="check" class="h-3.5 w-3.5" />
						<span>Verify Receipt</span>
					{/if}
				</button>
			</div>

			{#if verifyError}
				<div data-testid="receipt-verify-error" role="alert" class="banner banner-rose py-2 text-xs">
					<span>{verifyError}</span>
				</div>
			{/if}

			{#if verifyResult}
				<div
					data-testid="receipt-verify-result"
					class="rounded-[var(--radius-sm)] border p-2.5 text-xs {verifyResult.valid
						? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
						: 'border-[var(--rose-border)] bg-[var(--rose-soft)] text-[var(--rose-text)]'}"
				>
					<div class="flex flex-wrap items-center justify-between gap-2">
						<span class="font-semibold">
							{verifyResult.valid ? 'Receipt valid against canonical header' : 'Receipt invalid'}
						</span>
						{#if verifyResult.receipt_hash}
							<span class="font-mono text-[11px] opacity-85" title={verifyResult.receipt_hash}>
								{truncateHex(verifyResult.receipt_hash)}
							</span>
						{/if}
					</div>
					{#if verifyResult.header}
						<p class="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
							Header #{formatIntegerString(verifyResult.header.height)} · {truncateHex(verifyResult.header.hash)}
						</p>
					{/if}
				</div>
			{/if}
		</form>
	</details>
</section>
