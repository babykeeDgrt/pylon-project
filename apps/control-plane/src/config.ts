import {
  API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
  API_NODES_RATE_LIMIT_PER_MIN,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DOCKER_NETWORK,
  DEFAULT_PAID_PERIOD_DAYS,
  DEFAULT_SHARED_POOL_POLL_INTERVAL_MS,
  DEFAULT_SHARED_POOL_SIZE,
  DEFAULT_SUSPENDED_GRACE_DAYS,
  MAX_CONCURRENT_NODES,
  RPC_GATEWAY_PORT,
  RPC_RATE_LIMIT_PER_MIN,
  RPC_UPSTREAM_TIMEOUT_MS,
  isAuthMode,
  stripTrailingSlashes,
  type AuthMode,
} from '@noid-cloud/shared';
import {
  DEFAULT_NODE_CPU_LIMIT,
  DEFAULT_NODE_MEMORY_LIMIT,
  SAFE_RESOURCE_LIMIT_RE,
} from './provisioner/docker.js';
import { parseMasterKey } from './security/index.js';

/**
 * Deterministic 32-byte key used ONLY when `AUTH_MODE=local-test` and `NODE_ENV !== 'production'`
 * and `ENCRYPTION_MASTER_KEY` is omitted. Never used in `supabase` mode or production.
 */
export const LOCAL_TEST_DEFAULT_KEY_HEX =
  '30312d6c6f63616c2d746573742d6f6e6c792d6b65792d303030303030303031';

export interface AppConfig {
  port: number;
  host: string;
  databasePath: string;
  authMode: AuthMode;
  supabaseUrl: string | undefined;
  supabaseAnonKey: string | undefined;
  supabaseServiceRoleKey: string | undefined;
  encryptionMasterKey: Buffer;
  suspendedGraceDays: number;
  paidPeriodDays: number;
  dockerNetwork: string;
  parano1dImage: string;
  parano1dNetwork: string;
  nodeMemoryLimit: string;
  nodeCpuLimit: string;
  maxConcurrentNodes: number;
  adminApiKey: string | undefined;
  allowedOrigins: readonly string[];
  publicBaseUrl: string | undefined;
  staticDir: string | undefined;
  trustProxy: boolean;
  trustedProxyHops?: number;
  rpcGatewayPort: number;
  rpcUpstreamTimeoutMs: number;
  rpcRateLimitPerMin: number;
  apiNodesRateLimitPerMin: number;
  apiCreateNodeRateLimitPerHour: number;
  sharedPoolSize: number;
  sharedPoolUrls: readonly string[];
  sharedPoolPollIntervalMs: number;
  indexerUrl: string | undefined;
}

const INTEGER_RE = /^\d+$/;

function parseIntInRange(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return defaultValue;
  }
  if (!INTEGER_RE.test(trimmed)) {
    throw new Error(`Invalid integer for ${name}: "${raw}"`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max} (got ${raw})`);
  }
  return value;
}

function parseBoolean(name: string, raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined) {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') {
    return defaultValue;
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no' || normalized === 'off') {
    return false;
  }
  throw new Error(`Invalid boolean for ${name}: "${raw}"`);
}

function parseOptionalString(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalUrl(raw: string | undefined): string | undefined {
  const value = parseOptionalString(raw);
  if (value === undefined) {
    return undefined;
  }
  return stripTrailingSlashes(value);
}

function parseStringWithDefault(raw: string | undefined, defaultValue: string): string {
  return parseOptionalString(raw) ?? defaultValue;
}

function parseResourceLimit(name: string, raw: string | undefined, defaultValue: string): string {
  const value = parseOptionalString(raw);
  if (value === undefined) {
    return defaultValue;
  }
  if (!SAFE_RESOURCE_LIMIT_RE.test(value)) {
    throw new Error(`Invalid resource limit for ${name}: "${raw}"`);
  }
  return value;
}

/**
 * Parses a comma-separated list of allowed CORS origins, trimming whitespace and stripping
 * trailing slashes. Supports `*` as a wildcard origin. Falls back to `DEFAULT_ALLOWED_ORIGINS`.
 */
export function parseAllowedOrigins(raw: string | undefined): readonly string[] {
  if (raw === undefined) {
    return [...DEFAULT_ALLOWED_ORIGINS];
  }
  const items = raw
    .split(',')
    .map((entry) => stripTrailingSlashes(entry.trim()))
    .filter((entry) => entry.length > 0);

  if (items.length === 0) {
    return [...DEFAULT_ALLOWED_ORIGINS];
  }
  return items;
}

/**
 * Parses a comma-separated list of explicit shared-pool RPC node URLs.
 * Trims whitespace, strips trailing slashes, and rejects non-HTTP(S) schemes,
 * missing hostnames, embedded credentials, query strings, hash fragments, and whitespace.
 */
export function parseSharedPoolUrls(raw: string | undefined): readonly string[] {
  if (raw === undefined) {
    return [];
  }
  const trimmedRaw = raw.trim();
  if (trimmedRaw.length === 0) {
    return [];
  }

  const entries = trimmedRaw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const urls: string[] = [];
  for (const entry of entries) {
    if (/\s/.test(entry)) {
      throw new Error(`Invalid SHARED_POOL_URLS entry (contains whitespace): "${entry}"`);
    }
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`Invalid SHARED_POOL_URLS entry (malformed URL): "${entry}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(
        `Invalid SHARED_POOL_URLS entry (protocol must be http: or https:): "${entry}"`,
      );
    }
    if (parsed.hostname.length === 0) {
      throw new Error(`Invalid SHARED_POOL_URLS entry (missing hostname): "${entry}"`);
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new Error(
        `Invalid SHARED_POOL_URLS entry (embedded credentials are not allowed): "${entry}"`,
      );
    }
    if (parsed.search !== '' || entry.includes('?')) {
      throw new Error(
        `Invalid SHARED_POOL_URLS entry (query strings are not allowed): "${entry}"`,
      );
    }
    if (parsed.hash !== '' || entry.includes('#')) {
      throw new Error(
        `Invalid SHARED_POOL_URLS entry (hash fragments are not allowed): "${entry}"`,
      );
    }
    urls.push(stripTrailingSlashes(entry));
  }

  return urls;
}

function assertMockModeRemoved(env: NodeJS.ProcessEnv): void {
  const rawMock = env.PARANO1D_MOCK;
  if (rawMock !== undefined) {
    const normalized = rawMock.trim().toLowerCase();
    if (normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on') {
      throw new Error(
        `PARANO1D_MOCK="${rawMock}" is not supported: mock mode has been removed. Configure a real parano1d node image via PARANO1D_IMAGE (or SHARED_POOL_URLS).`,
      );
    }
    if (
      normalized !== '' &&
      normalized !== '0' &&
      normalized !== 'false' &&
      normalized !== 'no' &&
      normalized !== 'off'
    ) {
      throw new Error(
        `Invalid PARANO1D_MOCK="${rawMock}": mock mode has been removed. Unset PARANO1D_MOCK (or set it to "0"/"false").`,
      );
    }
  }

  const rawMockImage = parseOptionalString(env.PARANO1D_MOCK_IMAGE);
  if (rawMockImage !== undefined) {
    throw new Error(
      `PARANO1D_MOCK_IMAGE="${rawMockImage}" is not supported: mock mode has been removed. Configure a real parano1d node image via PARANO1D_IMAGE.`,
    );
  }
}

/**
 * Loads and validates typed control-plane configuration from environment variables.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  assertMockModeRemoved(env);

  const rawAuthMode = parseOptionalString(env.AUTH_MODE) ?? 'supabase';
  if (!isAuthMode(rawAuthMode)) {
    throw new Error(`Invalid AUTH_MODE: "${rawAuthMode}" (expected "supabase" or "local-test")`);
  }
  const authMode: AuthMode = rawAuthMode;
  const isProduction = parseOptionalString(env.NODE_ENV) === 'production';

  const supabaseUrl = parseOptionalUrl(env.SUPABASE_URL);
  const supabaseAnonKey = parseOptionalString(env.SUPABASE_ANON_KEY);
  const supabaseServiceRoleKey = parseOptionalString(env.SUPABASE_SERVICE_ROLE_KEY);

  let encryptionMasterKey: Buffer;
  const rawMasterKey = env.ENCRYPTION_MASTER_KEY;
  if (rawMasterKey !== undefined && rawMasterKey.trim().length > 0) {
    encryptionMasterKey = parseMasterKey(rawMasterKey);
  } else if (authMode === 'supabase' || isProduction) {
    throw new Error(
      'ENCRYPTION_MASTER_KEY is required when AUTH_MODE=supabase or NODE_ENV=production',
    );
  } else {
    encryptionMasterKey = parseMasterKey(LOCAL_TEST_DEFAULT_KEY_HEX);
  }

  if (authMode === 'supabase') {
    const missing: string[] = [];
    if (!supabaseUrl) {
      missing.push('SUPABASE_URL');
    }
    if (!supabaseAnonKey) {
      missing.push('SUPABASE_ANON_KEY');
    }
    if (!supabaseServiceRoleKey) {
      missing.push('SUPABASE_SERVICE_ROLE_KEY');
    }
    if (missing.length > 0) {
      throw new Error(`Missing required environment variable(s) for AUTH_MODE=supabase: ${missing.join(', ')}`);
    }
  }

  const adminApiKey = parseOptionalString(env.ADMIN_API_KEY);
  if (adminApiKey !== undefined && /\s/.test(adminApiKey)) {
    throw new Error(
      'ADMIN_API_KEY must not contain whitespace (Bearer token authentication rejects whitespace)',
    );
  }

  return {
    port: parseIntInRange('PORT', env.PORT, 8080, 1, 65535),
    host: parseStringWithDefault(env.HOST, '0.0.0.0'),
    databasePath: parseStringWithDefault(env.DATABASE_PATH, './data/noid-cloud.db'),
    authMode,
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    encryptionMasterKey,
    suspendedGraceDays: parseIntInRange(
      'SUSPENDED_GRACE_DAYS',
      env.SUSPENDED_GRACE_DAYS,
      DEFAULT_SUSPENDED_GRACE_DAYS,
      1,
      365,
    ),
    paidPeriodDays: parseIntInRange(
      'PAID_PERIOD_DAYS',
      env.PAID_PERIOD_DAYS,
      DEFAULT_PAID_PERIOD_DAYS,
      1,
      3650,
    ),
    dockerNetwork: parseStringWithDefault(env.DOCKER_NETWORK, DEFAULT_DOCKER_NETWORK),
    parano1dImage: parseStringWithDefault(env.PARANO1D_IMAGE, 'noid-cloud/parano1d-node:local'),
    parano1dNetwork: parseStringWithDefault(env.PARANO1D_NETWORK, 'mainnet'),
    nodeMemoryLimit: parseResourceLimit(
      'NODE_MEMORY_LIMIT',
      env.NODE_MEMORY_LIMIT,
      DEFAULT_NODE_MEMORY_LIMIT,
    ),
    nodeCpuLimit: parseResourceLimit(
      'NODE_CPU_LIMIT',
      env.NODE_CPU_LIMIT,
      DEFAULT_NODE_CPU_LIMIT,
    ),
    maxConcurrentNodes: parseIntInRange(
      'MAX_CONCURRENT_NODES',
      env.MAX_CONCURRENT_NODES,
      MAX_CONCURRENT_NODES,
      1,
      1000,
    ),
    adminApiKey,
    allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    publicBaseUrl: parseOptionalUrl(env.PUBLIC_BASE_URL),
    staticDir: parseOptionalString(env.STATIC_DIR),
    trustProxy: parseBoolean('TRUST_PROXY', env.TRUST_PROXY, false),
    ...(parseOptionalString(env.TRUSTED_PROXY_HOPS) !== undefined
      ? {
          trustedProxyHops: parseIntInRange(
            'TRUSTED_PROXY_HOPS',
            env.TRUSTED_PROXY_HOPS,
            1,
            1,
            20,
          ),
        }
      : {}),
    rpcGatewayPort: parseIntInRange('RPC_GATEWAY_PORT', env.RPC_GATEWAY_PORT, RPC_GATEWAY_PORT, 1, 65535),
    rpcUpstreamTimeoutMs: parseIntInRange(
      'RPC_UPSTREAM_TIMEOUT_MS',
      env.RPC_UPSTREAM_TIMEOUT_MS,
      RPC_UPSTREAM_TIMEOUT_MS,
      1_000,
      300_000,
    ),
    rpcRateLimitPerMin: parseIntInRange(
      'RPC_RATE_LIMIT_PER_MIN',
      env.RPC_RATE_LIMIT_PER_MIN,
      RPC_RATE_LIMIT_PER_MIN,
      1,
      100_000,
    ),
    apiNodesRateLimitPerMin: parseIntInRange(
      'API_NODES_RATE_LIMIT_PER_MIN',
      env.API_NODES_RATE_LIMIT_PER_MIN,
      API_NODES_RATE_LIMIT_PER_MIN,
      1,
      100_000,
    ),
    apiCreateNodeRateLimitPerHour: parseIntInRange(
      'API_CREATE_NODE_RATE_LIMIT_PER_HOUR',
      env.API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
      API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
      1,
      100_000,
    ),
    sharedPoolSize: parseIntInRange(
      'SHARED_POOL_SIZE',
      env.SHARED_POOL_SIZE,
      DEFAULT_SHARED_POOL_SIZE,
      0,
      16,
    ),
    sharedPoolUrls: parseSharedPoolUrls(env.SHARED_POOL_URLS),
    sharedPoolPollIntervalMs: parseIntInRange(
      'SHARED_POOL_POLL_INTERVAL_MS',
      env.SHARED_POOL_POLL_INTERVAL_MS,
      DEFAULT_SHARED_POOL_POLL_INTERVAL_MS,
      1_000,
      120_000,
    ),
    indexerUrl: parseOptionalUrl(env.INDEXER_URL),
  };
}
