<script lang="ts">
	import type { CreateNodeResponse } from '@noid-cloud/shared';
	import ActiveNodeView from '$lib/components/ActiveNodeView.svelte';
	import LaunchView from '$lib/components/LaunchView.svelte';
	import type { ActiveNodeSession } from '$lib/format';
	import {
		clearActiveNodeSession,
		loadActiveNodeSession,
		saveActiveNodeSession
	} from '$lib/storage';

	let activeNode = $state<ActiveNodeSession | null>(loadActiveNodeSession());
	let announcement = $state('');
	let notice = $state<string | null>(null);

	function announce(message: string) {
		// Force re-announcement even when identical text is emitted sequentially.
		announcement = '';
		queueMicrotask(() => {
			announcement = message;
		});
	}

	function handleLaunched(created: CreateNodeResponse) {
		const session: ActiveNodeSession = {
			nodeId: created.nodeId,
			rpcUrl: created.rpcUrl,
			token: created.token,
			expiresAt: created.expiresAt
		};
		notice = null;
		saveActiveNodeSession(session);
		activeNode = session;
	}

	function handleReturnToLaunch(message?: string) {
		clearActiveNodeSession();
		activeNode = null;
		notice = message ?? null;
		if (message) announce(message);
	}

	function handleTokenRotated(newToken: string) {
		if (!activeNode) return;
		const updated: ActiveNodeSession = {
			...activeNode,
			token: newToken
		};
		saveActiveNodeSession(updated);
		activeNode = updated;
	}
</script>

<!-- Centralized polite screen-reader announcer -->
<div class="visually-hidden" aria-live="polite" aria-atomic="true">
	{announcement}
</div>

{#if notice && !activeNode}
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

{#if activeNode}
	<ActiveNodeView
		session={activeNode}
		onReturnToLaunch={handleReturnToLaunch}
		onTokenRotated={handleTokenRotated}
		onAnnounce={announce}
	/>
{:else}
	<LaunchView onLaunched={handleLaunched} onAnnounce={announce} />
{/if}
