<script lang="ts">
	import { goto } from '$app/navigation';
	import {
		DEFAULT_PLAN_SPEC,
		DEFAULT_SUSPENDED_GRACE_DAYS,
		type AccountResponse,
		type CreateNodeResponse,
		type NodeStatusResponse,
		type PublicNodeSummary
	} from '@noid-cloud/shared';
	import { ApiError, fetchAccount } from '$lib/api';
	import { getAuthSession, signOut } from '$lib/auth';
	import ActiveNodeView from '$lib/components/ActiveNodeView.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import LaunchView from '$lib/components/LaunchView.svelte';
	import type { ActiveNodeContext } from '$lib/format';
	import { clearAuthSession, sessionState, setAuthState } from '$lib/session-state.svelte';
	import {
		clearActiveNodeSession,
		loadRpcTokenForNode,
		saveActiveNodeSession
	} from '$lib/storage';

	let account = $state<AccountResponse | null>(null);
	let rpcToken = $state<string | null>(null);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let announcement = $state('');
	let notice = $state<string | null>(null);

	let activeConfig = $derived(sessionState.config);
	let activePlanSpec = $derived(activeConfig?.planSpec ?? DEFAULT_PLAN_SPEC);
	let suspendedGraceDays = $derived(
		activeConfig?.suspendedGraceDays ?? DEFAULT_SUSPENDED_GRACE_DAYS
	);

	let activeNodeContext = $derived.by<ActiveNodeContext | null>(() => {
		if (!account?.node) return null;
		return {
			...account.node,
			rpcToken
		};
	});

	function announce(message: string) {
		announcement = '';
		queueMicrotask(() => {
			announcement = message;
		});
	}

	async function handleUnauthorized() {
		try {
			await signOut({ config: sessionState.config ?? undefined });
		} catch {
			// Ignore signOut failures while redirecting to login.
		}
		clearAuthSession();
		account = null;
		rpcToken = null;
		await goto('/login', { replaceState: true });
	}

	async function loadAccountData(token: string) {
		loading = true;
		loadError = null;
		try {
			const res = await fetchAccount(token);
			account = res;
			if (res.node) {
				rpcToken = loadRpcTokenForNode(res.node.nodeId);
			} else {
				clearActiveNodeSession();
				rpcToken = null;
			}
		} catch (err) {
			if (err instanceof ApiError && err.status === 401) {
				await handleUnauthorized();
				return;
			}
			loadError =
				err instanceof ApiError ? err.message : 'Unable to load your account and node status.';
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		let active = true;

		void (async () => {
			try {
				const auth =
					sessionState.ready && sessionState.config
						? {
								config: sessionState.config,
								accessToken: sessionState.accessToken,
								user: sessionState.user
							}
						: await getAuthSession();

				if (!active) return;
				setAuthState(auth.config, auth.accessToken, auth.user);

				if (!auth.accessToken) {
					loading = false;
					await goto('/login', { replaceState: true });
					return;
				}

				await loadAccountData(auth.accessToken);
			} catch (err) {
				if (!active) return;
				loading = false;
				loadError =
					err instanceof ApiError ? err.message : 'Unable to verify authentication session.';
			}
		})();

		return () => {
			active = false;
		};
	});

	function handleLaunched(created: CreateNodeResponse) {
		const summary: PublicNodeSummary = {
			nodeId: created.nodeId,
			rpcUrl: created.rpcUrl,
			status: created.status,
			plan: created.plan,
			paidUntil: created.paidUntil,
			suspendedAt: created.suspendedAt,
			createdAt: created.createdAt,
			updatedAt: created.createdAt
		};
		saveActiveNodeSession({
			nodeId: created.nodeId,
			rpcUrl: created.rpcUrl,
			token: created.token,
			paidUntil: created.paidUntil
		});
		notice = null;
		rpcToken = created.token;
		if (account) {
			account = { ...account, node: summary };
		} else if (sessionState.user) {
			account = { user: sessionState.user, node: summary, billingEvents: [] };
		}
	}

	function handleTokenRotated(newToken: string) {
		if (!account?.node) return;
		saveActiveNodeSession({
			nodeId: account.node.nodeId,
			rpcUrl: account.node.rpcUrl,
			token: newToken,
			paidUntil: account.node.paidUntil
		});
		rpcToken = newToken;
	}

	function handleStatusUpdate(status: NodeStatusResponse) {
		if (!account?.node) return;
		if (
			account.node.status === status.status &&
			account.node.paidUntil === status.paidUntil &&
			account.node.suspendedAt === status.suspendedAt
		) {
			return;
		}
		account = {
			...account,
			node: {
				...account.node,
				status: status.status,
				paidUntil: status.paidUntil,
				suspendedAt: status.suspendedAt
			}
		};
	}

	async function handleRefreshAccount() {
		if (!sessionState.accessToken) {
			await handleUnauthorized();
			return;
		}
		await loadAccountData(sessionState.accessToken);
	}

	async function handleDeleted(message: string) {
		clearActiveNodeSession();
		rpcToken = null;
		notice = message;
		announce(message);
		if (account) {
			account = { ...account, node: null };
		}
		if (sessionState.accessToken) {
			await loadAccountData(sessionState.accessToken);
		}
	}

	async function handleReturnToLaunch(message?: string) {
		clearActiveNodeSession();
		rpcToken = null;
		notice = message ?? null;
		if (message) announce(message);
		await handleRefreshAccount();
	}
</script>

<!-- Centralized polite screen-reader announcer -->
<div class="visually-hidden" aria-live="polite" aria-atomic="true">
	{announcement}
</div>

{#if notice && !activeNodeContext}
	<div
		role="status"
		class="mb-4 flex items-center justify-between gap-3 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm text-zinc-200"
	>
		<span>{notice}</span>
		<button
			type="button"
			onclick={() => (notice = null)}
			aria-label="Dismiss notice"
			class="rounded px-2 py-0.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
		>
			Dismiss
		</button>
	</div>
{/if}

{#if loading}
	<div
		data-testid="console-loading"
		class="flex flex-col items-center justify-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/60 px-6 py-20 text-sm text-zinc-400"
	>
		<Icon name="spinner" class="h-5 w-5 text-emerald-400" />
		<span>Loading your 01 console…</span>
	</div>
{:else if loadError}
	<div
		data-testid="account-load-error"
		role="alert"
		class="space-y-4 rounded-xl border border-rose-500/40 bg-rose-950/35 p-6 text-sm text-rose-100"
	>
		<div class="flex items-start gap-2.5">
			<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
			<span>{loadError}</span>
		</div>
		<button
			type="button"
			onclick={handleRefreshAccount}
			class="inline-flex items-center gap-1.5 rounded-md border border-zinc-600 bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-zinc-100 hover:border-zinc-400 hover:bg-zinc-800"
		>
			<Icon name="refresh" class="h-3.5 w-3.5" />
			<span>Retry</span>
		</button>
	</div>
{:else if activeNodeContext && sessionState.accessToken}
	<ActiveNodeView
		node={activeNodeContext}
		accessToken={sessionState.accessToken}
		billingEvents={account?.billingEvents ?? []}
		planSpec={activePlanSpec}
		{suspendedGraceDays}
		onTokenRotated={handleTokenRotated}
		onDeleted={handleDeleted}
		onStatusUpdate={handleStatusUpdate}
		onReturnToLaunch={handleReturnToLaunch}
		onUnauthorized={handleUnauthorized}
		onAnnounce={announce}
	/>
{:else if sessionState.accessToken}
	<LaunchView
		accessToken={sessionState.accessToken}
		planSpec={activePlanSpec}
		configMockMode={activeConfig?.mockMode ?? false}
		onLaunched={handleLaunched}
		onRefreshAccount={handleRefreshAccount}
		onUnauthorized={handleUnauthorized}
		onAnnounce={announce}
	/>
{/if}
