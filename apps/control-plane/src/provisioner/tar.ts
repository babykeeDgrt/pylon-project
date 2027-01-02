import { createGzip } from 'node:zlib';
import { stripTrailingSlashes } from '@noid-cloud/shared';

const TAR_BLOCK_SIZE = 512;
const USTAR_NAME_MAX_BYTES = 100;
const USTAR_PREFIX_MAX_BYTES = 155;
const USTAR_MAX_SIZE = 0o77777777777; // 8 GiB - 1
const DEFAULT_MAX_ENCRYPTED_FILE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_PAYLOAD_BYTES = 1024 * 1024;
const ZERO_BLOCK = Buffer.alloc(TAR_BLOCK_SIZE, 0);
const EOF_BLOCKS = Buffer.alloc(TAR_BLOCK_SIZE * 2, 0);

export interface UstarHeaderEntry {
  name: string;
  size: number;
  mode?: number;
  typeFlag?: '0' | '5';
  mtime?: number;
}

export interface TarReplacement {
  name: string;
  content: Buffer;
  mode?: number;
  mtime?: number;
}

export interface TarExtraEntry {
  name: string;
  content: Buffer;
  mode?: number;
  mtime?: number;
}

export interface RewriteTarOptions {
  /** Entry names (with or without leading `./`) to omit from the output archive. */
  skipNames?: ReadonlySet<string>;
  /**
   * Selects regular file entries to buffer in memory and pass to `replaceEncrypted`.
   * Defaults to `(name) => name.endsWith('.enc')` so large data files (e.g. `mdbx.dat`)
   * always stream through with O(1) memory.
   */
  matchEncryptedName?: (normalizedName: string) => boolean;
  /**
   * Called for each regular file matched by `matchEncryptedName`.
   * Return `{ name, content, mode? }` to replace the entry in memory, or `null` to keep it as-is.
   */
  replaceEncrypted?: (normalizedName: string, content: Buffer) => TarReplacement | null;
  /** Extra regular file entries appended before the two 512-byte zero EOF blocks. */
  extraEntries?: readonly TarExtraEntry[];
  /** Upper bound on any single buffered entry passed to `replaceEncrypted` (default 16 MiB). */
  maxEncryptedFileBytes?: number;
}

export interface RewriteTarResult {
  stream: ReadableStream<Uint8Array>;
  done: Promise<void>;
  abort: () => void;
}

interface ParsedTarHeader {
  name: string;
  size: number;
  mode: number;
  mtime: number;
  typeFlag: string;
}

function paddingLength(size: number): number {
  const rem = size % TAR_BLOCK_SIZE;
  return rem === 0 ? 0 : TAR_BLOCK_SIZE - rem;
}

function normalizeTarPath(raw: string): string {
  let out = raw;
  while (out.startsWith('./')) {
    out = out.slice(2);
  }
  return out;
}

function normalizeSkipSet(skipNames: ReadonlySet<string> | undefined): Set<string> {
  const result = new Set<string>();
  if (!skipNames) {
    return result;
  }
  for (const raw of skipNames) {
    const normalized = stripTrailingSlashes(normalizeTarPath(raw));
    if (normalized.length > 0 && normalized !== '.') {
      result.add(normalized);
    }
  }
  return result;
}

function shouldSkipPath(normalizedName: string, normalizedSkip: ReadonlySet<string>): boolean {
  if (normalizedSkip.size === 0) {
    return false;
  }
  const trimmed = stripTrailingSlashes(normalizedName);
  if (normalizedSkip.has(trimmed) || normalizedSkip.has(normalizedName)) {
    return true;
  }
  for (const skip of normalizedSkip) {
    if (trimmed.startsWith(`${skip}/`)) {
      return true;
    }
  }
  return false;
}

function splitUstarName(name: string): { shortName: Buffer; prefix: Buffer } {
  if (name.includes('\0')) {
    throw new RangeError('Tar entry name must not contain NUL bytes');
  }
  if (name.length === 0) {
    throw new RangeError('Tar entry name must not be empty');
  }

  const full = Buffer.from(name, 'utf8');
  if (full.byteLength <= USTAR_NAME_MAX_BYTES) {
    return { shortName: full, prefix: Buffer.alloc(0) };
  }

  // Scan right-to-left for a '/' boundary where both prefix (<=155B) and name (<=100B) fit.
  let slashIdx = name.lastIndexOf('/');
  while (slashIdx > 0) {
    const prefixPart = name.slice(0, slashIdx);
    const namePart = name.slice(slashIdx + 1);
    const prefixBuf = Buffer.from(prefixPart, 'utf8');
    const nameBuf = Buffer.from(namePart, 'utf8');
    if (
      prefixBuf.byteLength > 0 &&
      prefixBuf.byteLength <= USTAR_PREFIX_MAX_BYTES &&
      nameBuf.byteLength > 0 &&
      nameBuf.byteLength <= USTAR_NAME_MAX_BYTES
    ) {
      return { shortName: nameBuf, prefix: prefixBuf };
    }
    slashIdx = name.lastIndexOf('/', slashIdx - 1);
  }

  throw new RangeError(
    `Tar entry path cannot fit in POSIX ustar header (prefix <= ${USTAR_PREFIX_MAX_BYTES}B, name <= ${USTAR_NAME_MAX_BYTES}B): ${name}`,
  );
}

function writeOctalField(target: Buffer, offset: number, length: number, value: number): void {
  const digits = length - 1;
  const octal = value.toString(8).padStart(digits, '0');
  if (octal.length > digits) {
    throw new RangeError(`Value ${value} does not fit in ${digits} octal digits`);
  }
  target.write(octal, offset, digits, 'ascii');
  target[offset + digits] = 0;
}

/**
 * Encodes a 512-byte POSIX ustar header with prefix splitting for paths > 100 UTF-8 bytes,
 * octal numeric fields, and a valid unsigned checksum.
 */
export function encodeUstarHeader(entry: UstarHeaderEntry): Buffer {
  const typeFlag = entry.typeFlag ?? '0';
  if (typeFlag !== '0' && typeFlag !== '5') {
    throw new RangeError(`Unsupported ustar typeFlag: ${String(typeFlag)}`);
  }

  const effectiveName =
    typeFlag === '5' && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name;
  const { shortName, prefix } = splitUstarName(effectiveName);

  const effectiveSize = typeFlag === '5' ? 0 : entry.size;
  if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0 || effectiveSize > USTAR_MAX_SIZE) {
    throw new RangeError(`Invalid tar entry size: ${entry.size}`);
  }

  const defaultMode = typeFlag === '5' ? 0o755 : 0o644;
  const rawMode = entry.mode ?? defaultMode;
  if (!Number.isInteger(rawMode) || rawMode < 0) {
    throw new RangeError(`Invalid tar entry mode: ${rawMode}`);
  }
  const mode = rawMode & 0o7777;

  const rawMtime = entry.mtime ?? 0;
  if (!Number.isFinite(rawMtime) || rawMtime < 0) {
    throw new RangeError(`Invalid tar entry mtime: ${rawMtime}`);
  }
  const mtime = Math.floor(rawMtime);

  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  shortName.copy(header, 0);
  writeOctalField(header, 100, 8, mode);
  writeOctalField(header, 108, 8, 0); // uid
  writeOctalField(header, 116, 8, 0); // gid
  writeOctalField(header, 124, 12, effectiveSize);
  writeOctalField(header, 136, 12, mtime);
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = typeFlag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  writeOctalField(header, 329, 8, 0); // devmajor
  writeOctalField(header, 337, 8, 0); // devminor
  if (prefix.byteLength > 0) {
    prefix.copy(header, 345);
  }

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    checksum += header[i] ?? 0;
  }
  const checksumStr = `${checksum.toString(8).padStart(6, '0')}\0 `;
  header.write(checksumStr, 148, 8, 'ascii');

  return header;
}

function isAllZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < block.byteLength; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

function decodeCString(buf: Buffer): string {
  const nulIdx = buf.indexOf(0);
  return (nulIdx === -1 ? buf : buf.subarray(0, nulIdx)).toString('utf8');
}

function parseTarOctal(buf: Buffer): number {
  let start = 0;
  let end = buf.byteLength;
  while (start < end && (buf[start] === 0x20 || buf[start] === 0x00)) {
    start += 1;
  }
  while (end > start && (buf[end - 1] === 0x20 || buf[end - 1] === 0x00)) {
    end -= 1;
  }
  if (start === end) {
    return 0;
  }
  const text = buf.subarray(start, end).toString('ascii');
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`Invalid octal field in tar header: "${text}"`);
  }
  return Number.parseInt(text, 8);
}

function parseTarSize(buf: Buffer): number {
  const first = buf[0] ?? 0;
  if ((first & 0x80) !== 0) {
    // GNU base-256 size encoding (non-negative only).
    if ((first & 0x40) !== 0) {
      throw new Error('Negative base-256 size in tar header is not supported');
    }
    let value = BigInt(first & 0x7f);
    for (let i = 1; i < buf.byteLength; i += 1) {
      value = (value << 8n) | BigInt(buf[i] ?? 0);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`Tar entry size exceeds safe integer range: ${value.toString(10)}`);
    }
    return Number(value);
  }
  return parseTarOctal(buf);
}

function verifyHeaderChecksum(header: Buffer): void {
  const expected = parseTarOctal(header.subarray(148, 156));
  let computed = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (i >= 148 && i < 156) {
      computed += 0x20;
    } else {
      computed += header[i] ?? 0;
    }
  }
  if (computed !== expected) {
    throw new Error(`Invalid tar header checksum: expected ${expected}, computed ${computed}`);
  }
}

function parseTarHeader(header: Buffer): ParsedTarHeader {
  verifyHeaderChecksum(header);

  const rawName = decodeCString(header.subarray(0, 100));
  const mode = parseTarOctal(header.subarray(100, 108));
  const size = parseTarSize(header.subarray(124, 136));
  const mtime = parseTarOctal(header.subarray(136, 148));
  const typeByte = header[156] ?? 0;
  const typeFlag = typeByte === 0 ? '\0' : String.fromCharCode(typeByte);
  const magic = header.subarray(257, 263).toString('ascii');

  // Only POSIX 'ustar\0' headers use bytes 345..500 as a filename prefix.
  // GNU tar ('ustar ') stores metadata like atime/ctime in that region.
  let name = rawName;
  if (magic === 'ustar\0') {
    const prefix = decodeCString(header.subarray(345, 500));
    if (prefix.length > 0) {
      name = `${prefix}/${rawName}`;
    }
  }

  return { name, size, mode, mtime, typeFlag };
}

function hasNoDataPayload(typeFlag: string): boolean {
  return (
    typeFlag === '1' ||
    typeFlag === '2' ||
    typeFlag === '3' ||
    typeFlag === '4' ||
    typeFlag === '5' ||
    typeFlag === '6'
  );
}

function parsePaxPath(payload: Buffer): string | null {
  let pathValue: string | null = null;
  let pos = 0;
  while (pos < payload.byteLength) {
    const spaceIdx = payload.indexOf(0x20, pos);
    if (spaceIdx === -1) {
      break;
    }
    const lenText = payload.subarray(pos, spaceIdx).toString('ascii');
    if (!/^[0-9]+$/.test(lenText)) {
      break;
    }
    const recordLen = Number.parseInt(lenText, 10);
    if (recordLen <= spaceIdx - pos + 1 || pos + recordLen > payload.byteLength) {
      break;
    }
    let bodyEnd = pos + recordLen;
    if (payload[bodyEnd - 1] === 0x0a) {
      bodyEnd -= 1;
    }
    const record = payload.subarray(spaceIdx + 1, bodyEnd);
    const eqIdx = record.indexOf(0x3d);
    if (eqIdx !== -1) {
      const key = record.subarray(0, eqIdx).toString('utf8');
      if (key === 'path') {
        pathValue = record.subarray(eqIdx + 1).toString('utf8');
      }
    }
    pos += recordLen;
  }
  return pathValue;
}

class TarByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Buffer | null = null;
  private offset = 0;
  private eof = false;

  constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
    this.reader = reader;
  }

  private async ensureChunk(): Promise<Buffer | null> {
    while (!this.eof) {
      if (this.pending && this.offset < this.pending.byteLength) {
        return this.pending;
      }
      const { value, done } = await this.reader.read();
      if (done) {
        this.eof = true;
        this.pending = null;
        this.offset = 0;
        return null;
      }
      if (value && value.byteLength > 0) {
        this.pending = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        this.offset = 0;
        return this.pending;
      }
    }
    return null;
  }

  async readExactOrEof(length: number): Promise<Buffer | null> {
    if (length === 0) {
      return Buffer.alloc(0);
    }
    const first = await this.ensureChunk();
    if (first === null) {
      return null;
    }

    const firstAvail = first.byteLength - this.offset;
    if (firstAvail >= length) {
      const slice = first.subarray(this.offset, this.offset + length);
      this.offset += length;
      if (this.offset === first.byteLength) {
        this.pending = null;
        this.offset = 0;
      }
      return slice;
    }

    const out = Buffer.allocUnsafe(length);
    let written = 0;
    while (written < length) {
      const chunk = await this.ensureChunk();
      if (chunk === null) {
        throw new Error(`Unexpected EOF in tar stream (expected ${length} bytes, got ${written})`);
      }
      const take = Math.min(length - written, chunk.byteLength - this.offset);
      chunk.copy(out, written, this.offset, this.offset + take);
      this.offset += take;
      written += take;
      if (this.offset === chunk.byteLength) {
        this.pending = null;
        this.offset = 0;
      }
    }
    return out;
  }

  async readExact(length: number): Promise<Buffer> {
    const buf = await this.readExactOrEof(length);
    if (buf === null) {
      throw new Error(`Unexpected EOF in tar stream (expected ${length} bytes, got 0)`);
    }
    return buf;
  }

  async pipeExact(length: number, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const chunk = await this.ensureChunk();
      if (chunk === null) {
        throw new Error(`Unexpected EOF in tar stream (${remaining} bytes remaining)`);
      }
      const take = Math.min(remaining, chunk.byteLength - this.offset);
      const slice = chunk.subarray(this.offset, this.offset + take);
      this.offset += take;
      remaining -= take;
      if (this.offset === chunk.byteLength) {
        this.pending = null;
        this.offset = 0;
      }
      await sink(slice);
    }
  }

  async skipExact(length: number): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const chunk = await this.ensureChunk();
      if (chunk === null) {
        throw new Error(`Unexpected EOF in tar stream while skipping (${remaining} bytes remaining)`);
      }
      const take = Math.min(remaining, chunk.byteLength - this.offset);
      this.offset += take;
      remaining -= take;
      if (this.offset === chunk.byteLength) {
        this.pending = null;
        this.offset = 0;
      }
    }
  }

  async drain(): Promise<void> {
    this.pending = null;
    this.offset = 0;
    while (!this.eof) {
      const { done } = await this.reader.read();
      if (done) {
        this.eof = true;
      }
    }
  }
}

/**
 * Incrementally transforms an uncompressed POSIX tar stream in memory and pipes it through gzip.
 * Non-matching files (such as large database files) stream through chunk-by-chunk with O(1) memory.
 */
export function rewriteTarAndGzip(
  sourceTarStream: ReadableStream<Uint8Array>,
  options: RewriteTarOptions = {},
): RewriteTarResult {
  const normalizedSkip = normalizeSkipSet(options.skipNames);
  const replaceEncrypted = options.replaceEncrypted;
  const matchEncryptedName =
    options.matchEncryptedName ?? ((name: string) => name.endsWith('.enc'));
  const extraEntries = options.extraEntries ?? [];
  const maxEncryptedFileBytes = options.maxEncryptedFileBytes ?? DEFAULT_MAX_ENCRYPTED_FILE_BYTES;

  const gzip = createGzip();
  const abortController = new AbortController();
  let cancelled = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const controllerRef: { current: ReadableStreamDefaultController<Uint8Array> | null } = {
    current: null,
  };

  const abort = (reason?: unknown): void => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    const abortErr = reason instanceof Error ? reason : new Error('Tar stream aborted');
    abortController.abort(abortErr);
    gzip.destroy();
    try {
      controllerRef.current?.error(abortErr);
    } catch {
      // Stream already closed or errored.
    }
    if (reader) {
      void reader.cancel(abortErr).catch(() => {});
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef.current = controller;
      gzip.on('data', (chunk: Buffer) => {
        if (cancelled) {
          return;
        }
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            gzip.pause();
          }
        } catch {
          // Stream already closed or errored.
        }
      });
      gzip.on('end', () => {
        if (cancelled) {
          return;
        }
        try {
          controller.close();
        } catch {
          // Stream already closed or errored.
        }
      });
      gzip.on('error', (err) => {
        if (cancelled) {
          return;
        }
        try {
          controller.error(err);
        } catch {
          // Stream already closed or errored.
        }
      });
    },
    pull() {
      if (!cancelled) {
        gzip.resume();
      }
    },
    async cancel(reason) {
      cancelled = true;
      abortController.abort(reason);
      gzip.destroy();
      if (reader) {
        await reader.cancel(reason).catch(() => {});
      }
    },
  });

  const writeToGzip = (chunk: Uint8Array): Promise<void> => {
    if (cancelled || gzip.destroyed || chunk.byteLength === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const canContinue = gzip.write(chunk);
      if (canContinue) {
        resolve();
        return;
      }
      const cleanup = () => {
        gzip.off('drain', onDrain);
        gzip.off('error', onError);
        gzip.off('close', onClose);
        abortController.signal.removeEventListener('abort', onAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      gzip.once('drain', onDrain);
      gzip.once('error', onError);
      gzip.once('close', onClose);
      abortController.signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  const endGzip = (): Promise<void> => {
    if (cancelled || gzip.destroyed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        gzip.off('finish', onFinish);
        gzip.off('error', onError);
        gzip.off('close', onClose);
        abortController.signal.removeEventListener('abort', onAbort);
      };
      const onFinish = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      gzip.once('finish', onFinish);
      gzip.once('error', onError);
      gzip.once('close', onClose);
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      gzip.end();
    });
  };

  const done = (async (): Promise<void> => {
    reader = sourceTarStream.getReader();
    const tar = new TarByteReader(reader);
    let pendingMetadata: Buffer[] = [];
    let pendingLongName: string | null = null;
    let pendingPaxPath: string | null = null;
    let zeroBlockCount = 0;

    try {
      while (!cancelled) {
        const headerBlock = await tar.readExactOrEof(TAR_BLOCK_SIZE);
        if (headerBlock === null) {
          break;
        }
        if (cancelled) {
          break;
        }

        if (isAllZeroBlock(headerBlock)) {
          zeroBlockCount += 1;
          if (zeroBlockCount >= 2) {
            // Drain any trailing record padding so upstream `tar` exits 0 without SIGPIPE.
            await tar.drain();
            break;
          }
          continue;
        }
        zeroBlockCount = 0;

        const parsed = parseTarHeader(headerBlock);

        // Global PAX extended header applies broadly; forward as-is.
        if (parsed.typeFlag === 'g') {
          await writeToGzip(headerBlock);
          await tar.pipeExact(parsed.size + paddingLength(parsed.size), writeToGzip);
          continue;
        }

        // Per-entry metadata headers (GNU LongLink/LongName or PAX 'x') are held until
        // the following entry so skipping or replacing drops their companion headers too.
        if (parsed.typeFlag === 'L' || parsed.typeFlag === 'K' || parsed.typeFlag === 'x') {
          if (parsed.size > MAX_METADATA_PAYLOAD_BYTES) {
            throw new Error(
              `Tar metadata entry (${parsed.typeFlag}) exceeds ${MAX_METADATA_PAYLOAD_BYTES} bytes`,
            );
          }
          const headerCopy = Buffer.from(headerBlock);
          const payload = await tar.readExact(parsed.size);
          const pad = paddingLength(parsed.size);
          const padBytes = pad > 0 ? await tar.readExact(pad) : Buffer.alloc(0);

          pendingMetadata.push(headerCopy, Buffer.from(payload), Buffer.from(padBytes));
          if (parsed.typeFlag === 'L') {
            pendingLongName = decodeCString(payload);
          } else if (parsed.typeFlag === 'x') {
            const paxPath = parsePaxPath(payload);
            if (paxPath !== null) {
              pendingPaxPath = paxPath;
            }
          }
          continue;
        }

        const effectiveName = pendingPaxPath ?? pendingLongName ?? parsed.name;
        const normalizedName = normalizeTarPath(effectiveName);
        const metadataToFlush = pendingMetadata;
        pendingMetadata = [];
        pendingLongName = null;
        pendingPaxPath = null;

        const dataSize = hasNoDataPayload(parsed.typeFlag) ? 0 : parsed.size;
        const padSize = paddingLength(dataSize);

        if (shouldSkipPath(normalizedName, normalizedSkip)) {
          await tar.skipExact(dataSize + padSize);
          continue;
        }

        const isRegularFile = parsed.typeFlag === '0' || parsed.typeFlag === '\0';
        if (isRegularFile && replaceEncrypted && matchEncryptedName(normalizedName)) {
          if (dataSize > maxEncryptedFileBytes) {
            throw new Error(
              `Encrypted tar entry "${normalizedName}" exceeds max buffered size (${dataSize} > ${maxEncryptedFileBytes} bytes)`,
            );
          }
          const content = await tar.readExact(dataSize);
          const padBytes = padSize > 0 ? await tar.readExact(padSize) : null;
          const replacement = replaceEncrypted(normalizedName, content);

          if (replacement !== null) {
            const replacementHeader = encodeUstarHeader({
              name: replacement.name,
              size: replacement.content.byteLength,
              mode: replacement.mode ?? 0o600,
              typeFlag: '0',
              mtime: replacement.mtime ?? parsed.mtime,
            });
            await writeToGzip(replacementHeader);
            await writeToGzip(replacement.content);
            const repPad = paddingLength(replacement.content.byteLength);
            if (repPad > 0) {
              await writeToGzip(ZERO_BLOCK.subarray(0, repPad));
            }
          } else {
            for (const block of metadataToFlush) {
              await writeToGzip(block);
            }
            await writeToGzip(headerBlock);
            await writeToGzip(content);
            if (padBytes && padBytes.byteLength > 0) {
              await writeToGzip(padBytes);
            }
          }
          continue;
        }

        // Stream non-matching entries directly through gzip with O(1) memory.
        for (const block of metadataToFlush) {
          await writeToGzip(block);
        }
        await writeToGzip(headerBlock);
        await tar.pipeExact(dataSize + padSize, writeToGzip);
      }

      if (cancelled) {
        return;
      }

      for (const extra of extraEntries) {
        const extraHeader = encodeUstarHeader({
          name: extra.name,
          size: extra.content.byteLength,
          mode: extra.mode ?? 0o600,
          typeFlag: '0',
          mtime: extra.mtime ?? 0,
        });
        await writeToGzip(extraHeader);
        await writeToGzip(extra.content);
        const extraPad = paddingLength(extra.content.byteLength);
        if (extraPad > 0) {
          await writeToGzip(ZERO_BLOCK.subarray(0, extraPad));
        }
      }

      await writeToGzip(EOF_BLOCKS);
      await endGzip();
    } catch (err) {
      if (!cancelled) {
        const error = err instanceof Error ? err : new Error(String(err));
        abortController.abort(error);
        try {
          controllerRef.current?.error(error);
        } catch {
          // Stream already errored or closed.
        }
        gzip.destroy(error);
        await reader.cancel(error).catch(() => {});
        throw error;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock may already be released.
      }
    }
  })();

  return { stream, done, abort: () => abort() };
}

export interface GzipStreamOptions {
  /** zlib compression level (1 = fastest, 9 = smallest). Defaults to `1`. */
  level?: number;
}

/**
 * Compresses a `ReadableStream<Uint8Array>` with zlib gzip on the host with full
 * backpressure, cancellation, and error propagation.
 */
export function gzipStream(
  sourceStream: ReadableStream<Uint8Array>,
  options: GzipStreamOptions = {},
): RewriteTarResult {
  const gzip = createGzip({ level: options.level ?? 1 });
  const abortController = new AbortController();
  let cancelled = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const controllerRef: { current: ReadableStreamDefaultController<Uint8Array> | null } = {
    current: null,
  };

  const abort = (reason?: unknown): void => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    const abortErr = reason instanceof Error ? reason : new Error('Gzip stream aborted');
    abortController.abort(abortErr);
    gzip.destroy();
    try {
      controllerRef.current?.error(abortErr);
    } catch {
      // Stream already closed or errored.
    }
    if (reader) {
      void reader.cancel(abortErr).catch(() => {});
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef.current = controller;
      gzip.on('data', (chunk: Buffer) => {
        if (cancelled) {
          return;
        }
        try {
          const copy = new Uint8Array(chunk.byteLength);
          copy.set(chunk);
          controller.enqueue(copy);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            gzip.pause();
          }
        } catch {
          // Stream already closed or errored.
        }
      });
      gzip.on('end', () => {
        if (cancelled) {
          return;
        }
        try {
          controller.close();
        } catch {
          // Stream already closed or errored.
        }
      });
      gzip.on('error', (err) => {
        if (cancelled) {
          return;
        }
        try {
          controller.error(err);
        } catch {
          // Stream already closed or errored.
        }
      });
    },
    pull() {
      if (!cancelled) {
        gzip.resume();
      }
    },
    async cancel(reason) {
      cancelled = true;
      abortController.abort(reason);
      gzip.destroy();
      if (reader) {
        await reader.cancel(reason).catch(() => {});
      }
    },
  });

  const writeChunk = (chunk: Uint8Array): Promise<void> => {
    if (cancelled || gzip.destroyed || chunk.byteLength === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const canContinue = gzip.write(chunk);
      if (canContinue) {
        resolve();
        return;
      }
      const cleanup = () => {
        gzip.off('drain', onDrain);
        gzip.off('error', onError);
        gzip.off('close', onClose);
        abortController.signal.removeEventListener('abort', onAbort);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      gzip.once('drain', onDrain);
      gzip.once('error', onError);
      gzip.once('close', onClose);
      abortController.signal.addEventListener('abort', onAbort, { once: true });
    });
  };

  const endGzip = (): Promise<void> => {
    if (cancelled || gzip.destroyed) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        gzip.off('finish', onFinish);
        gzip.off('error', onError);
        gzip.off('close', onClose);
        abortController.signal.removeEventListener('abort', onAbort);
      };
      const onFinish = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        resolve();
      };
      gzip.once('finish', onFinish);
      gzip.once('error', onError);
      gzip.once('close', onClose);
      abortController.signal.addEventListener('abort', onAbort, { once: true });
      gzip.end();
    });
  };

  const done = (async (): Promise<void> => {
    reader = sourceStream.getReader();
    try {
      while (!cancelled) {
        const { value, done: sourceDone } = await reader.read();
        if (sourceDone) {
          break;
        }
        if (value && value.byteLength > 0) {
          await writeChunk(value);
        }
      }
      if (!cancelled) {
        await endGzip();
      }
    } catch (err) {
      if (!cancelled) {
        const error = err instanceof Error ? err : new Error(String(err));
        abortController.abort(error);
        try {
          controllerRef.current?.error(error);
        } catch {
          // Stream already errored or closed.
        }
        gzip.destroy(error);
        await reader.cancel(error).catch(() => {});
        throw error;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Lock may already be released.
      }
    }
  })();

  return { stream, done, abort: () => abort() };
}
