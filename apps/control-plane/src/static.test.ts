import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStaticRoute } from './static.js';

describe('createStaticRoute', () => {
  let rootDir: string;
  let staticDir: string;
  let secretFile: string;
  let app: Hono;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'noid-static-test-'));
    staticDir = join(rootDir, 'build');
    secretFile = join(rootDir, 'secret.txt');

    mkdirSync(join(staticDir, '_app', 'immutable', 'chunks'), { recursive: true });
    writeFileSync(secretFile, 'TOP-SECRET-DATA');
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><body>SPA INDEX</body></html>');
    writeFileSync(join(staticDir, '404.html'), '<!doctype html><html><body>CUSTOM 404</body></html>');
    writeFileSync(join(staticDir, '_app', 'version.json'), '{"version":"1"}');
    writeFileSync(
      join(staticDir, '_app', 'immutable', 'chunks', 'app.abc123.js'),
      'export const ok = true;',
    );
    writeFileSync(join(staticDir, '_app', 'immutable', 'chunks', 'style.abc123.css'), 'body{}');
    writeFileSync(join(staticDir, 'logo.svg'), '<svg></svg>');
    writeFileSync(join(staticDir, 'data.bin'), Buffer.from([1, 2, 3, 4]));
    writeFileSync(join(staticDir, 'notes.txt'), 'hello');
    mkdirSync(join(staticDir, 'sub'), { recursive: true });
    writeFileSync(join(staticDir, 'sub', 'index.html'), '<html><body>SUB INDEX</body></html>');
    symlinkSync(secretFile, join(staticDir, 'escape-link.txt'));

    app = new Hono();
    app.get('/health', (c) => c.json({ ok: true }));
    app.route('/', createStaticRoute({ staticDir }));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('serves index.html on / with no-cache header', async () => {
    const res = await app.request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(await res.text()).toContain('SPA INDEX');
  });

  it('serves /_app/immutable/* with immutable cache headers and proper content types', async () => {
    const jsRes = await app.request('/_app/immutable/chunks/app.abc123.js');
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await jsRes.text()).toBe('export const ok = true;');

    const cssRes = await app.request('/_app/immutable/chunks/style.abc123.css');
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(cssRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
  });

  it('serves _app/version.json and 404.html with no-cache header', async () => {
    const verRes = await app.request('/_app/version.json');
    expect(verRes.status).toBe(200);
    expect(verRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(verRes.headers.get('cache-control')).toBe('no-cache');

    const notFoundRes = await app.request('/404.html');
    expect(notFoundRes.status).toBe(200);
    expect(notFoundRes.headers.get('cache-control')).toBe('no-cache');
    expect(await notFoundRes.text()).toContain('CUSTOM 404');
  });

  it('maps known extensions and falls back to application/octet-stream', async () => {
    const svgRes = await app.request('/logo.svg');
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');

    const binRes = await app.request('/data.bin');
    expect(binRes.status).toBe(200);
    expect(binRes.headers.get('content-type')).toBe('application/octet-stream');
  });

  it('serves directory index.html for directory paths', async () => {
    const res = await app.request('/sub');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('SUB INDEX');
  });

  it('blocks path traversal with .., encoded %2e%2e, and escaping symlinks', async () => {
    // Vectors that survive WHATWG URL parsing must be explicitly rejected with 403.
    for (const badPath of [
      '/%2e%2e%2fsecret.txt',
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/sub/%2e%2e%2f%2e%2e%2fsecret.txt',
      '/escape-link.txt',
    ]) {
      const res = await app.request(badPath);
      expect(res.status, `Expected 403 for ${badPath}, got ${res.status}`).toBe(403);
      const body = await res.text();
      expect(body).not.toContain('TOP-SECRET-DATA');
    }

    // Raw un-normalized `..` URLs (bypassing WHATWG Request URL normalization) must return 403.
    const rawTraversalReq = {
      method: 'GET',
      url: 'http://localhost/../secret.txt',
      headers: new Headers(),
    } as unknown as Request;
    const rawRes = await app.fetch(rawTraversalReq);
    expect(rawRes.status).toBe(403);
    expect(await rawRes.text()).not.toContain('TOP-SECRET-DATA');

    // Standard Fetch Request collapses bare `..` / `%2e%2e/` before routing; still never leaks.
    for (const collapsedPath of ['/../secret.txt', '/%2e%2e/secret.txt', '/sub/../../secret.txt']) {
      const res = await app.request(new Request(`http://localhost${collapsedPath}`));
      expect([403, 404], `Expected 403/404 for ${collapsedPath}, got ${res.status}`).toContain(
        res.status,
      );
      expect(await res.text()).not.toContain('TOP-SECRET-DATA');
    }
  });

  it('returns 400 for malformed percent-encoding and null bytes', async () => {
    const badPct = await app.request('/%ZZ');
    expect(badPct.status).toBe(400);

    const badUtf8 = await app.request('/%E0%A4%A');
    expect(badUtf8.status).toBe(400);

    const nullByte = await app.request('/notes.txt%00.html');
    expect(nullByte.status).toBe(400);
  });

  it('returns 404 for missing paths with explicit non-.html extensions', async () => {
    const jsRes = await app.request('/missing.js');
    expect(jsRes.status).toBe(404);
    expect(jsRes.headers.get('cache-control')).toBe('no-cache');

    const mapRes = await app.request('/_app/immutable/missing.js.map');
    expect(mapRes.status).toBe(404);
  });

  it('falls back to index.html for extension-less routes and 404.html when index.html is absent', async () => {
    const spaRes = await app.request('/nodes/demo-session');
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('cache-control')).toBe('no-cache');
    expect(await spaRes.text()).toContain('SPA INDEX');

    rmSync(join(staticDir, 'index.html'));
    const fallback404 = await app.request('/nodes/demo-session');
    expect(fallback404.status).toBe(404);
    expect(fallback404.headers.get('cache-control')).toBe('no-cache');
    expect(await fallback404.text()).toContain('CUSTOM 404');
  });

  it('never falls back /api, /rpc, /v1, or /health prefixes to index.html', async () => {
    for (const path of [
      '/api',
      '/api/unknown',
      '/rpc',
      '/rpc/unknown',
      '/v1',
      '/v1/rpc',
      '/health/unknown',
    ]) {
      const res = await app.request(path);
      expect(res.status, `Expected 404 for ${path}`).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual({ error: 'Not Found' });
    }
  });

  it('supports HEAD requests without a response body', async () => {
    const res = await app.request('/_app/immutable/chunks/app.abc123.js', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(Number(res.headers.get('content-length'))).toBeGreaterThan(0);
    expect(await res.text()).toBe('');

    const missingRes = await app.request('/missing.js', { method: 'HEAD' });
    expect(missingRes.status).toBe(404);
    expect(await missingRes.text()).toBe('');
  });
});
