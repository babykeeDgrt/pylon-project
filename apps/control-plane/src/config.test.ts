import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_PAID_PERIOD_DAYS,
  DEFAULT_SHARED_POOL_POLL_INTERVAL_MS,
  DEFAULT_SHARED_POOL_SIZE,
  DEFAULT_SUSPENDED_GRACE_DAYS,
  MAX_CONCURRENT_NODES,
} from '@noid-cloud/shared';
import {
  LOCAL_TEST_DEFAULT_KEY_HEX,
  loadConfig,
  parseAllowedOrigins,
  parseSharedPoolUrls,
} from './config.js';

const VALID_HEX_KEY = 'ab'.repeat(32);
const BASE_SUPABASE_ENV: NodeJS.ProcessEnv = {
  AUTH_MODE: 'supabase',
  SUPABASE_URL: 'https://proj.supabase.co///',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  ENCRYPTION_MASTER_KEY: VALID_HEX_KEY,
};

describe('parseAllowedOrigins', () => {
  it('defaults to DEFAULT_ALLOWED_ORIGINS when undefined or empty', () => {
    expect(parseAllowedOrigins(undefined)).toEqual([...DEFAULT_ALLOWED_ORIGINS]);
    expect(parseAllowedOrigins('')).toEqual([...DEFAULT_ALLOWED_ORIGINS]);
    expect(parseAllowedOrigins('   ,  , ')).toEqual([...DEFAULT_ALLOWED_ORIGINS]);
  });

  it('trims entries and strips trailing slashes', () => {
    expect(parseAllowedOrigins(' http://localhost:5173/ , https://clause.example.com/// ')).toEqual([
      'http://localhost:5173',
      'https://clause.example.com',
    ]);
  });

  it('supports wildcard origin *', () => {
    expect(parseAllowedOrigins('*')).toEqual(['*']);
  });
});

describe('parseSharedPoolUrls', () => {
  it('returns an empty array when undefined or empty', () => {
    expect(parseSharedPoolUrls(undefined)).toEqual([]);
    expect(parseSharedPoolUrls('')).toEqual([]);
    expect(parseSharedPoolUrls('   ,  , ')).toEqual([]);
  });

  it('trims entries, accepts http/https, and strips trailing slashes', () => {
    expect(
      parseSharedPoolUrls(' http://10.0.0.2:9602/ , https://rpc.example.com/v1/// '),
    ).toEqual(['http://10.0.0.2:9602', 'https://rpc.example.com/v1']);
  });

  it('rejects malformed, non-HTTP(S), credentialed, query, hash, and whitespace URLs', () => {
    expect(() => parseSharedPoolUrls('not-a-url')).toThrow(/SHARED_POOL_URLS/);
    expect(() => parseSharedPoolUrls('ftp://rpc.example.com:9602')).toThrow(/http: or https:/);
    expect(() => parseSharedPoolUrls('ws://rpc.example.com:9602')).toThrow(/http: or https:/);
    expect(() => parseSharedPoolUrls('https://user:pass@rpc.example.com')).toThrow(/credentials/);
    expect(() => parseSharedPoolUrls('https://user@rpc.example.com')).toThrow(/credentials/);
    expect(() => parseSharedPoolUrls('https://rpc.example.com?token=1')).toThrow(/query/);
    expect(() => parseSharedPoolUrls('https://rpc.example.com?')).toThrow(/query/);
    expect(() => parseSharedPoolUrls('https://rpc.example.com#frag')).toThrow(/hash/);
    expect(() => parseSharedPoolUrls('https://rpc.example.com#')).toThrow(/hash/);
    expect(() => parseSharedPoolUrls('https://rpc.example.com/a b')).toThrow(/whitespace/);
  });
});

describe('loadConfig', () => {
  it('fails closed on empty env because AUTH_MODE defaults to supabase', () => {
    expect(() => loadConfig({})).toThrow(/ENCRYPTION_MASTER_KEY/);
  });

  it('fails closed in supabase mode when any Supabase env var is missing', () => {
    expect(() =>
      loadConfig({
        ...BASE_SUPABASE_ENV,
        SUPABASE_URL: undefined,
      }),
    ).toThrow(/SUPABASE_URL/);
    expect(() =>
      loadConfig({
        ...BASE_SUPABASE_ENV,
        SUPABASE_ANON_KEY: '   ',
      }),
    ).toThrow(/SUPABASE_ANON_KEY/);
    expect(() =>
      loadConfig({
        ...BASE_SUPABASE_ENV,
        SUPABASE_SERVICE_ROLE_KEY: undefined,
      }),
    ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() =>
      loadConfig({
        ...BASE_SUPABASE_ENV,
        ENCRYPTION_MASTER_KEY: undefined,
      }),
    ).toThrow(/ENCRYPTION_MASTER_KEY/);
  });

  it('fails closed in production even when AUTH_MODE=local-test if ENCRYPTION_MASTER_KEY is missing', () => {
    expect(() =>
      loadConfig({
        AUTH_MODE: 'local-test',
        NODE_ENV: 'production',
      }),
    ).toThrow(/ENCRYPTION_MASTER_KEY/);
  });

  it('uses deterministic local-test key only when AUTH_MODE=local-test and not production', () => {
    const config = loadConfig({ AUTH_MODE: 'local-test' });
    expect(config).toEqual({
      port: 8080,
      host: '0.0.0.0',
      databasePath: './data/noid-cloud.db',
      authMode: 'local-test',
      supabaseUrl: undefined,
      supabaseAnonKey: undefined,
      supabaseServiceRoleKey: undefined,
      encryptionMasterKey: Buffer.from(LOCAL_TEST_DEFAULT_KEY_HEX, 'hex'),
      suspendedGraceDays: DEFAULT_SUSPENDED_GRACE_DAYS,
      paidPeriodDays: DEFAULT_PAID_PERIOD_DAYS,
      dockerNetwork: 'noid-cloud-net',
      parano1dImage: 'noid-cloud/parano1d-node:local',
      parano1dNetwork: 'mainnet',
      maxConcurrentNodes: MAX_CONCURRENT_NODES,
      nodeMemoryLimit: '2g',
      nodeCpuLimit: '1',
      adminApiKey: undefined,
      allowedOrigins: [...DEFAULT_ALLOWED_ORIGINS],
      publicBaseUrl: undefined,
      staticDir: undefined,
      trustProxy: false,
      rpcGatewayPort: 9602,
      rpcUpstreamTimeoutMs: 30_000,
      rpcRateLimitPerMin: 120,
      apiNodesRateLimitPerMin: 30,
      apiCreateNodeRateLimitPerHour: 5,
      sharedPoolSize: DEFAULT_SHARED_POOL_SIZE,
      sharedPoolUrls: [],
      sharedPoolPollIntervalMs: DEFAULT_SHARED_POOL_POLL_INTERVAL_MS,
    });
  });

  it('parses supabase mode and all overrides accurately', () => {
    const config = loadConfig({
      ...BASE_SUPABASE_ENV,
      PORT: '9090',
      HOST: '127.0.0.1',
      DATABASE_PATH: '/var/lib/noid/db.sqlite',
      SUSPENDED_GRACE_DAYS: '14',
      PAID_PERIOD_DAYS: '60',
      DOCKER_NETWORK: 'custom-net',
      PARANO1D_IMAGE: 'custom/node:v2',
      PARANO1D_NETWORK: 'testnet',
      MAX_CONCURRENT_NODES: '12',
      NODE_MEMORY_LIMIT: '4g',
      NODE_CPU_LIMIT: '2',
      ADMIN_API_KEY: '  secret-key  ',
      ALLOWED_ORIGINS: 'https://ide.example.com/,https://app.example.com//',
      PUBLIC_BASE_URL: 'https://cloud.example.com/',
      STATIC_DIR: '/srv/web',
      TRUST_PROXY: 'true',
      RPC_GATEWAY_PORT: '9702',
      RPC_UPSTREAM_TIMEOUT_MS: '15000',
      RPC_RATE_LIMIT_PER_MIN: '240',
      API_NODES_RATE_LIMIT_PER_MIN: '60',
      API_CREATE_NODE_RATE_LIMIT_PER_HOUR: '10',
      SHARED_POOL_SIZE: '3',
      SHARED_POOL_URLS: 'http://10.0.1.10:9602/, https://shared.example.com///',
      SHARED_POOL_POLL_INTERVAL_MS: '5000',
    });

    expect(config).toEqual({
      port: 9090,
      host: '127.0.0.1',
      databasePath: '/var/lib/noid/db.sqlite',
      authMode: 'supabase',
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-key',
      supabaseServiceRoleKey: 'service-role-key',
      encryptionMasterKey: Buffer.from(VALID_HEX_KEY, 'hex'),
      suspendedGraceDays: 14,
      paidPeriodDays: 60,
      dockerNetwork: 'custom-net',
      parano1dImage: 'custom/node:v2',
      parano1dNetwork: 'testnet',
      maxConcurrentNodes: 12,
      nodeMemoryLimit: '4g',
      nodeCpuLimit: '2',
      adminApiKey: 'secret-key',
      allowedOrigins: ['https://ide.example.com', 'https://app.example.com'],
      publicBaseUrl: 'https://cloud.example.com',
      staticDir: '/srv/web',
      trustProxy: true,
      rpcGatewayPort: 9702,
      rpcUpstreamTimeoutMs: 15_000,
      rpcRateLimitPerMin: 240,
      apiNodesRateLimitPerMin: 60,
      apiCreateNodeRateLimitPerHour: 10,
      sharedPoolSize: 3,
      sharedPoolUrls: ['http://10.0.1.10:9602', 'https://shared.example.com'],
      sharedPoolPollIntervalMs: 5_000,
    });
  });

  it('parses base64 ENCRYPTION_MASTER_KEY and allows explicit key in local-test mode', () => {
    const rawKey = Buffer.alloc(32, 7);
    const config = loadConfig({
      AUTH_MODE: 'local-test',
      ENCRYPTION_MASTER_KEY: rawKey.toString('base64'),
    });
    expect(config.encryptionMasterKey.equals(rawKey)).toBe(true);
  });

  it('rejects invalid ENCRYPTION_MASTER_KEY even in local-test mode', () => {
    expect(() =>
      loadConfig({
        AUTH_MODE: 'local-test',
        ENCRYPTION_MASTER_KEY: 'too-short',
      }),
    ).toThrow(/Master encryption key/);
    expect(() =>
      loadConfig({
        AUTH_MODE: 'local-test',
        ENCRYPTION_MASTER_KEY: ` ${VALID_HEX_KEY} `,
      }),
    ).toThrow(/Master encryption key/);
  });

  it('treats blank optional strings as undefined', () => {
    const config = loadConfig({
      AUTH_MODE: 'local-test',
      ADMIN_API_KEY: '   ',
      PUBLIC_BASE_URL: '',
      STATIC_DIR: '  ',
      PARANO1D_MOCK: 'false',
    });
    expect(config.adminApiKey).toBeUndefined();
    expect(config.publicBaseUrl).toBeUndefined();
    expect(config.staticDir).toBeUndefined();
  });

  it('rejects removed PARANO1D_MOCK truthy/invalid values and non-empty PARANO1D_MOCK_IMAGE', () => {
    for (const value of ['1', 'true', 'TRUE', ' yes ', 'On', 'maybe']) {
      expect(() => loadConfig({ AUTH_MODE: 'local-test', PARANO1D_MOCK: value })).toThrow(
        /mock mode has been removed/i,
      );
    }
    expect(() =>
      loadConfig({ AUTH_MODE: 'local-test', PARANO1D_MOCK_IMAGE: 'noid-cloud/parano1d-node:mock' }),
    ).toThrow(/PARANO1D_MOCK_IMAGE.*mock mode has been removed/i);

    for (const value of [undefined, '', '   ', '0', 'false', 'FALSE', ' no ', 'off']) {
      expect(() => loadConfig({ AUTH_MODE: 'local-test', PARANO1D_MOCK: value })).not.toThrow();
    }
    expect(() => loadConfig({ AUTH_MODE: 'local-test', PARANO1D_MOCK_IMAGE: '   ' })).not.toThrow();
  });

  it('rejects ADMIN_API_KEY containing internal whitespace', () => {
    expect(() =>
      loadConfig({
        AUTH_MODE: 'local-test',
        ADMIN_API_KEY: 'invalid admin key',
      }),
    ).toThrow(/ADMIN_API_KEY must not contain whitespace/);
  });

  it('rejects invalid AUTH_MODE, integers, out-of-range values, and invalid booleans', () => {
    expect(() => loadConfig({ AUTH_MODE: 'magic' })).toThrow(/AUTH_MODE/);
    expect(() => loadConfig({ AUTH_MODE: 'local-test', PORT: '8080abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ AUTH_MODE: 'local-test', PORT: '0' })).toThrow(/PORT/);
    expect(() => loadConfig({ AUTH_MODE: 'local-test', PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadConfig({ AUTH_MODE: 'local-test', SUSPENDED_GRACE_DAYS: '0' })).toThrow(
      /SUSPENDED_GRACE_DAYS/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', SUSPENDED_GRACE_DAYS: '366' })).toThrow(
      /SUSPENDED_GRACE_DAYS/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', PAID_PERIOD_DAYS: '0' })).toThrow(
      /PAID_PERIOD_DAYS/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', PAID_PERIOD_DAYS: '3651' })).toThrow(
      /PAID_PERIOD_DAYS/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', TRUST_PROXY: 'maybe' })).toThrow(
      /TRUST_PROXY/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', RPC_UPSTREAM_TIMEOUT_MS: '500' })).toThrow(
      /RPC_UPSTREAM_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', NODE_MEMORY_LIMIT: '2gb' })).toThrow(
      /NODE_MEMORY_LIMIT/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', NODE_CPU_LIMIT: 'two' })).toThrow(
      /NODE_CPU_LIMIT/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', SHARED_POOL_SIZE: '17' })).toThrow(
      /SHARED_POOL_SIZE/,
    );
    expect(() => loadConfig({ AUTH_MODE: 'local-test', SHARED_POOL_SIZE: '-1' })).toThrow(
      /SHARED_POOL_SIZE/,
    );
    expect(() =>
      loadConfig({ AUTH_MODE: 'local-test', SHARED_POOL_POLL_INTERVAL_MS: '999' }),
    ).toThrow(/SHARED_POOL_POLL_INTERVAL_MS/);
    expect(() =>
      loadConfig({ AUTH_MODE: 'local-test', SHARED_POOL_POLL_INTERVAL_MS: '120001' }),
    ).toThrow(/SHARED_POOL_POLL_INTERVAL_MS/);
    expect(() =>
      loadConfig({ AUTH_MODE: 'local-test', SHARED_POOL_URLS: 'https://a:b@example.com' }),
    ).toThrow(/SHARED_POOL_URLS/);
    expect(loadConfig({ AUTH_MODE: 'local-test', SHARED_POOL_SIZE: '0' }).sharedPoolSize).toBe(0);
    expect(
      loadConfig({ AUTH_MODE: 'local-test', TRUSTED_PROXY_HOPS: '2' }).trustedProxyHops,
    ).toBe(2);
    expect(() => loadConfig({ AUTH_MODE: 'local-test', TRUSTED_PROXY_HOPS: '0' })).toThrow(
      /TRUSTED_PROXY_HOPS/,
    );
  });
});
