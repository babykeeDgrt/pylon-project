<script lang="ts">
	import type { NodeStatusResponse } from '@noid-cloud/shared';
	import { ApiError, downloadNodeBackup, triggerBlobDownload } from '$lib/api';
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
		onUnauthorized: () => void;
		onAnnounce: (message: string) => void;
	} = $props();

	let includeWallet = $state(false);
	let backingUp = $state(false);
	let backupError = $state<string | null>(null);
	let backupNotice = $state<string | null>(null);

	let walletAddress = $derived(nodeStatus?.wallet?.address ?? null);
	let walletBalanceRaw = $derived(nodeStatus?.wallet?.balanceMicronoid ?? null);
	let walletStatusLabel = $derived(
		nodeGone || nodeStatus?.status === 'deleted'
			? 'Unavailable'
			: isSuspended
				? 'Sealed while node is suspended'
				: nodeStatus === null || nodeStatus.status === 'provisioning'
					? 'Initializing…'
					: nodeStatus.wallet === undefined
						? 'Unavailable'
						: 'Initializing…'
	);

	async function handleBackup() {
		backingUp = true;
		backupError = null;
		backupNotice = null;
		try {
			const { blob, filename, includesWallet, isEmpty } = await downloadNodeBackup(
				node.nodeId,
				accessToken,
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
			if (err instanceof ApiError && err.status === 401) {
				onUnauthorized();
				return;
			}
			const message =
				err instanceof ApiError ? err.message : 'Failed to download backup archive.';
			backupError = message;
			onAnnounce(message);
		} finally {
			backingUp = false;
		}
	}
</script>

<div class="grid gap-6 lg:grid-cols-2">
	<!-- Node Wallet Card -->
	<section
		class="flex flex-col gap-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="wallet-heading"
	>
		<div class="flex items-start justify-between gap-3">
			<div>
				<h2 id="wallet-heading" class="text-base font-semibold text-zinc-100">Node Wallet</h2>
				<p class="mt-1 text-xs leading-relaxed text-zinc-400">
					Built-in wallet managed inside your dedicated
					<code class="font-mono text-zinc-300">parano1d</code> node volume.
				</p>
			</div>
			<Icon name="wallet" class="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
		</div>

		{#if walletAddress}
			<CopyField
				id="wallet-address-field"
				label="Deposit Address"
				value={walletAddress}
				description="From paranoid_walletStatus"
				valueTestId="wallet-address"
				copyTestId="copy-wallet-address-button"
				copyAriaLabel="Copy node wallet deposit address"
				{onAnnounce}
			/>
		{:else}
			<div class="space-y-1.5">
				<span class="text-xs font-semibold uppercase tracking-wider text-zinc-300">
					Deposit Address
				</span>
				<div
					data-testid="wallet-address"
					class="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2.5 font-mono text-sm text-zinc-400"
				>
					{walletStatusLabel}
				</div>
			</div>
		{/if}

		<!-- Balance Readout (pure BigInt NOID + exact μNOID) -->
		<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-4">
			<p class="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">Balance</p>
			<p
				data-testid="wallet-balance-noid"
				class="mt-1.5 font-mono text-2xl font-semibold tabular-nums text-zinc-50"
			>
				{formatMicronoidAsNoid(walletBalanceRaw)}
			</p>
			<p
				data-testid="wallet-balance-micronoid"
				class="mt-1 font-mono text-xs tabular-nums text-zinc-400"
			>
				{formatMicronoidRaw(walletBalanceRaw)}
			</p>
		</div>

		<!-- Funding callout -->
		<div
			role="note"
			data-testid="wallet-funding-note"
			class="flex items-start gap-2.5 rounded-lg border border-sky-500/35 bg-sky-950/35 p-3.5 text-xs leading-relaxed text-sky-100"
		>
			<Icon name="pulse" class="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
			<p>
				Funding the node's built-in wallet is <strong class="font-semibold text-sky-200">only required</strong>
				if you want the node itself to fund or deploy ABI 3 contracts. dApps using
				<code class="font-mono text-sky-200">paranoid_prepareNativeIntent</code> /
				<code class="font-mono text-sky-200">paranoid_submitTxIntent</code> sign client-side and
				only use <strong class="font-semibold text-sky-200">01</strong> for RPC and broadcast.
			</p>
		</div>
	</section>

	<!-- Backup Archive Card -->
	<section
		class="flex flex-col justify-between gap-4 rounded-xl border border-zinc-800 bg-zinc-900/70 p-5 sm:p-6"
		aria-labelledby="backup-heading"
	>
		<div class="space-y-4">
			<div>
				<h2 id="backup-heading" class="text-base font-semibold text-zinc-100">Backup Archive</h2>
				<p class="mt-1 text-xs leading-relaxed text-zinc-400">
					Downloads a <code class="font-mono text-zinc-300">.tar.gz</code> snapshot containing
					contract journals and receipts using your authenticated account session. Transient sync
					caches and lockfiles (<code class="font-mono text-zinc-300">snapshot-header-staging</code>,
					<code class="font-mono text-zinc-300">snapshot-staging</code>,
					<code class="font-mono text-zinc-300">snapshot-exports</code>,
					<code class="font-mono text-zinc-300">mdbx.lck</code>) are excluded.
				</p>
			</div>

			{#if isSuspended}
				<div
					data-testid="suspended-backup-note"
					role="note"
					class="flex items-start gap-2.5 rounded-lg border border-emerald-500/35 bg-emerald-950/30 p-3.5 text-xs leading-relaxed text-emerald-100"
				>
					<Icon name="lock" class="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
					<p>
						<strong class="font-semibold text-emerald-200">Backup available while suspended.</strong>
						Enabling <code class="font-mono text-emerald-200">?include_wallet=1</code> decrypts
						sealed keys (<code class="font-mono text-emerald-200">wallet.key</code>,
						<code class="font-mono text-emerald-200">p2p_identity.key</code>) in memory directly
						into the archive stream without writing plaintext to disk.
					</p>
				</div>
			{/if}

			<div class="rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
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
						Include wallet &amp; identity keys (<code class="font-mono text-zinc-100">wallet.key</code>,
						<code class="font-mono text-zinc-100">p2p_identity.key</code>)
					</label>
				</div>

				{#if includeWallet}
					<p
						id="include-wallet-warning-text"
						data-testid="include-wallet-warning"
						role="alert"
						class="mt-2.5 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-950/50 p-2.5 text-xs text-amber-100"
					>
						<Icon name="warning" class="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
						<span>
							<strong>Unencrypted spending &amp; identity secrets:</strong> includes
							<code class="font-mono text-amber-200">wallet.key</code> and
							<code class="font-mono text-amber-200">p2p_identity.key</code>. Store this archive
							securely and do not share it.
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
	</section>
</div>
