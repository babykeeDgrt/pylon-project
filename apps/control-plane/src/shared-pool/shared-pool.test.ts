import { describe, expect, it, vi } from 'vitest';
import { DockerClient, type DockerRunner } from '../provisioner/docker.js';
import { isDockerNotFoundError } from './pool.js';
import {
  SharedPoolManager,
  SlidingWindowKeyRateLimiter,
  createSharedPoolManager,
  createSlidingWindowKeyRateLimiter,
  parseSharedPoolUrls,
} from './index.js';

interface PoolNodeReply {
  height?: number | null;
  peers?: number | null;
  synced?: boolean;
  failChainInfo?: boolean;
  failPeerCount?: boolean;
  malformedJson?: boolean;
  rpcError?: boolean;
  timeout?: boolean;
  status?: number;
}

function makeChainInfo(height: number) {
  return {
    height,
    best_hash: 'a'.repeat(64),
    difficulty_target: '0'.repeat(64),
    active_slot_count: 1024,
    log_slots: 10,
    circulating_supply_micronoid: '250000000',
  };
}

function makeNodeStatus(synced: boolean, peers = 4) {
  return {
    testnet: false,
    synced,
    sync_stage: synced ? 'tip' : 'state',
    mining: false,
    mining_ready: false,
    mining_confirmed_peers: peers,
    mining_required_peers: 2,
    isolated_mining: false,
    backend: 'native',
    available_threads: 4,
    worker_threads: 2,
    p2p_healthy: peers > 0,
    p2p_heartbeat_age_ms: 100,
    p2p_connected_peers: peers,
    p2p_dispatchable_peers: peers,
    p2p_relay_reservations: 0,
    p2p_control_queue: 0,
    p2p_header_queue: 0,
    p2p_data_queue: 0,
    p2p_pending_requests: 0,
  };
}

function createV210PoolFetch(replies: Record<string, PoolNodeReply>): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const reply = replies[url];
    if (!reply) {
      throw new Error(`Connection refused: ${url}`);
    }
    if (reply.timeout) {
      throw new DOMException('timed out', 'TimeoutError');
    }
    if (reply.status && reply.status >= 300) {
      return new Response('', { status: reply.status });
    }
    if (reply.malformedJson) {
      return new Response('{not-json', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const headers = new Headers(init?.headers);
    expect(headers.get('origin')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    expect(init?.redirect).toBe('manual');

    const body = JSON.parse(String(init?.body)) as { method: string; id: number };
    if (reply.rpcError) {
      return Response.json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'internal error' },
        id: body.id,
      });
    }
    if (body.method === 'paranoid_getChainInfo') {
      if (reply.failChainInfo) {
        return new Response('boom', { status: 500 });
      }
      return Response.json({
        jsonrpc: '2.0',
        result: reply.height === null || reply.height === undefined ? {} : makeChainInfo(reply.height),
        id: body.id,
      });
    }
    if (body.method === 'paranoid_getPeerCount') {
      if (reply.failPeerCount) {
        return new Response('boom', { status: 500 });
      }
      return Response.json({
        jsonrpc: '2.0',
        result: reply.peers ?? null,
        id: body.id,
      });
    }
    if (body.method === 'paranoid_getNodeStatus') {
      if (reply.synced === undefined) {
        return new Response('unsupported', { status: 400 });
      }
      return Response.json({
        jsonrpc: '2.0',
        result: makeNodeStatus(reply.synced, reply.peers ?? 0),
        id: body.id,
      });
    }
    return Response.json({
      jsonrpc: '2.0',
      error: { code: -32601, message: 'Method not found' },
      id: body.id,
    });
  }) as unknown as typeof fetch;
}

describe('parseSharedPoolUrls (re-exported from shared-pool)', () => {
  it('parses valid URLs, strips trailing slashes, and handles empty inputs', () => {
    expect(parseSharedPoolUrls(undefined)).toEqual([]);
    expect(parseSharedPoolUrls('   ')).toEqual([]);
    expect(parseSharedPoolUrls('http://10.0.0.1:9602/, https://rpc.noid.test/rpc///')).toEqual([
      'http://10.0.0.1:9602',
      'https://rpc.noid.test/rpc',
    ]);
  });

  it('rejects credentials, query strings, fragments, non-HTTP schemes, and whitespace', () => {
    expect(() => parseSharedPoolUrls('https://user:pw@rpc.noid.test')).toThrow(/credentials/);
    expect(() => parseSharedPoolUrls('https://rpc.noid.test?x=1')).toThrow(/query/);
    expect(() => parseSharedPoolUrls('https://rpc.noid.test#top')).toThrow(/hash/);
    expect(() => parseSharedPoolUrls('ftp://rpc.noid.test')).toThrow(/http: or https:/);
    expect(() => parseSharedPoolUrls('https://rpc.noid.test/foo bar')).toThrow(/whitespace/);
  });
});

describe('SlidingWindowKeyRateLimiter', () => {
  it('slides partially as individual requests expire instead of resetting a fixed bucket', () => {
    let nowMs = 1_000_000;
    const limiter = createSlidingWindowKeyRateLimiter({
      windowMs: 60_000,
      now: () => nowMs,
    });

    // t=0s: request 1
    expect(limiter.check('key-a', 3)).toEqual({
      allowed: true,
      limit: 3,
      remaining: 2,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 0,
    });

    // t=20s: request 2
    nowMs = 1_020_000;
    expect(limiter.check('key-a', 3)).toEqual({
      allowed: true,
      limit: 3,
      remaining: 1,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 0,
    });

    // t=40s: request 3
    nowMs = 1_040_000;
    expect(limiter.check('key-a', 3)).toEqual({
      allowed: true,
      limit: 3,
      remaining: 0,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 0,
    });

    // t=45s: blocked; oldest expires in 15s (Retry-After: 15)
    nowMs = 1_045_000;
    expect(limiter.check('key-a', 3)).toEqual({
      allowed: false,
      limit: 3,
      remaining: 0,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 15,
    });

    // t=59.1s: still blocked; Retry-After rounds up to 1s
    nowMs = 1_059_100;
    expect(limiter.check('key-a', 3).retryAfterSeconds).toBe(1);

    // t=60s: ONLY request 1 expires, freeing 1 slot (not all 3!)
    nowMs = 1_060_000;
    expect(limiter.check('key-a', 3)).toEqual({
      allowed: true,
      limit: 3,
      remaining: 0,
      resetAtMs: 1_080_000,
      retryAfterSeconds: 0,
    });

    // t=61s: blocked again until request 2 expires at t=80s (19s left)
    nowMs = 1_061_000;
    expect(limiter.check('key-a', 3)).toEqual({
      allowed: false,
      limit: 3,
      remaining: 0,
      resetAtMs: 1_080_000,
      retryAfterSeconds: 19,
    });
  });

  it('isolates keys and honors per-key custom limitRpm', () => {
    const limiter = new SlidingWindowKeyRateLimiter({ now: () => 5_000 });
    expect(limiter.check('low-key', 1).allowed).toBe(true);
    expect(limiter.check('low-key', 1).allowed).toBe(false);

    expect(limiter.check('high-key', 2).allowed).toBe(true);
    expect(limiter.check('high-key', 2).allowed).toBe(true);
    expect(limiter.check('high-key', 2).allowed).toBe(false);
  });

  it('enforces maxBuckets by evicting the oldest tracked key after pruning', () => {
    let nowMs = 10_000;
    const limiter = createSlidingWindowKeyRateLimiter({
      windowMs: 60_000,
      maxBuckets: 2,
      now: () => nowMs,
    });

    limiter.check('k1', 1);
    nowMs += 1_000;
    limiter.check('k2', 1);
    expect(limiter.size).toBe(2);

    // Adding k3 evicts k1 so k1 gets a fresh bucket afterward.
    nowMs += 1_000;
    limiter.check('k3', 1);
    expect(limiter.size).toBe(2);
    expect(limiter.check('k1', 1).allowed).toBe(true);
  });

  it('charges weighted batch costs atomically and computes exact Retry-After on partial sliding recovery', () => {
    let nowMs = 1_000_000;
    const limiter = createSlidingWindowKeyRateLimiter({
      windowMs: 60_000,
      now: () => nowMs,
    });

    // t=0s: consume 20 tokens
    expect(limiter.check('batch-key', 25, 20)).toEqual({
      allowed: true,
      limit: 25,
      remaining: 5,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 0,
    });

    // t=10s: requesting 10 tokens fails atomically (bucket stays at 20/25 -> remaining 5)
    nowMs = 1_010_000;
    expect(limiter.check('batch-key', 25, 10)).toEqual({
      allowed: false,
      limit: 25,
      remaining: 0,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 50,
    });

    // Single batch of 5 still fits because the denied call did not mutate the bucket.
    expect(limiter.check('batch-key', 25, 5)).toEqual({
      allowed: true,
      limit: 25,
      remaining: 0,
      resetAtMs: 1_060_000,
      retryAfterSeconds: 0,
    });

    // Cost larger than limitRpm is rejected immediately without mutating bucket.
    expect(limiter.check('small-key', 10, 20)).toEqual({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAtMs: 1_070_000,
      retryAfterSeconds: 60,
    });
    expect(limiter.check('small-key', 10, 1).allowed).toBe(true);
  });
});

describe('SharedPoolManager', () => {
  it('gates unhealthy, zero-peer, and >2-block lagging nodes while keeping <=2-block lag healthy', async () => {
    const urls = [
      'http://pool-1:9602',
      'http://pool-2:9602',
      'http://pool-3:9602',
      'http://pool-4:9602',
      'http://pool-5:9602',
    ];
    const fetchImpl = createV210PoolFetch({
      'http://pool-1:9602': { height: 100, peers: 4, synced: true },
      'http://pool-2:9602': { height: 98, peers: 2, synced: true }, // lag === 2 -> healthy
      'http://pool-3:9602': { height: 97, peers: 5, synced: true }, // lag === 3 -> unhealthy
      'http://pool-4:9602': { height: 100, peers: 0, synced: true }, // 0 peers -> unhealthy
      // pool-5 omitted -> connection refused -> unreachable
    });

    const pool = createSharedPoolManager({
      sharedPoolUrls: urls,
      fetchImpl,
      now: () => new Date('2026-12-26T16:00:00.000Z'),
    });

    const status = await pool.pollOnce();
    expect(status).toEqual({
      status: 'degraded',
      healthyNodes: 2,
      totalNodes: 5,
      highestTip: 100,
      lastPolledAt: '2026-12-26T16:00:00.000Z',
    });

    const health = pool.getNodeHealth();
    expect(health.map((n) => ({ id: n.id, reachable: n.reachable, healthy: n.healthy }))).toEqual([
      { id: 'shared-url-1', reachable: true, healthy: true },
      { id: 'shared-url-2', reachable: true, healthy: true },
      { id: 'shared-url-3', reachable: true, healthy: false },
      { id: 'shared-url-4', reachable: true, healthy: false },
      { id: 'shared-url-5', reachable: false, healthy: false },
    ]);
  });

  it('transitions across healthy, degraded, syncing, and unavailable statuses', async () => {
    let replies: Record<string, PoolNodeReply> = {
      'http://a:9602': { height: 50, peers: 3, synced: true },
      'http://b:9602': { height: 50, peers: 2, synced: true },
    };
    const pool = new SharedPoolManager({
      sharedPoolUrls: ['http://a:9602', 'http://b:9602'],
      fetchImpl: (input, init) => createV210PoolFetch(replies)(input, init),
    });

    expect((await pool.pollOnce()).status).toBe('healthy');

    replies = {
      'http://a:9602': { height: 51, peers: 3, synced: true },
      'http://b:9602': { height: 40, peers: 3, synced: true },
    };
    expect((await pool.pollOnce()).status).toBe('degraded');

    replies = {
      'http://a:9602': { height: 51, peers: 0, synced: true },
      'http://b:9602': { height: null, peers: 1, synced: true },
    };
    expect((await pool.pollOnce()).status).toBe('syncing');

    replies = {
      'http://a:9602': { status: 302 },
    };
    expect((await pool.pollOnce()).status).toBe('unavailable');

    // A single reachable node at tip 0 with synced:false must report syncing, not healthy.
    replies = {
      'http://a:9602': { height: 0, peers: 4, synced: false },
    };
    const syncingPool = new SharedPoolManager({
      sharedPoolUrls: ['http://a:9602'],
      fetchImpl: (input, init) => createV210PoolFetch(replies)(input, init),
    });
    expect(await syncingPool.pollOnce()).toMatchObject({
      status: 'syncing',
      healthyNodes: 0,
      totalNodes: 1,
      highestTip: 0,
    });
    expect(syncingPool.getRoutableNodes()).toEqual([]);

    replies = {
      'http://a:9602': { height: 431430, peers: 4, synced: true },
    };
    expect(await syncingPool.pollOnce()).toMatchObject({
      status: 'healthy',
      healthyNodes: 1,
      totalNodes: 1,
      highestTip: 431430,
    });

    const emptyPool = createSharedPoolManager({ sharedPoolUrls: [], sharedPoolSize: 0 });
    expect(await emptyPool.ensurePoolContainers()).toEqual([]);
    expect((await emptyPool.pollOnce()).status).toBe('unavailable');
  });

  it('rotates healthy nodes round-robin and supports excludeIds failover without advancing cursor', async () => {
    const pool = createSharedPoolManager({
      sharedPoolUrls: ['http://n1:9602', 'http://n2:9602', 'http://n3:9602'],
      fetchImpl: createV210PoolFetch({
        'http://n1:9602': { height: 10, peers: 2, synced: true },
        'http://n2:9602': { height: 10, peers: 2, synced: true },
        'http://n3:9602': { height: 10, peers: 2, synced: true },
      }),
    });
    await pool.pollOnce();

    expect(pool.getRoutableNodes().map((n) => n.id)).toEqual([
      'shared-url-1',
      'shared-url-2',
      'shared-url-3',
    ]);
    // With excludeIds, cursor does not advance on failover retry.
    expect(pool.getRoutableNodes(new Set(['shared-url-2'])).map((n) => n.id)).toEqual([
      'shared-url-3',
      'shared-url-1',
    ]);
    expect(pool.getRoutableNodes().map((n) => n.id)).toEqual([
      'shared-url-2',
      'shared-url-3',
      'shared-url-1',
    ]);
    expect(pool.getRoutableNodes().map((n) => n.id)).toEqual([
      'shared-url-3',
      'shared-url-1',
      'shared-url-2',
    ]);
  });

  it('provisions Docker-managed pool containers with zero published host ports, reuses stopped containers, and ignores existing volumes', async () => {
    const calls: string[][] = [];
    const inspectCounts = new Map<string, number>();

    const runner: DockerRunner = {
      async exec(args) {
        calls.push([...args]);
        if (args[0] === 'network' && args[1] === 'inspect') {
          return { stdout: '[]', stderr: '' };
        }
        if (args[0] === 'inspect') {
          const name = args[1]!;
          const seen = (inspectCounts.get(name) ?? 0) + 1;
          inspectCounts.set(name, seen);

          if (name === 'parano1d-shared-pool-1') {
            if (seen === 1) {
              throw new Error('Error: No such object: parano1d-shared-pool-1');
            }
            return {
              stdout: JSON.stringify([
                {
                  State: { Running: true, Status: 'running' },
                  NetworkSettings: {
                    Networks: { 'noid-cloud-net': { IPAddress: '172.20.0.11' } },
                  },
                },
              ]),
              stderr: '',
            };
          }

          if (name === 'parano1d-shared-pool-2') {
            const running = seen > 1;
            return {
              stdout: JSON.stringify([
                {
                  State: { Running: running, Status: running ? 'running' : 'exited' },
                  NetworkSettings: {
                    Networks: { 'noid-cloud-net': { IPAddress: 'fd00::12' } },
                  },
                },
              ]),
              stderr: '',
            };
          }
        }
        if (args[0] === 'volume' && args[1] === 'create') {
          throw new Error('volume already exists');
        }
        if (args[0] === 'run') {
          return { stdout: 'ctr-shared-1\n', stderr: '' };
        }
        if (args[0] === 'start') {
          return { stdout: 'parano1d-shared-pool-2\n', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      },
      spawn() {
        throw new Error('spawn should not be called');
      },
    };

    const docker = new DockerClient(runner);
    const pool = createSharedPoolManager({
      sharedPoolSize: 2,
      docker,
      dockerNetwork: 'noid-cloud-net',
      parano1dImage: 'noid-cloud/parano1d-node:local',
      parano1dNetwork: 'mainnet',
      rpcGatewayPort: 9602,
      nodeMemoryLimit: '2g',
      nodeCpuLimit: '1',
    });

    const targets = await pool.ensurePoolContainers();
    expect(targets).toEqual([
      { id: 'shared-pool-1', url: 'http://172.20.0.11:9602/' },
      { id: 'shared-pool-2', url: 'http://[fd00::12]:9602/' },
    ]);

    const runCall = calls.find((args) => args[0] === 'run');
    expect(runCall).toBeDefined();
    expect(runCall).toContain('parano1d-shared-pool-1');
    expect(runCall).toContain('noid-shared-pool-1:/data');
    expect(runCall).not.toContain('-p');
    expect(runCall).not.toContain('--publish');
    expect(runCall?.some((arg) => arg.startsWith('--publish='))).toBe(false);

    expect(calls.some((args) => args[0] === 'start' && args[1] === 'parano1d-shared-pool-2')).toBe(
      true,
    );
  });

  it('skips Docker calls in explicit URL mode and ignores stale in-flight polls after stop()', async () => {
    const resolvers: Array<(value: Response) => void> = [];
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    ) as unknown as typeof fetch;

    const pool = createSharedPoolManager({
      sharedPoolUrls: ['http://explicit:9602'],
      sharedPoolSize: 3,
      fetchImpl,
    });

    // Explicit URLs mode must not touch Docker even when sharedPoolSize > 0 and no docker client passed.
    expect(await pool.ensurePoolContainers()).toEqual([
      { id: 'shared-url-1', url: 'http://explicit:9602' },
    ]);

    const pollPromise = pool.pollOnce();
    pool.stop();
    pool.stop(); // idempotent
    for (const resolve of resolvers) {
      resolve(Response.json({ jsonrpc: '2.0', result: makeChainInfo(99), id: 1 }));
    }
    const status = await pollPromise;
    expect(status.lastPolledAt).toBeNull();
    expect(status.highestTip).toBeNull();
  });

  it('deduplicates overlapping pollOnce() calls with an in-flight guard', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchImpl = vi.fn(async () => {
      await gate;
      return Response.json({ jsonrpc: '2.0', result: makeChainInfo(42), id: 1 });
    }) as unknown as typeof fetch;

    const pool = createSharedPoolManager({
      sharedPoolUrls: ['http://slow-node:9602'],
      fetchImpl,
    });

    const first = pool.pollOnce();
    const second = pool.pollOnce();
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // 3 concurrent probes for single poll

    release();
    await Promise.all([first, second]);

    // After settling, a subsequent poll runs fresh.
    await pool.pollOnce();
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it('rejects oversized upstream shared-pool responses without buffering unbounded bodies', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response('x'.repeat(1024), {
          status: 200,
          headers: { 'Content-Length': String(10 * 1024 * 1024) },
        }),
    ) as unknown as typeof fetch;

    const pool = createSharedPoolManager({
      sharedPoolUrls: ['http://explicit:9602'],
      fetchImpl,
    });

    const status = await pool.pollOnce();
    expect(status.status).toBe('unavailable');
    expect(status.healthyNodes).toBe(0);
  });

  it('handles HTTP 500 on individual probes, malformed JSON, JSON-RPC error envelopes, and timeouts', async () => {
    const partialFailPool = createSharedPoolManager({
      sharedPoolUrls: ['http://fail-chain:9602', 'http://fail-peers:9602'],
      fetchImpl: createV210PoolFetch({
        'http://fail-chain:9602': { failChainInfo: true, peers: 4, synced: true },
        'http://fail-peers:9602': { height: 100, failPeerCount: true, synced: true },
      }),
    });
    const partialStatus = await partialFailPool.pollOnce();
    expect(partialStatus.status).toBe('syncing');
    expect(partialStatus.healthyNodes).toBe(0);
    expect(partialFailPool.getNodeHealth()).toMatchObject([
      { id: 'shared-url-1', reachable: true, tipHeight: null, peers: 4, healthy: false },
      { id: 'shared-url-2', reachable: true, tipHeight: 100, peers: null, healthy: false },
    ]);

    const badRepliesPool = createSharedPoolManager({
      sharedPoolUrls: [
        'http://malformed:9602',
        'http://rpc-err:9602',
        'http://timeout:9602',
      ],
      fetchImpl: createV210PoolFetch({
        'http://malformed:9602': { malformedJson: true },
        'http://rpc-err:9602': { rpcError: true },
        'http://timeout:9602': { timeout: true },
      }),
    });
    const badStatus = await badRepliesPool.pollOnce();
    expect(badStatus).toMatchObject({
      status: 'unavailable',
      healthyNodes: 0,
      totalNodes: 3,
      highestTip: null,
    });
    expect(badRepliesPool.getNodeHealth().every((node) => !node.reachable && !node.healthy)).toBe(
      true,
    );
  });
});

function makeEnoentError(): Error & { code: string } {
  const err = new Error('spawn docker ENOENT') as Error & { code: string };
  err.code = 'ENOENT';
  return err;
}

describe('isDockerNotFoundError', () => {
  it.each([
    'Error response from daemon: No such container: pylon-nonexistent-check-99999',
    'Error response from daemon: No such container: pylon-nonexistent-check-99999\nfailed to start containers: pylon-nonexistent-check-99999',
    'error: no such object: pylon-nonexistent-check-99999',
    'Error: No such object: parano1d-shared-pool-1',
  ])('returns true for container-missing error: %s', (message) => {
    expect(isDockerNotFoundError(new Error(message))).toBe(true);
    const withStderr = Object.assign(new Error('Command failed: docker inspect foo'), {
      stderr: message,
    });
    expect(isDockerNotFoundError(withStderr)).toBe(true);
  });

  it.each([
    'Error response from daemon: get pylon-nonexistent-vol-99999: no such volume',
    'docker: command not found',
    'sh: 1: docker: not found',
    'ENOENT',
    'Error response from daemon: No such image: pylon-nonexistent-image-99999:latest',
    "Error response from daemon: pull access denied for pylon-nonexistent-image-99999, repository does not exist or may require 'docker login'",
    'pull access denied / repository does not exist / image not found',
    'Error response from daemon: network pylon-nonexistent-net-99999 not found',
    'No such file or directory',
  ])('returns false for non-container-missing error: %s', (message) => {
    expect(isDockerNotFoundError(new Error(message))).toBe(false);
    const withStderr = Object.assign(new Error('Command failed: docker inspect foo'), {
      stderr: message,
    });
    expect(isDockerNotFoundError(withStderr)).toBe(false);
  });

  it('returns false for ENOENT error objects with code', () => {
    expect(isDockerNotFoundError(makeEnoentError())).toBe(false);
  });
});

describe('SharedPoolManager.ensurePoolContainers docker error propagation', () => {
  it.each([
    'error: no such object: parano1d-shared-pool-1',
    'Error response from daemon: No such container: parano1d-shared-pool-1',
  ])('proceeds to create container on container-missing inspect error: %s', async (message) => {
    const calls: string[][] = [];
    let inspectCount = 0;
    const runner: DockerRunner = {
      async exec(args) {
        calls.push([...args]);
        if (args[0] === 'network' && args[1] === 'inspect') {
          return { stdout: '[]', stderr: '' };
        }
        if (args[0] === 'inspect') {
          inspectCount += 1;
          if (inspectCount === 1) {
            throw Object.assign(new Error('Command failed: docker inspect'), { stderr: message });
          }
          return {
            stdout: JSON.stringify([
              {
                State: { Running: true, Status: 'running' },
                NetworkSettings: {
                  Networks: { 'noid-cloud-net': { IPAddress: '172.20.0.21' } },
                },
              },
            ]),
            stderr: '',
          };
        }
        if (args[0] === 'volume' && args[1] === 'create') {
          return { stdout: 'noid-shared-pool-1\n', stderr: '' };
        }
        if (args[0] === 'run') {
          return { stdout: 'ctr-shared-1\n', stderr: '' };
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      },
      spawn() {
        throw new Error('spawn should not be called');
      },
    };

    const pool = createSharedPoolManager({
      sharedPoolSize: 1,
      docker: new DockerClient(runner),
      dockerNetwork: 'noid-cloud-net',
    });

    await expect(pool.ensurePoolContainers()).resolves.toEqual([
      { id: 'shared-pool-1', url: 'http://172.20.0.21:9602/' },
    ]);
    expect(calls.some((args) => args[0] === 'run')).toBe(true);
  });

  it.each([
    { label: 'docker: command not found', err: () => new Error('docker: command not found') },
    { label: 'sh: 1: docker: not found', err: () => new Error('sh: 1: docker: not found') },
    { label: 'ENOENT', err: () => makeEnoentError() },
    {
      label: 'No such image',
      err: () =>
        new Error('Error response from daemon: No such image: pylon-nonexistent-image-99999:latest'),
    },
    {
      label: 'pull access denied (real stderr)',
      err: () =>
        new Error(
          "Error response from daemon: pull access denied for pylon-nonexistent-image-99999, repository does not exist or may require 'docker login'",
        ),
    },
    {
      label: 'pull access denied / repository does not exist / image not found',
      err: () => new Error('pull access denied / repository does not exist / image not found'),
    },
    {
      label: 'network not found',
      err: () =>
        new Error('Error response from daemon: network pylon-nonexistent-net-99999 not found'),
    },
    { label: 'No such file or directory', err: () => new Error('No such file or directory') },
    {
      label: 'no such volume',
      err: () =>
        new Error('Error response from daemon: get pylon-nonexistent-vol-99999: no such volume'),
    },
  ])('propagates non-container-missing inspect error: $label', async ({ err }) => {
    const calls: string[][] = [];
    const expected = err();
    const runner: DockerRunner = {
      async exec(args) {
        calls.push([...args]);
        if (args[0] === 'network' && args[1] === 'inspect') {
          return { stdout: '[]', stderr: '' };
        }
        if (args[0] === 'inspect') {
          throw expected;
        }
        throw new Error(`Unexpected docker command: ${args.join(' ')}`);
      },
      spawn() {
        throw new Error('spawn should not be called');
      },
    };

    const pool = createSharedPoolManager({
      sharedPoolSize: 1,
      docker: new DockerClient(runner),
      dockerNetwork: 'noid-cloud-net',
    });

    await expect(pool.ensurePoolContainers()).rejects.toBe(expected);
    expect(calls.some((args) => args[0] === 'volume' && args[1] === 'create')).toBe(false);
    expect(calls.some((args) => args[0] === 'run')).toBe(false);
  });
});
