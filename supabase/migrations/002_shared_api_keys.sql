-- Pylon (Dedicated Parano1d Node-as-a-Service) — Shared API keys schema
--
-- Notes:
-- - Uses Postgres built-in `gen_random_uuid()` (Postgres 13+ / Supabase 15/17)
--   without extra extensions.
-- - `public.shared_api_keys` stores SHA-256 (or equivalent) hashes of shared
--   API keys rather than plaintext secrets. `key_prefix` holds a short
--   non-secret display prefix for identification in the dashboard.
-- - Row Level Security (RLS) restricts `authenticated` clients strictly to
--   their own rows via `to authenticated` and `(select auth.uid()) = user_id`
--   (cached per statement rather than re-evaluated per row). `anon` and `public`
--   receive no access. No DELETE policy exists because key revocation is soft
--   via `revoked_at`.
-- - Column-level grants protect sensitive and immutable fields from PostgREST
--   clients: `key_hash` is never granted for SELECT (so clients must select
--   allowed columns explicitly rather than `select=*`). API key creation and
--   revocation are performed exclusively by the control plane via
--   `service_role`; `authenticated` has NO INSERT, UPDATE, or DELETE grants so
--   callers cannot forge `key_hash` rows (e.g. via `Prefer: return=minimal`)
--   or un-revoke keys by setting `revoked_at = null`.
-- - Backend control plane / proxy lookups use `service_role` (bypasses RLS)
--   for key issuance, validation, revocation, `last_used_at` updates, and
--   administrative operations.

begin;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.shared_api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 80),
  key_prefix text not null,
  key_hash text not null unique,
  rate_limit_rpm integer not null default 120 check (rate_limit_rpm > 0),
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------

create index shared_api_keys_user_created_idx
  on public.shared_api_keys (user_id, created_at desc);

-- Partial index for hot proxy authentication lookups against active keys only.
create index shared_api_keys_active_hash_idx
  on public.shared_api_keys (key_hash)
  where revoked_at is null;

-- ---------------------------------------------------------------------------
-- Row Level Security (RLS)
-- ---------------------------------------------------------------------------

alter table public.shared_api_keys enable row level security;

create policy "shared_api_keys_select_own"
  on public.shared_api_keys
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Grants (explicit for Supabase Data API exposure model)
-- ---------------------------------------------------------------------------

revoke all on table public.shared_api_keys from public, anon, authenticated;

-- Explicitly withhold `key_hash` on SELECT from client roles. Do NOT add a
-- table-level `grant select` for `authenticated`, which would override
-- column-level restrictions and expose `key_hash` via PostgREST.
revoke select (key_hash) on table public.shared_api_keys from public, anon, authenticated;

grant select (
  id,
  user_id,
  label,
  key_prefix,
  rate_limit_rpm,
  last_used_at,
  revoked_at,
  created_at
) on table public.shared_api_keys to authenticated;

-- Backend control plane uses `service_role` (bypasses RLS) for all reads and writes.
grant all on table public.shared_api_keys to service_role;

commit;
