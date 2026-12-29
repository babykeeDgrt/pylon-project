import { execFile } from 'node:child_process';
import type { HardwareCheckStatus } from '@noid-cloud/shared';
import { redactSecrets, stripAnsi } from './redact.js';

export const HARDWARE_CHECK_TIMEOUT_MS = 30_000;
export const HARDWARE_READY_TOKEN = 'NODE READY';

export type HardwareGateStatus = 'pass' | 'fail';

export interface HardwareCheckResult {
  status: HardwareGateStatus;
  supported: boolean;
  message: string;
  stdout?: string;
  stderr?: string;
  checkedAt: string;
}

export interface CommandRunnerResult {
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  options: { shell: false; timeout: number },
) => Promise<CommandRunnerResult>;

export interface CheckHardwareOptions {
  image: string;
  timeoutMs?: number;
  runner?: CommandRunner;
}

function defaultExecRunner(
  file: string,
  args: readonly string[],
  options: { shell: false; timeout: number },
): Promise<CommandRunnerResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { shell: false, timeout: options.timeout, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const enriched = error as Error & { stdout?: string; stderr?: string };
          enriched.stdout = stdout;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function extractStream(error: unknown, field: 'stdout' | 'stderr'): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const MAX_SAFE_HW_MESSAGE_LENGTH = 160;
const RAW_PATH_OR_CMD_RE = /(?:\/[\w.-]+\/|\bexecFile\b|^Command failed:|[\r\n])/i;

/**
 * Produces a short, safe hardware-check status message suitable for API responses.
 * Never exposes raw `execFile` command lines, stdout/stderr dumps, or filesystem paths.
 */
export function sanitizeHardwareCheckMessage(raw: string): string {
  const cleaned = redactSecrets(stripAnsi(raw)).trim();
  if (cleaned.length === 0) {
    return 'Hardware check failed';
  }
  if (/timed?\s*out/i.test(cleaned)) {
    return 'Hardware check failed: Command timed out';
  }
  if (/\bENOENT\b/.test(cleaned)) {
    return 'Hardware check failed: ENOENT';
  }
  if (/\bEACCES\b/.test(cleaned)) {
    return 'Hardware check failed: EACCES';
  }
  if (RAW_PATH_OR_CMD_RE.test(cleaned)) {
    const exitCodeMatch = /\bexit(?:ed)?(?:\s+with)?\s+code\s+(\d+)\b/i.exec(cleaned);
    if (exitCodeMatch) {
      return `Hardware check failed: exit code ${exitCodeMatch[1]}`;
    }
    return 'Hardware check failed';
  }
  return cleaned.length > MAX_SAFE_HW_MESSAGE_LENGTH
    ? `${cleaned.slice(0, MAX_SAFE_HW_MESSAGE_LENGTH)}…`
    : cleaned;
}

function summarizeExecError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { code?: unknown; killed?: unknown; message?: unknown };
    if (rec.killed === true) {
      return 'Command timed out';
    }
    if (typeof rec.code === 'string' && /^[A-Z0-9_]+$/.test(rec.code)) {
      return rec.code;
    }
    if (typeof rec.code === 'number' && Number.isInteger(rec.code)) {
      return `exit code ${rec.code}`;
    }
    if (typeof rec.message === 'string') {
      return rec.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Verifies host CPU hardware compatibility via `parano1d --check-hardware` inside the node image.
 * Always runs the real hardware gate and fails closed on any error or missing `NODE READY` token.
 */
export async function checkHardware(options: CheckHardwareOptions): Promise<HardwareCheckResult> {
  const checkedAt = new Date().toISOString();

  const runner = options.runner ?? defaultExecRunner;
  const timeout = options.timeoutMs ?? HARDWARE_CHECK_TIMEOUT_MS;
  const args = ['run', '--rm', '--entrypoint', 'parano1d', options.image, '--check-hardware'];

  try {
    const { stdout, stderr } = await runner('docker', args, { shell: false, timeout });
    if (stdout.includes(HARDWARE_READY_TOKEN)) {
      return {
        status: 'pass',
        supported: true,
        message: 'Hardware check passed (NODE READY)',
        stdout,
        stderr,
        checkedAt,
      };
    }
    return {
      status: 'fail',
      supported: false,
      message: `Hardware check did not output "${HARDWARE_READY_TOKEN}"`,
      stdout,
      stderr,
      checkedAt,
    };
  } catch (error) {
    const summary = summarizeExecError(error);
    const message = sanitizeHardwareCheckMessage(`Hardware check failed: ${summary}`);
    const stdout = extractStream(error, 'stdout');
    const stderr = extractStream(error, 'stderr');
    return {
      status: 'fail',
      supported: false,
      message,
      ...(stdout !== undefined ? { stdout } : {}),
      ...(stderr !== undefined ? { stderr } : {}),
      checkedAt,
    };
  }
}

/**
 * Maps a `HardwareCheckResult` to the canonical `HardwareCheckStatus` used by `/health`.
 */
export function toHealthHardwareStatus(
  result: HardwareCheckResult | null | undefined,
): HardwareCheckStatus {
  if (!result) {
    return 'unknown';
  }
  switch (result.status) {
    case 'pass':
      return 'pass';
    case 'fail':
      return 'fail';
  }
}
