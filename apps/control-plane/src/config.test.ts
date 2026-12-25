import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOWED_ORIGINS, MAX_CONCURRENT_NODES } from '@noid-cloud/shared';
import { loadConfig, parseAllowedOrigins } from './config.js';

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

describe('loadConfig', () => {
  it('returns expected defaults for empty env', () => {
    const config = loadConfig({});
    expect(config).toEqual({
      port: 8080,
      host: '0.0.0.0',
      databasePath: './data/noid-cloud.db',
      dockerNetwork: 'noid-cloud-net',
      parano1dImage: 'noid-cloud/parano1d-node:local',
      parano1dMockImage: 'noid-cloud/parano1d-node:mock',
      parano1dMock: false,
      parano1dNetwork: 'mainnet',
      maxConcurrentNodes: MAX_CONCURRENT_NODES,
      defaultNodeTtlHours: 24,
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
    });
  });

  it('parses overrides accurately', () => {
    const config = loadConfig({
      PORT: '9090',
      HOST: '127.0.0.1',
      DATABASE_PATH: '/var/lib/noid/db.sqlite',
      DOCKER_NETWORK: 'custom-net',
      PARANO1D_IMAGE: 'custom/node:v2',
      PARANO1D_MOCK_IMAGE: 'custom/mock:v2',
      PARANO1D_MOCK: '1',
      PARANO1D_NETWORK: 'testnet',
      MAX_CONCURRENT_NODES: '12',
      DEFAULT_NODE_TTL_HOURS: '48',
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
    });

    expect(config).toEqual({
      port: 9090,
      host: '127.0.0.1',
      databasePath: '/var/lib/noid/db.sqlite',
      dockerNetwork: 'custom-net',
      parano1dImage: 'custom/node:v2',
      parano1dMockImage: 'custom/mock:v2',
      parano1dMock: true,
      parano1dNetwork: 'testnet',
      maxConcurrentNodes: 12,
      defaultNodeTtlHours: 48,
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
    });
  });

  it('treats blank optional strings as undefined', () => {
    const config = loadConfig({
      ADMIN_API_KEY: '   ',
      PUBLIC_BASE_URL: '',
      STATIC_DIR: '  ',
      PARANO1D_MOCK: 'false',
    });
    expect(config.adminApiKey).toBeUndefined();
    expect(config.publicBaseUrl).toBeUndefined();
    expect(config.staticDir).toBeUndefined();
    expect(config.parano1dMock).toBe(false);
  });

  it('rejects invalid integers, out-of-range values, and invalid booleans', () => {
    expect(() => loadConfig({ PORT: '8080abc' })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: '0' })).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: '70000' })).toThrow(/PORT/);
    expect(() => loadConfig({ DEFAULT_NODE_TTL_HOURS: '73' })).toThrow(/DEFAULT_NODE_TTL_HOURS/);
    expect(() => loadConfig({ DEFAULT_NODE_TTL_HOURS: '0' })).toThrow(/DEFAULT_NODE_TTL_HOURS/);
    expect(() => loadConfig({ PARANO1D_MOCK: 'maybe' })).toThrow(/PARANO1D_MOCK/);
    expect(() => loadConfig({ TRUST_PROXY: 'maybe' })).toThrow(/TRUST_PROXY/);
    expect(() => loadConfig({ RPC_UPSTREAM_TIMEOUT_MS: '500' })).toThrow(/RPC_UPSTREAM_TIMEOUT_MS/);
    expect(() => loadConfig({ NODE_MEMORY_LIMIT: '2gb' })).toThrow(/NODE_MEMORY_LIMIT/);
    expect(() => loadConfig({ NODE_CPU_LIMIT: 'two' })).toThrow(/NODE_CPU_LIMIT/);
  });
});
