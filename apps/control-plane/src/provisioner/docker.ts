import { execFile, spawn } from 'node:child_process';

/**
 * Contract/receipt state paths archived by default backups.
 * Strictly excludes sensitive key material (`wallet.key`, `p2p_identity.key`).
 */
export const BACKUP_STATE_PATHS = [
  'wallet.receipts',
  'wallet.receipts.legacy',
  'wallet.labels',
  'wallet.history',
  'wallet.native-pending',
  'native-media',
] as const;

const SAFE_DOCKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const SAFE_ENV_VALUE_RE = /^[^\x00-\x1f\x7f]+$/;
const SAFE_RESOURCE_LIMIT_RE = /^[0-9]+(?:\.[0-9]+)?[bkmgBKMG]?$/;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const CLI_STATUS_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

export interface DockerExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface DockerExecResult {
  stdout: string;
  stderr: string;
}

export interface DockerSpawnResult {
  stream: ReadableStream<Uint8Array>;
  done: Promise<void>;
  kill: () => void;
}

/**
 * Injectable low-level Docker CLI runner so provisioner unit tests run cleanly
 * without requiring a live Docker daemon.
 */
export interface DockerRunner {
  exec(args: readonly string[], options?: DockerExecOptions): Promise<DockerExecResult>;
  spawn(args: readonly string[]): DockerSpawnResult;
}

export interface ContainerInspectInfo {
  running: boolean;
  status: string;
  internalIp: string | null;
}

export interface CliStatusResult {
  blockHeight: number | null;
  peers: number | null;
  synced: boolean | null;
}

export interface RunNodeContainerOptions {
  nodeId: string;
  volumeName: string;
  networkName: string;
  image: string;
  parano1dNetwork: string;
  mock?: boolean;
  memoryLimit?: string;
  cpuLimit?: string;
}

export function assertSafeDockerName(value: string, label: string): string {
  if (typeof value !== 'string' || !SAFE_DOCKER_NAME_RE.test(value)) {
    throw new Error(`Invalid Docker ${label}: "${String(value)}"`);
  }
  return value;
}

export function assertSafeDockerImage(value: string): string {
  if (typeof value !== 'string' || !SAFE_DOCKER_IMAGE_RE.test(value)) {
    throw new Error(`Invalid Docker image reference: "${String(value)}"`);
  }
  return value;
}

export function formatNodeContainerName(nodeId: string): string {
  return assertSafeDockerName(`parano1d-${nodeId}`, 'container name');
}

export function formatNodeVolumeName(nodeId: string): string {
  return assertSafeDockerName(`noid-node-${nodeId}`, 'volume name');
}

function getErrorText(err: unknown): string {
  if (err instanceof Error) {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string' && stderr.trim().length > 0) {
      return `${err.message}: ${stderr.trim()}`;
    }
    return err.message;
  }
  return String(err);
}

function isNotFoundError(err: unknown): boolean {
  const text = getErrorText(err).toLowerCase();
  return (
    text.includes('no such container') ||
    text.includes('no such volume') ||
    text.includes('no such object') ||
    text.includes('not found')
  );
}

function isAlreadyExistsError(err: unknown): boolean {
  const text = getErrorText(err).toLowerCase();
  return text.includes('already exists');
}

/**
 * Production Docker CLI runner using `execFile`/`spawn` with `shell: false`.
 */
export const defaultDockerRunner: DockerRunner = {
  exec(args: readonly string[], options?: DockerExecOptions): Promise<DockerExecResult> {
    return new Promise((resolve, reject) => {
      execFile(
        'docker',
        [...args],
        {
          shell: false,
          encoding: 'utf8',
          timeout: options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
          maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES,
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = stderr?.trim();
            const message = detail
              ? `docker ${args[0] ?? ''} failed: ${detail}`
              : `docker ${args[0] ?? ''} failed: ${error.message}`;
            const wrapped = new Error(message, { cause: error });
            (wrapped as { stderr?: string }).stderr = stderr;
            reject(wrapped);
            return;
          }
          resolve({ stdout, stderr });
        },
      );
    });
  },

  spawn(args: readonly string[]): DockerSpawnResult {
    const child = spawn('docker', [...args], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    let streamClosed = false;
    let cancelled = false;
    let killTimer: NodeJS.Timeout | undefined;

    let resolveDone!: () => void;
    let rejectDone!: (reason?: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes >= MAX_STDERR_BYTES) {
        return;
      }
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });

    const terminate = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }, 2_000);
      killTimer.unref();
    };

    const clearKillTimer = (): void => {
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const fail = (err: Error): void => {
          clearKillTimer();
          if (!settled) {
            settled = true;
            rejectDone(err);
          }
          if (!streamClosed) {
            streamClosed = true;
            controller.error(err);
          }
        };

        child.stdout.on('data', (chunk: Buffer) => {
          if (streamClosed || cancelled) {
            return;
          }
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            child.stdout.pause();
          }
        });

        child.on('error', (err) => {
          fail(new Error(`docker ${args[0] ?? ''} spawn error: ${err.message}`, { cause: err }));
        });

        child.on('close', (code, signal) => {
          clearKillTimer();
          if (cancelled) {
            if (!settled) {
              settled = true;
              resolveDone();
            }
            streamClosed = true;
            return;
          }
          if (code === 0) {
            if (!settled) {
              settled = true;
              resolveDone();
            }
            if (!streamClosed) {
              streamClosed = true;
              controller.close();
            }
            return;
          }
          const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
          const detail = stderrText ? `: ${stderrText}` : '';
          const signalNote = signal ? ` (signal ${signal})` : '';
          fail(new Error(`docker ${args[0] ?? ''} exited with code ${code}${signalNote}${detail}`));
        });
      },
      pull() {
        if (!streamClosed && !cancelled) {
          child.stdout.resume();
        }
      },
      cancel() {
        cancelled = true;
        streamClosed = true;
        terminate();
      },
    });

    return {
      stream,
      done,
      kill: terminate,
    };
  },
};

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseCliStatusOutput(stdout: string): CliStatusResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { blockHeight: null, peers: null, synced: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { blockHeight: null, peers: null, synced: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { blockHeight: null, peers: null, synced: null };
  }
  const obj = parsed as Record<string, unknown>;
  const blockHeight = parseNonNegativeInt(obj.height ?? obj.blockHeight);
  const peers = parseNonNegativeInt(obj.peers);
  const synced = typeof obj.synced === 'boolean' ? obj.synced : null;
  return { blockHeight, peers, synced };
}

function parseCliPeersOutput(stdout: string): number | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }
  const direct = parseNonNegativeInt(trimmed);
  if (direct !== null) {
    return direct;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const directParsed = parseNonNegativeInt(parsed);
    if (directParsed !== null) {
      return directParsed;
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      return parseNonNegativeInt(obj.peers ?? obj.count);
    }
  } catch {
    return null;
  }
  return null;
}

function extractInternalIp(
  entry: Record<string, unknown>,
  preferredNetwork?: string,
): string | null {
  const networkSettings = entry.NetworkSettings;
  if (typeof networkSettings === 'object' && networkSettings !== null) {
    const settings = networkSettings as Record<string, unknown>;
    const networks = settings.Networks;
    if (typeof networks === 'object' && networks !== null && !Array.isArray(networks)) {
      const map = networks as Record<string, unknown>;
      if (preferredNetwork && typeof map[preferredNetwork] === 'object' && map[preferredNetwork] !== null) {
        const ip = (map[preferredNetwork] as Record<string, unknown>).IPAddress;
        if (typeof ip === 'string' && ip.trim().length > 0) {
          return ip.trim();
        }
      }
      for (const value of Object.values(map)) {
        if (typeof value === 'object' && value !== null) {
          const ip = (value as Record<string, unknown>).IPAddress;
          if (typeof ip === 'string' && ip.trim().length > 0) {
            return ip.trim();
          }
        }
      }
    }
    if (typeof settings.IPAddress === 'string' && settings.IPAddress.trim().length > 0) {
      return settings.IPAddress.trim();
    }
  }
  return null;
}

/**
 * High-level, safe Docker client for managing ephemeral Parano1d node containers,
 * networks, volumes, streaming backups, and CLI status checks.
 */
export class DockerClient {
  private readonly runner: DockerRunner;

  constructor(runner: DockerRunner = defaultDockerRunner) {
    this.runner = runner;
  }

  /**
   * Ensures a standard user-defined bridge network exists (idempotent).
   * Intentionally omits `--internal` so tenant nodes can perform outbound P2P sync
   * while still exposing zero published host ports.
   */
  async ensureNetwork(networkName: string): Promise<void> {
    assertSafeDockerName(networkName, 'network name');
    try {
      await this.runner.exec(['network', 'inspect', networkName]);
      return;
    } catch {
      // Network does not exist yet; create it below.
    }

    try {
      await this.runner.exec(['network', 'create', '--driver', 'bridge', networkName]);
    } catch (err) {
      if (isAlreadyExistsError(err)) {
        return;
      }
      throw err;
    }
  }

  async createVolume(volumeName: string): Promise<void> {
    assertSafeDockerName(volumeName, 'volume name');
    await this.runner.exec(['volume', 'create', volumeName]);
  }

  async removeVolume(volumeName: string): Promise<void> {
    assertSafeDockerName(volumeName, 'volume name');
    try {
      await this.runner.exec(['volume', 'rm', '-f', volumeName]);
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw err;
    }
  }

  /**
   * Starts a tenant Parano1d container with resource caps, named volume, and ZERO
   * published host ports (`-p` / `--publish` are never passed).
   */
  async runNodeContainer(opts: RunNodeContainerOptions): Promise<string> {
    const containerName = formatNodeContainerName(opts.nodeId);
    assertSafeDockerName(opts.volumeName, 'volume name');
    assertSafeDockerName(opts.networkName, 'network name');
    assertSafeDockerImage(opts.image);

    if (
      typeof opts.parano1dNetwork !== 'string' ||
      opts.parano1dNetwork.length === 0 ||
      !SAFE_ENV_VALUE_RE.test(opts.parano1dNetwork)
    ) {
      throw new Error(`Invalid PARANO1D_NETWORK value: "${String(opts.parano1dNetwork)}"`);
    }

    const memoryLimit = opts.memoryLimit ?? '1g';
    const cpuLimit = opts.cpuLimit ?? '1';
    if (!SAFE_RESOURCE_LIMIT_RE.test(memoryLimit)) {
      throw new Error(`Invalid Docker memory limit: "${memoryLimit}"`);
    }
    if (!SAFE_RESOURCE_LIMIT_RE.test(cpuLimit)) {
      throw new Error(`Invalid Docker CPU limit: "${cpuLimit}"`);
    }

    const args: string[] = [
      'run',
      '--detach',
      '--name',
      containerName,
      '--network',
      opts.networkName,
      `--memory=${memoryLimit}`,
      `--cpus=${cpuLimit}`,
      '--restart=unless-stopped',
      '-v',
      `${opts.volumeName}:/data`,
      '-e',
      `PARANO1D_NETWORK=${opts.parano1dNetwork}`,
    ];

    if (opts.mock) {
      args.push('-e', 'PARANO1D_MOCK=1');
    }

    args.push(opts.image);

    const { stdout } = await this.runner.exec(args);
    const containerId = stdout.trim();
    if (!containerId) {
      throw new Error('docker run returned an empty container ID');
    }
    return containerId;
  }

  async inspectContainer(
    containerIdOrName: string,
    preferredNetwork?: string,
  ): Promise<ContainerInspectInfo> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    if (preferredNetwork !== undefined) {
      assertSafeDockerName(preferredNetwork, 'network name');
    }

    const { stdout } = await this.runner.exec(['inspect', containerIdOrName]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      throw new Error(`Failed to parse docker inspect output for ${containerIdOrName}`, {
        cause: err,
      });
    }

    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(`docker inspect returned no container data for ${containerIdOrName}`);
    }

    const entry = parsed[0];
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`docker inspect returned invalid container entry for ${containerIdOrName}`);
    }

    const record = entry as Record<string, unknown>;
    const state =
      typeof record.State === 'object' && record.State !== null
        ? (record.State as Record<string, unknown>)
        : {};

    return {
      running: Boolean(state.Running),
      status: typeof state.Status === 'string' ? state.Status : 'unknown',
      internalIp: extractInternalIp(record, preferredNetwork),
    };
  }

  async removeContainer(containerIdOrName: string): Promise<void> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    try {
      await this.runner.exec(['rm', '-f', containerIdOrName]);
    } catch (err) {
      if (isNotFoundError(err)) {
        return;
      }
      throw err;
    }
  }

  /**
   * Streams a `.tar.gz` archive from `/data` inside the container.
   * By default (`includeWallet === false`), strictly archives only contract/receipt state
   * (`BACKUP_STATE_PATHS`), excluding `wallet.key` and `p2p_identity.key`.
   */
  streamBackupTar(containerIdOrName: string, includeWallet = false): DockerSpawnResult {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    const args = includeWallet
      ? ['exec', containerIdOrName, 'tar', '-C', '/data', '-czf', '-', '.']
      : [
          'exec',
          containerIdOrName,
          'tar',
          '--ignore-failed-read',
          '-C',
          '/data',
          '-czf',
          '-',
          ...BACKUP_STATE_PATHS,
        ];
    return this.runner.spawn(args);
  }

  /**
   * Queries `parano1d-cli` inside the container as a fallback when internal RPC status
   * calls fail or omit fields.
   */
  async execCliStatus(containerIdOrName: string): Promise<CliStatusResult> {
    assertSafeDockerName(containerIdOrName, 'container identifier');

    const [statusRes, peersRes] = await Promise.allSettled([
      this.runner.exec(['exec', containerIdOrName, 'parano1d-cli', '--json', 'status'], {
        timeoutMs: CLI_STATUS_TIMEOUT_MS,
      }),
      this.runner.exec(['exec', containerIdOrName, 'parano1d-cli', 'peers'], {
        timeoutMs: CLI_STATUS_TIMEOUT_MS,
      }),
    ]);

    const fromStatus =
      statusRes.status === 'fulfilled'
        ? parseCliStatusOutput(statusRes.value.stdout)
        : { blockHeight: null, peers: null, synced: null };

    const fromPeers =
      peersRes.status === 'fulfilled' ? parseCliPeersOutput(peersRes.value.stdout) : null;

    return {
      blockHeight: fromStatus.blockHeight,
      peers: fromStatus.peers ?? fromPeers,
      synced: fromStatus.synced,
    };
  }
}

export function createDockerClient(runner: DockerRunner = defaultDockerRunner): DockerClient {
  return new DockerClient(runner);
}
