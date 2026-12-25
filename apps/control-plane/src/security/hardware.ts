import { execFile } from 'node:child_process';
import type { HardwareCheckStatus } from '@noid-cloud/shared';

export const HARDWARE_CHECK_TIMEOUT_MS = 15_000;
export const HARDWARE_READY_TOKEN = 'NODE READY';

export type HardwareGateStatus = 'pass' | 'fail' | 'skipped_mock';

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
  mock?: boolean;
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

/**
 * Verifies host CPU hardware compatibility via `parano1d --check-hardware` inside the node image.
 * Automatically skips and succeeds when `mock` (`PARANO1D_MOCK=1`) is enabled.
 */
export async function checkHardware(options: CheckHardwareOptions): Promise<HardwareCheckResult> {
  const checkedAt = new Date().toISOString();
  if (options.mock === true) {
    return {
      status: 'skipped_mock',
      supported: true,
      message: 'Hardware check skipped because PARANO1D_MOCK=1',
      checkedAt,
    };
  }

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
    const message = error instanceof Error ? error.message : String(error);
    const stdout = extractStream(error, 'stdout');
    const stderr = extractStream(error, 'stderr');
    return {
      status: 'fail',
      supported: false,
      message: `Hardware check failed: ${message}`,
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
    case 'skipped_mock':
      return 'skipped';
  }
}
