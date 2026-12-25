import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodesRepository, type NodesRepository } from '../db/nodes-repository.js';
import {
  BACKUP_FULL_EXCLUDES,
  BACKUP_STATE_PATHS,
  createDockerClient,
  createNodeProvisionerService,
  createTtlReaper,
  formatNodeContainerName,
  formatNodeVolumeName,
  InvalidNodeInputError,
  NodeCapacityError,
  NodeNotFoundError,
  NodeNotReadyError,
  pollNodeStatus,
  type DockerExecResult,
  type DockerRunner,
  type DockerSpawnResult,
} from './index.js';
import { verifyToken } from '../security/tokens.js';

interface RecordedCall {
  kind: 'exec' | 'spawn';
  args: readonly string[];
}

function makeMockSpawn(payload = 'mock-tar-gz'): DockerSpawnResult {
  const bytes = new TextEncoder().encode(payload);
  return {
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    done: Promise.resolve(),
    kill: vi.fn(),
  };
}

function createMockRunner(
  execImpl?: (args: readonly string[]) => Promise<DockerExecResult> | DockerExecResult,
  spawnImpl?: (args: readonly string[]) => DockerSpawnResult,
): { runner: DockerRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: DockerRunner = {
    async exec(args) {
      calls.push({ kind: 'exec', args: [...args] });
      if (execImpl) {
        return execImpl(args);
      }
      return { stdout: '', stderr: '' };
    },
    spawn(args) {
      calls.push({ kind: 'spawn', args: [...args] });
      if (spawnImpl) {
        return spawnImpl(args);
      }
      return makeMockSpawn();
    },
  };
  return { runner, calls };
}

function makeInspectJson(
  overrides: {
    running?: boolean;
    status?: string;
    ip?: string;
    networkName?: string;
  } = {},
): string {
  const running = overrides.running ?? true;
  const status = overrides.status ?? (running ? 'running' : 'exited');
  const networkName = overrides.networkName ?? 'noid-cloud-net';
  const ip = overrides.ip ?? '172.18.0.5';
  return JSON.stringify([
    {
      State: { Running: running, Status: status },
      NetworkSettings: {
        IPAddress: '',
        Networks: ip ? { [networkName]: { IPAddress: ip } } : {},
      },
    },
  ]);
}

describe('DockerClient', () => {
  it('creates a standard bridge network WITHOUT --internal when missing', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'network' && args[1] === 'inspect') {
        throw new Error('Error: No such network: noid-cloud-net');
      }
      return { stdout: 'net-id\n', stderr: '' };
    });

    const docker = createDockerClient(runner);
    await docker.ensureNetwork('noid-cloud-net');

    expect(calls).toEqual([
      { kind: 'exec', args: ['network', 'inspect', 'noid-cloud-net'] },
      { kind: 'exec', args: ['network', 'create', '--driver', 'bridge', 'noid-cloud-net'] },
    ]);
    const createCall = calls[1];
    expect(createCall?.args).not.toContain('--internal');
  });

  it('skips network creation when network already exists', async () => {
    const { runner, calls } = createMockRunner(() => ({ stdout: '[]', stderr: '' }));
    const docker = createDockerClient(runner);

    await docker.ensureNetwork('noid-cloud-net');

    expect(calls).toEqual([{ kind: 'exec', args: ['network', 'inspect', 'noid-cloud-net'] }]);
  });

  it('handles already-exists race on network create idempotently', async () => {
    const { runner } = createMockRunner((args) => {
      if (args[1] === 'inspect') {
        throw new Error('No such network');
      }
      throw new Error('Error response from daemon: network with name noid-cloud-net already exists');
    });
    const docker = createDockerClient(runner);

    await expect(docker.ensureNetwork('noid-cloud-net')).resolves.toBeUndefined();
  });

  it('creates and removes volumes idempotently', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'volume' && args[1] === 'rm') {
        throw new Error('Error response from daemon: get noid-node-abc: no such volume');
      }
      return { stdout: 'noid-node-abc\n', stderr: '' };
    });
    const docker = createDockerClient(runner);

    await docker.createVolume('noid-node-abc');
    await expect(docker.removeVolume('noid-node-abc')).resolves.toBeUndefined();

    expect(calls).toEqual([
      { kind: 'exec', args: ['volume', 'create', 'noid-node-abc'] },
      { kind: 'exec', args: ['volume', 'rm', '-f', 'noid-node-abc'] },
    ]);
  });

  it('runs tenant containers with resource limits and ZERO published host ports', async () => {
    const { runner, calls } = createMockRunner(() => ({ stdout: 'container123\n', stderr: '' }));
    const docker = createDockerClient(runner);

    const id = await docker.runNodeContainer({
      nodeId: 'node-1',
      volumeName: 'noid-node-node-1',
      networkName: 'noid-cloud-net',
      image: 'noid-cloud/parano1d-node:mock',
      parano1dNetwork: 'mainnet',
      mock: true,
    });

    expect(id).toBe('container123');
    const args = calls[0]?.args ?? [];
    expect(args).toEqual([
      'run',
      '--detach',
      '--name',
      'parano1d-node-1',
      '--network',
      'noid-cloud-net',
      '--memory=2g',
      '--cpus=1',
      '--restart=unless-stopped',
      '-v',
      'noid-node-node-1:/data',
      '-e',
      'PARANO1D_NETWORK=mainnet',
      '-e',
      'PARANO1D_MOCK=1',
      'noid-cloud/parano1d-node:mock',
    ]);
    expect(args).not.toContain('-p');
    expect(args).not.toContain('--publish');
    expect(args).not.toContain('-P');
    expect(args).not.toContain('--publish-all');
  });

  it('omits PARANO1D_MOCK=1 when mock is false', async () => {
    const { runner, calls } = createMockRunner(() => ({ stdout: 'cid\n', stderr: '' }));
    const docker = createDockerClient(runner);

    await docker.runNodeContainer({
      nodeId: 'node-real',
      volumeName: 'noid-node-node-real',
      networkName: 'noid-cloud-net',
      image: 'noid-cloud/parano1d-node:local',
      parano1dNetwork: 'mainnet',
    });

    expect(calls[0]?.args).not.toContain('PARANO1D_MOCK=1');
  });

  it('passes custom memoryLimit and cpuLimit to docker run and rejects invalid limits', async () => {
    const { runner, calls } = createMockRunner(() => ({ stdout: 'cid-limits\n', stderr: '' }));
    const docker = createDockerClient(runner);

    await docker.runNodeContainer({
      nodeId: 'node-limits',
      volumeName: 'noid-node-node-limits',
      networkName: 'noid-cloud-net',
      image: 'noid-cloud/parano1d-node:local',
      parano1dNetwork: 'mainnet',
      memoryLimit: '4g',
      cpuLimit: '2.5',
    });

    const args = calls[0]?.args ?? [];
    expect(args).toContain('--memory=4g');
    expect(args).toContain('--cpus=2.5');

    await expect(
      docker.runNodeContainer({
        nodeId: 'node-bad-mem',
        volumeName: 'noid-node-node-bad-mem',
        networkName: 'noid-cloud-net',
        image: 'noid-cloud/parano1d-node:local',
        parano1dNetwork: 'mainnet',
        memoryLimit: '2gb',
      }),
    ).rejects.toThrow(/Invalid Docker memory limit/);

    await expect(
      docker.runNodeContainer({
        nodeId: 'node-bad-cpu',
        volumeName: 'noid-node-node-bad-cpu',
        networkName: 'noid-cloud-net',
        image: 'noid-cloud/parano1d-node:local',
        parano1dNetwork: 'mainnet',
        cpuLimit: '1;rm -rf /',
      }),
    ).rejects.toThrow(/Invalid Docker CPU limit/);

    expect(calls).toHaveLength(1);
  });

  it('rejects unsafe Docker names, flags, and images', async () => {
    const { runner, calls } = createMockRunner();
    const docker = createDockerClient(runner);

    await expect(docker.ensureNetwork('-bad')).rejects.toThrow(/Invalid Docker network name/);
    await expect(docker.createVolume('vol;rm -rf /')).rejects.toThrow(/Invalid Docker volume name/);
    await expect(docker.inspectContainer('../etc')).rejects.toThrow(/Invalid Docker container/);
    expect(() => docker.streamBackupTar('--privileged')).toThrow(/Invalid Docker container/);
    await expect(
      docker.runNodeContainer({
        nodeId: 'ok',
        volumeName: 'vol-ok',
        networkName: 'net-ok',
        image: '--bad-image',
        parano1dNetwork: 'mainnet',
      }),
    ).rejects.toThrow(/Invalid Docker image/);

    expect(calls).toHaveLength(0);
  });

  it('inspects container state and prefers target network IP', async () => {
    const stdout = JSON.stringify([
      {
        State: { Running: true, Status: 'running' },
        NetworkSettings: {
          Networks: {
            other: { IPAddress: '10.0.0.9' },
            'noid-cloud-net': { IPAddress: '172.18.0.42' },
          },
        },
      },
    ]);
    const { runner } = createMockRunner(() => ({ stdout, stderr: '' }));
    const docker = createDockerClient(runner);

    const info = await docker.inspectContainer('parano1d-abc', 'noid-cloud-net');
    expect(info).toEqual({ running: true, status: 'running', internalIp: '172.18.0.42' });
  });

  it('streams only existing state paths by default and excludes wallet.key / p2p_identity.key', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'exec' && args[2] === 'sh') {
        return { stdout: 'wallet.receipts\nnative-media\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    const docker = createDockerClient(runner);

    expect(await docker.listExistingBackupStatePaths('parano1d-abc')).toEqual([
      'wallet.receipts',
      'native-media',
    ]);
    expect(await docker.hasBackupState('parano1d-abc')).toBe(true);

    docker.streamBackupTar('parano1d-abc', false);
    const spawnCall = calls.find((c) => c.kind === 'spawn');
    const args = spawnCall?.args ?? [];
    expect(args.slice(0, 4)).toEqual(['exec', 'parano1d-abc', 'sh', '-c']);
    expect(args[4]).toContain('tar -czf - -T /dev/null');
    expect(args[4]).toContain('tar -C /data -czf - -- "$@"');
    expect(args.slice(5)).toEqual(['_', ...BACKUP_STATE_PATHS]);
    expect(args).not.toContain('--ignore-failed-read');
    expect(args).not.toContain('.');
    expect(args).not.toContain('wallet.key');
    expect(args).not.toContain('p2p_identity.key');
  });

  it('reports hasBackupState false when no state paths exist', async () => {
    const { runner } = createMockRunner(() => ({ stdout: '', stderr: '' }));
    const docker = createDockerClient(runner);

    expect(await docker.listExistingBackupStatePaths('parano1d-abc')).toEqual([]);
    expect(await docker.hasBackupState('parano1d-abc')).toBe(false);
  });

  it('streams full /data archive excluding transient sync caches and lockfile when includeWallet is true', () => {
    const { runner, calls } = createMockRunner();
    const docker = createDockerClient(runner);

    docker.streamBackupTar('parano1d-abc', true);
    expect(calls[0]?.args).toEqual([
      'exec',
      'parano1d-abc',
      'tar',
      ...BACKUP_FULL_EXCLUDES.map((pattern) => `--exclude=${pattern}`),
      '-C',
      '/data',
      '-czf',
      '-',
      '.',
    ]);
    expect(calls[0]?.args).toContain('--exclude=./snapshot-header-staging');
    expect(calls[0]?.args).toContain('--exclude=./snapshot-staging');
    expect(calls[0]?.args).toContain('--exclude=./snapshot-exports');
    expect(calls[0]?.args).toContain('--exclude=./mdbx.lck');
  });

  it('parses CLI status JSON and peers fallback defensively', async () => {
    const { runner } = createMockRunner((args) => {
      if (args.includes('status')) {
        return { stdout: JSON.stringify({ height: 555, synced: true }), stderr: '' };
      }
      if (args.includes('peers')) {
        return { stdout: '7\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    const docker = createDockerClient(runner);

    const res = await docker.execCliStatus('parano1d-abc');
    expect(res).toEqual({ blockHeight: 555, peers: 7, synced: true });
  });

  it('handles partial CLI failure gracefully', async () => {
    const { runner } = createMockRunner((args) => {
      if (args.includes('status')) {
        throw new Error('cli status failed');
      }
      return { stdout: JSON.stringify({ peers: 3 }), stderr: '' };
    });
    const docker = createDockerClient(runner);

    const res = await docker.execCliStatus('parano1d-abc');
    expect(res).toEqual({ blockHeight: null, peers: 3, synced: null });
  });

  it('executes CLI wallet queries with lossless u64 parsing for balance_micronoid', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args.includes('address')) {
        return {
          stdout: JSON.stringify({ address: 'o1testwalletaddress', key_index: 0, is_active: true }),
          stderr: '',
        };
      }
      if (args.includes('balance')) {
        return {
          stdout: '{"balance_micronoid":18446744073709551615,"balance_noid":18446744073709.55}',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });
    const docker = createDockerClient(runner);

    const wallet = await docker.execCliWallet('parano1d-abc');
    expect(wallet).toEqual({
      address: 'o1testwalletaddress',
      balanceMicronoid: '18446744073709551615',
    });
    expect(calls[0]?.args).toEqual(['exec', 'parano1d-abc', 'parano1d-cli', '--json', 'address']);
    expect(calls[1]?.args).toEqual(['exec', 'parano1d-abc', 'parano1d-cli', '--json', 'balance']);
  });

  it('returns null wallet fields when CLI wallet commands fail', async () => {
    const { runner } = createMockRunner(() => {
      throw new Error('connection refused');
    });
    const docker = createDockerClient(runner);

    expect(await docker.execCliWallet('parano1d-abc')).toEqual({
      address: null,
      balanceMicronoid: null,
    });
  });

  it('reads container logs with clamped tail and combines stdout + stderr', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'logs') {
        return { stdout: 'line-out-1\nline-out-2\n', stderr: 'line-err-1\n' };
      }
      return { stdout: '', stderr: '' };
    });
    const docker = createDockerClient(runner);

    expect(await docker.getContainerLogs('parano1d-abc', 999)).toBe(
      'line-out-1\nline-out-2\nline-err-1',
    );
    expect(calls[0]?.args).toEqual(['logs', '--tail', '200', 'parano1d-abc']);

    await docker.getContainerLogs('parano1d-abc', 0);
    expect(calls[1]?.args).toEqual(['logs', '--tail', '1', 'parano1d-abc']);

    await expect(docker.getContainerLogs('../bad', 10)).rejects.toThrow(/Invalid Docker container/);
  });
});

describe('pollNodeStatus', () => {
  const baseNode = {
    id: 'node-1',
    containerId: 'cid-1',
    volumeName: 'noid-node-node-1',
    internalHost: '172.18.0.5',
    rpcPort: 9602,
    tokenHash: 'a'.repeat(64),
    status: 'running' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-02T00:00:00.000Z',
  };

  it('queries internal RPCs without Origin or Authorization and maps NodeStatusResponse', async () => {
    const seenHeaders: Headers[] = [];
    const seenRedirects: Array<string | undefined> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      seenHeaders.push(new Headers(init?.headers));
      seenRedirects.push(init?.redirect);
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'paranoid_getChainInfo') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { height: 12345 } }));
      }
      if (body.method === 'paranoid_getPeerCount') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 4 }));
      }
      if (body.method === 'paranoid_getNodeStatus') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { synced: true } }));
      }
      if (body.method === 'paranoid_walletStatus') {
        return new Response(
          '{"jsonrpc":"2.0","id":1,"result":{"exists":true,"address":"o1abcwallet","balance_micronoid":18446744073709551615}}',
        );
      }
      return new Response('', { status: 404 });
    });

    const docker = {
      inspectContainer: vi.fn(async () => ({ running: true, status: 'running', internalIp: '172.18.0.5' })),
      execCliStatus: vi.fn(async () => ({ blockHeight: null, peers: null, synced: null })),
      execCliWallet: vi.fn(async () => ({ address: null, balanceMicronoid: null })),
    };

    const result = await pollNodeStatus(baseNode, docker, fetchMock);
    expect(result).toEqual({
      status: 'running',
      blockHeight: 12345,
      peers: 4,
      synced: true,
      expiresAt: baseNode.expiresAt,
      wallet: {
        address: 'o1abcwallet',
        balanceMicronoid: '18446744073709551615',
      },
    });
    expect(docker.execCliStatus).not.toHaveBeenCalled();
    expect(docker.execCliWallet).not.toHaveBeenCalled();
    expect(seenRedirects).toEqual(['manual', 'manual', 'manual', 'manual']);
    for (const headers of seenHeaders) {
      expect(headers.get('origin')).toBeNull();
      expect(headers.get('authorization')).toBeNull();
    }
  });

  it('falls back to execCliStatus and execCliWallet when RPC fails or omits fields', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'paranoid_getChainInfo') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { height: 999 } }));
      }
      if (body.method === 'paranoid_getPeerCount') {
        return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/' } });
      }
      throw new Error('connection refused');
    });

    const docker = {
      inspectContainer: vi.fn(async () => ({ running: true, status: 'running', internalIp: '172.18.0.5' })),
      execCliStatus: vi.fn(async () => ({ blockHeight: 888, peers: 6, synced: true })),
      execCliWallet: vi.fn(async () => ({ address: 'o1fallback', balanceMicronoid: '250000000' })),
    };

    const result = await pollNodeStatus(baseNode, docker, fetchMock);
    expect(result).toEqual({
      status: 'running',
      blockHeight: 999, // kept from RPC
      peers: 6, // filled from CLI
      synced: true, // filled from CLI
      expiresAt: baseNode.expiresAt,
      wallet: {
        address: 'o1fallback',
        balanceMicronoid: '250000000',
      },
    });
    expect(docker.execCliStatus).toHaveBeenCalledWith('cid-1');
    expect(docker.execCliWallet).toHaveBeenCalledWith('cid-1');
  });

  it('reports error when container is not running', async () => {
    const docker = {
      inspectContainer: vi.fn(async () => ({ running: false, status: 'exited', internalIp: null })),
      execCliStatus: vi.fn(),
    };
    const fetchMock = vi.fn<typeof fetch>();

    const result = await pollNodeStatus(baseNode, docker, fetchMock);
    expect(result).toEqual({
      status: 'error',
      blockHeight: null,
      peers: null,
      synced: false,
      expiresAt: baseNode.expiresAt,
      wallet: {
        address: null,
        balanceMicronoid: null,
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(docker.execCliStatus).not.toHaveBeenCalled();
  });
});

describe('createTtlReaper', () => {
  let repo: NodesRepository;

  beforeEach(() => {
    repo = createNodesRepository(':memory:');
  });

  afterEach(() => {
    repo.close();
  });

  it('reaps all expired nodes sequentially and continues on per-node errors', async () => {
    repo.create({
      id: 'exp-1',
      volumeName: 'vol-1',
      tokenHash: '1'.repeat(64),
      status: 'running',
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    repo.create({
      id: 'exp-2',
      volumeName: 'vol-2',
      tokenHash: '2'.repeat(64),
      status: 'error',
      expiresAt: '2026-01-01T01:00:00.000Z',
    });
    repo.create({
      id: 'exp-3',
      volumeName: 'vol-3',
      tokenHash: '3'.repeat(64),
      status: 'running',
      expiresAt: '2026-01-01T02:00:00.000Z',
    });
    repo.create({
      id: 'live-1',
      volumeName: 'vol-4',
      tokenHash: '4'.repeat(64),
      status: 'running',
      expiresAt: '2026-01-03T00:00:00.000Z',
    });

    const visited: string[] = [];
    const errorLog = vi.fn();
    const reaper = createTtlReaper({
      repo,
      now: () => new Date('2026-01-02T00:00:00.000Z'),
      logger: { error: errorLog },
      destroyNode: async (id) => {
        visited.push(id);
        if (id === 'exp-2') {
          throw new Error('docker rm failed');
        }
        repo.markDestroyed(id);
        return true;
      },
    });

    const summary = await reaper.runOnce();
    expect(visited).toEqual(['exp-1', 'exp-2', 'exp-3']);
    expect(summary.scanned).toBe(3);
    expect(summary.reaped).toBe(2);
    expect(summary.failed).toBe(1);
    expect(summary.errors).toEqual([{ nodeId: 'exp-2', error: 'docker rm failed' }]);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(repo.findById('exp-1')?.status).toBe('destroyed');
    expect(repo.findById('exp-2')?.status).toBe('error');
    expect(repo.findById('exp-3')?.status).toBe('destroyed');
    expect(repo.findById('live-1')?.status).toBe('running');
  });

  it('starts and stops cleanly', () => {
    const reaper = createTtlReaper({
      repo,
      destroyNode: async () => true,
      intervalMs: 60_000,
    });
    expect(reaper.isRunning).toBe(false);
    reaper.start();
    reaper.start();
    expect(reaper.isRunning).toBe(true);
    reaper.stop();
    reaper.stop();
    expect(reaper.isRunning).toBe(false);
  });
});

describe('NodeProvisionerService', () => {
  let repo: NodesRepository;
  const baseConfig = {
    dockerNetwork: 'noid-cloud-net',
    parano1dImage: 'noid-cloud/parano1d-node:local',
    parano1dMockImage: 'noid-cloud/parano1d-node:mock',
    parano1dMock: true,
    parano1dNetwork: 'mainnet',
    maxConcurrentNodes: 2,
    defaultNodeTtlHours: 24,
    rpcGatewayPort: 9602,
    publicBaseUrl: 'https://noid.example.com',
    port: 8080,
  };

  beforeEach(() => {
    repo = createNodesRepository(':memory:');
  });

  afterEach(() => {
    repo.close();
  });

  it('creates, inspects, backs up, and destroys a node', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'network' && args[1] === 'inspect') {
        throw new Error('No such network');
      }
      if (args[0] === 'run') {
        return { stdout: 'cid-abc\n', stderr: '' };
      }
      if (args[0] === 'inspect') {
        return { stdout: makeInspectJson({ ip: '172.18.0.10' }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      generateId: () => 'test-uuid-1',
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    });

    const created = await service.createNode(12);
    expect(created.nodeId).toBe('test-uuid-1');
    expect(created.rpcUrl).toBe('https://noid.example.com/rpc/test-uuid-1');
    expect(created.expiresAt).toBe('2026-01-01T12:00:00.000Z');

    const stored = repo.findById('test-uuid-1');
    expect(stored).not.toBeNull();
    expect(stored?.status).toBe('running');
    expect(stored?.containerId).toBe('cid-abc');
    expect(stored?.internalHost).toBe('172.18.0.10');
    expect(stored?.volumeName).toBe(formatNodeVolumeName('test-uuid-1'));
    expect(verifyToken(created.token, stored?.tokenHash)).toBe(true);

    const backup = service.openBackupStream('test-uuid-1', false);
    await backup.done;
    const spawnCall = calls.find((c) => c.kind === 'spawn');
    expect(spawnCall?.args.slice(0, 4)).toEqual(['exec', 'cid-abc', 'sh', '-c']);

    const destroyed = await service.destroyNode('test-uuid-1');
    expect(destroyed).toBe(true);
    expect(repo.findById('test-uuid-1')?.status).toBe('destroyed');
    expect(await service.destroyNode('test-uuid-1')).toBe(false);
    expect(calls.some((c) => c.args[0] === 'rm' && c.args[2] === 'cid-abc')).toBe(true);
    expect(calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(true);
  });

  it('rolls back container, volume, and marks destroyed when inspect fails', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'run') {
        return { stdout: 'cid-fail\n', stderr: '' };
      }
      if (args[0] === 'inspect') {
        return { stdout: makeInspectJson({ running: false, status: 'exited', ip: '' }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      generateId: () => 'fail-1',
    });

    await expect(service.createNode()).rejects.toThrow(/not running/);
    expect(repo.findById('fail-1')?.status).toBe('destroyed');
    expect(repo.countActive()).toBe(0);
    expect(calls.some((c) => c.args[0] === 'rm' && c.args[2] === 'cid-fail')).toBe(true);
    expect(calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(true);
  });

  it('marks error when rollback cleanup fails so reaper can retry', async () => {
    const { runner } = createMockRunner((args) => {
      if (args[0] === 'run') {
        return { stdout: 'cid-stuck\n', stderr: '' };
      }
      if (args[0] === 'inspect') {
        return { stdout: makeInspectJson({ running: true, ip: '' }), stderr: '' };
      }
      if (args[0] === 'rm') {
        throw new Error('daemon busy');
      }
      return { stdout: '', stderr: '' };
    });

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      generateId: () => 'stuck-1',
    });

    await expect(service.createNode()).rejects.toThrow(/internal IP/);
    expect(repo.findById('stuck-1')?.status).toBe('error');
  });

  it('enforces capacity limit and TTL validation', async () => {
    const { runner } = createMockRunner((args) => {
      if (args[0] === 'run') return { stdout: 'cid\n', stderr: '' };
      if (args[0] === 'inspect') return { stdout: makeInspectJson(), stderr: '' };
      return { stdout: '', stderr: '' };
    });

    repo.create({
      id: 'active-1',
      volumeName: 'noid-node-active-1',
      tokenHash: 'a'.repeat(64),
      status: 'running',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    repo.create({
      id: 'active-2',
      volumeName: 'noid-node-active-2',
      tokenHash: 'b'.repeat(64),
      status: 'running',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
    });

    await expect(service.createNode(0)).rejects.toBeInstanceOf(InvalidNodeInputError);
    await expect(service.createNode(24)).rejects.toBeInstanceOf(NodeCapacityError);
    expect(() => service.openBackupStream('missing')).toThrow(NodeNotFoundError);
    expect(formatNodeContainerName('abc')).toBe('parano1d-abc');
  });

  it('rejects backup when node is still provisioning', () => {
    repo.create({
      id: 'prov-1',
      volumeName: 'noid-node-prov-1',
      tokenHash: 'c'.repeat(64),
      status: 'provisioning',
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const { runner } = createMockRunner();
    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
    });

    expect(() => service.openBackupStream('prov-1')).toThrow(NodeNotReadyError);
  });

  it('rotates tokens and fetches sanitized logs with exact truncation detection', async () => {
    const { runner } = createMockRunner((args) => {
      if (args[0] === 'run') return { stdout: 'cid-ops\n', stderr: '' };
      if (args[0] === 'inspect') return { stdout: makeInspectJson({ ip: '172.18.0.20' }), stderr: '' };
      if (args[0] === 'logs') {
        return {
          stdout: '\x1b[32mline1\x1b[0m\nline2\nAuthorization: Bearer secret-value\n',
          stderr: 'line4\n',
        };
      }
      return { stdout: '', stderr: '' };
    });

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      generateId: () => 'ops-1',
    });

    const created = await service.createNode(2);
    const rotated = service.rotateToken('ops-1');
    expect(rotated.token).not.toBe(created.token);
    expect(verifyToken(created.token, repo.findById('ops-1')?.tokenHash)).toBe(false);
    expect(verifyToken(rotated.token, repo.findById('ops-1')?.tokenHash)).toBe(true);

    const logs = await service.getLogs('ops-1', 3, [rotated.token]);
    expect(logs.tail).toBe(3);
    expect(logs.truncated).toBe(true);
    expect(logs.lines).toEqual(['line2', 'Authorization: Bearer [REDACTED]', 'line4']);

    expect(() => service.rotateToken('missing')).toThrow(NodeNotFoundError);
    await expect(service.getLogs('missing', 10)).rejects.toThrow(NodeNotFoundError);
  });

  it('forwards configured nodeMemoryLimit and nodeCpuLimit to docker run', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'run') return { stdout: 'cid-cfg\n', stderr: '' };
      if (args[0] === 'inspect') return { stdout: makeInspectJson({ ip: '172.18.0.30' }), stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const service = createNodeProvisionerService({
      config: {
        ...baseConfig,
        nodeMemoryLimit: '3g',
        nodeCpuLimit: '1.5',
      },
      repo,
      docker: createDockerClient(runner),
      generateId: () => 'cfg-1',
    });

    await service.createNode(4);
    const runCall = calls.find((c) => c.args[0] === 'run');
    expect(runCall?.args).toContain('--memory=3g');
    expect(runCall?.args).toContain('--cpus=1.5');
  });
});
