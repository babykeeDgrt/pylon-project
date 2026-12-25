import { describe, expect, it } from 'vitest';
import {
  extractBearerToken,
  generateBearerToken,
  hashToken,
  verifyToken,
} from './tokens.js';

describe('token utilities', () => {
  it('generates 32-byte base64url bearer tokens with high uniqueness', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const token = generateBearerToken();
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(token, 'base64url').length).toBe(32);
      seen.add(token);
    }
    expect(seen.size).toBe(20);
  });

  it('hashes tokens to lowercase SHA-256 hex digest', () => {
    const digest = hashToken('test-token');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe('4c5dc9b7708905f77f5e5d16316b5dfb425e68cb326dcd55a860e90a7707031e');
  });

  it('verifies matching tokens and fails closed on edge cases', () => {
    const token = generateBearerToken();
    const expected = hashToken(token);

    expect(verifyToken(token, expected)).toBe(true);
    expect(verifyToken(`${token}x`, expected)).toBe(false);
    expect(verifyToken(token, hashToken('other'))).toBe(false);

    // Fail-closed edge cases
    expect(verifyToken('', expected)).toBe(false);
    expect(verifyToken(null, expected)).toBe(false);
    expect(verifyToken(undefined, expected)).toBe(false);
    expect(verifyToken(12345, expected)).toBe(false);
    expect(verifyToken(token, '')).toBe(false);
    expect(verifyToken(token, expected.slice(0, 62))).toBe(false);
    expect(verifyToken(token, `${expected}00`)).toBe(false);
    expect(verifyToken(token, expected.toUpperCase())).toBe(false);
    expect(verifyToken(token, 'g'.repeat(64))).toBe(false);
    expect(verifyToken(token, null)).toBe(false);
  });
});

describe('extractBearerToken', () => {
  it('extracts valid bearer tokens with case-insensitive scheme', () => {
    expect(extractBearerToken('Bearer abc123_-XYZ')).toBe('abc123_-XYZ');
    expect(extractBearerToken('bearer my-token')).toBe('my-token');
    expect(extractBearerToken('BEARER tok.1')).toBe('tok.1');
  });

  it('rejects malformed headers strictly', () => {
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken(null)).toBeNull();
    expect(extractBearerToken('')).toBeNull();
    expect(extractBearerToken('Bearer')).toBeNull();
    expect(extractBearerToken('Bearer ')).toBeNull();
    expect(extractBearerToken('Bearer  tok')).toBeNull();
    expect(extractBearerToken('Bearer\ttok')).toBeNull();
    expect(extractBearerToken(' Bearer tok')).toBeNull();
    expect(extractBearerToken('Bearer tok ')).toBeNull();
    expect(extractBearerToken('Bearer tok extra')).toBeNull();
    expect(extractBearerToken('Basic dXNlcjpwYXNz')).toBeNull();
    expect(extractBearerToken('Token abc')).toBeNull();
  });
});
