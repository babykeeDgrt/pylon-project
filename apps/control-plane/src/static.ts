import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, posix, relative, resolve, sep } from 'node:path';
import { Hono } from 'hono';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const NO_CACHE_CONTROL = 'no-cache';

export interface StaticRouteOptions {
  staticDir: string;
}

/**
 * Returns true for control-plane API, RPC, and health paths that must never
 * fall back to SPA `index.html`.
 */
export function isReservedPathname(pathname: string): boolean {
  const normalized = posix.normalize(pathname.startsWith('/') ? pathname : `/${pathname}`);
  return (
    normalized === '/api' ||
    normalized.startsWith('/api/') ||
    normalized === '/rpc' ||
    normalized.startsWith('/rpc/') ||
    normalized === '/v1' ||
    normalized.startsWith('/v1/') ||
    normalized === '/health' ||
    normalized.startsWith('/health/')
  );
}

function extractRawPathname(rawUrl: string): string {
  const schemeEnd = rawUrl.indexOf('://');
  const start = schemeEnd === -1 ? 0 : rawUrl.indexOf('/', schemeEnd + 3);
  if (start === -1) {
    return '/';
  }
  const endQuery = rawUrl.indexOf('?', start);
  const endHash = rawUrl.indexOf('#', start);
  let end = rawUrl.length;
  if (endQuery !== -1 && endQuery < end) {
    end = endQuery;
  }
  if (endHash !== -1 && endHash < end) {
    end = endHash;
  }
  return rawUrl.slice(start, end) || '/';
}

function isWithinRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

function getContentType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function getCacheControl(staticRoot: string, filePath: string): string {
  const relPosix = relative(staticRoot, filePath).split(sep).join('/');
  if (relPosix.startsWith('_app/immutable/')) {
    return IMMUTABLE_CACHE_CONTROL;
  }
  return NO_CACHE_CONTROL;
}

async function resolveExistingFile(
  filePath: string,
  staticRoot: string,
  realStaticRoot: string | null,
): Promise<{ path: string; size: number } | 'forbidden' | null> {
  if (!isWithinRoot(filePath, staticRoot)) {
    return 'forbidden';
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) {
      return null;
    }
    if (realStaticRoot !== null) {
      const realFile = await realpath(filePath);
      if (!isWithinRoot(realFile, realStaticRoot)) {
        return 'forbidden';
      }
    }
    return { path: filePath, size: info.size };
  } catch {
    return null;
  }
}

async function sendFileResponse(
  file: { path: string; size: number },
  staticRoot: string,
  method: string,
  status: 200 | 404,
): Promise<Response> {
  const headers = new Headers({
    'Content-Type': getContentType(file.path),
    'Content-Length': String(file.size),
    'Cache-Control': getCacheControl(staticRoot, file.path),
  });

  if (method === 'HEAD') {
    return new Response(null, { status, headers });
  }

  const content = await readFile(file.path);
  return new Response(content, { status, headers });
}

/**
 * Creates a Hono static asset router for `@sveltejs/adapter-static` output (`apps/web/build`).
 *
 * Security & caching rules:
 * - Never falls back `/api`, `/api/*`, `/rpc`, `/rpc/*`, `/v1`, `/v1/*`, or `/health*` to `index.html` (returns JSON 404).
 * - Rejects malformed percent-encoding and null bytes with `400`.
 * - Guards against `..` and symlink path traversal outside `staticDir` with `403`.
 * - Serves `/_app/immutable/*` with `Cache-Control: public, max-age=31536000, immutable`.
 * - Serves `index.html`, `404.html`, `_app/version.json`, and other non-immutable files with `no-cache`.
 * - Missing paths with explicit non-`.html` extensions return `404`.
 * - Extension-less paths fall back to `index.html` (`200`), then `404.html` (`404`).
 * - Supports `HEAD` requests without a response body.
 */
export function createStaticRoute(options: StaticRouteOptions): Hono {
  const router = new Hono();
  const staticRoot = resolve(options.staticDir);
  let cachedRealRoot: Promise<string | null> | null = null;

  const getRealRoot = (): Promise<string | null> => {
    if (cachedRealRoot === null) {
      cachedRealRoot = realpath(staticRoot).catch(() => null);
    }
    return cachedRealRoot;
  };

  router.on(['GET', 'HEAD'], '*', async (c) => {
    const rawPathname = extractRawPathname(c.req.url);
    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(rawPathname);
    } catch {
      return c.text('Bad Request', 400);
    }

    if (decodedPathname.includes('\0')) {
      return c.text('Bad Request', 400);
    }

    const relativePath = decodedPathname.replace(/^\/+/, '');
    const candidate = resolve(staticRoot, relativePath);
    if (!isWithinRoot(candidate, staticRoot)) {
      return c.text('Forbidden', 403);
    }

    if (isReservedPathname(decodedPathname)) {
      return c.json({ error: 'Not Found' }, 404);
    }

    const realRoot = await getRealRoot();
    if (realRoot === null) {
      return c.text('Not Found', 404);
    }

    // Check direct file match or directory `index.html`.
    let candidateTarget: string | null = candidate;
    try {
      const candidateInfo = await stat(candidate);
      if (candidateInfo.isDirectory()) {
        candidateTarget = join(candidate, 'index.html');
      } else if (!candidateInfo.isFile()) {
        candidateTarget = null;
      }
    } catch {
      candidateTarget = null;
    }

    if (candidateTarget !== null) {
      const resolvedFile = await resolveExistingFile(candidateTarget, staticRoot, realRoot);
      if (resolvedFile === 'forbidden') {
        return c.text('Forbidden', 403);
      }
      if (resolvedFile !== null) {
        return sendFileResponse(resolvedFile, staticRoot, c.req.method, 200);
      }
    }

    // Missing paths with explicit non-.html extensions return 404 immediately.
    const ext = extname(decodedPathname).toLowerCase();
    if (ext !== '' && ext !== '.html') {
      return new Response(c.req.method === 'HEAD' ? null : 'Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': NO_CACHE_CONTROL,
        },
      });
    }

    // Extension-less (and missing .html) SPA fallback: index.html -> 404.html -> 404.
    const indexFile = await resolveExistingFile(join(staticRoot, 'index.html'), staticRoot, realRoot);
    if (indexFile === 'forbidden') {
      return c.text('Forbidden', 403);
    }
    if (indexFile !== null) {
      return sendFileResponse(indexFile, staticRoot, c.req.method, 200);
    }

    const notFoundFile = await resolveExistingFile(
      join(staticRoot, '404.html'),
      staticRoot,
      realRoot,
    );
    if (notFoundFile === 'forbidden') {
      return c.text('Forbidden', 403);
    }
    if (notFoundFile !== null) {
      return sendFileResponse(notFoundFile, staticRoot, c.req.method, 404);
    }

    return new Response(c.req.method === 'HEAD' ? null : 'Not Found', {
      status: 404,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': NO_CACHE_CONTROL,
      },
    });
  });

  return router;
}
