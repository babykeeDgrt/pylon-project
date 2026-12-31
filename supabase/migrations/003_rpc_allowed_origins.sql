-- Pylon (Dedicated Parano1d Node-as-a-Service) — Per-key RPC allowed origins
--
-- Notes:
-- - Adds `allowed_origins text[]` to both `public.shared_api_keys` and
--   `public.nodes`, defaulting to an empty array (`'{}'::text[]`) which allows
--   requests from any origin (wildcard CORS `*`).
-- - Non-empty arrays restrict browser requests to the exact normalized
--   `http(s)://host[:port]` origins listed (capped at 10 entries).
-- - Preserves the existing column-level SELECT security model for
--   `authenticated`: do NOT add a table-level `grant select` which would expose
--   sensitive columns (`key_hash`, `token_hash`, `encrypted_meta`, etc.).
-- - All mutations remain restricted to `service_role` via the control plane.

begin;

alter table public.shared_api_keys
  add column allowed_origins text[] not null default '{}'::text[],
  add constraint shared_api_keys_allowed_origins_max_len
    check (cardinality(allowed_origins) <= 10);

alter table public.nodes
  add column allowed_origins text[] not null default '{}'::text[],
  add constraint nodes_allowed_origins_max_len
    check (cardinality(allowed_origins) <= 10);

-- Extend column-level SELECT grants for `authenticated` without introducing
-- table-level grants that would override sensitive column restrictions.
grant select (allowed_origins) on table public.shared_api_keys to authenticated;
grant select (allowed_origins) on table public.nodes to authenticated;

commit;
