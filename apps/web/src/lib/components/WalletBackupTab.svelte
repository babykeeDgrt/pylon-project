<script lang="ts">
	import type { NodeStatusResponse } from '@noid-cloud/shared';
	import { ApiError, downloadNodeBackup, triggerBlobDownload } from '$lib/api';
	import { formatBytesCompact } from '$lib/console-helpers';
	import {
		formatMicronoidAsNoid,
		formatMicronoidRaw,
		type ActiveNodeContext
	} from '$lib/format';
	import CopyField from './CopyField.svelte';
	import Icon from './Icon.svelte';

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

	let includeWallet = $state(false);
	let backingUp = $state(false);
	let backupBytes = $state(0);
	let backupError = $state<string | null>(null);
	let backupNotice = $state<string | null>(null);
	let backupAbortController: AbortController | null = null;
	let unmounted = false;

	let walletAddress = $derived(nodeStatus?.wallet?.address ?? null);
	let walletBalanceRaw = $derived(nodeStatus?.wallet?.balanceMicronoid ?? null);
	let walletStatusLabel = $derived(
		nodeGone || nodeStatus?.status === 'deleted'
			? 'Unavailable'
			: isSuspended
				? 'Sealed while suspended'
				: nodeStatus === null || nodeStatus.status === 'provisioning'
					? 'Initializing…'
					: nodeStatus.wallet === undefined
						? 'Unavailable'
						: 'Initializing…'
	);

	$effect(() => {
		return () => {
			unmounted = true;
			backupAbortController?.abort();
		};
	});

	function cancelBackup() {
		backupAbortController?.abort();
	}

	async function handleBackup() {
		const controller = new AbortController();
		backupAbortController = controller;
		backingUp = true;
		backupBytes = 0;
		backupError = null;
		backupNotice = null;
		try {
			const { blob, filename, includesWallet, isEmpty } = await downloadNodeBackup(
				node.nodeId,
				accessToken,
				includeWallet,
				{
					signal: controller.signal,
					onProgress: (loadedBytes) => {
						if (backupAbortController === controller && !controller.signal.aborted) {
							backupBytes = loadedBytes;
						}
					}
				}
			);
			if (controller.signal.aborted) return;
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
			if (err instanceof DOMException && err.name === 'AbortError') {
				if (!unmounted && backupAbortController === controller) {
					const notice = 'Backup download cancelled.';
					backupNotice = notice;
					onAnnounce(notice);
				}
				return;
			}
			if (controller.signal.aborted) return;
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized(accessToken);
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to download backup archive.';
			backupError = message;
			onAnnounce(message);
		} finally {
			if (backupAbortController === controller) {
				backupAbortController = null;
				backingUp = false;
				backupBytes = 0;
			}
		}
	}
</script>

<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
	<!-- Node Wallet Card -->
	<section class="card min-w-0 flex flex-col gap-4 p-4 sm:p-5" aria-labelledby="wallet-heading">
		<div class="flex items-start justify-between gap-3">
			<div>
				<h2 id="wallet-heading" class="text-sm font-semibold text-[var(--text)]">Node Wallet</h2>
				<p class="mt-0.5 text-xs text-[var(--text-muted)]">
					Built-in wallet stored inside your dedicated node volume.
				</p>
			</div>
			<Icon name="wallet" class="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-text)]" />
		</div>

		{#if walletAddress}
			<CopyField
				id="wallet-address-field"
				label="Deposit Address"
				value={walletAddress}
				wrap={true}
				valueTestId="wallet-address"
				copyTestId="copy-wallet-address-button"
				copyAriaLabel="Copy node wallet deposit address"
				{onAnnounce}
			/>
		{:else}
			<div class="space-y-1.5">
				<span class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
					Deposit Address
				</span>
				<div
					data-testid="wallet-address"
					class="inset-box px-3 py-2.5 font-mono text-xs text-[var(--text-muted)]"
				>
					{walletStatusLabel}
				</div>
			</div>
		{/if}

		<!-- Lossless BigInt Balance -->
		<div class="inset-box p-4">
			<p class="text-[11px] font-medium uppercase tracking-wider text-[var(--text-subtle)]">
				Balance
			</p>
			<p
				data-testid="wallet-balance-noid"
				class="mt-1 font-mono text-xl font-semibold tabular-nums text-[var(--text)]"
			>
				{formatMicronoidAsNoid(walletBalanceRaw)}
			</p>
			<p
				data-testid="wallet-balance-micronoid"
				class="mt-0.5 font-mono text-xs tabular-nums text-[var(--text-muted)]"
			>
				{formatMicronoidRaw(walletBalanceRaw)}
			</p>
		</div>

		<p data-testid="wallet-funding-note" class="text-xs leading-relaxed text-[var(--text-subtle)]">
			Only fund this wallet if the node itself deploys contracts; client-signed dApps only broadcast
			via RPC.
		</p>
	</section>

	<!-- Backup Archive Card -->
	<section
		class="card min-w-0 flex flex-col justify-between gap-4 p-4 sm:p-5"
		aria-labelledby="backup-heading"
	>
		<div class="space-y-3.5">
			<div>
				<h2 id="backup-heading" class="text-sm font-semibold text-[var(--text)]">Backup Archive</h2>
				<p class="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">
					Downloads a <code class="font-mono text-[var(--text)]">.tar.gz</code> archive of contract
					journals and receipts.
				</p>
			</div>

			{#if isSuspended}
				<div
					data-testid="suspended-backup-note"
					role="note"
					class="banner banner-emerald justify-start text-xs"
				>
					<Icon name="lock" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<p>
						Backups remain available while suspended. Including keys decrypts directly into the
						download stream without writing plaintext to disk.
					</p>
				</div>
			{/if}

			<div class="inset-box space-y-2.5 p-3.5">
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
						class="mt-0.5 h-4 w-4 rounded-[var(--radius-sm)] border-[var(--border-strong)] bg-[var(--surface)] accent-[var(--amber)]"
					/>
					<label
						for="include-wallet-checkbox"
						class="cursor-pointer text-xs leading-snug text-[var(--text)]"
					>
						Include wallet &amp; identity keys (<code class="font-mono">wallet.key</code>,
						<code class="font-mono">p2p_identity.key</code>)
					</label>
				</div>

				{#if includeWallet}
					<p
						id="include-wallet-warning-text"
						data-testid="include-wallet-warning"
						role="alert"
						class="banner banner-amber justify-start text-xs"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
						<span>
							Unencrypted spending &amp; identity keys (<code class="font-mono">wallet.key</code>,
							<code class="font-mono">p2p_identity.key</code>). Store this archive securely and do
							not share it.
						</span>
					</p>
				{/if}
			</div>

			<details class="inset-box px-3.5 py-2.5">
				<summary
					class="flex cursor-pointer items-center justify-between gap-2 text-xs font-medium text-[var(--text-muted)]"
				>
					<span>Excluded files &amp; details</span>
					<Icon
						name="chevron"
						class="details-chevron h-3.5 w-3.5 text-[var(--text-subtle)] transition-transform"
					/>
				</summary>
				<p class="mt-2.5 border-t border-[var(--border)] pt-2.5 text-xs leading-relaxed text-[var(--text-subtle)]">
					Chain database (<code class="font-mono text-[var(--text-muted)]">mdbx.dat</code>), sync
					staging caches (<code class="font-mono text-[var(--text-muted)]">snapshot-header-staging</code>,
					<code class="font-mono text-[var(--text-muted)]">snapshot-staging</code>,
					<code class="font-mono text-[var(--text-muted)]">snapshot-exports</code>), and lockfiles
					(<code class="font-mono text-[var(--text-muted)]">mdbx.lck</code>) are excluded because
					nodes resync automatically via snapshot.
				</p>
			</details>

			{#if backupNotice}
				<p data-testid="backup-notice" role="status" class="banner banner-sky justify-start text-xs">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{backupNotice}</span>
				</p>
			{/if}

			{#if backupError}
				<p data-testid="backup-error" role="alert" class="banner banner-rose justify-start text-xs">
					<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
					<span>{backupError}</span>
				</p>
			{/if}
		</div>

		<div class="flex items-center gap-2">
			<button
				type="button"
				data-testid="backup-button"
				disabled={backingUp || nodeGone}
				onclick={handleBackup}
				class="btn flex-1 justify-center"
			>
				{#if backingUp}
					<Icon name="spinner" class="h-4 w-4" />
					<span>
						{backupBytes > 0
							? `Downloading… (${formatBytesCompact(backupBytes)})`
							: 'Preparing Backup…'}
					</span>
				{:else}
					<Icon name="download" class="h-4 w-4" />
					<span>Download Backup (.tar.gz)</span>
				{/if}
			</button>
			{#if backingUp}
				<button
					type="button"
					data-testid="cancel-backup-button"
					onclick={cancelBackup}
					class="btn shrink-0"
				>
					Cancel
				</button>
			{/if}
		</div>
	</section>
</div>
