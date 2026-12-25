import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BEARER_HEADER_RE = /^Bearer (\S+)$/i;

/**
 * Generates a cryptographically strong bearer token (32 random bytes, base64url encoded).
 */
export function generateBearerToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Computes the SHA-256 lowercase hex digest of a bearer token.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Verifies a candidate bearer token against an expected SHA-256 lowercase hex digest
 * using `crypto.timingSafeEqual`. Fails closed on empty, non-string, or malformed inputs.
 */
export function verifyToken(token: unknown, expectedHash: unknown): boolean {
  if (typeof token !== 'string' || token.length === 0) {
    return false;
  }
  if (typeof expectedHash !== 'string' || !SHA256_HEX_RE.test(expectedHash)) {
    return false;
  }
  const actualBuf = Buffer.from(hashToken(token), 'hex');
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Strictly parses an `Authorization: Bearer <token>` header.
 * Scheme matching is case-insensitive; requires a single ASCII space and a single
 * non-empty token with no surrounding or internal whitespace.
 */
export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (typeof authHeader !== 'string' || authHeader.length === 0) {
    return null;
  }
  const match = BEARER_HEADER_RE.exec(authHeader);
  if (!match) {
    return null;
  }
  const token = match[1];
  return token && token.length > 0 ? token : null;
}
