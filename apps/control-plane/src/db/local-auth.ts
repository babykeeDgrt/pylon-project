import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountUser, LocalAuthResponse } from '@noid-cloud/shared';
import { generateBearerToken, hashToken } from '../security/tokens.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LETTER_RE = /[A-Za-z]/;
const DIGIT_RE = /[0-9]/;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 64;
const MAX_EMAIL_LENGTH = 254;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;
const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DUMMY_PASSWORD_SALT = Buffer.alloc(SCRYPT_SALT_BYTES, 0x5a);
const DUMMY_PASSWORD_HASH = scryptSync('placeholder-password-1', DUMMY_PASSWORD_SALT, SCRYPT_KEY_BYTES);

export class LocalAuthError extends Error {
  readonly status: 400 | 401 | 409;

  constructor(status: 400 | 401 | 409, message: string) {
    super(message);
    this.name = 'LocalAuthError';
    this.status = status;
  }
}

export interface LocalAuthStoreOptions {
  now?: () => number;
  sessionTtlMs?: number;
}

interface LocalUserRow {
  id: string;
  email: string;
  password_hash: string;
}

interface SessionLookupRow {
  id: string;
  email: string;
  expires_at: string;
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new LocalAuthError(400, 'Email is required');
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(normalized)) {
    throw new LocalAuthError(400, 'Please enter a valid email address');
  }
  return normalized;
}

function validatePassword(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new LocalAuthError(400, 'Password is required');
  }
  if (raw.length < MIN_PASSWORD_LENGTH) {
    throw new LocalAuthError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (raw.length > MAX_PASSWORD_LENGTH) {
    throw new LocalAuthError(400, `Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
  if (!LETTER_RE.test(raw) || !DIGIT_RE.test(raw)) {
    throw new LocalAuthError(400, 'Password must include at least one letter and one number');
  }
  return raw;
}

function hashPassword(password: string): string {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = scryptSync(password, salt, SCRYPT_KEY_BYTES);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPasswordHash(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const saltHex = parts[1];
  const hashHex = parts[2];
  if (!saltHex || !hashHex || !/^[0-9a-f]+$/i.test(saltHex) || !/^[0-9a-f]+$/i.test(hashHex)) {
    return false;
  }
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.byteLength === 0 || expected.byteLength !== SCRYPT_KEY_BYTES) {
    return false;
  }
  const actual = scryptSync(password, salt, SCRYPT_KEY_BYTES);
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return /UNIQUE constraint failed/i.test(err.message);
}

/**
 * SQLite-backed user/session store used solely in `AUTH_MODE=local-test`.
 */
export class LocalAuthStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;

  constructor(db: DatabaseSync, options: LocalAuthStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  }

  private issueSession(userId: string): string {
    const accessToken = generateBearerToken();
    const tokenHash = hashToken(accessToken);
    const nowMs = this.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.sessionTtlMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO local_sessions (token_hash, user_id, created_at, expires_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(tokenHash, userId, createdAt, expiresAt);

    return accessToken;
  }

  register(email: string, password: string): LocalAuthResponse {
    const normalizedEmail = normalizeEmail(email);
    const validPassword = validatePassword(password);
    const id = randomUUID();
    const createdAt = new Date(this.now()).toISOString();
    const passwordHash = hashPassword(validPassword);

    try {
      this.db
        .prepare(
          `INSERT INTO local_users (id, email, password_hash, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, normalizedEmail, passwordHash, createdAt);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new LocalAuthError(409, 'An account with this email already exists');
      }
      throw err;
    }

    const accessToken = this.issueSession(id);
    return {
      accessToken,
      user: { id, email: normalizedEmail },
    };
  }

  login(email: string, password: string): LocalAuthResponse {
    const normalizedEmail = normalizeEmail(email);
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
      throw new LocalAuthError(401, 'Invalid email or password');
    }

    const row = this.db
      .prepare(`SELECT id, email, password_hash FROM local_users WHERE email = ?`)
      .get(normalizedEmail) as LocalUserRow | undefined;

    if (!row) {
      // Perform a dummy scrypt comparison so unknown emails incur comparable work.
      const candidate = scryptSync(password, DUMMY_PASSWORD_SALT, SCRYPT_KEY_BYTES);
      timingSafeEqual(candidate, DUMMY_PASSWORD_HASH);
      throw new LocalAuthError(401, 'Invalid email or password');
    }

    if (!verifyPasswordHash(password, row.password_hash)) {
      throw new LocalAuthError(401, 'Invalid email or password');
    }

    const accessToken = this.issueSession(row.id);
    return {
      accessToken,
      user: { id: row.id, email: row.email },
    };
  }

  verifySession(token: string): AccountUser | null {
    if (typeof token !== 'string' || token.length === 0) {
      return null;
    }
    const tokenHash = hashToken(token);
    const row = this.db
      .prepare(
        `SELECT u.id, u.email, s.expires_at
         FROM local_sessions s
         JOIN local_users u ON u.id = s.user_id
         WHERE s.token_hash = ?`,
      )
      .get(tokenHash) as SessionLookupRow | undefined;

    if (!row) {
      return null;
    }

    const expiresAtMs = Date.parse(row.expires_at);
    if (Number.isNaN(expiresAtMs) || expiresAtMs <= this.now()) {
      this.db.prepare(`DELETE FROM local_sessions WHERE token_hash = ?`).run(tokenHash);
      return null;
    }

    return { id: row.id, email: row.email };
  }

  logout(token: string): void {
    if (typeof token !== 'string' || token.length === 0) {
      return;
    }
    this.db.prepare(`DELETE FROM local_sessions WHERE token_hash = ?`).run(hashToken(token));
  }
}
