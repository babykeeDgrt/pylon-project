const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_2CHAR_RE = /\x1b[@-Z\\-_]/g;

const AUTH_BEARER_RE = /Authorization:\s*Bearer\s+\S+/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi;
const KEY_VALUE_SECRET_RE =
  /((?:token|api[_-]?key|secret|password)["']?\s*[:=]\s*["']?)([^\s"'&,;]+)/gi;
const BASE64URL_CANDIDATE_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])/g;
const LOWERCASE_HEX_RE = /^[0-9a-f]+$/;
const LIBP2P_ED25519_PEER_ID_RE = /^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/;

const MIN_KNOWN_SECRET_LENGTH = 8;

/**
 * Removes ANSI escape sequences (OSC, CSI, and residual 2-char ESC sequences).
 */
export function stripAnsi(input: string): string {
  return input
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_2CHAR_RE, '');
}

/**
 * Redacts known secret values, Bearer authorization headers, key/value credentials,
 * and standalone token-like base64url strings while preserving lowercase hex block hashes
 * and libp2p Ed25519 peer IDs.
 */
export function redactSecrets(input: string, knownSecrets?: readonly string[]): string {
  let output = input;

  if (knownSecrets && knownSecrets.length > 0) {
    const filtered = [...new Set(knownSecrets)]
      .filter((secret): secret is string => typeof secret === 'string' && secret.length >= MIN_KNOWN_SECRET_LENGTH)
      .sort((a, b) => b.length - a.length);
    for (const secret of filtered) {
      if (output.includes(secret)) {
        output = output.split(secret).join('[REDACTED]');
      }
    }
  }

  output = output.replace(AUTH_BEARER_RE, 'Authorization: Bearer [REDACTED]');
  output = output.replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]');
  output = output.replace(KEY_VALUE_SECRET_RE, '$1[REDACTED]');
  output = output.replace(BASE64URL_CANDIDATE_RE, (candidate) => {
    if (LOWERCASE_HEX_RE.test(candidate) || LIBP2P_ED25519_PEER_ID_RE.test(candidate)) {
      return candidate;
    }
    const hasLower = /[a-z]/.test(candidate);
    const hasUpper = /[A-Z]/.test(candidate);
    const hasDigit = /[0-9]/.test(candidate);
    const hasUrlSafeSep = /[-_]/.test(candidate);
    if ((hasLower && hasUpper && hasDigit) || (hasUrlSafeSep && (hasDigit || (hasLower && hasUpper)))) {
      return '[REDACTED]';
    }
    return candidate;
  });

  return output;
}

/**
 * Strips ANSI control sequences, splits into lines, and redacts secrets on each line.
 */
export function sanitizeLogLines(raw: string, knownSecrets?: readonly string[]): string[] {
  if (raw.length === 0) {
    return [];
  }
  const cleaned = stripAnsi(raw);
  const lines = cleaned.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.map((line) => redactSecrets(line, knownSecrets));
}
