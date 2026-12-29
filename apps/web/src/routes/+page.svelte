<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import {
		DEFAULT_PLAN_SPEC,
		DEFAULT_SUSPENDED_GRACE_DAYS,
		type AccountResponse,
		type CreateNodeResponse,
		type NodeStatusResponse,
		type PublicNodeSummary,
		type SharedApiKeySummary,
		type SharedPoolStatusResponse
	} from '@noid-cloud/shared';
	import {
		ApiError,
		fetchAccount,
		fetchNodeStatus,
		fetchSharedPoolStatus,
		listSharedApiKeys
	} from '$lib/api';
	import { getAuthSession, refreshAuthSession, signOut } from '$lib/auth';
	import ActiveNodeView from '$lib/components/ActiveNodeView.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import LaunchView from '$lib/components/LaunchView.svelte';
	import OverviewView from '$lib/components/OverviewView.svelte';
	import PlansBillingView from '$lib/components/PlansBillingView.svelte';
	import PylonLogo from '$lib/components/PylonLogo.svelte';
	import RpcPlaygroundTab from '$lib/components/RpcPlaygroundTab.svelte';
	import SharedRpcPoolView from '$lib/components/SharedRpcPoolView.svelte';
	import type { ConsoleView, PlaygroundTarget } from '$lib/console-helpers';
	import type { ActiveNodeContext } from '$lib/format';
	import { clearAuthSession, sessionState, setAuthState } from '$lib/session-state.svelte';
	import {
		clearActiveNodeSession,
		clearSharedApiKey,
		loadRpcTokenForNode,
		loadSharedApiKeyRecord,
		saveActiveNodeSession,
		saveSharedApiKey
	} from '$lib/storage';

	const POOL_POLL_INTERVAL_MS = 10_000;
	const NODE_POLL_INTERVAL_MS = 5_000;

	const VIEW_META: Record<ConsoleView, { group: string; title: string; tier?: 'Pro' | 'Premium' }> = {
		overview: { group: 'Platform', title: 'Overview' },
		'rpc-api': { group: 'Services', title: 'RPC API', tier: 'Pro' },
		dedicated: { group: 'Services', title: 'Dedicated Node', tier: 'Premium' },
		playground: { group: 'Developers', title: 'Playground' },
		plans: { group: 'Account', title: 'Plans & Billing' }
	};

	let activeView = $state<ConsoleView>('overview');
	let playgroundTarget = $state<PlaygroundTarget>('rpc-api');
	let drawerOpen = $state(false);
	let mobileMenuBtn = $state<HTMLButtonElement | undefined>(undefined);
	let signingOut = $state(false);

	let account = $state<AccountResponse | null>(null);
	let rpcToken = $state<string | null>(null);
	let storedSharedApiKey = $state<string | null>(null);
	let storedSharedKeyId = $state<string | null>(null);
	let playgroundTargetKeyNotice = $state<string | null>(null);
	let loadedUserId = $state<string | null>(null);
	let authBootDone = $state(false);
	let loading = $state(true);
	let loadError = $state<string | null>(null);
	let announcement = $state('');
	let notice = $state<string | null>(null);

	// Shared RPC pool & API keys (single source of truth across sidebar, Overview, RPC API, Plans)
	let poolStatus = $state<SharedPoolStatusResponse | null>(null);
	let poolError = $state<string | null>(null);
	let poolRefreshing = $state(false);
	let sharedKeys = $state<SharedApiKeySummary[]>([]);
	let keysLoading = $state(false);
	let keysLoadedOnce = $state(false);
	let keysError = $state<string | null>(null);

	// Dedicated node live polling (single source of truth across sidebar, Overview, Dedicated, Playground, Plans)
	let nodeStatus = $state<NodeStatusResponse | null>(null);
	let statusError = $state<string | null>(null);
	let nodeGone = $state(false);
	let nodeGoneReason = $state('');

	let activeConfig = $derived(sessionState.config);
	let activePlanSpec = $derived(activeConfig?.planSpec ?? DEFAULT_PLAN_SPEC);
	let suspendedGraceDays = $derived(
		activeConfig?.suspendedGraceDays ?? DEFAULT_SUSPENDED_GRACE_DAYS
	);
	let currentMeta = $derived(VIEW_META[activeView]);

	let activeNodeContext = $derived.by<ActiveNodeContext | null>(() => {
		if (!account?.node) return null;
		return {
			...account.node,
			rpcToken
		};
	});

	let activeKeysCount = $derived(
		keysLoadedOnce ? sharedKeys.filter((k) => k.revokedAt === null).length : null
	);

	let poolDotClass = $derived.by(() => {
		if (!poolStatus) return 'dot-zinc';
		switch (poolStatus.status) {
			case 'healthy':
				return 'dot-emerald';
			case 'syncing':
				return 'dot-sky';
			case 'degraded':
				return 'dot-amber';
			case 'unavailable':
				return 'dot-rose';
		}
	});

	let nodeDotClass = $derived.by(() => {
		if (!account?.node || nodeGone) return 'dot-zinc';
		const effective = nodeStatus?.status ?? account.node.status;
		if (effective === 'suspended') return 'dot-amber';
		if (effective === 'deleted') return 'dot-zinc';
		if (effective === 'provisioning') return 'dot-amber';
		if (nodeStatus?.synced) return 'dot-emerald';
		return 'dot-sky';
	});

	let sidebarTipLabel = $derived.by(() => {
		if (!poolStatus) return poolError ? 'Tip unavailable' : 'Checking tip…';
		if (poolStatus.highestTip !== null) return `Tip #${poolStatus.highestTip.toLocaleString()}`;
		switch (poolStatus.status) {
			case 'healthy':
				return 'RPC API healthy';
			case 'syncing':
				return 'RPC API syncing';
			case 'degraded':
				return 'RPC API degraded';
			case 'unavailable':
				return 'RPC API unavailable';
		}
	});

	let userEmail = $derived(sessionState.user?.email ?? 'Signed in');
	let userInitial = $derived(userEmail.trim().charAt(0).toUpperCase() || 'U');

	function announce(message: string) {
		announcement = '';
		queueMicrotask(() => {
			announcement = message;
		});
	}

	const VALID_VIEWS = new Set<ConsoleView>([
		'overview',
		'rpc-api',
		'dedicated',
		'playground',
		'plans'
	]);

	function parseViewFromHash(hash: string): ConsoleView | null {
		const normalized = hash.replace(/^#/, '').trim();
		return VALID_VIEWS.has(normalized as ConsoleView) ? (normalized as ConsoleView) : null;
	}

	function syncViewFromHash() {
		if (typeof window === 'undefined') return;
		const parsed = parseViewFromHash(window.location.hash);
		if (parsed) {
			activeView = parsed;
		} else if (!window.location.hash || window.location.hash === '#') {
			activeView = 'overview';
		}
	}

	function navigate(view: ConsoleView, target?: PlaygroundTarget) {
		if (target) {
			playgroundTarget = target;
		}
		activeView = view;
		drawerOpen = false;
		if (typeof window !== 'undefined') {
			const nextHash = view === 'overview' ? '' : `#${view}`;
			if (window.location.hash !== nextHash && !(nextHash === '' && window.location.hash === '')) {
				window.location.hash = nextHash;
			}
		}
	}

	function closeDrawer(restoreFocus = false) {
		if (!drawerOpen) return;
		drawerOpen = false;
		if (restoreFocus) {
			queueMicrotask(() => mobileMenuBtn?.focus());
		}
	}

	function handleWindowKeydown(event: KeyboardEvent) {
		if (event.key === 'Escape' && drawerOpen) {
			event.preventDefault();
			closeDrawer(true);
		}
	}

	let unauthorizedHandling: Promise<'refreshed' | 'transient_error' | 'signed_out'> | null = null;
	let lastRefreshToken: string | null = null;
	let lastRefreshAtMs = 0;

	function resetConsoleState() {
		accountRequestSeq++;
		lastRefreshToken = null;
		lastRefreshAtMs = 0;
		account = null;
		rpcToken = null;
		storedSharedApiKey = null;
		storedSharedKeyId = null;
		playgroundTargetKeyNotice = null;
		nodeStatus = null;
		statusError = null;
		nodeGone = false;
		nodeGoneReason = '';
		poolStatus = null;
		poolError = null;
		poolRefreshing = false;
		sharedKeys = [];
		keysLoading = false;
		keysLoadedOnce = false;
		keysError = null;
		notice = null;
		loadError = null;
	}

	/**
	 * Attempts to refresh the active session before logging out so stale tokens or
	 * transient Supabase errors never unexpectedly kick the user to `/login`.
	 */
	async function handleUnauthorized(
		failedToken?: string,
		options?: { suppressNotice?: boolean }
	): Promise<'refreshed' | 'transient_error' | 'signed_out'> {
		if (unauthorizedHandling) {
			return unauthorizedHandling;
		}

		const currentToken = sessionState.accessToken;
		if (failedToken && currentToken && currentToken !== failedToken) {
			return 'refreshed';
		}

		const tokenToCheck = failedToken ?? currentToken;
		const justRefreshedSameToken =
			tokenToCheck !== null &&
			tokenToCheck === lastRefreshToken &&
			Date.now() - lastRefreshAtMs < 10_000;

		const task = (async (): Promise<'refreshed' | 'transient_error' | 'signed_out'> => {
			if (!justRefreshedSameToken) {
				const refreshed = await refreshAuthSession({
					config: sessionState.config ?? undefined
				});
				if (refreshed.status === 'refreshed') {
					lastRefreshToken = refreshed.session.accessToken;
					lastRefreshAtMs = Date.now();
					setAuthState(
						refreshed.config,
						refreshed.session.accessToken,
						refreshed.session.user
					);
					return 'refreshed';
				}
				if (refreshed.status === 'transient_error') {
					if (!options?.suppressNotice) {
						const msg =
							'Temporarily unable to verify your session. Keeping you signed in — please retry in a moment.';
						notice = msg;
						announce(msg);
					}
					return 'transient_error';
				}
			}

			try {
				await signOut({ config: sessionState.config ?? undefined, scope: 'local' });
			} catch {
				// Ignore signOut failures while redirecting to login.
			}
			clearAuthSession();
			clearActiveNodeSession();
			clearSharedApiKey();
			resetConsoleState();
			loadedUserId = null;
			await goto('/login', { replaceState: true });
			return 'signed_out';
		})();

		unauthorizedHandling = task;
		try {
			return await task;
		} finally {
			if (unauthorizedHandling === task) {
				unauthorizedHandling = null;
			}
		}
	}

	let accountRequestSeq = 0;
	let initialBootStarted = false;

	async function loadAccountData(token: string, retriedAfterRefresh = false) {
		const seq = ++accountRequestSeq;
		loading = true;
		loadError = null;
		try {
			const res = await fetchAccount(token);
			if (seq !== accountRequestSeq) return;
			account = res;
			if (res.node) {
				rpcToken = loadRpcTokenForNode(res.node.nodeId);
				nodeGone = false;
				nodeGoneReason = '';
			} else {
				clearActiveNodeSession();
				rpcToken = null;
				nodeStatus = null;
				statusError = null;
				nodeGone = false;
				nodeGoneReason = '';
			}
		} catch (err) {
			if (seq !== accountRequestSeq) return;
			if (err instanceof ApiError && err.status === 401) {
				const outcome = await handleUnauthorized(token, { suppressNotice: true });
				if (seq !== accountRequestSeq) return;
				if (outcome === 'refreshed' && !retriedAfterRefresh && sessionState.accessToken) {
					await loadAccountData(sessionState.accessToken, true);
					return;
				}
				if (outcome !== 'signed_out') {
					notice = null;
					const msg =
						'Temporarily unable to verify your session. Please retry in a moment.';
					loadError = msg;
					announce(msg);
				}
				return;
			}
			loadError =
				err instanceof ApiError ? err.message : 'Unable to load your account and node status.';
		} finally {
			if (seq === accountRequestSeq) {
				loading = false;
			}
		}
	}

	async function loadPoolStatus(signal?: AbortSignal, isManual = false) {
		const token = sessionState.accessToken;
		if (!token) return;
		if (isManual) poolRefreshing = true;
		try {
			const res = await fetchSharedPoolStatus(token, { signal });
			if (signal?.aborted) return;
			poolStatus = res;
			poolError = null;
			if (isManual) {
				const tipText =
					res.highestTip !== null ? ` Tip #${res.highestTip.toLocaleString()}.` : '';
				announce(`RPC API status updated: ${res.status}.${tipText}`);
			}
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (err instanceof ApiError && err.status === 401) {
				void handleUnauthorized(token);
				return;
			}
			poolError = err instanceof ApiError ? err.message : 'Unable to refresh RPC API status.';
		} finally {
			if (isManual && !signal?.aborted) poolRefreshing = false;
		}
	}

	async function loadKeys(signal?: AbortSignal) {
		const token = sessionState.accessToken;
		if (!token) return;
		keysLoading = true;
		keysError = null;
		try {
			const res = await listSharedApiKeys(token, { signal });
			if (signal?.aborted) return;
			sharedKeys = res.keys;
			keysLoadedOnce = true;
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (err instanceof ApiError && err.status === 401) {
				void handleUnauthorized(token);
				return;
			}
			keysError = err instanceof ApiError ? err.message : 'Unable to load API keys.';
		} finally {
			if (!signal?.aborted) keysLoading = false;
		}
	}

	async function pollDedicatedStatus(nodeId: string, token: string, signal?: AbortSignal) {
		if (nodeGone) return;
		try {
			const res = await fetchNodeStatus(nodeId, token, { signal });
			if (signal?.aborted) return;
			nodeStatus = res;
			statusError = null;

			if (
				account?.node &&
				account.node.nodeId === nodeId &&
				(account.node.status !== res.status ||
					account.node.paidUntil !== res.paidUntil ||
					account.node.suspendedAt !== res.suspendedAt)
			) {
				account = {
					...account,
					node: {
						...account.node,
						status: res.status,
						paidUntil: res.paidUntil,
						suspendedAt: res.suspendedAt
					}
				};
			}

			if (res.status === 'deleted') {
				nodeGone = true;
				nodeGoneReason = 'This node has been deleted and its volume removed.';
				announce('Node has been deleted.');
			}
		} catch (err) {
			if (err instanceof DOMException && err.name === 'AbortError') return;
			if (err instanceof ApiError && err.status === 404) {
				nodeGone = true;
				nodeGoneReason = 'This node is no longer available (it may have been deleted).';
				statusError = null;
				nodeStatus = nodeStatus ? { ...nodeStatus, status: 'deleted', synced: false } : null;
				if (account?.node && account.node.nodeId === nodeId && account.node.status !== 'deleted') {
					account = {
						...account,
						node: { ...account.node, status: 'deleted' }
					};
				}
				announce('Node not found. It was deleted.');
				return;
			}
			if (err instanceof ApiError && err.status === 401) {
				void handleUnauthorized(token);
				return;
			}
			statusError = err instanceof ApiError ? err.message : 'Unable to refresh node status.';
		}
	}

	// Initial auth & account load (runs once so token refreshes never unmount active views)
	$effect(() => {
		if (initialBootStarted) return;
		initialBootStarted = true;
		let active = true;
		syncViewFromHash();

		void (async () => {
			try {
				const existing = untrack(() =>
					sessionState.ready && sessionState.config
						? {
								config: sessionState.config,
								accessToken: sessionState.accessToken,
								user: sessionState.user
							}
						: null
				);
				const auth = existing ?? (await getAuthSession());

				if (!active) return;
				setAuthState(auth.config, auth.accessToken, auth.user);
				authBootDone = true;

				if (!auth.accessToken || !auth.user) {
					clearActiveNodeSession();
					clearSharedApiKey();
					resetConsoleState();
					loadedUserId = null;
					loading = false;
					await goto('/login', { replaceState: true });
					return;
				}

				loadedUserId = auth.user.id;
				const storedRecord = loadSharedApiKeyRecord(auth.user.id);
				storedSharedApiKey = storedRecord?.secret ?? null;
				storedSharedKeyId = storedRecord?.keyId ?? null;

				await loadAccountData(auth.accessToken);
			} catch (err) {
				if (!active) return;
				authBootDone = true;
				loading = false;
				loadError =
					err instanceof ApiError ? err.message : 'Unable to verify authentication session.';
			}
		})();

		return () => {
			active = false;
		};
	});

	// React to cross-tab SIGNED_OUT or user identity switches emitted by +layout.svelte
	$effect(() => {
		if (!authBootDone) return;
		const token = sessionState.accessToken;
		const userId = sessionState.user?.id ?? null;

		if (!token || !userId) {
			untrack(() => {
				clearActiveNodeSession();
				clearSharedApiKey();
				resetConsoleState();
				loadedUserId = null;
				loading = false;
			});
			void goto('/login', { replaceState: true });
			return;
		}

		if (loadedUserId !== null && userId !== loadedUserId) {
			untrack(() => {
				clearActiveNodeSession();
				clearSharedApiKey();
				resetConsoleState();
				loadedUserId = userId;
				const nextRecord = loadSharedApiKeyRecord(userId);
				storedSharedApiKey = nextRecord?.secret ?? null;
				storedSharedKeyId = nextRecord?.keyId ?? null;
				void loadAccountData(token);
			});
		}
	});

	// Shared RPC pool polling (10s) + initial API keys load
	$effect(() => {
		const token = sessionState.accessToken;
		if (!token) return;
		const controller = new AbortController();

		void loadPoolStatus(controller.signal);
		void loadKeys(controller.signal);

		const timer = setInterval(() => {
			void loadPoolStatus(controller.signal);
		}, POOL_POLL_INTERVAL_MS);

		return () => {
			controller.abort();
			clearInterval(timer);
		};
	});

	// Dedicated node status polling (5s)
	$effect(() => {
		const nodeId = account?.node?.nodeId;
		const token = sessionState.accessToken;
		if (!nodeId || !token || nodeGone) return;
		const controller = new AbortController();

		let pollInFlight = true;
		void pollDedicatedStatus(nodeId, token, controller.signal).finally(() => {
			pollInFlight = false;
		});
		const timer = setInterval(() => {
			if (!nodeGone && !pollInFlight) {
				pollInFlight = true;
				void pollDedicatedStatus(nodeId, token, controller.signal).finally(() => {
					pollInFlight = false;
				});
			}
		}, NODE_POLL_INTERVAL_MS);

		return () => {
			controller.abort();
			clearInterval(timer);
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
			allowedOrigins: [],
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
		nodeStatus = null;
		statusError = null;
		nodeGone = false;
		nodeGoneReason = '';
		if (account) {
			account = { ...account, node: summary };
		} else if (sessionState.user) {
			account = { user: sessionState.user, node: summary, billingEvents: [] };
		}
		navigate('dedicated');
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

	function handleNodeUpdated(updated: PublicNodeSummary) {
		if (!account) return;
		account = { ...account, node: updated };
	}

	function handleSharedApiKeyChange(secret: string | null, keyId?: string | null) {
		const trimmed = secret?.trim() ?? '';
		const userId = sessionState.user?.id;
		if (trimmed.length > 0 && userId) {
			const resolvedKeyId =
				keyId !== undefined
					? keyId
					: trimmed === storedSharedApiKey
						? storedSharedKeyId
						: null;
			saveSharedApiKey({ userId, keyId: resolvedKeyId, secret: trimmed });
			storedSharedApiKey = trimmed;
			storedSharedKeyId = resolvedKeyId;
			playgroundTargetKeyNotice = null;
		} else {
			clearSharedApiKey();
			storedSharedApiKey = null;
			storedSharedKeyId = null;
		}
	}

	function handleSharedKeyCreated(key: SharedApiKeySummary, secret: string) {
		handleSharedApiKeyChange(secret, key.id);
	}

	function handleTestInPlayground(options?: { secret?: string; key?: SharedApiKeySummary }) {
		if (options?.secret) {
			handleSharedApiKeyChange(options.secret, options.key?.id ?? null);
			playgroundTargetKeyNotice = null;
		} else if (options?.key) {
			if (storedSharedKeyId !== null && storedSharedKeyId === options.key.id) {
				playgroundTargetKeyNotice = null;
			} else {
				handleSharedApiKeyChange(null);
				playgroundTargetKeyNotice = `Secret for "${options.key.label}" (${options.key.keyPrefix}…) is not cached in this browser tab. Paste its pyl_sk_… secret below to test it.`;
			}
		} else {
			playgroundTargetKeyNotice = null;
		}
		navigate('playground', 'rpc-api');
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
		nodeStatus = null;
		statusError = null;
		nodeGone = false;
		nodeGoneReason = '';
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
		nodeStatus = null;
		statusError = null;
		nodeGone = false;
		nodeGoneReason = '';
		notice = message ?? null;
		if (message) announce(message);
		await handleRefreshAccount();
	}

	async function handleSignOut() {
		signingOut = true;
		try {
			await signOut({ config: sessionState.config ?? undefined });
		} finally {
			clearAuthSession();
			clearActiveNodeSession();
			clearSharedApiKey();
			resetConsoleState();
			loadedUserId = null;
			signingOut = false;
			await goto('/login', { replaceState: true });
		}
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} onhashchange={syncViewFromHash} />

<!-- Centralized polite screen-reader announcer -->
<div class="visually-hidden" aria-live="polite" aria-atomic="true">
	{announcement}
</div>

<div class="app-shell">
	{#if drawerOpen}
		<button
			type="button"
			tabindex="-1"
			aria-label="Close navigation menu"
			class="fixed inset-0 z-30 border-0 bg-black/65 lg:hidden"
			onclick={() => closeDrawer(true)}
		></button>
	{/if}

	<!-- Left Rail Sidebar -->
	<aside
		id="console-sidebar"
		aria-label="Primary navigation"
		class="fixed inset-y-0 left-0 z-40 flex w-[256px] flex-col gap-5 border-r px-3 py-3.5 transition-transform duration-150 lg:sticky lg:top-0 lg:z-30 lg:h-screen lg:translate-x-0 {drawerOpen
			? 'translate-x-0 shadow-2xl shadow-black/70'
			: '-translate-x-full max-lg:invisible'}"
		style="background: var(--sidebar-bg); border-color: var(--border);"
	>
		<div class="flex items-center justify-between gap-2 px-1.5 pt-0.5">
			<button
				type="button"
				onclick={() => navigate('overview')}
				class="inline-flex items-center gap-2.5 rounded-[var(--radius-sm)] text-left"
				aria-label="Pylon Overview"
			>
				<PylonLogo size={26} />
				<span class="text-[15px] font-semibold tracking-tight text-zinc-100">Pylon</span>
			</button>

			<button
				type="button"
				class="btn btn-ghost icon-btn lg:hidden"
				onclick={() => closeDrawer(true)}
				aria-label="Close navigation menu"
			>
				<Icon name="x" class="h-4 w-4" />
			</button>
		</div>

		<nav class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto" aria-label="Console views">
			<!-- Platform -->
			<div class="flex flex-col gap-1">
				<span class="px-2 pb-1 text-[11px] font-medium text-zinc-500">Platform</span>
				<button
					type="button"
					data-testid="nav-overview"
					aria-current={activeView === 'overview' ? 'page' : undefined}
					onclick={() => navigate('overview')}
					class="nav-item"
				>
					<span class="flex min-w-0 items-center gap-2">
						<Icon name="home" class="h-4 w-4 shrink-0" />
						<span class="truncate">Overview</span>
					</span>
				</button>
			</div>

			<!-- Services -->
			<div class="flex flex-col gap-1">
				<span class="px-2 pb-1 text-[11px] font-medium text-zinc-500">Services</span>
				<button
					type="button"
					data-testid="section-shared-pool"
					aria-current={activeView === 'rpc-api' ? 'page' : undefined}
					onclick={() => navigate('rpc-api')}
					class="nav-item"
				>
					<span class="flex min-w-0 items-center gap-2">
						<Icon name="zap" class="h-4 w-4 shrink-0" />
						<span class="truncate">RPC API</span>
					</span>
					<span class="flex shrink-0 items-center gap-1.5">
						<span class="tier-badge">Pro</span>
						<span class="dot {poolDotClass}" aria-hidden="true"></span>
					</span>
				</button>

				<button
					type="button"
					data-testid="section-dedicated"
					aria-current={activeView === 'dedicated' ? 'page' : undefined}
					onclick={() => navigate('dedicated')}
					class="nav-item"
				>
					<span class="flex min-w-0 items-center gap-2">
						<Icon name="server" class="h-4 w-4 shrink-0" />
						<span class="truncate">Dedicated Node</span>
					</span>
					<span class="flex shrink-0 items-center gap-1.5">
						<span class="tier-badge tier-badge-premium">Premium</span>
						<span class="dot {nodeDotClass}" aria-hidden="true"></span>
					</span>
				</button>
			</div>

			<!-- Developers -->
			<div class="flex flex-col gap-1">
				<span class="px-2 pb-1 text-[11px] font-medium text-zinc-500">Developers</span>
				<button
					type="button"
					data-testid="nav-playground"
					aria-current={activeView === 'playground' ? 'page' : undefined}
					onclick={() => navigate('playground')}
					class="nav-item"
				>
					<span class="flex min-w-0 items-center gap-2">
						<Icon name="terminal" class="h-4 w-4 shrink-0" />
						<span class="truncate">Playground</span>
					</span>
				</button>
			</div>

			<!-- Account -->
			<div class="flex flex-col gap-1">
				<span class="px-2 pb-1 text-[11px] font-medium text-zinc-500">Account</span>
				<button
					type="button"
					data-testid="nav-plans"
					aria-current={activeView === 'plans' ? 'page' : undefined}
					onclick={() => navigate('plans')}
					class="nav-item"
				>
					<span class="flex min-w-0 items-center gap-2">
						<Icon name="layers" class="h-4 w-4 shrink-0" />
						<span class="truncate">Plans &amp; Billing</span>
					</span>
				</button>
			</div>
		</nav>

		<!-- Sidebar Footer -->
		<div class="flex flex-col gap-2.5 border-t pt-3" style="border-color: var(--border);">
			<div
				class="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-xs"
				style="background: var(--surface-inset); border-color: var(--border); color: var(--text-muted);"
			>
				<span class="flex min-w-0 items-center gap-2">
					<span class="dot {poolDotClass}" aria-hidden="true"></span>
					<span data-testid="sidebar-network-tip" class="truncate font-mono tabular-nums">
						{sidebarTipLabel}
					</span>
				</span>
			</div>

			{#if sessionState.user}
				<div class="flex items-center justify-between gap-2 px-1">
					<div class="flex min-w-0 items-center gap-2">
						<span
							class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold text-zinc-100"
							style="background: var(--surface); border-color: var(--border-strong);"
							aria-hidden="true"
						>
							{userInitial}
						</span>
						<span
							data-testid="header-user-email"
							class="truncate text-xs"
							style="color: var(--text-muted);"
							title={userEmail}
						>
							{userEmail}
						</span>
					</div>
					<button
						type="button"
						data-testid="sign-out-button"
						disabled={signingOut}
						onclick={handleSignOut}
						aria-label={signingOut ? 'Signing out' : 'Sign Out'}
						title={signingOut ? 'Signing out…' : 'Sign Out'}
						class="btn btn-ghost icon-btn shrink-0"
					>
						<Icon name={signingOut ? 'spinner' : 'log-out'} class="h-3.5 w-3.5" />
					</button>
				</div>
			{/if}
		</div>
	</aside>

	<!-- Workspace Column -->
	<div class="flex min-h-screen min-w-0 flex-col">
		<!-- Sticky Context Topbar -->
		<header
			class="sticky top-0 z-20 flex h-[52px] items-center justify-between gap-3 border-b px-4 backdrop-blur-md lg:px-6"
			style="background: var(--topbar-bg); border-color: var(--border);"
		>
			<div class="flex min-w-0 items-center gap-2.5">
				<button
					bind:this={mobileMenuBtn}
					type="button"
					class="btn btn-ghost icon-btn lg:hidden"
					aria-controls="console-sidebar"
					aria-expanded={drawerOpen}
					aria-label="Open navigation menu"
					onclick={() => (drawerOpen = true)}
				>
					<Icon name="menu" class="h-4 w-4" />
				</button>

				<nav aria-label="Breadcrumb" class="flex min-w-0 items-center gap-2 text-[13px]">
					<span class="truncate" style="color: var(--text-muted);">{currentMeta.group}</span>
					<span style="color: var(--text-subtle);" aria-hidden="true">/</span>
					<span class="truncate font-semibold" style="color: var(--text);">
						{currentMeta.title}
					</span>
					{#if currentMeta.tier === 'Pro'}
						<span class="tier-badge hidden sm:inline-flex">Pro</span>
					{:else if currentMeta.tier === 'Premium'}
						<span class="tier-badge tier-badge-premium hidden sm:inline-flex">Premium</span>
					{/if}
				</nav>
			</div>

			<div class="flex shrink-0 items-center gap-2">
				{#if activeView !== 'playground' && sessionState.accessToken && !loading && !loadError}
					<button
						type="button"
						aria-label="Open Playground"
						onclick={() =>
							navigate('playground', activeView === 'dedicated' ? 'dedicated' : 'rpc-api')}
						class="btn btn-sm"
					>
						<Icon name="terminal" class="h-3.5 w-3.5" />
						<span class="hidden sm:inline">Playground</span>
					</button>
				{/if}
			</div>
		</header>

		<!-- Main Content -->
		<main
			id="main-content"
			tabindex="-1"
			class="mx-auto w-full flex-1 px-4 py-6 outline-none lg:px-6 {activeView === 'playground'
				? 'max-w-[1280px]'
				: 'max-w-[1120px]'}"
		>
			{#if notice}
				<div role="status" class="banner mb-5 items-center">
					<span class="text-xs leading-relaxed text-zinc-200">{notice}</span>
					<button
						type="button"
						onclick={() => (notice = null)}
						aria-label="Dismiss notice"
						class="btn btn-ghost btn-sm shrink-0"
					>
						Dismiss
					</button>
				</div>
			{/if}

			{#if loading}
				<div
					data-testid="console-loading"
					class="card flex flex-col items-center justify-center gap-3 py-20 text-sm"
					style="color: var(--text-muted);"
				>
					<Icon name="spinner" class="h-5 w-5 text-emerald-400" />
					<span>Loading your Pylon console…</span>
				</div>
			{:else if loadError}
				<div data-testid="account-load-error" role="alert" class="banner banner-rose flex-col gap-3 p-5 sm:flex-row sm:items-center">
					<div class="flex items-start gap-2.5">
						<Icon name="warning" class="mt-0.5 h-4 w-4 shrink-0" />
						<span class="text-sm">{loadError}</span>
					</div>
					<button
						type="button"
						onclick={handleRefreshAccount}
						class="btn shrink-0"
					>
						<Icon name="refresh" class="h-3.5 w-3.5" />
						<span>Retry</span>
					</button>
				</div>
			{:else if sessionState.accessToken}
				{#if activeView === 'overview'}
					<OverviewView
						{poolStatus}
						{poolError}
						{activeKeysCount}
						node={activeNodeContext}
						{nodeStatus}
						billingEvents={account?.billingEvents ?? []}
						planSpec={activePlanSpec}
						{suspendedGraceDays}
						onNavigate={navigate}
					/>
				{:else if activeView === 'rpc-api'}
					<SharedRpcPoolView
						accessToken={sessionState.accessToken}
						{poolStatus}
						{poolError}
						{poolRefreshing}
						onRefreshPool={() => loadPoolStatus(undefined, true)}
						keys={sharedKeys}
						{keysLoading}
						{keysError}
						onReloadKeys={() => loadKeys()}
						onKeysChange={(updater) => {
							sharedKeys = updater(sharedKeys);
							keysLoadedOnce = true;
							keysError = null;
						}}
						{storedSharedApiKey}
						{storedSharedKeyId}
						onSharedKeyCreated={handleSharedKeyCreated}
						onSharedKeyRevoked={() => handleSharedApiKeyChange(null)}
						onTestInPlayground={handleTestInPlayground}
						onUnauthorized={handleUnauthorized}
						onAnnounce={announce}
					/>
				{:else if activeView === 'dedicated'}
					{#if activeNodeContext}
						<ActiveNodeView
							node={activeNodeContext}
							accessToken={sessionState.accessToken}
							{nodeStatus}
							{statusError}
							{nodeGone}
							{nodeGoneReason}
							planSpec={activePlanSpec}
							{suspendedGraceDays}
							onTokenRotated={handleTokenRotated}
							onNodeUpdated={handleNodeUpdated}
							onDeleted={handleDeleted}
							onReturnToLaunch={handleReturnToLaunch}
							onNavigatePlans={() => navigate('plans')}
							onUnauthorized={handleUnauthorized}
							onAnnounce={announce}
						/>
					{:else}
						<LaunchView
							accessToken={sessionState.accessToken}
							planSpec={activePlanSpec}
							onLaunched={handleLaunched}
							onRefreshAccount={handleRefreshAccount}
							onUnauthorized={handleUnauthorized}
							onAnnounce={announce}
						/>
					{/if}
				{:else if activeView === 'playground'}
					<RpcPlaygroundTab
						initialTarget={playgroundTarget}
						accessToken={sessionState.accessToken}
						node={activeNodeContext}
						{nodeStatus}
						{nodeGone}
						{storedSharedApiKey}
						targetKeyNotice={playgroundTargetKeyNotice}
						onSharedApiKeyChange={(secret) => handleSharedApiKeyChange(secret)}
						onTokenRotated={handleTokenRotated}
						onNavigate={navigate}
						onUnauthorized={handleUnauthorized}
						onAnnounce={announce}
					/>
				{:else if activeView === 'plans'}
					<PlansBillingView
						{poolStatus}
						{activeKeysCount}
						node={activeNodeContext}
						{nodeStatus}
						billingEvents={account?.billingEvents ?? []}
						planSpec={activePlanSpec}
						{suspendedGraceDays}
						onNavigate={navigate}
					/>
				{/if}
			{/if}
		</main>
	</div>
</div>

<style>
	.app-shell {
		min-height: 100vh;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		background: var(--bg);
		color: var(--text);
	}

	@media (min-width: 1024px) {
		.app-shell {
			grid-template-columns: 256px minmax(0, 1fr);
		}
	}

	.nav-item {
		position: relative;
		display: flex;
		width: 100%;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		padding: 7px 8px;
		border-radius: var(--radius-sm);
		border: 1px solid transparent;
		background: transparent;
		color: var(--text-muted);
		font-size: 13px;
		font-weight: 500;
		text-align: left;
		cursor: pointer;
		transition:
			background-color 110ms ease,
			color 110ms ease,
			border-color 110ms ease;
	}

	.nav-item:hover {
		background: color-mix(in srgb, var(--surface-hover) 65%, transparent);
		color: var(--text);
	}

	.nav-item[aria-current='page'] {
		background: var(--surface-hover);
		border-color: #2d2d33;
		color: var(--text);
	}

	.nav-item[aria-current='page']::before {
		content: '';
		position: absolute;
		left: -12px;
		top: 7px;
		bottom: 7px;
		width: 2px;
		border-radius: 0 2px 2px 0;
		background: var(--text);
	}
</style>
