import {
  extractArrayElementsRaw,
  extractObjectFieldsRaw,
  getFirstRawField,
  normalizeHexHash,
  parseRawSafeInt,
  parseRawString,
  parseRawU64String,
} from './raw-json.js';
import type { BlockInput, TxInput } from './store.js';

export interface ParsedChainInfo {
  height: number;
  bestHash: string;
  rawJson: string;
}

export interface ParsedHeader {
  height: number;
  hash: string;
  parentHash: string;
  timestampUnix: number | null;
  stateRoot: string | null;
  historyTerminal: string | null;
  rawHeaderJson: string;
}

export interface ParsedBlockDetails {
  header: ParsedHeader;
  bodyAvailable: boolean;
  txs: TxInput[];
  rawDetailsJson: string;
}

export interface ParsedMempoolInfo {
  size: number;
  txHashes: string[];
  rawJson: string;
}

export interface ParsedMempoolEntry {
  txHash: string;
  contractOpeningHex: string | null;
  rawEntryJson: string;
}

export function parseChainInfo(resultRaw: string): ParsedChainInfo {
  const fields = extractObjectFieldsRaw(resultRaw);
  if (fields === null) {
    throw new Error('paranoid_getChainInfo returned non-object result');
  }
  const height = parseRawSafeInt(fields.get('height'));
  const bestHash = normalizeHexHash(parseRawString(fields.get('best_hash')));
  if (height === null || bestHash === null) {
    throw new Error('paranoid_getChainInfo missing valid height or best_hash');
  }
  return { height, bestHash, rawJson: resultRaw };
}

export function parseBlockHashResult(resultRaw: string): string | null {
  const trimmed = resultRaw.trim();
  if (trimmed === 'null') return null;
  return normalizeHexHash(parseRawString(trimmed));
}

export function parseHeaderObject(headerRaw: string): ParsedHeader {
  const fields = extractObjectFieldsRaw(headerRaw);
  if (fields === null) {
    throw new Error('Block header JSON is not an object');
  }
  const height = parseRawSafeInt(fields.get('height'));
  const hash = normalizeHexHash(parseRawString(getFirstRawField(fields, ['hash', 'block_hash'])));
  // Live parano1d v2.1.0 uses `prev_hash`; fall back to `parent_hash` for defensive compat.
  const parentHash = normalizeHexHash(
    parseRawString(getFirstRawField(fields, ['prev_hash', 'parent_hash'])),
  );
  if (height === null || hash === null || parentHash === null) {
    throw new Error('Block header missing valid height, hash, or prev_hash');
  }
  const timestampUnix = parseRawSafeInt(getFirstRawField(fields, ['timestamp', 'timestamp_unix']));
  const stateRoot = parseRawString(fields.get('state_root'));
  const historyTerminal = parseRawString(fields.get('history_terminal'));

  return {
    height,
    hash,
    parentHash,
    timestampUnix,
    stateRoot,
    historyTerminal,
    rawHeaderJson: headerRaw,
  };
}

function parseContractKind(raw: string | undefined): 'call' | 'close' | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === 'null') return null;
  const str = parseRawString(trimmed);
  if (str === 'call' || str === 'close') {
    return str;
  }
  // Defensive: handle object shape like { kind: "call", ... } if v2.1.x ever wraps it.
  if (trimmed.startsWith('{')) {
    const obj = extractObjectFieldsRaw(trimmed);
    const kind = parseRawString(obj?.get('kind'));
    if (kind === 'call' || kind === 'close') {
      return kind;
    }
    const type = parseRawString(obj?.get('type'));
    if (type === 'call' || type === 'close') {
      return type;
    }
  }
  return null;
}

/**
 * Parses `paranoid_getBlockDetails([height])` verbatim without converting u64 integers to JS Number.
 */
export function parseBlockDetails(resultRaw: string): ParsedBlockDetails | null {
  const trimmed = resultRaw.trim();
  if (trimmed === 'null') return null;

  const fields = extractObjectFieldsRaw(trimmed);
  if (fields === null) {
    throw new Error('paranoid_getBlockDetails returned non-object result');
  }

  const headerRaw = fields.get('header');
  if (headerRaw === undefined || headerRaw.trim() === 'null') {
    throw new Error('paranoid_getBlockDetails missing header field');
  }
  const header = parseHeaderObject(headerRaw);

  const retainedRaw = fields.get('retained');
  if (retainedRaw === undefined || retainedRaw.trim() === 'null') {
    return {
      header,
      bodyAvailable: false,
      txs: [],
      rawDetailsJson: trimmed,
    };
  }

  const retainedFields = extractObjectFieldsRaw(retainedRaw);
  if (retainedFields === null) {
    throw new Error('paranoid_getBlockDetails.retained is not an object');
  }

  const txElementsRaw = retainedFields.get('transactions');
  const txSlices = txElementsRaw ? extractArrayElementsRaw(txElementsRaw) : [];
  if (txSlices === null) {
    throw new Error('paranoid_getBlockDetails.retained.transactions is not an array');
  }

  const txs: TxInput[] = [];
  for (let i = 0; i < txSlices.length; i += 1) {
    const txRaw = txSlices[i]!;
    const txFields = extractObjectFieldsRaw(txRaw);
    if (txFields === null) continue;
    const txid = normalizeHexHash(parseRawString(getFirstRawField(txFields, ['txid', 'tx_hash'])));
    if (txid === null) continue;
    const position = parseRawSafeInt(txFields.get('position')) ?? i;
    const contractKind = parseContractKind(txFields.get('contract'));
    const feeMicronoid = parseRawU64String(txFields.get('fee_micronoid'));

    txs.push({
      txid,
      blockHash: header.hash,
      blockHeight: header.height,
      txIndex: position,
      contractKind,
      feeMicronoid,
      canonical: true,
      finalized: false,
      rawJson: txRaw,
    });
  }

  return {
    header,
    bodyAvailable: true,
    txs,
    rawDetailsJson: trimmed,
  };
}

export function toBlockInput(
  parsed: ParsedBlockDetails,
  finalized: boolean = false,
): BlockInput {
  return {
    hash: parsed.header.hash,
    height: parsed.header.height,
    parentHash: parsed.header.parentHash,
    timestampUnix: parsed.header.timestampUnix,
    stateRoot: parsed.header.stateRoot,
    historyTerminal: parsed.header.historyTerminal,
    txCount: parsed.txs.length,
    bodyAvailable: parsed.bodyAvailable,
    canonical: true,
    finalized,
    rawHeaderJson: parsed.header.rawHeaderJson,
    rawBlockJson: null, // Confirmed by Phase 0 probe: getBlockDetails supersedes getBlock.
    rawDetailsJson: parsed.rawDetailsJson,
  };
}

export function parseMempoolInfo(resultRaw: string): ParsedMempoolInfo {
  const fields = extractObjectFieldsRaw(resultRaw);
  if (fields === null) {
    throw new Error('paranoid_getMempoolInfo returned non-object result');
  }
  const size = parseRawSafeInt(fields.get('size')) ?? 0;
  const txsRaw = fields.get('txs');
  const txSlices = txsRaw ? extractArrayElementsRaw(txsRaw) : [];
  if (txSlices === null) {
    throw new Error('paranoid_getMempoolInfo.txs is not an array');
  }

  const txHashes: string[] = [];
  for (const slice of txSlices) {
    const trimmed = slice.trim();
    if (trimmed.startsWith('"')) {
      const hash = normalizeHexHash(parseRawString(trimmed));
      if (hash) txHashes.push(hash);
      continue;
    }
    const txFields = extractObjectFieldsRaw(trimmed);
    const hash = normalizeHexHash(
      parseRawString(txFields ? getFirstRawField(txFields, ['tx_hash', 'txid']) : undefined),
    );
    if (hash) txHashes.push(hash);
  }

  return { size, txHashes, rawJson: resultRaw };
}

export function parseMempoolEntry(
  txHash: string,
  resultRaw: string,
): ParsedMempoolEntry | null {
  const trimmed = resultRaw.trim();
  if (trimmed === 'null') return null;
  const fields = extractObjectFieldsRaw(trimmed);
  if (fields === null) {
    throw new Error('paranoid_getMempoolEntry returned non-object result');
  }
  const entryHash =
    normalizeHexHash(parseRawString(getFirstRawField(fields, ['tx_hash', 'txid']))) ??
    txHash.toLowerCase();
  const rawOpening = parseRawString(fields.get('contract_opening_hex'));
  const contractOpeningHex =
    rawOpening && rawOpening.trim().length > 0 ? rawOpening.trim().toLowerCase() : null;

  return {
    txHash: entryHash,
    contractOpeningHex,
    rawEntryJson: trimmed,
  };
}
