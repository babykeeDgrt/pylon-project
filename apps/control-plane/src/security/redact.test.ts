import { describe, expect, it } from 'vitest';
import { redactSecrets, sanitizeLogLines, stripAnsi } from './redact.js';

describe('security/redact', () => {
  it('strips CSI, OSC, and residual 2-char ANSI escape sequences', () => {
    const raw =
      '\x1b[32mINFO\x1b[0m starting \x1b]0;parano1d-node\x07node \x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ \x1bMdone';
    expect(stripAnsi(raw)).toBe('INFO starting node link done');
  });

  it('redacts exact known secrets of length >= 8 and ignores short values', () => {
    const nodeToken = 'my-exact-node-bearer-token-value-123456';
    const raw = `req token=${nodeToken} short=abc1234 seen=${nodeToken}`;
    const result = redactSecrets(raw, [nodeToken, 'abc1234', '']);
    expect(result).not.toContain(nodeToken);
    expect(result).toContain('short=abc1234');
    expect(result).toContain('seen=[REDACTED]');

    // Short known secret not matched standalone
    expect(redactSecrets('prefix abc1234 suffix', ['abc1234'])).toBe('prefix abc1234 suffix');
  });

  it('redacts Authorization Bearer headers and standalone Bearer tokens', () => {
    expect(
      redactSecrets('header Authorization: Bearer supersecret_value.12345 ok'),
    ).toBe('header Authorization: Bearer [REDACTED] ok');

    expect(
      redactSecrets('authorization:   bearer another-secret-token'),
    ).toBe('Authorization: Bearer [REDACTED]');

    expect(
      redactSecrets('got Bearer AbCdEfGhIjKlMnOpQrStUvWxYz== done'),
    ).toBe('got Bearer [REDACTED] done');
  });

  it('redacts key/value credentials while preserving key prefixes', () => {
    expect(redactSecrets('token=abc123xyz&ok=1')).toBe('token=[REDACTED]&ok=1');
    expect(redactSecrets('{"api_key":"sk-live-12345","secret":"topsecret"}')).toBe(
      '{"api_key":"[REDACTED]","secret":"[REDACTED]"}',
    );
    expect(redactSecrets('api-key: foo_bar_baz; password=hunter2')).toBe(
      'api-key: [REDACTED]; password=[REDACTED]',
    );
  });

  it('redacts standalone mixed-case/base64url tokens while preserving lowercase 64-hex block hashes', () => {
    const blockHash = '860e7045a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c';
    const mixedBase64Url = 'AbCdEfGhIj0123456789KlMnOpQrStUvWxYz_-aBcDe';
    const urlSafeWithDigits = 'abcdef0123456789_abcdef0123456789-abcdef01';
    const longSnakeIdentifier = 'paranoid_get_contract_protocol_active_at_next_block';

    const input = `tip=${blockHash} leak=${mixedBase64Url} raw ${urlSafeWithDigits} fn=${longSnakeIdentifier}`;
    const result = redactSecrets(input);

    expect(result).toContain(blockHash);
    expect(result).not.toContain(mixedBase64Url);
    expect(result).not.toContain(urlSafeWithDigits);
    expect(result).toContain(longSnakeIdentifier);
  });

  it('preserves libp2p Ed25519 peer IDs and lowercase 64-hex manifest hashes while still redacting them in secret contexts', () => {
    const peerA = '12D3KooWAbCdEfGhJjKmNpQrStUvWxYz123456789abcdefghijk';
    const peerB = '12D3KooW987654321ZyXwVuTsRqPnMkJhGfEdCbAabcdefghijk2';
    const peerC = '12D3KooWMnPqRsTuVwXyZ123456789aBcDeFgHiJkLmNpQrStUvW';
    const invalidBase58Peer = '12D3KooWAbCdEfGhIjKmNpQrStUvWxYz123456789abcdefghijk';
    const manifestHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    // Sanity check exact 52-char base58btc shape
    expect(peerA).toHaveLength(52);
    expect(peerB).toHaveLength(52);
    expect(peerC).toHaveLength(52);

    const logLine = `peer=${peerA} relay=${peerB} from=${peerC} manifest=${manifestHash}`;
    expect(redactSecrets(logLine)).toBe(logLine);

    expect(redactSecrets(`peer=${invalidBase58Peer}`)).toBe('peer=[REDACTED]');
    expect(redactSecrets(`peer=${peerA}`, [peerA])).toBe('peer=[REDACTED]');
    expect(redactSecrets(`Authorization: Bearer ${peerA}`)).toBe(
      'Authorization: Bearer [REDACTED]',
    );
    expect(redactSecrets(`Bearer ${peerA}`)).toBe('Bearer [REDACTED]');
    expect(redactSecrets(`token=${peerA}&ok=1`)).toBe('token=[REDACTED]&ok=1');
  });

  it('sanitizes multiline logs end-to-end with CRLF and trailing newline', () => {
    const nodeToken = 'secretToken_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
    const blockHash = '860e7045a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c';
    const raw = [
      `\x1b[33mWARN\x1b[0m auth Authorization: Bearer ${nodeToken}`,
      `block=${blockHash} ok`,
      `key=${nodeToken}`,
      '',
    ].join('\r\n');

    expect(sanitizeLogLines(raw, [nodeToken])).toEqual([
      'WARN auth Authorization: Bearer [REDACTED]',
      `block=${blockHash} ok`,
      'key=[REDACTED]',
    ]);
    expect(sanitizeLogLines('')).toEqual([]);
  });

  it('strips residual C0/DEL/CR control characters while preserving newline and tab', () => {
    expect(stripAnsi('a\x00b\x07c\rd\te\x7ff\ng')).toBe('abcd\tef\ng');
  });

  it('redacts trailing base64 padding, pyl_sk keys, DB URLs, JWTs, and configured hex master keys', () => {
    const fakeHexMasterKey = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const unrelatedBlockHash = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
    const b64KeyWithPad = 'AbCdEfGhIj0123456789KlMnOpQrStUvWxYz0123456=';
    const sharedKey = 'pyl_sk_abcd1234efgh5678ijkl9012';
    const dbUrl = 'postgresql://admin:s3cr3tpass@db.internal:5432/pylon';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.qa_fake_service_role_sig';

    const input = [
      `master_b64=${b64KeyWithPad}`,
      `raw_b64 ${b64KeyWithPad}`,
      `key=${sharedKey}`,
      `db=${dbUrl}`,
      `jwt=${jwt}`,
      `hex=${fakeHexMasterKey}`,
      `tip=${unrelatedBlockHash}`,
    ].join(' ');

    const result = redactSecrets(input, [fakeHexMasterKey]);
    expect(result).toContain('master_b64=[REDACTED]');
    expect(result).not.toContain('[REDACTED]=');
    expect(result).toContain('raw_b64 [REDACTED]');
    expect(result).not.toContain(sharedKey);
    expect(result).not.toContain('s3cr3tpass');
    expect(result).not.toContain(jwt);
    expect(result).not.toContain(fakeHexMasterKey);
    expect(result).toContain(unrelatedBlockHash);
  });
});
