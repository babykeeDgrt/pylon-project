import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const AES_256_KEY_BYTES = 32;
export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const CIPHER_VERSION = 'v1';

const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const BASE64URL_KEY_RE = /^[A-Za-z0-9_-]{43}=?$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface Cipher {
  encryptBuffer(plaintext: Buffer): string;
  decryptBuffer(envelope: string): Buffer;
  encryptString(plaintext: string): string;
  decryptString(envelope: string): string;
  encryptJson(value: unknown): string;
  decryptJson<T = unknown>(envelope: string): T;
}

function assertValidKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.byteLength !== AES_256_KEY_BYTES) {
    throw new RangeError(`AES-256-GCM key must be a ${AES_256_KEY_BYTES}-byte Buffer`);
  }
}

function decodeStrictBase64(encoded: string, fieldName: string): Buffer {
  if (encoded.length === 0) {
    return Buffer.alloc(0);
  }
  if (encoded.length % 4 !== 0 || !STRICT_BASE64_RE.test(encoded)) {
    throw new Error(`Invalid base64 encoding for ${fieldName}`);
  }
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64') !== encoded) {
    throw new Error(`Non-canonical base64 encoding for ${fieldName}`);
  }
  return decoded;
}

/**
 * Strictly parses a 32-byte AES-256 master key encoded as 64-char hex,
 * standard base64, or base64url. Rejects empty, undefined, whitespace,
 * invalid characters/padding, and wrong decoded byte lengths.
 */
export function parseMasterKey(raw: string | undefined): Buffer {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('Master encryption key is missing or empty');
  }

  if (HEX_KEY_RE.test(raw)) {
    const key = Buffer.from(raw, 'hex');
    if (key.byteLength === AES_256_KEY_BYTES) {
      return key;
    }
  }

  if (BASE64_KEY_RE.test(raw)) {
    const key = Buffer.from(raw, 'base64');
    if (key.byteLength === AES_256_KEY_BYTES && key.toString('base64') === raw) {
      return key;
    }
  }

  if (BASE64URL_KEY_RE.test(raw)) {
    const key = Buffer.from(raw, 'base64url');
    const canonical = key.toString('base64url');
    const isValidPadding = raw === canonical || raw === `${canonical}=`;
    if (key.byteLength === AES_256_KEY_BYTES && isValidPadding) {
      return key;
    }
  }

  throw new Error(
    `Master encryption key must be ${AES_256_KEY_BYTES} bytes encoded as 64-char hex, base64, or base64url`,
  );
}

/**
 * Encrypts a binary Buffer using AES-256-GCM with a fresh 12-byte random IV.
 * Envelope format: `v1:<iv_b64>:<tag_b64>:<ciphertext_b64>`.
 */
export function encryptBuffer(plaintext: Buffer, key: Buffer): string {
  assertValidKey(key);
  if (!Buffer.isBuffer(plaintext)) {
    throw new TypeError('Plaintext must be a Buffer');
  }

  const iv = randomBytes(AES_GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: AES_GCM_TAG_BYTES,
  });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${CIPHER_VERSION}:${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/**
 * Decrypts and authenticates an AES-256-GCM envelope produced by `encryptBuffer`.
 * Throws on invalid key length, malformed envelope, unsupported version, or auth failure.
 */
export function decryptBuffer(envelope: string, key: Buffer): Buffer {
  assertValidKey(key);
  if (typeof envelope !== 'string' || envelope.length === 0) {
    throw new Error('Encrypted envelope must be a non-empty string');
  }

  const parts = envelope.split(':');
  if (parts.length !== 4) {
    throw new Error('Malformed encrypted envelope: expected 4 colon-separated parts');
  }

  const version = parts[0];
  const ivB64 = parts[1];
  const tagB64 = parts[2];
  const ciphertextB64 = parts[3];

  if (
    version === undefined ||
    ivB64 === undefined ||
    tagB64 === undefined ||
    ciphertextB64 === undefined
  ) {
    throw new Error('Malformed encrypted envelope: missing components');
  }
  if (version !== CIPHER_VERSION) {
    throw new Error(`Unsupported encrypted envelope version: ${version}`);
  }

  const iv = decodeStrictBase64(ivB64, 'IV');
  if (iv.byteLength !== AES_GCM_IV_BYTES) {
    throw new Error(`Invalid IV length: expected ${AES_GCM_IV_BYTES} bytes, got ${iv.byteLength}`);
  }

  const tag = decodeStrictBase64(tagB64, 'auth tag');
  if (tag.byteLength !== AES_GCM_TAG_BYTES) {
    throw new Error(
      `Invalid auth tag length: expected ${AES_GCM_TAG_BYTES} bytes, got ${tag.byteLength}`,
    );
  }

  const ciphertext = decodeStrictBase64(ciphertextB64, 'ciphertext');

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: AES_GCM_TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (err) {
    throw new Error('Failed to decrypt envelope: authentication failed or key mismatch', {
      cause: err,
    });
  }
}

export function encryptString(plaintext: string, key: Buffer): string {
  if (typeof plaintext !== 'string') {
    throw new TypeError('Plaintext must be a string');
  }
  return encryptBuffer(Buffer.from(plaintext, 'utf8'), key);
}

export function decryptString(envelope: string, key: Buffer): string {
  return decryptBuffer(envelope, key).toString('utf8');
}

export function encryptJson(value: unknown, key: Buffer): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError('Value is not JSON-serializable');
  }
  return encryptString(serialized, key);
}

export function decryptJson<T = unknown>(envelope: string, key: Buffer): T {
  return JSON.parse(decryptString(envelope, key)) as T;
}

/**
 * Creates a reusable AES-256-GCM cipher helper holding a defensive copy of `key`.
 */
export function createCipher(key: Buffer): Cipher {
  assertValidKey(key);
  const keyCopy = Buffer.from(key);

  return {
    encryptBuffer: (plaintext) => encryptBuffer(plaintext, keyCopy),
    decryptBuffer: (envelope) => decryptBuffer(envelope, keyCopy),
    encryptString: (plaintext) => encryptString(plaintext, keyCopy),
    decryptString: (envelope) => decryptString(envelope, keyCopy),
    encryptJson: (value) => encryptJson(value, keyCopy),
    decryptJson: <T = unknown>(envelope: string) => decryptJson<T>(envelope, keyCopy),
  };
}
