import type {
	IndexerHeaderProof,
	IndexerProofOpening,
	IndexerProofReceipt,
	IndexerProofTx,
	PublicIndexerProofResponse,
	PublicIndexerStatusResponse
} from './api';
import type { StatusTone } from './format';

export const PRUNING_WINDOW_BLOCKS = 42;

export function toBool(value: boolean | number | null | undefined): boolean {
	return value === true || value === 1;
}

export function formatIntegerString(value: number | string | null | undefined): string {
	if (value === null || value === undefined || value === '') return '—';
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return '—';
		return value.toLocaleString('en-US');
	}
	const trimmed = value.trim();
	if (/^-?\d+$/.test(trimmed)) {
		return trimmed.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
	}
	return trimmed;
}

export function truncateHex(value: string | null | undefined, head = 10, tail = 8): string {
	if (!value) return '—';
	const trimmed = value.trim();
	if (trimmed.length <= head + tail + 3) return trimmed;
	return `${trimmed.slice(0, head)}…${trimmed.slice(-tail)}`;
}

export function getIndexerLag(status: PublicIndexerStatusResponse | null): number | null {
	if (!status) return null;
	if (typeof status.lag_blocks === 'number' && Number.isFinite(status.lag_blocks)) {
		return status.lag_blocks;
	}
	if (typeof status.lag === 'number' && Number.isFinite(status.lag)) {
		return status.lag;
	}
	return null;
}

export function computePruningHeadroom(status: PublicIndexerStatusResponse | null): number | null {
	if (!status) return null;
	if (typeof status.pruning_cliff_headroom === 'number' && Number.isFinite(status.pruning_cliff_headroom)) {
		return status.pruning_cliff_headroom;
	}
	const lag = getIndexerLag(status);
	if (lag !== null) {
		return PRUNING_WINDOW_BLOCKS - lag;
	}
	return null;
}

export function getIndexerHealthDisplay(
	status: PublicIndexerStatusResponse | null,
	error: string | null
): { label: string; tone: StatusTone } {
	if (error || !status) {
		return {
			label: error ? 'Indexer offline / syncing' : 'Checking…',
			tone: error ? 'amber' : 'zinc'
		};
	}
	if (status.halted_reason) {
		return { label: 'Halted', tone: 'rose' };
	}
	const lag = getIndexerLag(status);
	if (lag !== null && lag > 20) {
		return { label: 'Lagging', tone: 'amber' };
	}
	return { label: 'Live', tone: 'emerald' };
}

export function extractHeaderProof(
	proof: PublicIndexerProofResponse
): IndexerHeaderProof | null {
	if (proof.header && typeof proof.header === 'object') {
		return proof.header;
	}
	const raw = proof.header_proof;
	if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
		return raw as IndexerHeaderProof;
	}
	return null;
}

export function extractProofOpening(
	proof: PublicIndexerProofResponse
): IndexerProofOpening | null {
	if (proof.opening && typeof proof.opening === 'object') {
		return proof.opening;
	}
	const alt = proof.contract_opening;
	if (alt && typeof alt === 'object' && !Array.isArray(alt)) {
		return alt as IndexerProofOpening;
	}
	return null;
}

export function extractProofTx(proof: PublicIndexerProofResponse): IndexerProofTx | null {
	if (proof.tx && typeof proof.tx === 'object') {
		return proof.tx;
	}
	return null;
}

export function extractProofReceipts(
	proof: PublicIndexerProofResponse
): IndexerProofReceipt[] {
	if (Array.isArray(proof.receipts)) {
		return proof.receipts;
	}
	return [];
}

export function getProofWindowBadge(pruned: boolean): { label: string; tone: StatusTone } {
	if (pruned) {
		return {
			label: 'Pruned on mainnet — still served by Pylon',
			tone: 'emerald'
		};
	}
	return {
		label: 'Within 42-block node window',
		tone: 'sky'
	};
}
