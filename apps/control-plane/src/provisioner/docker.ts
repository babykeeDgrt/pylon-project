import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { isValidU64String, toSafeU64String } from '@noid-cloud/shared';
import { redactSecrets, stripAnsi } from '../security/redact.js';

/**
 * Contract/receipt state paths archived by default backups.
 * Strictly excludes sensitive key material (`wallet.key`, `p2p_identity.key`, and `.enc` envelopes).
 */
export const BACKUP_STATE_PATHS = [
  'wallet.receipts',
  'wallet.receipts.legacy',
  'wallet.labels',
  'wallet.history',
  'wallet.native-pending',
  'native-media',
] as const;

/**
 * Chain state DB, transient sync caches, and lockfiles excluded from full backups (`?include_wallet=1`).
 * `mdbx.dat` is excluded because nodes resync chain state automatically via snapshot.
 */
export const BACKUP_FULL_EXCLUDES = [
  './snapshot-header-staging',
  './snapshot-staging',
  './snapshot-exports',
  'mdbx.dat',
  './mdbx.dat',
  './mdbx.lck',
] as const;

const LIST_EXISTING_STATE_PATHS_SCRIPT =
  'cd /data || exit 1; for p in "$@"; do if [ -e "$p" ]; then printf "%s\\n" "$p"; fi; done';

function buildStreamExistingStateTarScript(uncompressed: boolean): string {
  const tarFlags = uncompressed ? '-cf' : '-czf';
  return [
    'cd /data || exit 1',
    'n=$#',
    'i=0',
    'while [ "$i" -lt "$n" ]; do',
    '  p=$1',
    '  shift',
    '  if [ -e "$p" ]; then set -- "$@" "$p"; fi',
    '  i=$((i + 1))',
    'done',
    `if [ "$#" -eq 0 ]; then exec tar ${tarFlags} - -T /dev/null; fi`,
    `exec tar -C /data ${tarFlags} - -- "$@"`,
  ].join('\n');
}

const STREAM_EXISTING_STATE_TAR_SCRIPT = buildStreamExistingStateTarScript(false);
const STREAM_EXISTING_STATE_TAR_UNCOMPRESSED_SCRIPT = buildStreamExistingStateTarScript(true);

const VOLUME_FILE_MISSING_EXIT_CODE = 44;

const READ_VOLUME_FILE_SCRIPT = `if [ -f "/data/$1" ]; then exec cat -- "/data/$1"; else exit ${VOLUME_FILE_MISSING_EXIT_CODE}; fi`;

const WRITE_VOLUME_FILE_SCRIPT =
  'umask 077 && tmp="/data/$1.tmp" && if cat > "$tmp"; then mv -f -- "$tmp" "/data/$1"; else rm -f -- "$tmp"; exit 1; fi';

const SECURE_REMOVE_VOLUME_FILE_SCRIPT = [
  'target="/data/$1"',
  'if [ ! -e "$target" ]; then exit 0; fi',
  'if command -v shred >/dev/null 2>&1; then',
  '  exec shred -u -n 1 -- "$target"',
  'fi',
  'size=$(wc -c < "$target" | tr -d " ")',
  'if [ -n "$size" ] && [ "$size" -gt 0 ] 2>/dev/null; then',
  '  dd if=/dev/zero of="$target" bs=1 count="$size" conv=notrunc >/dev/null 2>&1 || true',
  'fi',
  'exec rm -f -- "$target"',
].join('\n');

const SAFE_DOCKER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const SAFE_DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const SAFE_VOLUME_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_ENV_VALUE_RE = /^[^\x00-\x1f\x7f]+$/;
export const SAFE_RESOURCE_LIMIT_RE = /^[0-9]+(?:\.[0-9]+)?[bkmgBKMG]?$/;
export const DEFAULT_NODE_MEMORY_LIMIT = '2g';
export const DEFAULT_NODE_CPU_LIMIT = '1';
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const DOCKER_LIFECYCLE_TIMEOUT_MS = 60_000;
export const DOCKER_STOP_GRACE_SECONDS = 30;
export const BACKUP_PREFLIGHT_TIMEOUT_MS = 15_000;
export const CLI_STATUS_TIMEOUT_MS = 5_000;
const CONTAINER_LOGS_TIMEOUT_MS = 10_000;
const CONTAINER_LOGS_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MIN_LOG_TAIL = 1;
const MAX_LOG_TAIL = 200;
const DEFAULT_LOG_TAIL = 100;
const DEFAULT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const U64_DECIMAL_TOKEN_RE = /^(?:0|[1-9][0-9]*)$/;

export interface DockerExecOptions {
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface DockerExecResult {
  stdout: string;
  stderr: string;
}

export interface DockerExecBufferOptions {
  stdin?: Buffer;
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface DockerExecBufferResult {
  stdout: Buffer;
  stderr: Buffer;
}

export interface DockerSpawnOptions {
  /** Exit codes treated as successful completion (defaults to `[0]`). */
  allowedExitCodes?: readonly number[];
  /** Optional callback invoked once when the spawned process is terminated or cancelled. */
  onTerminate?: () => void;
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
  execBuffer?(
    args: readonly string[],
    options?: DockerExecBufferOptions,
  ): Promise<DockerExecBufferResult>;
  spawn(args: readonly string[], options?: DockerSpawnOptions): DockerSpawnResult;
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

export interface CliWalletResult {
  address: string | null;
  balanceMicronoid: string | null;
}

export interface RunNodeContainerOptions {
  nodeId: string;
  volumeName: string;
  networkName: string;
  image: string;
  parano1dNetwork: string;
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

/**
 * Validates that a volume file target is a bare safe filename with no slashes or `..` segments.
 */
export function assertSafeVolumeFileName(value: string): string {
  if (
    typeof value !== 'string' ||
    !SAFE_VOLUME_FILE_RE.test(value) ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\')
  ) {
    throw new Error(`Invalid volume file name: "${String(value)}"`);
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

export function isDockerContainerNotFoundError(err: unknown): boolean {
  const text = getErrorText(err).toLowerCase();
  return text.includes('no such container') || text.includes('no such object');
}

export function isDockerVolumeNotFoundError(err: unknown): boolean {
  const text = getErrorText(err).toLowerCase();
  return text.includes('no such volume');
}

function isAlreadyExistsError(err: unknown): boolean {
  const text = getErrorText(err).toLowerCase();
  return text.includes('already exists');
}

function isVolumeFileMissingError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const exitCode = (err as { exitCode?: unknown }).exitCode;
    if (exitCode === VOLUME_FILE_MISSING_EXIT_CODE) {
      return true;
    }
  }
  const text = getErrorText(err).toLowerCase();
  return text.includes(`exited with code ${VOLUME_FILE_MISSING_EXIT_CODE}`);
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

  execBuffer(
    args: readonly string[],
    options?: DockerExecBufferOptions,
  ): Promise<DockerExecBufferResult> {
    return new Promise((resolve, reject) => {
      const hasStdin = options?.stdin !== undefined;
      const timeoutMs = options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
      const maxBuffer = options?.maxBuffer ?? DEFAULT_MAX_BUFFER_BYTES;
      const maxStderrBytes = Math.min(maxBuffer, MAX_STDERR_BYTES);

      const child = spawn('docker', [...args], {
        shell: false,
        stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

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

      const clearTimers = (): void => {
        clearTimeout(timeoutTimer);
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
      };

      const fail = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimers();
        terminate();
        reject(err);
      };

      const timeoutTimer = setTimeout(() => {
        fail(new Error(`docker ${args[0] ?? ''} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timeoutTimer.unref();

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxBuffer) {
          fail(new Error(`docker ${args[0] ?? ''} stdout exceeded maxBuffer (${maxBuffer} bytes)`));
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxStderrBytes) {
          return;
        }
        const remaining = maxStderrBytes - stderrBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      });

      child.on('error', (err) => {
        fail(new Error(`docker ${args[0] ?? ''} spawn error: ${err.message}`, { cause: err }));
      });

      child.on('close', (code, signal) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimers();

        const stdout = Buffer.concat(stdoutChunks);
        const stderr = Buffer.concat(stderrChunks);

        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }

        const stderrText = stderr.toString('utf8').trim();
        const detail = stderrText ? `: ${stderrText}` : '';
        const signalNote = signal ? ` (signal ${signal})` : '';
        const wrapped = new Error(
          `docker ${args[0] ?? ''} exited with code ${code}${signalNote}${detail}`,
        );
        (wrapped as { stderr?: string; exitCode?: number | null }).stderr = stderr.toString('utf8');
        (wrapped as { stderr?: string; exitCode?: number | null }).exitCode = code;
        reject(wrapped);
      });

      if (hasStdin && child.stdin) {
        // Ignore EPIPE when the child exits before consuming stdin.
        child.stdin.on('error', () => {});
        child.stdin.end(options.stdin);
      }
    });
  },

  spawn(args: readonly string[], options?: DockerSpawnOptions): DockerSpawnResult {
    const allowedExitCodes = options?.allowedExitCodes ?? [0];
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

    let terminateCalled = false;
    const terminate = (): void => {
      if (!terminateCalled) {
        terminateCalled = true;
        try {
          options?.onTerminate?.();
        } catch {
          // Best-effort cleanup hook must never throw during termination.
        }
      }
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
          try {
            const copy = new Uint8Array(chunk.byteLength);
            copy.set(chunk);
            controller.enqueue(copy);
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              child.stdout.pause();
            }
          } catch {
            // Stream closed or cancelled concurrently.
            streamClosed = true;
            terminate();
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
          if (code !== null && allowedExitCodes.includes(code)) {
            if (code !== 0) {
              const stderrText = redactSecrets(
                stripAnsi(Buffer.concat(stderrChunks).toString('utf8')),
              ).trim();
              if (stderrText.length > 0) {
                console.warn(
                  `[docker] ${args[0] ?? ''} exited with allowed code ${code}: ${stderrText}`,
                );
              }
            }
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
          const stderrText = redactSecrets(
            stripAnsi(Buffer.concat(stderrChunks).toString('utf8')),
          ).trim();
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

type JsonParseWithContext = (
  text: string,
  reviver?: (key: string, value: unknown, context?: { source?: string }) => unknown,
) => unknown;

/**
 * Parses JSON while preserving unsigned 64-bit integer tokens as canonical decimal strings
 * whenever the key is `balance_micronoid` or the integer exceeds `Number.MAX_SAFE_INTEGER`.
 */
export function parseJsonLosslessU64(raw: string): unknown {
  const parse = JSON.parse as JsonParseWithContext;
  return parse(raw, (key, value, context) => {
    if (
      typeof value === 'number' &&
      context?.source !== undefined &&
      U64_DECIMAL_TOKEN_RE.test(context.source) &&
      (key === 'balance_micronoid' || !Number.isSafeInteger(value)) &&
      isValidU64String(context.source)
    ) {
      return context.source;
    }
    return value;
  });
}

/**
 * Validates and normalizes a `u64` field from a string, safe integer, or bigint into a
 * canonical decimal string. Returns `null` for missing or out-of-range values.
 */
export function parseU64Field(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return isValidU64String(trimmed) ? trimmed : null;
  }
  if (typeof value === 'number' || typeof value === 'bigint') {
    try {
      return toSafeU64String(value);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Clamps a requested container log tail line count to the safe range `1..200`.
 */
export function clampLogTail(tail: number): number {
  if (!Number.isFinite(tail)) {
    return DEFAULT_LOG_TAIL;
  }
  return Math.min(Math.max(Math.trunc(tail), MIN_LOG_TAIL), MAX_LOG_TAIL);
}

function parseCliAddressOutput(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'string') {
      const value = parsed.trim();
      return value.length > 0 ? value : null;
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rawAddress = (parsed as Record<string, unknown>).address;
      if (typeof rawAddress === 'string' && rawAddress.trim().length > 0) {
        return rawAddress.trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

function parseCliBalanceOutput(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = parseJsonLosslessU64(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  return parseU64Field(obj.balance_micronoid ?? obj.balanceMicronoid);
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
      if (
        preferredNetwork &&
        typeof map[preferredNetwork] === 'object' &&
        map[preferredNetwork] !== null
      ) {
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
 * High-level, safe Docker client for managing dedicated Parano1d node containers,
 * networks, volumes, sealed key files, streaming backups, and CLI status checks.
 */
export class DockerClient {
  private readonly runner: DockerRunner;

  constructor(runner: DockerRunner = defaultDockerRunner) {
    this.runner = runner;
  }

  private getExecBuffer(): NonNullable<DockerRunner['execBuffer']> {
    if (!this.runner.execBuffer) {
      throw new Error('DockerRunner does not implement execBuffer');
    }
    return this.runner.execBuffer.bind(this.runner);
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
      if (isDockerVolumeNotFoundError(err)) {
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

    const memoryLimit = opts.memoryLimit ?? DEFAULT_NODE_MEMORY_LIMIT;
    const cpuLimit = opts.cpuLimit ?? DEFAULT_NODE_CPU_LIMIT;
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

    args.push(opts.image);

    const { stdout } = await this.runner.exec(args, { timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS });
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

  async stopContainer(containerIdOrName: string): Promise<void> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    try {
      await this.runner.exec(['stop', '-t', String(DOCKER_STOP_GRACE_SECONDS), containerIdOrName], {
        timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS,
      });
    } catch (err) {
      if (isDockerContainerNotFoundError(err)) {
        return;
      }
      throw err;
    }
  }

  async startContainer(containerIdOrName: string): Promise<void> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    await this.runner.exec(['start', containerIdOrName], {
      timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS,
    });
  }

  async removeContainer(containerIdOrName: string): Promise<void> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    try {
      await this.runner.exec(['rm', '-f', containerIdOrName]);
    } catch (err) {
      if (isDockerContainerNotFoundError(err)) {
        return;
      }
      throw err;
    }
  }

  /**
   * Reads a single bare file from a stopped node volume using an isolated `--network none`
   * helper container. Returns `null` if the file does not exist.
   */
  async readVolumeFile(
    volumeName: string,
    image: string,
    fileName: string,
  ): Promise<Buffer | null> {
    assertSafeDockerName(volumeName, 'volume name');
    assertSafeDockerImage(image);
    assertSafeVolumeFileName(fileName);

    const execBuffer = this.getExecBuffer();
    try {
      const { stdout } = await execBuffer(
        [
          'run',
          '--rm',
          '--network',
          'none',
          '-v',
          `${volumeName}:/data`,
          '--entrypoint',
          'sh',
          image,
          '-c',
          READ_VOLUME_FILE_SCRIPT,
          '_',
          fileName,
        ],
        { timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS, maxBuffer: DEFAULT_MAX_BUFFER_BYTES },
      );
      return stdout;
    } catch (err) {
      if (isVolumeFileMissingError(err)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Atomically writes a single bare file (`0600`) inside a node volume via stdin
   * using an isolated `--network none` helper container. Secret contents never appear in argv or env.
   */
  async writeVolumeFile(
    volumeName: string,
    image: string,
    fileName: string,
    content: Buffer,
  ): Promise<void> {
    assertSafeDockerName(volumeName, 'volume name');
    assertSafeDockerImage(image);
    assertSafeVolumeFileName(fileName);

    const execBuffer = this.getExecBuffer();
    await execBuffer(
      [
        'run',
        '--rm',
        '-i',
        '--network',
        'none',
        '-v',
        `${volumeName}:/data`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        WRITE_VOLUME_FILE_SCRIPT,
        '_',
        fileName,
      ],
      { stdin: content, timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS, maxBuffer: DEFAULT_MAX_BUFFER_BYTES },
    );
  }

  /**
   * Overwrites (via `shred -u -n 1` when available, otherwise zero-fill `dd`) and removes
   * a bare file inside a node volume using an isolated `--network none` helper container.
   */
  async secureRemoveVolumeFile(
    volumeName: string,
    image: string,
    fileName: string,
  ): Promise<void> {
    assertSafeDockerName(volumeName, 'volume name');
    assertSafeDockerImage(image);
    assertSafeVolumeFileName(fileName);

    await this.runner.exec(
      [
        'run',
        '--rm',
        '--network',
        'none',
        '-v',
        `${volumeName}:/data`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        SECURE_REMOVE_VOLUME_FILE_SCRIPT,
        '_',
        fileName,
      ],
      { timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS },
    );
  }

  /**
   * Lists the paths from `BACKUP_STATE_PATHS` that currently exist under `/data`.
   * Passes the fixed path list as positional arguments (no string interpolation).
   */
  async listExistingBackupStatePaths(containerIdOrName: string): Promise<string[]> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    const { stdout } = await this.runner.exec(
      ['exec', containerIdOrName, 'sh', '-c', LIST_EXISTING_STATE_PATHS_SCRIPT, '_', ...BACKUP_STATE_PATHS],
      { timeoutMs: BACKUP_PREFLIGHT_TIMEOUT_MS },
    );
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /**
   * Returns true if at least one default backup state path exists under `/data`.
   */
  async hasBackupState(containerIdOrName: string): Promise<boolean> {
    const existing = await this.listExistingBackupStatePaths(containerIdOrName);
    return existing.length > 0;
  }

  /**
   * Returns true if at least one default backup state path exists inside a stopped node volume.
   */
  async volumeHasBackupState(volumeName: string, image: string): Promise<boolean> {
    assertSafeDockerName(volumeName, 'volume name');
    assertSafeDockerImage(image);

    const { stdout } = await this.runner.exec(
      [
        'run',
        '--rm',
        '--network',
        'none',
        '-v',
        `${volumeName}:/data`,
        '--entrypoint',
        'sh',
        image,
        '-c',
        LIST_EXISTING_STATE_PATHS_SCRIPT,
        '_',
        ...BACKUP_STATE_PATHS,
      ],
      { timeoutMs: DOCKER_LIFECYCLE_TIMEOUT_MS },
    );
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .some((line) => line.length > 0);
  }

  /**
   * Streams a tar archive (gzipped by default, or uncompressed when `uncompressed === true`
   * so the control plane can compress on the host outside the container's CPU quota) from
   * `/data` inside a running container.
   * By default (`includeWallet === false`), checks inside the container which paths from
   * `BACKUP_STATE_PATHS` actually exist and archives only those (or emits a valid empty
   * tar when none exist), strictly excluding `wallet.key` and `p2p_identity.key`
   * with zero `Cannot stat` stderr warnings.
   * When `includeWallet === true`, archives `.` while excluding `mdbx.dat`, transient sync staging
   * directories, and `mdbx.lck`, allowing GNU tar exit code `1` (live file changed warning).
   */
  streamBackupTar(
    containerIdOrName: string,
    includeWallet = false,
    uncompressed = false,
  ): DockerSpawnResult {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    const tarFlags = uncompressed ? '-cf' : '-czf';
    const args = includeWallet
      ? [
          'exec',
          containerIdOrName,
          'tar',
          ...BACKUP_FULL_EXCLUDES.map((pattern) => `--exclude=${pattern}`),
          '-C',
          '/data',
          tarFlags,
          '-',
          '.',
        ]
      : [
          'exec',
          containerIdOrName,
          'sh',
          '-c',
          uncompressed
            ? STREAM_EXISTING_STATE_TAR_UNCOMPRESSED_SCRIPT
            : STREAM_EXISTING_STATE_TAR_SCRIPT,
          '_',
          ...BACKUP_STATE_PATHS,
        ];
    return this.runner.spawn(args, includeWallet ? { allowedExitCodes: [0, 1] } : undefined);
  }

  /**
   * Streams a tar archive (gzipped by default, or uncompressed when `uncompressed === true`
   * so the control plane can decrypt sealed `.enc` entries in memory) from a stopped volume.
   */
  streamVolumeBackupTar(
    volumeName: string,
    image: string,
    includeWallet: boolean,
    uncompressed = false,
  ): DockerSpawnResult {
    assertSafeDockerName(volumeName, 'volume name');
    assertSafeDockerImage(image);

    const helperName = `noid-backup-${randomBytes(8).toString('hex')}`;
    assertSafeDockerName(helperName, 'backup helper container name');

    const tarFlags = uncompressed ? '-cf' : '-czf';
    const args = includeWallet
      ? [
          'run',
          '--rm',
          '--name',
          helperName,
          '--network',
          'none',
          '-v',
          `${volumeName}:/data`,
          '--entrypoint',
          'tar',
          image,
          ...BACKUP_FULL_EXCLUDES.map((pattern) => `--exclude=${pattern}`),
          '-C',
          '/data',
          tarFlags,
          '-',
          '.',
        ]
      : [
          'run',
          '--rm',
          '--name',
          helperName,
          '--network',
          'none',
          '-v',
          `${volumeName}:/data`,
          '--entrypoint',
          'sh',
          image,
          '-c',
          uncompressed
            ? STREAM_EXISTING_STATE_TAR_UNCOMPRESSED_SCRIPT
            : STREAM_EXISTING_STATE_TAR_SCRIPT,
          '_',
          ...BACKUP_STATE_PATHS,
        ];

    let cleanupStarted = false;
    const cleanupHelperContainer = (): void => {
      if (cleanupStarted) {
        return;
      }
      cleanupStarted = true;
      void this.runner
        .exec(['rm', '-f', helperName], { timeoutMs: 10_000 })
        .catch(() => {
          // Best-effort cleanup; container may already have exited and been auto-removed via --rm.
        });
    };

    const result = this.runner.spawn(args, { onTerminate: cleanupHelperContainer });
    return {
      stream: result.stream,
      done: result.done,
      kill: () => {
        result.kill();
        cleanupHelperContainer();
      },
    };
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

  /**
   * Queries `parano1d-cli --json address` and `parano1d-cli --json balance` inside the container,
   * preserving `balance_micronoid` as a lossless decimal string for `u64` values beyond
   * `Number.MAX_SAFE_INTEGER`. Fails gracefully with `null` fields if either command fails.
   */
  async execCliWallet(containerIdOrName: string): Promise<CliWalletResult> {
    assertSafeDockerName(containerIdOrName, 'container identifier');

    const [addressRes, balanceRes] = await Promise.allSettled([
      this.runner.exec(['exec', containerIdOrName, 'parano1d-cli', '--json', 'address'], {
        timeoutMs: CLI_STATUS_TIMEOUT_MS,
      }),
      this.runner.exec(['exec', containerIdOrName, 'parano1d-cli', '--json', 'balance'], {
        timeoutMs: CLI_STATUS_TIMEOUT_MS,
      }),
    ]);

    const address =
      addressRes.status === 'fulfilled' ? parseCliAddressOutput(addressRes.value.stdout) : null;
    const balanceMicronoid =
      balanceRes.status === 'fulfilled' ? parseCliBalanceOutput(balanceRes.value.stdout) : null;

    return { address, balanceMicronoid };
  }

  /**
   * Reads the last `tail` lines (clamped to `1..200`) from a container's stdout and stderr
   * without invoking a shell.
   */
  async getContainerLogs(containerIdOrName: string, tail: number): Promise<string> {
    assertSafeDockerName(containerIdOrName, 'container identifier');
    const clampedTail = clampLogTail(tail);

    const { stdout, stderr } = await this.runner.exec(
      ['logs', '--tail', String(clampedTail), containerIdOrName],
      {
        timeoutMs: CONTAINER_LOGS_TIMEOUT_MS,
        maxBuffer: CONTAINER_LOGS_MAX_BUFFER_BYTES,
      },
    );

    const parts: string[] = [];
    if (stdout.length > 0) {
      parts.push(stdout.replace(/\r?\n$/, ''));
    }
    if (stderr.length > 0) {
      parts.push(stderr.replace(/\r?\n$/, ''));
    }
    return parts.join('\n');
  }
}

export function createDockerClient(runner: DockerRunner = defaultDockerRunner): DockerClient {
  return new DockerClient(runner);
}
