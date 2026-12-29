import { existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const CONTROL_PLANE_ENTRY = path.join(REPO_ROOT, 'apps', 'control-plane', 'dist', 'index.js');
export const WEB_BUILD_DIR = path.join(REPO_ROOT, 'apps', 'web', 'build');

export const E2E_HOST = '127.0.0.1';
export const E2E_PORT = Number(process.env.E2E_PORT ?? '18080');
export const E2E_BASE_URL = `http://${E2E_HOST}:${E2E_PORT}`;
export const E2E_ALLOWED_CLAUSE_ORIGIN = 'https://clause.example.test';
export const E2E_DISALLOWED_ORIGIN = 'https://evil.example.test';
export const E2E_ALLOWED_ORIGINS = `${E2E_BASE_URL},${E2E_ALLOWED_CLAUSE_ORIGIN}`;
export const E2E_DOCKER_NETWORK = process.env.E2E_DOCKER_NETWORK ?? 'noid-cloud-e2e-net';
export const E2E_MAX_CONCURRENT_NODES = 5;
export const E2E_SUSPENDED_GRACE_DAYS = 7;
export const E2E_PAID_PERIOD_DAYS = 30;
/** Deterministic test-only credentials for local-test E2E runs. */
export const E2E_ENCRYPTION_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
export const E2E_ADMIN_API_KEY = 'e2e-test-admin-key-01-naas';
export const E2E_REAL_NODE_IMAGE = process.env.E2E_REAL_NODE_IMAGE?.trim() || undefined;

export const E2E_STATE_FILE = path.join(
  process.env.TMPDIR ?? '/tmp',
  `noid-cloud-e2e-state-${E2E_PORT}.json`,
);

export interface E2EState {
  pid: number;
  tempDir: string;
  dbPath: string;
  dockerNetwork: string;
  baseUrl: string;
  stubUrl: string;
  createdNodeIds: string[];
}

export function resolveChromiumExecutablePath(): string | undefined {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit && existsSync(explicit)) {
    return explicit;
  }

  // Prefer cached Playwright Chromium builds so local runs avoid redundant downloads.
  const cacheRoot = path.join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cacheRoot)) {
    const dirs = readdirSync(cacheRoot)
      .filter((entry) => entry.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of [
        path.join('chrome-linux64', 'chrome'),
        path.join('chrome-linux', 'chrome'),
      ]) {
        const candidate = path.join(cacheRoot, dir, rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  // Fall back to system Chromium/Chrome if available.
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome']) {
    try {
      const resolved = execFileSync('which', [bin], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (resolved && existsSync(resolved)) {
        return resolved;
      }
    } catch {
      // Ignore missing binary.
    }
  }

  return undefined;
}
