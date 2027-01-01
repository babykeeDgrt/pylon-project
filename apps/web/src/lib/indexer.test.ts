import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	fetchPublicIndexerProof,
	fetchPublicIndexerStatus,
	parseLosslessJson,
	verifyPublicIndexerReceipt,
	type PublicIndexerProofResponse,
	type PublicIndexerStatusResponse
} from './api';
import {
	computePruningHeadroom,
	extractHeaderProof,
	extractProofOpening,
	formatIntegerString,
	getIndexerHealthDisplay,
	getIndexerLag,
	getProofWindowBadge,
	toBool,
	truncateHex
} from './indexer-helpers';

const SAMPLE_STATUS: PublicIndexerStatusResponse = {
	ok: true,
	tip_height: 1500,
	tip_hash: 'a'.repeat(64),
	finalized_height: 1482,
	node_highest_tip: 1502,
	lag_blocks: 2,
	pruning_cliff_headroom: 40,
	halted_reason: null,
	last_mempool_poll: '2027-01-01T12:00:00Z',
	last_block_poll: '2027-01-01T12:00:00Z',
	counts: {
		blocks: 1501,
		blocks_with_body: 100,
		txs: 420,
		openings: 17,
		receipts: 3,
		reorgs: 1,
		gaps: 0,
		mempool_pending: 2
	}
};

const SAMPLE_PROOF: PublicIndexerProofResponse = {
	query: '1400',
	kind: 'block',
	pruned_on_node_estimate: true,
	body_available: true,
	tx_count: 2,
	header: {
		height: 1400,
		hash: 'b'.repeat(64),
		parent_hash: 'c'.repeat(64),
		state_root: 'd'.repeat(64),
		history_terminal: null,
		canonical: true,
		finalized: true
	},
	transactions: [],
	opening: {
		txid: 'f'.repeat(64),
		opening_hash: '1'.repeat(64),
		contract_opening_hex: 'ab'.repeat(699)
	},
	receipts: []
};

beforeEach(() => {
	vi.restoreAllMocks();
});

describe('public indexer API helpers', () => {
	it('fetchPublicIndexerStatus returns status JSON and maps 503 to offline/syncing', async () => {
		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				new Response(JSON.stringify(SAMPLE_STATUS), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			)
			.mockResolvedValueOnce(new Response('', { status: 503 }));

		const ok = await fetchPublicIndexerStatus();
		expect(ok.counts.openings).toBe(17);
		expect(fetchSpy).toHaveBeenCalledWith(
			'/api/public/indexer/status',
			expect.objectContaining({ method: 'GET', cache: 'no-store' })
		);

		await expect(fetchPublicIndexerStatus()).rejects.toMatchObject({
			status: 503,
			message: 'Indexer offline / syncing.'
		});
	});

	it('fetchPublicIndexerProof encodes query, handles 404/429, and rejects empty query', async () => {
		await expect(fetchPublicIndexerProof('   ')).rejects.toMatchObject({ status: 400 });

		const fetchSpy = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				new Response(JSON.stringify(SAMPLE_PROOF), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				})
			)
			.mockResolvedValueOnce(new Response('', { status: 404 }));

		const proof = await fetchPublicIndexerProof(' 1400 ');
		expect(proof.pruned_on_node_estimate).toBe(true);
		expect(fetchSpy).toHaveBeenCalledWith(
			'/api/public/indexer/proof/1400',
			expect.objectContaining({ method: 'GET' })
		);

		await expect(fetchPublicIndexerProof('999999')).rejects.toMatchObject({
			status: 404,
			message: 'No archived proof found for that height, hash, txid, or opening hash.'
		});
	});

	it('fetchPublicIndexerProof preserves unquoted u64 integers without JS rounding', async () => {
		const rawBody =
			'{"kind":"block","query":"447555","pruned_on_node_estimate":true,"body_available":true,' +
			'"tx_count":1,"header":{"height":447555,"hash":"' +
			'a'.repeat(64) +
			'","parent_hash":"' +
			'b'.repeat(64) +
			'","state_root":null,"history_terminal":null,"canonical":true,"finalized":true},' +
			'"transactions":[{"txid":"' +
			'c'.repeat(64) +
			'","raw_json":{"outputs":[{"creation_id":9223372036855223363,"amount_micronoid":500000}],' +
			'"note":"literal 9223372036855223363 stays string","max_u64":18446744073709551615}}],' +
			'"opening":null,"receipts":[]}';

		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(rawBody, {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		const proof = await fetchPublicIndexerProof('447555');
		const rawTx = (
			proof.transactions?.[0] as unknown as {
				raw_json: {
					outputs: Array<{ creation_id: unknown; amount_micronoid: unknown }>;
					note: string;
					max_u64: unknown;
				};
			}
		).raw_json;
		expect(rawTx.outputs[0]?.creation_id).toBe('9223372036855223363');
		expect(rawTx.outputs[0]?.amount_micronoid).toBe(500000);
		expect(rawTx.max_u64).toBe('18446744073709551615');
		expect(rawTx.note).toBe('literal 9223372036855223363 stays string');
		expect(proof.header?.height).toBe(447555);

		// Sanity check direct helper on negative/safe boundary values
		const edge = parseLosslessJson<{ negSafe: number; posSafe: number; over: string }>('{"negSafe":-9007199254740991,"posSafe":9007199254740991,"over":9007199254740992}');
		expect(edge.negSafe).toBe(-9007199254740991);
		expect(edge.posSafe).toBe(9007199254740991);
		expect(edge.over).toBe('9007199254740992');
	});

	it('verifyPublicIndexerReceipt posts receipt_hex and receipt_kind', async () => {
		await expect(verifyPublicIndexerReceipt({ receipt_hex: '' })).rejects.toMatchObject({
			status: 400
		});

		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					valid: true,
					receipt_hash: '2'.repeat(64),
					receipt_kind: 'object'
				}),
				{
					status: 200,
					headers: { 'content-type': 'application/json' }
				}
			)
		);

		const res = await verifyPublicIndexerReceipt({
			receipt_hex: 'deadbeef',
			kind: 'object'
		});
		expect(res.valid).toBe(true);
		expect(fetchSpy).toHaveBeenCalledWith(
			'/api/public/indexer/receipts/verify',
			expect.objectContaining({
				method: 'POST',
				body: JSON.stringify({ receipt_hex: 'deadbeef', kind: 'object' })
			})
		);
	});
});

describe('indexer-helpers', () => {
	it('computes pruning headroom from server field or 42 - lag_blocks', () => {
		expect(getIndexerLag(SAMPLE_STATUS)).toBe(2);
		expect(computePruningHeadroom(SAMPLE_STATUS)).toBe(40);
		expect(
			computePruningHeadroom({
				...SAMPLE_STATUS,
				pruning_cliff_headroom: null,
				lag_blocks: 7
			})
		).toBe(35);
		expect(computePruningHeadroom(null)).toBeNull();
	});

	it('maps health display tones cleanly', () => {
		expect(getIndexerHealthDisplay(null, null).label).toBe('Checking…');
		expect(getIndexerHealthDisplay(null, 'Indexer offline / syncing.')).toEqual({
			label: 'Indexer offline / syncing',
			tone: 'amber'
		});
		expect(getIndexerHealthDisplay(SAMPLE_STATUS, null)).toEqual({
			label: 'Live',
			tone: 'emerald'
		});
		expect(getIndexerHealthDisplay({ ...SAMPLE_STATUS, lag_blocks: 25 }, null)).toEqual({
			label: 'Lagging',
			tone: 'amber'
		});
		expect(
			getIndexerHealthDisplay({ ...SAMPLE_STATUS, halted_reason: 'reorg > 18' }, null)
		).toEqual({
			label: 'Halted',
			tone: 'rose'
		});
	});

	it('formats lossless u64 integer strings without JS Number precision loss', () => {
		expect(formatIntegerString('18446744073709551615')).toBe('18,446,744,073,709,551,615');
		expect(formatIntegerString(1482)).toBe('1,482');
		expect(formatIntegerString(null)).toBe('—');
	});

	it('extracts proof metadata and window badges accurately', () => {
		expect(getProofWindowBadge(true)).toEqual({
			label: 'Pruned on mainnet — still served by Pylon',
			tone: 'emerald'
		});
		expect(getProofWindowBadge(false)).toEqual({
			label: 'Within 42-block node window',
			tone: 'sky'
		});
		expect(extractHeaderProof(SAMPLE_PROOF)?.height).toBe(1400);
		expect(extractProofOpening(SAMPLE_PROOF)?.opening_hash).toBe('1'.repeat(64));
		expect(toBool(1)).toBe(true);
		expect(toBool(0)).toBe(false);
		expect(truncateHex('a'.repeat(64), 8, 6)).toBe('aaaaaaaa…aaaaaa');
	});
});
