import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export const WEBHOOK_SIGNATURE_HEADER = 'X-Pylon-Signature';
export const WEBHOOK_EVENT_ID_HEADER = 'X-Pylon-Event-Id';
export const WEBHOOK_EVENT_TYPE_HEADER = 'X-Pylon-Event-Type';
export const WEBHOOK_TIMESTAMP_HEADER = 'X-Pylon-Timestamp';
export const WEBHOOK_SECRET_PREFIX = 'whsec_';
export const DEFAULT_SIGNATURE_TOLERANCE_SEC = 300;
export const MAX_WEBHOOK_URL_LENGTH = 2048;

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const HEX_DIGEST_RE = /^[0-9a-f]{64}$/i;

export interface ValidateWebhookUrlOptions {
  allowInsecureLocalhost?: boolean;
}

export type ValidateWebhookUrlResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

export function generateWebhookSecret(): string {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function signWebhookPayload(params: {
  secret: string;
  payload: string;
  timestampSec?: number;
}): { timestampSec: number; signature: string; header: string } {
  const timestampSec = params.timestampSec ?? Math.floor(Date.now() / 1000);
  const signedContent = `${timestampSec}.${params.payload}`;
  const signature = createHmac('sha256', params.secret).update(signedContent, 'utf8').digest('hex');
  return {
    timestampSec,
    signature,
    header: `t=${timestampSec},v1=${signature}`,
  };
}

export function buildWebhookHeaders(params: {
  secret: string;
  payload: string;
  eventId: string;
  eventType: string;
  timestampSec?: number;
}): Record<string, string> {
  const signed = signWebhookPayload({
    secret: params.secret,
    payload: params.payload,
    timestampSec: params.timestampSec,
  });
  return {
    'Content-Type': 'application/json',
    [WEBHOOK_SIGNATURE_HEADER]: signed.header,
    [WEBHOOK_EVENT_ID_HEADER]: params.eventId,
    [WEBHOOK_EVENT_TYPE_HEADER]: params.eventType,
    [WEBHOOK_TIMESTAMP_HEADER]: String(signed.timestampSec),
  };
}

export function verifyWebhookSignature(params: {
  secret: string;
  payload: string;
  header: string;
  toleranceSec?: number;
  nowSec?: number;
}): boolean {
  if (!params.secret || !params.header) {
    return false;
  }

  let timestampStr: string | null = null;
  const v1Signatures: string[] = [];

  for (const part of params.header.split(',')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) {
      timestampStr = value;
    } else if (key === 'v1' && HEX_DIGEST_RE.test(value)) {
      v1Signatures.push(value.toLowerCase());
    }
  }

  if (!timestampStr || v1Signatures.length === 0) {
    return false;
  }

  const timestampSec = Number(timestampStr);
  if (!Number.isSafeInteger(timestampSec) || timestampSec <= 0) {
    return false;
  }

  const toleranceSec = params.toleranceSec ?? DEFAULT_SIGNATURE_TOLERANCE_SEC;
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (toleranceSec >= 0 && Math.abs(nowSec - timestampSec) > toleranceSec) {
    return false;
  }

  const expectedHex = createHmac('sha256', params.secret)
    .update(`${timestampSec}.${params.payload}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const candidate of v1Signatures) {
    const candidateBuf = Buffer.from(candidate, 'hex');
    if (candidateBuf.byteLength === expectedBuf.byteLength && timingSafeEqual(candidateBuf, expectedBuf)) {
      return true;
    }
  }

  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return true;
  }
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const normalized = ip.toLowerCase();
  const [leftRaw, rightRaw] = normalized.split('::');
  if (normalized.split('::').length > 2) {
    return null;
  }

  const parseSide = (side: string | undefined): number[] | null => {
    if (!side) {
      return [];
    }
    const parts = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? '';
      if (part.includes('.')) {
        if (i !== parts.length - 1) {
          return null;
        }
        const octets = parseIpv4Octets(part);
        if (!octets) {
          return null;
        }
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) {
          return null;
        }
        out.push(Number.parseInt(part, 16));
      }
    }
    return out;
  };

  const left = parseSide(leftRaw);
  const right = parseSide(rightRaw);
  if (!left || !right) {
    return null;
  }

  if (rightRaw === undefined) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - left.length - right.length;
  if (missing < 0) {
    return null;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost' || bare === '127.0.0.1' || bare === '::1') {
    return true;
  }
  if (isIP(bare) === 6) {
    const groups = expandIpv6(bare);
    if (
      groups &&
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    ) {
      return true;
    }
  }
  return false;
}

export function isPrivateOrBlockedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const family = isIP(ip);
  if (family === 4) {
    return isBlockedIpv4(ip);
  }
  if (family === 6) {
    const groups = expandIpv6(ip);
    if (!groups) {
      return true;
    }
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    // :: unspecified and ::1 loopback
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) {
      return true;
    }
    // IPv4-mapped ::ffff:0:0/96
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      const a = (g6 >> 8) & 0xff;
      const b = g6 & 0xff;
      const c = (g7 >> 8) & 0xff;
      const d = g7 & 0xff;
      return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
    }
    // fc00::/7 unique local address
    if ((g0 & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfe80) {
      return true;
    }
    // ff00::/8 multicast
    if ((g0 & 0xff00) === 0xff00) {
      return true;
    }
    // 2001:db8::/32 documentation
    if (g0 === 0x2001 && g1 === 0x0db8) {
      return true;
    }
    return false;
  }
  return true;
}

export function validateWebhookUrl(
  raw: string,
  options: ValidateWebhookUrlOptions = {},
): ValidateWebhookUrlResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Webhook URL must be a string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    return { ok: false, error: `Webhook URL must be between 1 and ${MAX_WEBHOOK_URL_LENGTH} characters` };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: 'Webhook URL must not contain whitespace' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Webhook URL is malformed' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: 'Webhook URL must not contain embedded credentials' };
  }
  if (parsed.hash !== '') {
    return { ok: false, error: 'Webhook URL must not contain hash fragments' };
  }

  const allowLocal = options.allowInsecureLocalhost === true;
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (!bareHost) {
    return { ok: false, error: 'Webhook URL is missing a hostname' };
  }

  if (BLOCKED_HOSTNAMES.has(bareHost) || bareHost.endsWith('.internal')) {
    return { ok: false, error: 'Webhook URL host is not allowed' };
  }

  if (parsed.protocol === 'http:') {
    if (!allowLocal || !isLoopbackHost(bareHost)) {
      return { ok: false, error: 'Webhook URL must use https://' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use https://' };
  }

  if (bareHost === 'localhost' && !allowLocal) {
    return { ok: false, error: 'Webhook URL host is not allowed' };
  }

  if (isIP(bareHost) !== 0 && isPrivateOrBlockedIp(bareHost)) {
    if (!allowLocal || !isLoopbackHost(bareHost)) {
      return { ok: false, error: 'Webhook URL must not point to a private or loopback IP address' };
    }
  }

  return { ok: true, url: parsed.toString() };
}

export async function assertWebhookUrlResolvesPublic(
  urlStr: string,
  options: ValidateWebhookUrlOptions & {
    lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  } = {},
): Promise<{ ok: true } | { ok: false; error: string }> {
  const validated = validateWebhookUrl(urlStr, options);
  if (!validated.ok) {
    return validated;
  }

  const parsed = new URL(validated.url);
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allowLocal = options.allowInsecureLocalhost === true;

  if (isIP(bareHost) !== 0) {
    if (isPrivateOrBlockedIp(bareHost) && (!allowLocal || !isLoopbackHost(bareHost))) {
      return { ok: false, error: 'Webhook URL resolves to a blocked IP address' };
    }
    return { ok: true };
  }

  if (allowLocal && bareHost === 'localhost') {
    return { ok: true };
  }

  const resolveFn = options.lookupFn ?? ((host: string) => lookup(host, { all: true }));
  let records: Array<{ address: string }>;
  try {
    records = await resolveFn(bareHost);
  } catch {
    return { ok: false, error: 'Failed to resolve webhook hostname' };
  }

  if (records.length === 0) {
    return { ok: false, error: 'Webhook hostname did not resolve to any address' };
  }

  for (const record of records) {
    if (isPrivateOrBlockedIp(record.address)) {
      if (!allowLocal || !isLoopbackHost(record.address)) {
        return { ok: false, error: 'Webhook URL resolves to a private or loopback IP address' };
      }
    }
  }

  return { ok: true };
}
