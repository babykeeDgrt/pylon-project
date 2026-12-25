import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { E2E_DOCKER_NETWORK, E2E_STATE_FILE, type E2EState } from './env.js';

function tryDocker(args: string[]): string {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    }).trim();
  } catch {
    return '';
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcess(pid: number): Promise<void> {
  if (!isAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && isAlive(pid)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

export default async function globalTeardown(): Promise<void> {
  let state: E2EState | null = null;
  if (existsSync(E2E_STATE_FILE)) {
    try {
      state = JSON.parse(readFileSync(E2E_STATE_FILE, 'utf8')) as E2EState;
    } catch {
      state = null;
    }
  }

  if (state?.pid) {
    await stopProcess(state.pid);
  }

  const networkName = state?.dockerNetwork ?? E2E_DOCKER_NETWORK;

  // Remove any containers attached to the dedicated E2E network.
  const attachedIds = tryDocker([
    'ps',
    '-a',
    '--filter',
    `network=${networkName}`,
    '--format',
    '{{.ID}}',
  ])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  for (const id of attachedIds) {
    tryDocker(['rm', '-f', '-v', id]);
  }

  // Remove any tracked node containers and named volumes explicitly.
  for (const nodeId of state?.createdNodeIds ?? []) {
    tryDocker(['rm', '-f', '-v', `parano1d-${nodeId}`]);
    tryDocker(['volume', 'rm', '-f', `noid-node-${nodeId}`]);
  }

  // Remove the isolated E2E Docker network.
  tryDocker(['network', 'rm', networkName]);

  // Remove temporary SQLite DB directory and state file.
  if (state?.tempDir && existsSync(state.tempDir)) {
    rmSync(state.tempDir, { recursive: true, force: true });
  }
  if (existsSync(E2E_STATE_FILE)) {
    rmSync(E2E_STATE_FILE, { force: true });
  }
}
