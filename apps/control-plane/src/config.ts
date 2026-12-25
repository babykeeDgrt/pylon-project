import {
  API_CREATE_NODE_RATE_LIMIT_PER_HOUR,
  API_NODES_RATE_LIMIT_PER_MIN,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_DOCKER_NETWORK,
  DEFAULT_NODE_TTL_HOURS,
  MAX_CONCURRENT_NODES,
  RPC_GATEWAY_PORT,
  RPC_RATE_LIMIT_PER_MIN,
  RPC_UPSTREAM_TIMEOUT_MS,
  validateTtlHours,
} from '@noid-cloud/shared';
import {
  DEFAULT_NODE_CPU_LIMIT,
  DEFAULT_NODE_MEMORY_LIMIT,
  SAFE_RESOURCE_LIMIT_RE,
} from './provisioner/docker.js';

export interface AppConfig {
  port: number;
  host: string;
  databasePath: string;
  dockerNetwork: string;
  parano1dImage: string;
  parano1dMockImage: string;
  parano1dMock: boolean;
  parano1dNetwork: string;
  nodeMemoryLimit: string;
  nodeCpuLimit: string;
  maxConcurrentNodes: number;
  defaultNodeTtlHours: number;
  adminApiKey: string | undefined;
  allowedOrigins: readonly string[];
  publicBaseUrl: string | undefined;
  staticDir: string | undefined;
  trustProxy: boolean;
  rpcGatewayPort: number;
  rpcUpstreamTimeoutMs: number;
  rpcRateLimitPerMin: number;
  apiNodesRateLimitPerMin: number;
  apiCreateNodeRateLimitPerHour: number;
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
  return value.replace(/\/+$/, '');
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
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => entry.length > 0);

  if (items.length === 0) {
    return [...DEFAULT_ALLOWED_ORIGINS];
  }
  return items;
}

/**
 * Loads and validates typed control-plane configuration from environment variables.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const defaultNodeTtlHours = parseIntInRange(
    'DEFAULT_NODE_TTL_HOURS',
    env.DEFAULT_NODE_TTL_HOURS,
    DEFAULT_NODE_TTL_HOURS,
    1,
    72,
  );
  const ttlValidation = validateTtlHours(defaultNodeTtlHours);
  if (!ttlValidation.ok) {
    throw new Error(`Invalid DEFAULT_NODE_TTL_HOURS: ${ttlValidation.error}`);
  }

  return {
    port: parseIntInRange('PORT', env.PORT, 8080, 1, 65535),
    host: parseStringWithDefault(env.HOST, '0.0.0.0'),
    databasePath: parseStringWithDefault(env.DATABASE_PATH, './data/noid-cloud.db'),
    dockerNetwork: parseStringWithDefault(env.DOCKER_NETWORK, DEFAULT_DOCKER_NETWORK),
    parano1dImage: parseStringWithDefault(env.PARANO1D_IMAGE, 'noid-cloud/parano1d-node:local'),
    parano1dMockImage: parseStringWithDefault(
      env.PARANO1D_MOCK_IMAGE,
      'noid-cloud/parano1d-node:mock',
    ),
    parano1dMock: parseBoolean('PARANO1D_MOCK', env.PARANO1D_MOCK, false),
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
    defaultNodeTtlHours: ttlValidation.ttlHours,
    adminApiKey: parseOptionalString(env.ADMIN_API_KEY),
    allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    publicBaseUrl: parseOptionalUrl(env.PUBLIC_BASE_URL),
    staticDir: parseOptionalString(env.STATIC_DIR),
    trustProxy: parseBoolean('TRUST_PROXY', env.TRUST_PROXY, false),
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
  };
}
