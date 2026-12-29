export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Returns `true` when `value` is a canonical hyphenated UUID string (case-insensitive).
 * Used to reject malformed/traversal `:id` params before querying Postgres `uuid` columns.
 */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
