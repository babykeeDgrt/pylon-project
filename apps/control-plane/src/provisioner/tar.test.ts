import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeUstarHeader, rewriteTarAndGzip } from './tar.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function bufferToReadableStream(
  data: Buffer,
  chunkSize = 64 * 1024,
): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, data.byteLength);
      controller.enqueue(data.subarray(offset, end));
      offset = end;
    },
  });
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

function padTarData(content: Buffer): Buffer {
  const rem = content.byteLength % 512;
  if (rem === 0) {
    return content;
  }
  return Buffer.concat([content, Buffer.alloc(512 - rem, 0)]);
}

function buildTar(
  entries: readonly {
    name: string;
    content?: Buffer;
    mode?: number;
    typeFlag?: '0' | '5';
    mtime?: number;
  }[],
): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const typeFlag = entry.typeFlag ?? '0';
    const content = typeFlag === '5' ? Buffer.alloc(0) : (entry.content ?? Buffer.alloc(0));
    parts.push(
      encodeUstarHeader({
        name: entry.name,
        size: content.byteLength,
        mode: entry.mode,
        typeFlag,
        mtime: entry.mtime,
      }),
    );
    if (content.byteLength > 0) {
      parts.push(padTarData(content));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

function encryptAesGcm(plaintext: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.from(`v1:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`, 'utf8');
}

function decryptAesGcm(envelopeBuf: Buffer, key: Buffer): Buffer {
  const parts = envelopeBuf.toString('utf8').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Malformed encrypted envelope');
  }
  const iv = Buffer.from(parts[1]!, 'base64');
  const tag = Buffer.from(parts[2]!, 'base64');
  const ciphertext = Buffer.from(parts[3]!, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function verifyHeaderChecksum(header: Buffer): boolean {
  const expectedText = header
    .subarray(148, 156)
    .toString('ascii')
    .replace(/[\s\0]+/g, '');
  const expected = Number.parseInt(expectedText, 8);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  return sum === expected;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('encodeUstarHeader', () => {
  it('encodes regular file and directory headers with valid POSIX ustar checksums', () => {
    const fileHeader = encodeUstarHeader({
      name: 'wallet.key',
      size: 123,
      mode: 0o600,
      mtime: 1_700_000_000,
    });
    expect(fileHeader.byteLength).toBe(512);
    expect(fileHeader.subarray(257, 263).toString('ascii')).toBe('ustar\0');
    expect(fileHeader.subarray(263, 265).toString('ascii')).toBe('00');
    expect(fileHeader[156]).toBe('0'.charCodeAt(0));
    expect(verifyHeaderChecksum(fileHeader)).toBe(true);

    const dirHeader = encodeUstarHeader({
      name: 'native-media',
      size: 999,
      typeFlag: '5',
    });
    expect(dirHeader.subarray(0, 13).toString('ascii')).toBe('native-media/');
    expect(dirHeader[156]).toBe('5'.charCodeAt(0));
    expect(dirHeader.subarray(124, 135).toString('ascii')).toBe('00000000000');
    expect(dirHeader.subarray(100, 107).toString('ascii')).toBe('0000755');
    expect(verifyHeaderChecksum(dirHeader)).toBe(true);
  });

  it('splits paths longer than 100 bytes into prefix and name fields', () => {
    const longPath = `${'segment/'.repeat(16)}nested-leaf/artifact-file.bin`;
    expect(Buffer.byteLength(longPath, 'utf8')).toBeGreaterThan(100);
    expect(Buffer.byteLength(longPath, 'utf8')).toBeLessThan(255);

    const header = encodeUstarHeader({ name: longPath, size: 42 });
    const name = header.subarray(0, 100).toString('utf8').split('\0')[0]!;
    const prefix = header.subarray(345, 500).toString('utf8').split('\0')[0]!;
    expect(`${prefix}/${name}`).toBe(longPath);
    expect(verifyHeaderChecksum(header)).toBe(true);
  });

  it('rejects paths that cannot fit in POSIX ustar or contain NUL bytes', () => {
    expect(() => encodeUstarHeader({ name: 'a'.repeat(101), size: 0 })).toThrow(RangeError);
    expect(() => encodeUstarHeader({ name: `${'a/'.repeat(130)}end`, size: 0 })).toThrow(RangeError);
    expect(() => encodeUstarHeader({ name: 'bad\0name', size: 0 })).toThrow(RangeError);
    expect(() => encodeUstarHeader({ name: 'neg', size: -1 })).toThrow(RangeError);
  });
});

describe('rewriteTarAndGzip', () => {
  it('round-trips regular files, directories, symlinks, and long paths (>100 chars) via GNU tar', async () => {
    const srcDir = makeTempDir('tar-src-');
    const longSubdir = path.join('nested', 'dir_alpha_0123456789', 'dir_beta_0123456789', 'dir_gamma_0123456789', 'dir_delta_0123456789');
    fs.mkdirSync(path.join(srcDir, longSubdir), { recursive: true });
    const longRel = path.join(longSubdir, 'payload_file_0123456789.txt');
    expect(longRel.length).toBeGreaterThan(100);

    const longContent = 'hello from a long path entry\n';
    fs.writeFileSync(path.join(srcDir, 'hello.txt'), 'world\n', { mode: 0o644 });
    fs.writeFileSync(path.join(srcDir, longRel), longContent, { mode: 0o644 });
    fs.symlinkSync('hello.txt', path.join(srcDir, 'hello-link'));

    const sourceTar = execFileSync('tar', ['-C', srcDir, '-cf', '-', '.']);
    const result = rewriteTarAndGzip(bufferToReadableStream(sourceTar, 777));
    const gzipped = await readAllBytes(result.stream);
    await result.done;

    const outDir = makeTempDir('tar-out-');
    const archivePath = path.join(outDir, 'archive.tar.gz');
    fs.writeFileSync(archivePath, gzipped);

    const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    expect(listing).toContain('hello.txt');
    expect(listing).toContain('hello-link');
    expect(listing).toContain(longRel);

    const extractDir = path.join(outDir, 'extracted');
    fs.mkdirSync(extractDir);
    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir]);
    expect(fs.readFileSync(path.join(extractDir, 'hello.txt'), 'utf8')).toBe('world\n');
    expect(fs.readFileSync(path.join(extractDir, longRel), 'utf8')).toBe(longContent);
    expect(fs.readlinkSync(path.join(extractDir, 'hello-link'))).toBe('hello.txt');
  });

  it('decrypt-replaces wallet.key.enc and p2p_identity.key.enc with mode 0600 and zero .enc leftovers', async () => {
    const key = randomBytes(32);
    const walletPlain = Buffer.from('DECRYPTED_WALLET_KEY_MATERIAL\n', 'utf8');
    const p2pPlain = Buffer.from('DECRYPTED_P2P_IDENTITY_KEY_MATERIAL\n', 'utf8');

    const rawTar = buildTar([
      { name: './native-media', typeFlag: '5' },
      { name: './native-media/sample.txt', content: Buffer.from('sample\n'), mode: 0o644 },
      { name: './wallet.key.enc', content: encryptAesGcm(walletPlain, key), mode: 0o600 },
      { name: './p2p_identity.key.enc', content: encryptAesGcm(p2pPlain, key), mode: 0o600 },
    ]);

    const result = rewriteTarAndGzip(bufferToReadableStream(rawTar, 333), {
      replaceEncrypted: (normalizedName, content) => {
        if (normalizedName === 'wallet.key.enc') {
          return { name: 'wallet.key', content: decryptAesGcm(content, key), mode: 0o600 };
        }
        if (normalizedName === 'p2p_identity.key.enc') {
          return { name: 'p2p_identity.key', content: decryptAesGcm(content, key), mode: 0o600 };
        }
        return null;
      },
    });

    const gzipped = await readAllBytes(result.stream);
    await result.done;

    const dir = makeTempDir('tar-decrypt-');
    const archivePath = path.join(dir, 'backup.tar.gz');
    fs.writeFileSync(archivePath, gzipped);

    const verboseList = execFileSync('tar', ['-tzvf', archivePath], { encoding: 'utf8' });
    expect(verboseList).not.toContain('.enc');
    expect(verboseList).toMatch(/^-rw-------\s.*wallet\.key$/m);
    expect(verboseList).toMatch(/^-rw-------\s.*p2p_identity\.key$/m);

    const walletOut = execFileSync('tar', ['-xOzf', archivePath, 'wallet.key']);
    const p2pOut = execFileSync('tar', ['-xOzf', archivePath, 'p2p_identity.key']);
    const sampleOut = execFileSync('tar', ['-xOzf', archivePath, './native-media/sample.txt']);
    expect(walletOut.equals(walletPlain)).toBe(true);
    expect(p2pOut.equals(p2pPlain)).toBe(true);
    expect(sampleOut.toString('utf8')).toBe('sample\n');
  });

  it('drops entries matching skipNames (including subdirectories and leading ./) and appends extraEntries', async () => {
    const rawTar = buildTar([
      { name: './mdbx.lck', content: Buffer.from('lock') },
      { name: './snapshot-staging', typeFlag: '5' },
      { name: './snapshot-staging/chunk.bin', content: Buffer.from('temp-chunk') },
      { name: './peers.json', content: Buffer.from('{"peers":[]}\n') },
      { name: './other.enc', content: Buffer.from('keep-me') },
    ]);

    const result = rewriteTarAndGzip(bufferToReadableStream(rawTar, 1024), {
      skipNames: new Set(['./mdbx.lck', 'snapshot-staging']),
      replaceEncrypted: () => null,
      extraEntries: [
        { name: 'RESTORE_NOTE.txt', content: Buffer.from('restored\n'), mode: 0o600 },
      ],
    });

    const gzipped = await readAllBytes(result.stream);
    await result.done;

    const dir = makeTempDir('tar-skip-');
    const archivePath = path.join(dir, 'filtered.tar.gz');
    fs.writeFileSync(archivePath, gzipped);

    const names = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' })
      .trim()
      .split('\n');
    expect(names).toEqual(['./peers.json', './other.enc', 'RESTORE_NOTE.txt']);
    expect(execFileSync('tar', ['-xOzf', archivePath, 'RESTORE_NOTE.txt'], { encoding: 'utf8' })).toBe(
      'restored\n',
    );
    expect(execFileSync('tar', ['-xOzf', archivePath, './other.enc'], { encoding: 'utf8' })).toBe(
      'keep-me',
    );
  });

  it('streams large non-matching files (~2 MB) through without buffering them in replaceEncrypted', async () => {
    const bigData = randomBytes(2 * 1024 * 1024 + 137);
    const rawTar = buildTar([
      { name: './mdbx.dat', content: bigData, mode: 0o644 },
      { name: './notes.enc', content: Buffer.from('ignored-by-predicate'), mode: 0o644 },
    ]);

    const replaceEncrypted = vi.fn(() => null);
    const matchEncryptedName = vi.fn(
      (name: string) => name === 'wallet.key.enc' || name === 'p2p_identity.key.enc',
    );

    const result = rewriteTarAndGzip(bufferToReadableStream(rawTar, 13 * 1024), {
      matchEncryptedName,
      replaceEncrypted,
    });
    const gzipped = await readAllBytes(result.stream);
    await result.done;

    expect(replaceEncrypted).not.toHaveBeenCalled();
    expect(matchEncryptedName).toHaveBeenCalledWith('mdbx.dat');
    expect(matchEncryptedName).toHaveBeenCalledWith('notes.enc');

    const dir = makeTempDir('tar-large-');
    const archivePath = path.join(dir, 'large.tar.gz');
    fs.writeFileSync(archivePath, gzipped);
    const extracted = execFileSync('tar', ['-xOzf', archivePath, './mdbx.dat'], {
      maxBuffer: 8 * 1024 * 1024,
    });
    expect(extracted.equals(bigData)).toBe(true);
  });

  it('propagates errors from replaceEncrypted (e.g. wrong key) to both stream and done', async () => {
    const encryptKey = randomBytes(32);
    const wrongKey = randomBytes(32);
    const rawTar = buildTar([
      { name: './wallet.key.enc', content: encryptAesGcm(Buffer.from('secret'), encryptKey), mode: 0o600 },
    ]);

    const result = rewriteTarAndGzip(bufferToReadableStream(rawTar), {
      replaceEncrypted: (normalizedName, content) => ({
        name: normalizedName.replace(/\.enc$/, ''),
        content: decryptAesGcm(content, wrongKey),
        mode: 0o600,
      }),
    });

    const streamRead = readAllBytes(result.stream);
    await expect(Promise.all([streamRead, result.done])).rejects.toThrow();
    await expect(result.done).rejects.toThrow();
  });

  it('propagates invalid tar header checksum errors', async () => {
    const rawTar = buildTar([{ name: 'good.txt', content: Buffer.from('ok') }]);
    rawTar[10] = (rawTar[10] ?? 0) ^ 0xff; // corrupt name byte without recomputing checksum

    const result = rewriteTarAndGzip(bufferToReadableStream(rawTar));
    const streamRead = readAllBytes(result.stream);
    await expect(Promise.all([streamRead, result.done])).rejects.toThrow(/checksum/i);
  });

  it('handles GNU LongLink (>255 char) entries when skipped or passed through', async () => {
    const srcDir = makeTempDir('tar-gnu-long-');
    const deepRel = path.join(
      'level_01_very_long_directory_name_segment',
      'level_02_very_long_directory_name_segment',
      'level_03_very_long_directory_name_segment',
      'level_04_very_long_directory_name_segment',
      'level_05_very_long_directory_name_segment',
      'level_06_very_long_directory_name_segment',
      'deep_file.txt',
    );
    expect(deepRel.length).toBeGreaterThan(255);
    fs.mkdirSync(path.join(srcDir, path.dirname(deepRel)), { recursive: true });
    fs.writeFileSync(path.join(srcDir, deepRel), 'deep-content\n');
    fs.writeFileSync(path.join(srcDir, 'keep.txt'), 'kept\n');

    const sourceTar = execFileSync('tar', ['--format=gnu', '-C', srcDir, '-cf', '-', '.']);
    const result = rewriteTarAndGzip(bufferToReadableStream(sourceTar, 512), {
      skipNames: new Set(['level_01_very_long_directory_name_segment']),
    });
    const gzipped = await readAllBytes(result.stream);
    await result.done;

    const dir = makeTempDir('tar-gnu-out-');
    const archivePath = path.join(dir, 'gnu.tar.gz');
    fs.writeFileSync(archivePath, gzipped);
    const names = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' });
    expect(names).toContain('keep.txt');
    expect(names).not.toContain('deep_file.txt');
  });

  it('handles stream cancellation cleanly without unhandled rejections', async () => {
    const bigTar = buildTar([{ name: './big.bin', content: Buffer.alloc(1024 * 1024, 0x41) }]);
    const onCancel = vi.fn();
    let offset = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bigTar.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + 4096, bigTar.byteLength);
        controller.enqueue(bigTar.subarray(offset, end));
        offset = end;
      },
      cancel: onCancel,
    });

    const result = rewriteTarAndGzip(source);
    await result.stream.cancel('client aborted');
    await result.done;
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('outputs valid gzip containing two 512-byte zero EOF blocks', async () => {
    const rawTar = buildTar([{ name: 'a.txt', content: Buffer.from('abc') }]);
    const result = rewriteTarAndGzip(bufferToReadableStream(rawTar));
    const gzipped = await readAllBytes(result.stream);
    await result.done;

    const uncompressed = gunzipSync(gzipped);
    expect(uncompressed.byteLength % 512).toBe(0);
    expect(uncompressed.subarray(uncompressed.byteLength - 1024).equals(Buffer.alloc(1024, 0))).toBe(
      true,
    );
  });

  it('propagates abort() to destroy gzip and cancel the source stream immediately', async () => {
    const onCancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel: onCancel,
    });

    const result = rewriteTarAndGzip(source);
    result.abort();
    await result.done;
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
