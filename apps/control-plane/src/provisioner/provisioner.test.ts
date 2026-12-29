import { Readable } from 'node:stream';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCipher } from '../security/crypto.js';
import { verifyToken } from '../security/tokens.js';
import {
  DuplicateUserNodeError,
  createSqliteNodesRepository,
  type NodesStore,
} from '../db/index.js';
import { encodeUstarHeader } from './tar.js';
import {
  BACKUP_PREFLIGHT_TIMEOUT_MS,
  CLI_STATUS_TIMEOUT_MS,
  DOCKER_LIFECYCLE_TIMEOUT_MS,
  DOCKER_STOP_GRACE_SECONDS,
  isDockerContainerNotFoundError,
  isDockerVolumeNotFoundError,
} from './docker.js';
import {
  BACKUP_FULL_EXCLUDES,
  BACKUP_STATE_PATHS,
  NodeCapacityError,
  NodeNotFoundError,
  NodeNotReadyError,
  NodeSuspendedError,
  InvalidNodeInputError,
  assertSafeVolumeFileName,
  createDockerClient,
  createLifecycleWorker,
  createNodeProvisionerService,
  formatNodeContainerName,
  formatNodeVolumeName,
  pollNodeStatus,
  type DockerExecBufferOptions,
  type DockerExecBufferResult,
  type DockerExecResult,
  type DockerRunner,
  type DockerSpawnResult,
} from './index.js';

const TEST_MASTER_KEY = Buffer.alloc(32, 0x42);

interface RecordedCall {
  kind: 'exec' | 'execBuffer' | 'spawn';
  args: readonly string[];
  stdin?: Buffer;
  timeoutMs?: number;
}

function makeMockSpawn(payload: string | Buffer = 'mock-tar-gz'): DockerSpawnResult {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return {
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        controller.close();
      },
    }),
    done: Promise.resolve(),
    kill: vi.fn(),
  };
}

function buildTarArchive(
  entries: ReadonlyArray<{ name: string; content: Buffer; mode?: number }>,
): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(
      encodeUstarHeader({
        name: entry.name,
        size: entry.content.byteLength,
        mode: entry.mode ?? 0o600,
        typeFlag: '0',
      }),
    );
    parts.push(entry.content);
    const rem = entry.content.byteLength % 512;
    if (rem !== 0) {
      parts.push(Buffer.alloc(512 - rem, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

function parseTarEntries(
  tarBuf: Buffer,
): Array<{ name: string; mode: number; content: Buffer }> {
  const entries: Array<{ name: string; mode: number; content: Buffer }> = [];
  let offset = 0;
  while (offset + 512 <= tarBuf.byteLength) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }
    const nulIdx = header.indexOf(0);
    const nameEnd = nulIdx === -1 || nulIdx > 100 ? 100 : nulIdx;
    const name = header.subarray(0, nameEnd).toString('utf8');
    const modeStr = header.subarray(100, 108).toString('ascii').replace(/[\0 ]+$/g, '');
    const sizeStr = header.subarray(124, 136).toString('ascii').replace(/[\0 ]+$/g, '');
    const mode = Number.parseInt(modeStr || '0', 8);
    const size = Number.parseInt(sizeStr || '0', 8);
    offset += 512;
    const content = Buffer.from(tarBuf.subarray(offset, offset + size));
    entries.push({ name, mode, content });
    const rem = size % 512;
    offset += size + (rem === 0 ? 0 : 512 - rem);
  }
  return entries;
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  }
  return Buffer.concat(chunks);
}

function createMockRunner(
  execImpl?: (args: readonly string[]) => Promise<DockerExecResult> | DockerExecResult,
  spawnImpl?: (args: readonly string[]) => DockerSpawnResult,
  execBufferImpl?: (
    args: readonly string[],
    options?: DockerExecBufferOptions,
  ) => Promise<DockerExecBufferResult> | DockerExecBufferResult,
): { runner: DockerRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner: DockerRunner = {
    async exec(args, options) {
      calls.push({
        kind: 'exec',
        args: [...args],
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (execImpl) {
        return execImpl(args);
      }
      return { stdout: '', stderr: '' };
    },
    async execBuffer(args, options) {
      calls.push({
        kind: 'execBuffer',
        args: [...args],
        ...(options?.stdin ? { stdin: Buffer.from(options.stdin) } : {}),
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      if (execBufferImpl) {
        return execBufferImpl(args, options);
      }
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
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

function createVolumeBackedRunner(initialFiles: Record<string, Buffer>) {
  const files = new Map<string, Buffer>(
    Object.entries(initialFiles).map(([k, v]) => [k, Buffer.from(v)]),
  );
  const calls: RecordedCall[] = [];
  let containerIp = '172.18.0.10';
  let running = true;

  const makeExitError = (code: number): Error => {
    const err = new Error(`docker run exited with code ${code}`);
    (err as { exitCode?: number }).exitCode = code;
    return err;
  };

  const runner: DockerRunner = {
    async exec(args) {
      calls.push({ kind: 'exec', args: [...args] });
      if (args[0] === 'network' && args[1] === 'inspect') {
        throw new Error('No such network');
      }
      if (args[0] === 'run' && args.includes('--detach')) {
        running = true;
        return { stdout: 'cid-abc\n', stderr: '' };
      }
      if (args[0] === 'stop') {
        running = false;
        return { stdout: `${args[1]}\n`, stderr: '' };
      }
      if (args[0] === 'start') {
        running = true;
        containerIp = '172.18.0.44';
        return { stdout: `${args[1]}\n`, stderr: '' };
      }
      if (args[0] === 'inspect') {
        return {
          stdout: makeInspectJson({ running, ip: running ? containerIp : '' }),
          stderr: '' ,
        };
      }
      if (args[0] === 'run' && args.includes('--entrypoint') && args.includes('sh')) {
        const scriptIdx = args.indexOf('-c') + 1;
        const script = args[scriptIdx] ?? '';
        const targetName = args[args.length - 1] ?? '';
        if (script.includes('shred')) {
          files.delete(targetName);
          return { stdout: '', stderr: '' };
        }
        if (script.includes('printf')) {
          const present = BACKUP_STATE_PATHS.filter((p) => files.has(p));
          return { stdout: present.length > 0 ? `${present.join('\n')}\n` : '', stderr: '' };
        }
      }
      return { stdout: '', stderr: '' };
    },
    async execBuffer(args, options) {
      calls.push({
        kind: 'execBuffer',
        args: [...args],
        ...(options?.stdin ? { stdin: Buffer.from(options.stdin) } : {}),
      });
      const scriptIdx = args.indexOf('-c') + 1;
      const script = args[scriptIdx] ?? '';
      const targetName = args[args.length - 1] ?? '';

      if (script.includes('exec cat')) {
        const data = files.get(targetName);
        if (!data) {
          throw makeExitError(44);
        }
        return { stdout: Buffer.from(data), stderr: Buffer.alloc(0) };
      }

      if (script.includes('umask 077')) {
        files.set(targetName, Buffer.from(options?.stdin ?? Buffer.alloc(0)));
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }

      throw new Error(`Unexpected execBuffer call: ${args.join(' ')}`);
    },
    spawn(args) {
      calls.push({ kind: 'spawn', args: [...args] });
      const isUncompressed = args.includes('-cf') || args.some((a) => a.includes('tar -cf'));
      const includeWallet = args.includes('.');
      if (isUncompressed && includeWallet) {
        const tarEntries = [...files.entries()].map(([name, content]) => ({
          name: `./${name}`,
          content,
          mode: 0o600,
        }));
        return makeMockSpawn(buildTarArchive(tarEntries));
      }
      return makeMockSpawn('state-backup-gz');
    },
  };

  return { runner, calls, files };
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
    expect(calls[1]?.args).not.toContain('--internal');
  });

  it('runs tenant containers with resource limits and ZERO published host ports', async () => {
    const { runner, calls } = createMockRunner(() => ({ stdout: 'container123\n', stderr: '' }));
    const docker = createDockerClient(runner);

    const id = await docker.runNodeContainer({
      nodeId: 'node-1',
      volumeName: 'noid-node-node-1',
      networkName: 'noid-cloud-net',
      image: 'noid-cloud/parano1d-node:local',
      parano1dNetwork: 'mainnet',
    });

    expect(id).toBe('container123');
    const args = calls[0]?.args ?? [];
    expect(args).toContain('--memory=2g');
    expect(args).toContain('--cpus=1');
    expect(args).not.toContain('PARANO1D_MOCK=1');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('--publish');
    expect(args).not.toContain('-P');
    expect(args).not.toContain('--publish-all');
    expect(calls[0]?.timeoutMs).toBe(60_000);
  });

  it('uses approved lifecycle, stop grace, backup preflight, and tight CLI status timeouts', async () => {
    const { runner, calls } = createMockRunner(
      () => ({ stdout: 'wallet.receipts\n', stderr: '' }),
      () => makeMockSpawn('ok'),
      () => ({ stdout: Buffer.from('bytes'), stderr: Buffer.alloc(0) }),
    );
    const docker = createDockerClient(runner);

    expect(DOCKER_LIFECYCLE_TIMEOUT_MS).toBe(60_000);
    expect(DOCKER_STOP_GRACE_SECONDS).toBe(30);
    expect(BACKUP_PREFLIGHT_TIMEOUT_MS).toBe(15_000);
    expect(CLI_STATUS_TIMEOUT_MS).toBe(5_000);

    await docker.stopContainer('cid-1');
    expect(calls.at(-1)).toEqual({
      kind: 'exec',
      args: ['stop', '-t', '30', 'cid-1'],
      timeoutMs: 60_000,
    });

    await docker.startContainer('cid-1');
    expect(calls.at(-1)).toEqual({
      kind: 'exec',
      args: ['start', 'cid-1'],
      timeoutMs: 60_000,
    });

    await docker.readVolumeFile('noid-node-1', 'img:local', 'wallet.key');
    expect(calls.at(-1)?.timeoutMs).toBe(60_000);

    await docker.writeVolumeFile('noid-node-1', 'img:local', 'wallet.key.enc', Buffer.from('enc'));
    expect(calls.at(-1)?.timeoutMs).toBe(60_000);

    await docker.secureRemoveVolumeFile('noid-node-1', 'img:local', 'wallet.key');
    expect(calls.at(-1)?.timeoutMs).toBe(60_000);

    await docker.volumeHasBackupState('noid-node-1', 'img:local');
    expect(calls.at(-1)?.timeoutMs).toBe(60_000);

    await docker.listExistingBackupStatePaths('cid-1');
    expect(calls.at(-1)?.timeoutMs).toBe(15_000);

    const beforeStatus = calls.length;
    await docker.execCliStatus('cid-1');
    const statusCalls = calls.slice(beforeStatus);
    expect(statusCalls).toHaveLength(2);
    expect(statusCalls.every((c) => c.timeoutMs === 5_000)).toBe(true);

    const beforeWallet = calls.length;
    await docker.execCliWallet('cid-1');
    const walletCalls = calls.slice(beforeWallet);
    expect(walletCalls).toHaveLength(2);
    expect(walletCalls.every((c) => c.timeoutMs === 5_000)).toBe(true);
  });

  it('validates bare volume file names and rejects traversal/slashes', () => {
    expect(assertSafeVolumeFileName('wallet.key')).toBe('wallet.key');
    expect(assertSafeVolumeFileName('p2p_identity.key.enc')).toBe('p2p_identity.key.enc');
    expect(() => assertSafeVolumeFileName('../wallet.key')).toThrow(/Invalid volume file name/);
    expect(() => assertSafeVolumeFileName('dir/wallet.key')).toThrow(/Invalid volume file name/);
    expect(() => assertSafeVolumeFileName('a..b')).toThrow(/Invalid volume file name/);
    expect(() => assertSafeVolumeFileName('-flag')).toThrow(/Invalid volume file name/);
  });

  it('supports isolated --network none volume file read/write/remove and backup streams', async () => {
    const { runner, calls } = createMockRunner(
      () => ({ stdout: 'wallet.receipts\n', stderr: '' }),
      () => makeMockSpawn('ok'),
      (args) => {
        if (args[args.length - 1] === 'missing.key') {
          const err = new Error('exited with code 44');
          (err as { exitCode?: number }).exitCode = 44;
          throw err;
        }
        return { stdout: Buffer.from('secret-bytes'), stderr: Buffer.alloc(0) };
      },
    );

    const docker = createDockerClient(runner);
    expect(await docker.readVolumeFile('noid-node-1', 'img:local', 'missing.key')).toBeNull();
    expect((await docker.readVolumeFile('noid-node-1', 'img:local', 'wallet.key'))?.toString()).toBe(
      'secret-bytes',
    );

    await docker.writeVolumeFile('noid-node-1', 'img:local', 'wallet.key.enc', Buffer.from('cipher-data'));
    const writeCall = calls.filter((c) => c.kind === 'execBuffer').at(-1);
    expect(writeCall?.args).toContain('-i');
    expect(writeCall?.args).toContain('--network');
    expect(writeCall?.args).toContain('none');
    expect(writeCall?.args.join(' ')).not.toContain('cipher-data');
    expect(writeCall?.stdin?.toString()).toBe('cipher-data');

    await docker.secureRemoveVolumeFile('noid-node-1', 'img:local', 'wallet.key');
    const removeCall = calls.filter((c) => c.kind === 'exec').at(-1);
    expect(removeCall?.args).toContain('none');
    expect(removeCall?.args.some((a) => a.includes('shred'))).toBe(true);

    expect(await docker.volumeHasBackupState('noid-node-1', 'img:local')).toBe(true);

    docker.streamVolumeBackupTar('noid-node-1', 'img:local', true, true);
    const volSpawn = calls.filter((c) => c.kind === 'spawn').at(-1);
    expect(volSpawn?.args).toContain('--network');
    expect(volSpawn?.args).toContain('none');
    expect(volSpawn?.args).toContain('-cf');
    for (const excl of BACKUP_FULL_EXCLUDES) {
      expect(volSpawn?.args).toContain(`--exclude=${excl}`);
    }
  });

  it('streams active full backup uncompressed from container with allowed exit code 1', () => {
    const spawnCalls: Array<{ args: readonly string[]; options?: unknown }> = [];
    const runner: DockerRunner = {
      exec: vi.fn(async () => ({ stdout: '', stderr: '' })),
      spawn: vi.fn((args, options) => {
        spawnCalls.push({ args, options });
        return makeMockSpawn('raw-tar-bytes');
      }),
    };
    const docker = createDockerClient(runner);
    docker.streamBackupTar('parano1d-node-1', true, true);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.args).toContain('-cf');
    expect(spawnCalls[0]?.args).toContain('--exclude=mdbx.dat');
    expect(spawnCalls[0]?.args).toContain('--exclude=./mdbx.dat');
    for (const excl of BACKUP_FULL_EXCLUDES) {
      expect(spawnCalls[0]?.args).toContain(`--exclude=${excl}`);
    }
    expect(spawnCalls[0]?.options).toEqual({ allowedExitCodes: [0, 1] });
  });

  it('ignores not-found errors on stopContainer', async () => {
    const { runner } = createMockRunner(() => {
      throw new Error('Error response from daemon: No such container: cid-gone');
    });
    const docker = createDockerClient(runner);
    await expect(docker.stopContainer('cid-gone')).resolves.toBeUndefined();
  });

  it('propagates non-container-missing errors on stopContainer', async () => {
    const errors = [
      new Error('docker: command not found'),
      new Error('sh: 1: docker: not found'),
      Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }),
      new Error('Error response from daemon: network pylon-nonexistent-net-99999 not found'),
      new Error('Error response from daemon: get pylon-nonexistent-vol-99999: no such volume'),
      new Error('Error response from daemon: No such image: pylon-nonexistent-image-99999:latest'),
      new Error('No such file or directory'),
    ];
    for (const err of errors) {
      const { runner } = createMockRunner(() => {
        throw err;
      });
      const docker = createDockerClient(runner);
      await expect(docker.stopContainer('cid-fail')).rejects.toBe(err);
    }
  });

  it('ignores container-missing errors on removeContainer and propagates all others', async () => {
    const missing = createMockRunner(() => {
      throw new Error('Error response from daemon: No such container: cid-gone');
    });
    await expect(createDockerClient(missing.runner).removeContainer('cid-gone')).resolves.toBeUndefined();

    const errors = [
      new Error('docker: command not found'),
      new Error('sh: 1: docker: not found'),
      Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }),
      new Error('Error response from daemon: network pylon-nonexistent-net-99999 not found'),
      new Error('Error response from daemon: get pylon-nonexistent-vol-99999: no such volume'),
      new Error('Error response from daemon: No such image: pylon-nonexistent-image-99999:latest'),
      new Error('No such file or directory'),
    ];
    for (const err of errors) {
      const { runner } = createMockRunner(() => {
        throw err;
      });
      const docker = createDockerClient(runner);
      await expect(docker.removeContainer('cid-fail')).rejects.toBe(err);
    }
  });

  it('ignores volume-missing errors on removeVolume and propagates all others', async () => {
    const missing = createMockRunner(() => {
      throw new Error('Error response from daemon: get pylon-nonexistent-vol-99999: no such volume');
    });
    await expect(
      createDockerClient(missing.runner).removeVolume('pylon-nonexistent-vol-99999'),
    ).resolves.toBeUndefined();

    const errors = [
      new Error('Error response from daemon: No such container: cid-gone'),
      new Error('error: no such object: pylon-nonexistent-check-99999'),
      new Error('docker: command not found'),
      new Error('sh: 1: docker: not found'),
      Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }),
      new Error('Error response from daemon: network pylon-nonexistent-net-99999 not found'),
      new Error('Error response from daemon: No such image: pylon-nonexistent-image-99999:latest'),
      new Error('No such file or directory'),
    ];
    for (const err of errors) {
      const { runner } = createMockRunner(() => {
        throw err;
      });
      const docker = createDockerClient(runner);
      await expect(docker.removeVolume('vol-fail')).rejects.toBe(err);
    }
  });

  it('rejects unsafe Docker names, flags, and images', async () => {
    const { runner, calls } = createMockRunner();
    const docker = createDockerClient(runner);

    await expect(docker.ensureNetwork('-bad')).rejects.toThrow(/Invalid Docker network name/);
    await expect(docker.createVolume('vol;rm -rf /')).rejects.toThrow(/Invalid Docker volume name/);
    await expect(docker.inspectContainer('../etc')).rejects.toThrow(/Invalid Docker container/);
    expect(() => docker.streamBackupTar('--privileged')).toThrow(/Invalid Docker container/);
    expect(calls).toHaveLength(0);
  });

  it('parses CLI wallet queries with lossless u64 parsing', async () => {
    const { runner } = createMockRunner((args) => {
      if (args.includes('address')) {
        return { stdout: JSON.stringify({ address: 'o1testwallet' }), stderr: '' };
      }
      if (args.includes('balance')) {
        return { stdout: '{"balance_micronoid":18446744073709551615}', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });
    const docker = createDockerClient(runner);
    expect(await docker.execCliWallet('parano1d-abc')).toEqual({
      address: 'o1testwallet',
      balanceMicronoid: '18446744073709551615',
    });
  });

  it('reads container logs with clamped tail', async () => {
    const { runner, calls } = createMockRunner(() => ({
      stdout: 'out-1\n',
      stderr: 'err-1\n',
    }));
    const docker = createDockerClient(runner);
    expect(await docker.getContainerLogs('parano1d-abc', 999)).toBe('out-1\nerr-1');
    expect(calls[0]?.args).toEqual(['logs', '--tail', '200', 'parano1d-abc']);
  });
});

describe('pollNodeStatus', () => {
  const baseNode = {
    id: 'node-1',
    userId: 'user-1',
    containerId: 'cid-1',
    volumeName: 'noid-node-node-1',
    internalHost: '172.18.0.5',
    rpcPort: 9602,
    tokenHash: 'a'.repeat(64),
    status: 'active' as const,
    plan: 'dedicated' as const,
    allowedOrigins: [] as string[],
    paidUntil: '2026-02-01T00:00:00.000Z',
    suspendedAt: null,
    encryptedMeta: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('skips docker inspect and RPC immediately for suspended and deleted nodes', async () => {
    const docker = {
      inspectContainer: vi.fn(),
      execCliStatus: vi.fn(),
    };
    const fetchMock = vi.fn<typeof fetch>();

    const suspended = await pollNodeStatus(
      { ...baseNode, status: 'suspended', suspendedAt: '2026-01-15T00:00:00.000Z' },
      docker,
      fetchMock,
    );
    expect(suspended).toEqual({
      status: 'suspended',
      plan: 'dedicated',
      blockHeight: null,
      peers: null,
      synced: false,
      paidUntil: baseNode.paidUntil,
      suspendedAt: '2026-01-15T00:00:00.000Z',
      wallet: { address: null, balanceMicronoid: null },
    });

    const deleted = await pollNodeStatus({ ...baseNode, status: 'deleted' }, docker, fetchMock);
    expect(deleted.status).toBe('deleted');
    expect(docker.inspectContainer).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps running container to active and preserves lossless u64 balance', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'paranoid_getChainInfo') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              height: 777,
              best_hash: 'a'.repeat(64),
              difficulty_target: '0'.repeat(64),
              active_slot_count: 128,
              log_slots: 7,
              circulating_supply_micronoid: '250000000',
            },
          }),
        );
      }
      if (body.method === 'paranoid_getPeerCount') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 4 }));
      }
      if (body.method === 'paranoid_getNodeStatus') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              testnet: false,
              synced: true,
              sync_stage: 'tip',
              mining: false,
              mining_ready: false,
              mining_confirmed_peers: 4,
              mining_required_peers: 2,
              isolated_mining: false,
              backend: 'native',
              available_threads: 4,
              worker_threads: 2,
              p2p_healthy: true,
              p2p_heartbeat_age_ms: 120,
              p2p_connected_peers: 4,
              p2p_dispatchable_peers: 4,
              p2p_relay_reservations: 0,
              p2p_control_queue: 0,
              p2p_header_queue: 0,
              p2p_data_queue: 0,
              p2p_pending_requests: 0,
            },
          }),
        );
      }
      if (body.method === 'paranoid_walletStatus') {
        return new Response(
          '{"jsonrpc":"2.0","id":1,"result":{"exists":true,"address":"o1abc","active_index":0,"balance_micronoid":18446744073709551615,"balance_noid":18446744073709.55,"utxo_count":3,"address_count":1}}',
        );
      }
      return new Response('', { status: 404 });
    });

    const docker = {
      inspectContainer: vi.fn(async () => ({ running: true, status: 'running', internalIp: '172.18.0.5' })),
      execCliStatus: vi.fn(),
      execCliWallet: vi.fn(),
    };

    const result = await pollNodeStatus(baseNode, docker, fetchMock);
    expect(result).toEqual({
      status: 'active',
      plan: 'dedicated',
      blockHeight: 777,
      peers: 4,
      synced: true,
      paidUntil: baseNode.paidUntil,
      suspendedAt: null,
      wallet: { address: 'o1abc', balanceMicronoid: '18446744073709551615' },
    });
  });
});

describe('createLifecycleWorker (3-stage lifecycle)', () => {
  const cipher = createCipher(TEST_MASTER_KEY);
  let repo: NodesStore;

  beforeEach(() => {
    repo = createSqliteNodesRepository(':memory:', cipher).repo;
  });

  afterEach(() => {
    repo.close();
  });

  it('suspends active nodes past paidUntil and deletes suspended nodes past grace window', async () => {
    await repo.create({
      id: 'due-suspend',
      userId: 'u1',
      volumeName: 'vol-1',
      tokenHash: '1'.repeat(64),
      status: 'active',
      paidUntil: '2026-01-01T00:00:00.000Z',
    });
    await repo.create({
      id: 'still-paid',
      userId: 'u2',
      volumeName: 'vol-2',
      tokenHash: '2'.repeat(64),
      status: 'active',
      paidUntil: '2026-02-01T00:00:00.000Z',
    });
    await repo.create({
      id: 'due-delete',
      userId: 'u3',
      volumeName: 'vol-3',
      tokenHash: '3'.repeat(64),
      status: 'suspended',
      paidUntil: '2025-12-20T00:00:00.000Z',
      suspendedAt: '2025-12-25T00:00:00.000Z',
    });
    await repo.create({
      id: 'in-grace',
      userId: 'u4',
      volumeName: 'vol-4',
      tokenHash: '4'.repeat(64),
      status: 'suspended',
      paidUntil: '2026-01-01T00:00:00.000Z',
      suspendedAt: '2026-01-05T00:00:00.000Z',
    });
    await repo.create({
      id: 'fail-suspend',
      userId: 'u5',
      volumeName: 'vol-5',
      tokenHash: '5'.repeat(64),
      status: 'active',
      paidUntil: '2026-01-01T01:00:00.000Z',
    });

    const suspendedIds: string[] = [];
    const deletedIds: string[] = [];
    const errorLog = vi.fn();

    const worker = createLifecycleWorker({
      store: repo,
      suspendedGraceDays: 7,
      now: () => new Date('2026-01-10T00:00:00.000Z'),
      logger: { error: errorLog },
      suspendNode: async (id) => {
        if (id === 'fail-suspend') {
          throw new Error('docker stop boom');
        }
        suspendedIds.push(id);
        await repo.updateStatus(id, 'suspended', { suspendedAt: '2026-01-10T00:00:00.000Z' });
      },
      deleteNode: async (id) => {
        deletedIds.push(id);
        return repo.markDeleted(id);
      },
    });

    const result = await worker.runOnce();
    expect(suspendedIds).toEqual(['due-suspend']);
    expect(deletedIds).toEqual(['due-delete']);
    expect(result.suspendScanned).toBe(2);
    expect(result.suspended).toBe(1);
    expect(result.suspendFailed).toBe(1);
    expect(result.deleteScanned).toBe(1);
    expect(result.deleted).toBe(1);
    expect(result.deleteFailed).toBe(0);
    expect(result.errors).toEqual([
      { stage: 'suspend', nodeId: 'fail-suspend', error: 'docker stop boom' },
    ]);
    expect(errorLog).toHaveBeenCalledTimes(1);

    expect((await repo.findById('due-suspend'))?.status).toBe('suspended');
    expect((await repo.findById('still-paid'))?.status).toBe('active');
    expect((await repo.findById('due-delete'))?.status).toBe('deleted');
    expect((await repo.findById('in-grace'))?.status).toBe('suspended');
    expect((await repo.findById('fail-suspend'))?.status).toBe('active');
  });

  it('starts and stops cleanly', () => {
    const worker = createLifecycleWorker({
      store: repo,
      suspendedGraceDays: 7,
      suspendNode: async () => {},
      deleteNode: async () => true,
      intervalMs: 60_000,
    });
    expect(worker.isRunning).toBe(false);
    worker.start();
    worker.start();
    expect(worker.isRunning).toBe(true);
    worker.stop();
    worker.stop();
    expect(worker.isRunning).toBe(false);
  });
});

describe('NodeProvisionerService (lifecycle & AES-256-GCM key sealing)', () => {
  const cipher = createCipher(TEST_MASTER_KEY);
  let repo: NodesStore;
  const baseConfig = {
    dockerNetwork: 'noid-cloud-net',
    parano1dImage: 'noid-cloud/parano1d-node:local',
    parano1dNetwork: 'mainnet',
    maxConcurrentNodes: 2,
    paidPeriodDays: 30,
    rpcGatewayPort: 9602,
    publicBaseUrl: 'https://noid.example.com',
    port: 8080,
  };

  beforeEach(() => {
    repo = createSqliteNodesRepository(':memory:', cipher).repo;
  });

  afterEach(() => {
    repo.close();
  });

  it('creates, seals keys on suspend, decrypts suspended ?include_wallet=1 backup in memory, unseals on reactivate, and deletes', async () => {
    const walletPlaintext = Buffer.from('WALLET_SECRET_BYTES_0123456789');
    const p2pPlaintext = Buffer.from('P2P_IDENTITY_SECRET_ABCDEF');
    const receiptsBytes = Buffer.from('receipt-data');

    const { runner, calls, files } = createVolumeBackedRunner({
      'wallet.key': walletPlaintext,
      'p2p_identity.key': p2pPlaintext,
      'wallet.receipts': receiptsBytes,
    });

    let nowMs = Date.parse('2026-01-01T00:00:00.000Z');
    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      cipher,
      generateId: () => 'seal-node-1',
      now: () => new Date(nowMs),
    });

    // 1. Create node
    const created = await service.createNode('user-1', {
      plan: 'dedicated',
      ownerEmail: 'alice@example.com',
      label: 'Primary',
    });
    expect(created.nodeId).toBe('seal-node-1');
    expect(created.status).toBe('active');
    expect(created.plan).toBe('dedicated');
    expect(created.paidUntil).toBe('2026-01-31T00:00:00.000Z');
    expect(created.suspendedAt).toBeNull();

    const stored = await repo.findById('seal-node-1');
    expect(stored?.status).toBe('active');
    expect(verifyToken(created.token, stored?.tokenHash)).toBe(true);
    expect(repo.decryptMeta(stored!)).toMatchObject({
      internalHost: '172.18.0.10',
      ownerEmail: 'alice@example.com',
      label: 'Primary',
    });
    expect(await repo.listBillingEvents('user-1')).toHaveLength(1);

    // Duplicate live node blocked
    await expect(service.createNode('user-1')).rejects.toBeInstanceOf(DuplicateUserNodeError);

    // 2. Suspend node -> seals wallet.key & p2p_identity.key, removes plaintext
    nowMs = Date.parse('2026-01-10T00:00:00.000Z');
    const suspended = await service.suspendNode('seal-node-1', { forceNow: true });
    expect(suspended).toEqual({
      nodeId: 'seal-node-1',
      status: 'suspended',
      paidUntil: '2026-01-10T00:00:00.000Z',
      suspendedAt: '2026-01-10T00:00:00.000Z',
    });

    // Plaintext removed; .enc envelopes present and decrypt back cleanly
    expect(files.has('wallet.key')).toBe(false);
    expect(files.has('p2p_identity.key')).toBe(false);
    expect(files.has('wallet.key.enc')).toBe(true);
    expect(files.has('p2p_identity.key.enc')).toBe(true);
    expect(cipher.decryptBuffer(files.get('wallet.key.enc')!.toString('utf8')).equals(walletPlaintext)).toBe(true);
    expect(cipher.decryptBuffer(files.get('p2p_identity.key.enc')!.toString('utf8')).equals(p2pPlaintext)).toBe(true);

    // Ensure master key never appeared in any Docker argv
    const keyHex = TEST_MASTER_KEY.toString('hex');
    for (const call of calls) {
      expect(call.args.join(' ')).not.toContain(keyHex);
      expect(call.args.join(' ')).not.toContain('ENCRYPTION_MASTER_KEY');
    }

    // Idempotent second suspend
    const suspendedAgain = await service.suspendNode('seal-node-1');
    expect(suspendedAgain.status).toBe('suspended');

    // Logs and token rotation rejected while suspended
    await expect(service.getLogs('seal-node-1', 10)).rejects.toBeInstanceOf(NodeSuspendedError);
    await expect(service.rotateToken('seal-node-1')).rejects.toBeInstanceOf(NodeSuspendedError);

    // 3. Suspended ?include_wallet=1 backup decrypts .enc in memory without touching volume
    const fullBackup = await service.openBackupStream('seal-node-1', true);
    const gzBytes = await readAllBytes(fullBackup.stream);
    await fullBackup.done;

    const tarBytes = gunzipSync(gzBytes);
    const entries = parseTarEntries(tarBytes);
    const walletEntry = entries.find((e) => e.name === 'wallet.key');
    const p2pEntry = entries.find((e) => e.name === 'p2p_identity.key');
    expect(walletEntry?.content.equals(walletPlaintext)).toBe(true);
    expect(walletEntry?.mode).toBe(0o600);
    expect(p2pEntry?.content.equals(p2pPlaintext)).toBe(true);
    expect(p2pEntry?.mode).toBe(0o600);
    expect(entries.some((e) => e.name.endsWith('.enc'))).toBe(false);
    // Plaintext keys MUST still NOT exist in the stopped volume
    expect(files.has('wallet.key')).toBe(false);
    expect(files.has('p2p_identity.key')).toBe(false);

    // Suspended default backup excludes keys completely
    const stateBackup = await service.openBackupStream('seal-node-1', false);
    const stateBytes = await readAllBytes(stateBackup.stream);
    await stateBackup.done;
    expect(stateBytes.toString('utf8')).toBe('state-backup-gz');

    // 4. Extend & reactivate -> unseals keys, restarts container, updates bridge IP
    nowMs = Date.parse('2026-01-12T00:00:00.000Z');
    const reactivated = await service.extendAndReactivateNode('seal-node-1', 30 * 86_400_000);
    expect(reactivated).toEqual({
      nodeId: 'seal-node-1',
      status: 'active',
      paidUntil: '2026-02-11T00:00:00.000Z',
      suspendedAt: null,
    });
    expect(files.get('wallet.key')?.equals(walletPlaintext)).toBe(true);
    expect(files.get('p2p_identity.key')?.equals(p2pPlaintext)).toBe(true);
    expect(files.has('wallet.key.enc')).toBe(false);
    expect(files.has('p2p_identity.key.enc')).toBe(false);
    expect((await repo.findById('seal-node-1'))?.internalHost).toBe('172.18.0.44');

    // 5. Delete node
    expect(await service.deleteNode('seal-node-1')).toBe(true);
    expect((await repo.findById('seal-node-1'))?.status).toBe('deleted');
    expect(await service.deleteNode('seal-node-1')).toBe(false);
    expect(await repo.listBillingEvents('user-1')).toHaveLength(3);
  });

  it('refuses to delete plaintext key if round-trip decryption verification fails', async () => {
    const walletPlaintext = Buffer.from('CRITICAL_WALLET_BYTES');
    const { runner, calls, files } = createVolumeBackedRunner({
      'wallet.key': walletPlaintext,
    });

    // Corrupt write silently to simulate damaged storage write
    const origExecBuffer = runner.execBuffer!;
    runner.execBuffer = async (args, options) => {
      const scriptIdx = args.indexOf('-c') + 1;
      if ((args[scriptIdx] ?? '').includes('umask 077')) {
        files.set(args[args.length - 1]!, Buffer.from('v1:corrupted:data:here'));
        return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      }
      return origExecBuffer(args, options);
    };

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      cipher,
      generateId: () => 'corrupt-1',
    });

    await service.createNode('user-c');
    await expect(service.suspendNode('corrupt-1')).rejects.toThrow();

    // Plaintext MUST remain intact and shred must NOT have been called!
    expect(files.get('wallet.key')?.equals(walletPlaintext)).toBe(true);
    expect(calls.some((c) => c.args.some((a) => a.includes('shred')))).toBe(false);
    expect((await repo.findById('corrupt-1'))?.status).toBe('active');
  });

  it('rolls back container, volume, and marks deleted when inspect fails', async () => {
    const { runner, calls } = createMockRunner((args) => {
      if (args[0] === 'run') return { stdout: 'cid-fail\n', stderr: '' };
      if (args[0] === 'inspect') {
        return { stdout: makeInspectJson({ running: false, status: 'exited', ip: '' }), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      cipher,
      generateId: () => 'fail-1',
    });

    await expect(service.createNode('user-f')).rejects.toThrow(/not running/);
    expect((await repo.findById('fail-1'))?.status).toBe('deleted');
    expect(await repo.countActive()).toBe(0);
    expect(calls.some((c) => c.args[0] === 'rm' && c.args[2] === 'cid-fail')).toBe(true);
    expect(calls.some((c) => c.args[0] === 'volume' && c.args[1] === 'rm')).toBe(true);
  });

  it('rejects extendAndReactivateNode when restarted container is not running or has no internal IP', async () => {
    await repo.create({
      id: 'react-not-running',
      userId: 'u-r1',
      containerId: 'cid-r1',
      volumeName: 'noid-node-r1',
      tokenHash: 'a'.repeat(64),
      status: 'suspended',
      paidUntil: '2026-01-01T00:00:00.000Z',
      suspendedAt: '2026-01-01T00:00:00.000Z',
    });
    await repo.create({
      id: 'react-no-ip',
      userId: 'u-r2',
      containerId: 'cid-r2',
      volumeName: 'noid-node-r2',
      tokenHash: 'b'.repeat(64),
      status: 'suspended',
      paidUntil: '2026-01-01T00:00:00.000Z',
      suspendedAt: '2026-01-01T00:00:00.000Z',
    });

    const missingErr = () =>
      Object.assign(new Error('docker run exited with code 44'), { exitCode: 44 });

    const notRunningRunner = createMockRunner(
      (args) => {
        if (args[0] === 'inspect') {
          return {
            stdout: makeInspectJson({ running: false, status: 'exited', ip: '172.18.0.9' }),
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      },
      undefined,
      () => {
        throw missingErr();
      },
    );
    const service1 = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(notRunningRunner.runner),
      cipher,
    });
    await expect(
      service1.extendAndReactivateNode('react-not-running', 86_400_000),
    ).rejects.toThrow(/not running/);
    expect((await repo.findById('react-not-running'))?.status).toBe('suspended');

    const noIpRunner = createMockRunner(
      (args) => {
        if (args[0] === 'inspect') {
          return {
            stdout: makeInspectJson({ running: true, status: 'running', ip: '' }),
            stderr: '',
          };
        }
        return { stdout: '', stderr: '' };
      },
      undefined,
      () => {
        throw missingErr();
      },
    );
    const service2 = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(noIpRunner.runner),
      cipher,
    });
    await expect(
      service2.extendAndReactivateNode('react-no-ip', 86_400_000),
    ).rejects.toThrow(/internal IP/);
    expect((await repo.findById('react-no-ip'))?.status).toBe('suspended');
  });

  it('enforces capacity limit, invalid plan/extend, and provisioning backup guard', async () => {
    await repo.create({
      id: 'active-1',
      userId: 'u-cap-1',
      volumeName: 'noid-node-active-1',
      tokenHash: 'a'.repeat(64),
      status: 'active',
      paidUntil: '2099-01-01T00:00:00.000Z',
    });
    await repo.create({
      id: 'active-2',
      userId: 'u-cap-2',
      volumeName: 'noid-node-active-2',
      tokenHash: 'b'.repeat(64),
      status: 'provisioning',
      paidUntil: '2099-01-01T00:00:00.000Z',
    });

    const { runner } = createMockRunner();
    const service = createNodeProvisionerService({
      config: baseConfig,
      repo,
      docker: createDockerClient(runner),
      cipher,
    });

    await expect(service.createNode('u-cap-3')).rejects.toBeInstanceOf(NodeCapacityError);
    await expect(service.extendAndReactivateNode('active-1', 0)).rejects.toBeInstanceOf(
      InvalidNodeInputError,
    );
    await expect(service.openBackupStream('missing')).rejects.toBeInstanceOf(NodeNotFoundError);
    await expect(service.openBackupStream('active-2')).rejects.toBeInstanceOf(NodeNotReadyError);
    expect(formatNodeContainerName('abc')).toBe('parano1d-abc');
    expect(formatNodeVolumeName('abc')).toBe('noid-node-abc');
    expect(Readable.from).toBeDefined();
  });

  it('rotates tokens and fetches sanitized logs for active nodes', async () => {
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
      cipher,
      generateId: () => 'ops-1',
    });

    const created = await service.createNode('u-ops');
    const rotated = await service.rotateToken('ops-1');
    expect(rotated.token).not.toBe(created.token);
    expect(verifyToken(created.token, (await repo.findById('ops-1'))?.tokenHash)).toBe(false);
    expect(verifyToken(rotated.token, (await repo.findById('ops-1'))?.tokenHash)).toBe(true);

    const logs = await service.getLogs('ops-1', 3, [rotated.token]);
    expect(logs.tail).toBe(3);
    expect(logs.truncated).toBe(true);
    expect(logs.lines).toEqual(['line2', 'Authorization: Bearer [REDACTED]', 'line4']);
  });

  it('names backup helper containers and runs best-effort docker rm -f on kill()', async () => {
    const execCalls: Array<readonly string[]> = [];
    const spawnCalls: Array<readonly string[]> = [];
    const runner: DockerRunner = {
      exec: vi.fn(async (args) => {
        execCalls.push(args);
        return { stdout: '', stderr: '' };
      }),
      spawn: vi.fn((args) => {
        spawnCalls.push(args);
        return makeMockSpawn('raw');
      }),
    };

    const docker = createDockerClient(runner);
    const backup = docker.streamVolumeBackupTar('noid-node-1', 'img:local', true, true);
    const args = spawnCalls[0]!;
    const nameIdx = args.indexOf('--name');
    expect(nameIdx).toBeGreaterThan(-1);
    const helperName = args[nameIdx + 1]!;
    expect(helperName).toMatch(/^noid-backup-[0-9a-f]{16}$/);

    backup.kill();
    await Promise.resolve();
    expect(execCalls).toContainEqual(['rm', '-f', helperName]);
  });
});

describe('Docker not-found error helpers', () => {
  const containerMissing = [
    'Error response from daemon: No such container: pylon-nonexistent-check-99999',
    'Error response from daemon: No such container: pylon-nonexistent-check-99999\nfailed to start containers: pylon-nonexistent-check-99999',
    'error: no such object: pylon-nonexistent-check-99999',
    'Error: No such object: parano1d-shared-pool-1',
  ];

  const volumeMissing = [
    'Error response from daemon: get pylon-nonexistent-vol-99999: no such volume',
  ];

  const falsePositives = [
    'docker: command not found',
    'sh: 1: docker: not found',
    'ENOENT',
    'Error response from daemon: No such image: pylon-nonexistent-image-99999:latest',
    "Error response from daemon: pull access denied for pylon-nonexistent-image-99999, repository does not exist or may require 'docker login'",
    'pull access denied / repository does not exist / image not found',
    'Error response from daemon: network pylon-nonexistent-net-99999 not found',
    'No such file or directory',
  ];

  it.each(containerMissing)('isDockerContainerNotFoundError matches %s', (message) => {
    expect(isDockerContainerNotFoundError(new Error(message))).toBe(true);
    expect(
      isDockerContainerNotFoundError(
        Object.assign(new Error('Command failed: docker inspect foo'), { stderr: message }),
      ),
    ).toBe(true);
    expect(isDockerVolumeNotFoundError(new Error(message))).toBe(false);
  });

  it.each(volumeMissing)('isDockerVolumeNotFoundError matches %s', (message) => {
    expect(isDockerVolumeNotFoundError(new Error(message))).toBe(true);
    expect(
      isDockerVolumeNotFoundError(
        Object.assign(new Error('Command failed: docker volume rm foo'), { stderr: message }),
      ),
    ).toBe(true);
    expect(isDockerContainerNotFoundError(new Error(message))).toBe(false);
  });

  it.each(falsePositives)('both helpers reject false positive: %s', (message) => {
    expect(isDockerContainerNotFoundError(new Error(message))).toBe(false);
    expect(isDockerVolumeNotFoundError(new Error(message))).toBe(false);
    const withStderr = Object.assign(new Error('Command failed: docker'), { stderr: message });
    expect(isDockerContainerNotFoundError(withStderr)).toBe(false);
    expect(isDockerVolumeNotFoundError(withStderr)).toBe(false);
  });

  it('both helpers reject ENOENT error object with code', () => {
    const enoent = Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    expect(isDockerContainerNotFoundError(enoent)).toBe(false);
    expect(isDockerVolumeNotFoundError(enoent)).toBe(false);
  });
});
