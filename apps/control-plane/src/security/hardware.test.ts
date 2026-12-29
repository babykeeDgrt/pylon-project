import { describe, expect, it, vi } from 'vitest';
import {
  HARDWARE_CHECK_TIMEOUT_MS,
  checkHardware,
  toHealthHardwareStatus,
  type CommandRunner,
} from './hardware.js';

describe('checkHardware', () => {
  it('always runs docker hardware check with no mock bypass', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue({
      stdout: 'Checking CPU flags...\nNODE READY\n',
      stderr: '',
    });

    const result = await checkHardware({
      image: 'noid-cloud/parano1d-node:local',
      runner,
    });

    expect(HARDWARE_CHECK_TIMEOUT_MS).toBe(30_000);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(
      'docker',
      ['run', '--rm', '--entrypoint', 'parano1d', 'noid-cloud/parano1d-node:local', '--check-hardware'],
      { shell: false, timeout: HARDWARE_CHECK_TIMEOUT_MS },
    );
    expect(result.status).toBe('pass');
    expect(result.supported).toBe(true);
    expect(toHealthHardwareStatus(result)).toBe('pass');
  });

  it('fails when stdout does not include NODE READY', async () => {
    const runner = vi.fn<CommandRunner>().mockResolvedValue({
      stdout: 'Missing PCLMULQDQ\n',
      stderr: '',
    });

    const result = await checkHardware({
      image: 'noid-cloud/parano1d-node:local',
      runner,
    });

    expect(result.status).toBe('fail');
    expect(result.supported).toBe(false);
    expect(toHealthHardwareStatus(result)).toBe('fail');
  });

  it('fails gracefully when runner rejects', async () => {
    const err = Object.assign(new Error('Command timed out'), {
      stdout: '',
      stderr: 'docker daemon unreachable',
    });
    const runner = vi.fn<CommandRunner>().mockRejectedValue(err);

    const result = await checkHardware({
      image: 'noid-cloud/parano1d-node:local',
      timeoutMs: 1_000,
      runner,
    });

    expect(runner).toHaveBeenCalledWith(
      'docker',
      ['run', '--rm', '--entrypoint', 'parano1d', 'noid-cloud/parano1d-node:local', '--check-hardware'],
      { shell: false, timeout: 1_000 },
    );
    expect(result.status).toBe('fail');
    expect(result.supported).toBe(false);
    expect(result.message).toContain('Command timed out');
    expect(result.stderr).toBe('docker daemon unreachable');
  });

  it('maps null/undefined hardware check results to unknown', () => {
    expect(toHealthHardwareStatus(null)).toBe('unknown');
    expect(toHealthHardwareStatus(undefined)).toBe('unknown');
  });

  it('sanitizes raw execFile command lines and filesystem paths from failure messages', async () => {
    const err = new Error('Command failed: /usr/bin/docker run --rm secret/path\nstderr dump');
    const runner = vi.fn<CommandRunner>().mockRejectedValue(err);

    const result = await checkHardware({
      image: 'noid-cloud/parano1d-node:local',
      runner,
    });
    expect(result.status).toBe('fail');
    expect(result.message).toBe('Hardware check failed');
    expect(result.message).not.toContain('/usr/bin/docker');
    expect(result.message).not.toContain('stderr dump');
  });
});
