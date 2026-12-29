import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AES_256_KEY_BYTES,
  AES_GCM_IV_BYTES,
  AES_GCM_TAG_BYTES,
  CIPHER_VERSION,
  createCipher,
  decryptBuffer,
  decryptJson,
  decryptString,
  encryptBuffer,
  encryptJson,
  encryptString,
  parseMasterKey,
} from './crypto.js';

function flipOneByteInBase64(encoded: string, byteIndex = 0): string {
  const buf = Buffer.from(encoded, 'base64');
  const current = buf[byteIndex];
  if (current === undefined) {
    throw new RangeError(`byteIndex ${byteIndex} out of bounds for length ${buf.byteLength}`);
  }
  buf[byteIndex] = current ^ 0x01;
  return buf.toString('base64');
}

describe('parseMasterKey', () => {
  it('accepts valid 32-byte keys encoded as hex, base64, and base64url', () => {
    const rawKey = randomBytes(AES_256_KEY_BYTES);

    expect(parseMasterKey(rawKey.toString('hex'))).toEqual(rawKey);
    expect(parseMasterKey(rawKey.toString('hex').toUpperCase())).toEqual(rawKey);
    expect(parseMasterKey(rawKey.toString('base64'))).toEqual(rawKey);
    expect(parseMasterKey(rawKey.toString('base64url'))).toEqual(rawKey);
    expect(parseMasterKey(`${rawKey.toString('base64url')}=`)).toEqual(rawKey);
  });

  it('decodes base64 and base64url keys containing encoding-specific characters', () => {
    // Bytes producing both '+'/'/' in base64 and '-'/'_' in base64url
    const key = Buffer.from(
      'fbfefcfaf8f6f4f2f0eeeceae8e6e4e2e0dedcdad8d6d4d2d0cecccac8c6c4c2',
      'hex',
    );
    const b64 = key.toString('base64');
    const b64url = key.toString('base64url');
    expect(b64).toMatch(/[+/]/);
    expect(b64url).toMatch(/[-_]/);

    expect(parseMasterKey(b64)).toEqual(key);
    expect(parseMasterKey(b64url)).toEqual(key);
    expect(parseMasterKey(`${b64url}=`)).toEqual(key);
  });

  it('rejects empty, undefined, whitespace, wrong length, and malformed keys', () => {
    const validHex = randomBytes(AES_256_KEY_BYTES).toString('hex');
    const validB64 = randomBytes(AES_256_KEY_BYTES).toString('base64');
    const validB64Url = randomBytes(AES_256_KEY_BYTES).toString('base64url');
    // Flip a trailing unused padding bit in standard base64
    const nonCanonicalB64 = `${validB64.slice(0, 42)}B=`;
    const nonCanonicalB64Alt = `${validB64.slice(0, 42)}C=`;
    const nonCanonicalSample =
      nonCanonicalB64 === validB64 ? nonCanonicalB64Alt : nonCanonicalB64;

    const invalidInputs: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      ` ${validHex}`,
      `${validHex} `,
      `${validHex}\n`,
      `${validHex.slice(0, 10)} ${validHex.slice(10)}`,
      randomBytes(16).toString('hex'),
      randomBytes(31).toString('hex'),
      randomBytes(33).toString('hex'),
      randomBytes(31).toString('base64'),
      randomBytes(33).toString('base64'),
      randomBytes(31).toString('base64url'),
      randomBytes(33).toString('base64url'),
      validB64.slice(0, -1), // missing '=' padding while containing '+' or '/' or just unpadded b64 check
      `${validB64}=`, // extra padding
      `${validB64Url}==`, // extra padding
      'g'.repeat(64), // non-hex
      nonCanonicalSample,
      `${validB64Url.slice(0, 20)}+/${validB64Url.slice(22)}-_`.slice(0, 43), // mixed alphabets
      'not-a-valid-key!!!',
    ];

    for (const input of invalidInputs) {
      if (input === validB64.slice(0, -1) && !/[+/]/.test(input)) {
        // Without '+' or '/', unpadded 43-char string is legitimately valid base64url.
        continue;
      }
      expect(() => parseMasterKey(input)).toThrow();
    }
  });
});

describe('AES-256-GCM buffer, string, and JSON encryption', () => {
  const key = randomBytes(AES_256_KEY_BYTES);
  const otherKey = randomBytes(AES_256_KEY_BYTES);

  it('produces versioned envelopes with expected field lengths and unique random IVs', () => {
    const plaintext = Buffer.from('secret-wallet-key-material');
    const env1 = encryptBuffer(plaintext, key);
    const env2 = encryptBuffer(plaintext, key);

    expect(env1).not.toBe(env2);

    const parts1 = env1.split(':');
    const parts2 = env2.split(':');
    expect(parts1).toHaveLength(4);
    expect(parts2).toHaveLength(4);
    expect(parts1[0]).toBe(CIPHER_VERSION);
    expect(Buffer.from(parts1[1] ?? '', 'base64')).toHaveLength(AES_GCM_IV_BYTES);
    expect(Buffer.from(parts1[2] ?? '', 'base64')).toHaveLength(AES_GCM_TAG_BYTES);
    expect(parts1[1]).not.toBe(parts2[1]);
  });

  it('round-trips binary buffers including empty buffers and random bytes', () => {
    const empty = Buffer.alloc(0);
    const emptyEnvelope = encryptBuffer(empty, key);
    expect(emptyEnvelope.split(':')[3]).toBe('');
    expect(decryptBuffer(emptyEnvelope, key)).toEqual(empty);

    const binary = randomBytes(4096);
    const binaryEnvelope = encryptBuffer(binary, key);
    expect(decryptBuffer(binaryEnvelope, key)).toEqual(binary);
  });

  it('round-trips UTF-8 strings and JSON payloads', () => {
    const text = 'Pylon dedicated node — 🔑 résumé 日本語\nline2';
    const textEnvelope = encryptString(text, key);
    expect(decryptString(textEnvelope, key)).toBe(text);

    const payload = {
      internalHost: 'noid-node-abc',
      containerName: 'noid-abc',
      ownerEmail: 'ops@example.com',
      label: 'primary',
      network: 'noid-cloud-net',
      nested: { count: 3, flags: [true, false, null] },
    };
    const jsonEnvelope = encryptJson(payload, key);
    expect(decryptJson<typeof payload>(jsonEnvelope, key)).toEqual(payload);
  });

  it('rejects wrong key lengths and non-JSON-serializable values', () => {
    const shortKey = randomBytes(16);
    const longKey = randomBytes(48);
    const plaintext = Buffer.from('hello');
    const envelope = encryptBuffer(plaintext, key);

    expect(() => encryptBuffer(plaintext, shortKey)).toThrow(RangeError);
    expect(() => encryptBuffer(plaintext, longKey)).toThrow(RangeError);
    expect(() => decryptBuffer(envelope, shortKey)).toThrow(RangeError);
    expect(() => decryptBuffer(envelope, longKey)).toThrow(RangeError);
    expect(() => createCipher(shortKey)).toThrow(RangeError);
    expect(() => encryptJson(undefined, key)).toThrow(TypeError);
  });

  it('fails decryption with the wrong key', () => {
    const envelope = encryptString('sensitive', key);
    expect(() => decryptString(envelope, otherKey)).toThrow(/authentication failed|key mismatch/i);
  });

  it('rejects tampered IV, auth tag, ciphertext, version, and malformed envelopes', () => {
    const envelope = encryptBuffer(Buffer.from('authenticated-payload'), key);
    const [version, ivB64, tagB64, ctB64] = envelope.split(':') as [
      string,
      string,
      string,
      string,
    ];

    const tamperedIv = `${version}:${flipOneByteInBase64(ivB64)}:${tagB64}:${ctB64}`;
    const tamperedTag = `${version}:${ivB64}:${flipOneByteInBase64(tagB64)}:${ctB64}`;
    const tamperedCt = `${version}:${ivB64}:${tagB64}:${flipOneByteInBase64(ctB64)}`;
    const wrongVersion = `v2:${ivB64}:${tagB64}:${ctB64}`;
    const shortIv = `${version}:${randomBytes(11).toString('base64')}:${tagB64}:${ctB64}`;
    const shortTag = `${version}:${ivB64}:${randomBytes(15).toString('base64')}:${ctB64}`;
    const urlSafeCt = `${version}:${ivB64}:${tagB64}:ab-_`;
    const nonCanonicalTag = `${version}:${ivB64}:${tagB64.replace(/==$/, 'B=')}:${ctB64}`;

    const invalidEnvelopes = [
      '',
      'not-an-envelope',
      `${version}:${ivB64}:${tagB64}`,
      `${envelope}:extra`,
      tamperedIv,
      tamperedTag,
      tamperedCt,
      wrongVersion,
      shortIv,
      shortTag,
      urlSafeCt,
      nonCanonicalTag,
      `${version}:!!!:${tagB64}:${ctB64}`,
      `${version}:${ivB64}:${tagB64}:abc`,
    ];

    for (const invalid of invalidEnvelopes) {
      expect(() => decryptBuffer(invalid, key)).toThrow();
    }
  });

  it('creates an isolated cipher instance using a defensive copy of the key', () => {
    const mutableKey = Buffer.from(key);
    const cipher = createCipher(mutableKey);
    mutableKey.fill(0);

    const buf = Buffer.from([0, 1, 2, 3, 255]);
    const bufEnv = cipher.encryptBuffer(buf);
    expect(cipher.decryptBuffer(bufEnv)).toEqual(buf);
    expect(decryptBuffer(bufEnv, key)).toEqual(buf);

    const strEnv = cipher.encryptString('hello world');
    expect(cipher.decryptString(strEnv)).toBe('hello world');

    const jsonEnv = cipher.encryptJson({ ok: true });
    expect(cipher.decryptJson<{ ok: boolean }>(jsonEnv)).toEqual({ ok: true });
  });
});
