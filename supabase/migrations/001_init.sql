-- 01 (Dedicated Parano1d Node-as-a-Service) — Initial Supabase Postgres schema
--
-- Notes:
-- - `pgcrypto` is intentionally not enabled because `gen_random_uuid()` is
--   built into Postgres 13+ (Supabase runs Postgres 15/17).
-- - All writes (INSERT/UPDATE/DELETE) are performed exclusively by the backend
--   control plane using `service_role`, which bypasses RLS. Clients using the
--   `authenticated` role receive read-only access strictly scoped to their own
--   rows, and `anon` / `PUBLIC` receive no access.
-- - Sensitive and internal columns on `public.nodes` (`token_hash`,
--   `encrypted_meta`, `internal_host`, `container_id`, `volume_name`) are never
--   granted to `authenticated`. Because Postgres column-level `REVOKE` does not
--   override a table-level `GRANT`, we intentionally grant `SELECT` ONLY at the
--   column level for safe columns on `public.nodes`. Direct PostgREST callers
--   must explicitly select allowed columns rather than `select=*`.

begin;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.nodes (
  id uuid primary key default gen_random_uuid(),
  -- Intentionally NOT marked UNIQUE at the column level: a user who terminates
  -- their node (`status = 'deleted'`) must be able to deploy a new dedicated
  -- node afterward. The partial unique index `nodes_one_live_per_user_idx`
  -- below enforces strictly one live node per user_id.
  user_id uuid not null references auth.users (id) on delete cascade,
  container_id text,
  volume_name text not null,
  internal_host text,
  rpc_port integer not null default 9602 check (rpc_port between 1 and 65535),
  token_hash text not null,
  status text not null default 'provisioning'
    check (status in ('provisioning', 'active', 'suspended', 'deleted')),
  plan text not null default 'dedicated'
    check (plan in ('dedicated', 'sandbox')),
  paid_until timestamptz not null,
  suspended_at timestamptz,
  encrypted_meta text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.node_metrics (
  node_id uuid primary key references public.nodes (id) on delete cascade,
  total_requests bigint not null default 0 check (total_requests >= 0),
  error_count bigint not null default 0 check (error_count >= 0),
  last_request_at timestamptz
);

create table public.billing_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  event_type text not null,
  amount_display text not null,
  status text not null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------

-- Enforce strictly one live (`provisioning` | `active` | `suspended`) node per
-- user_id while preserving terminated (`deleted`) rows for history/audit so the
-- user can deploy a replacement dedicated node later.
create unique index nodes_one_live_per_user_idx
  on public.nodes (user_id)
  where status <> 'deleted';

-- Supporting index on the full user_id column because the partial unique index
-- above excludes `status = 'deleted'` rows (helps ON DELETE CASCADE and RLS).
create index nodes_user_id_idx
  on public.nodes (user_id);

create index nodes_status_idx
  on public.nodes (status);

create index nodes_due_suspend_idx
  on public.nodes (paid_until)
  where status = 'active';

create index nodes_due_delete_idx
  on public.nodes (suspended_at)
  where status = 'suspended';

create index billing_events_user_created_idx
  on public.billing_events (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Updated-at trigger
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := pg_catalog.now();
  return new;
end;
$$;

revoke all on function public.set_updated_at() from public, anon, authenticated;

drop trigger if exists nodes_set_updated_at on public.nodes;
create trigger nodes_set_updated_at
  before update on public.nodes
  for each row
  execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security (RLS)
-- ---------------------------------------------------------------------------

alter table public.nodes enable row level security;
alter table public.node_metrics enable row level security;
alter table public.billing_events enable row level security;

-- Read-only policies scoped to the authenticated owner via `(select auth.uid())`
-- (cached per statement instead of re-evaluated per row). Uses `to authenticated`
-- rather than deprecated `auth.role()`. No INSERT/UPDATE/DELETE policies exist
-- for client roles; all mutations go through the control plane (`service_role`).

create policy "nodes_select_own"
  on public.nodes
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "node_metrics_select_own"
  on public.node_metrics
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.nodes n
      where n.id = node_metrics.node_id
        and n.user_id = (select auth.uid())
    )
  );

create policy "billing_events_select_own"
  on public.billing_events
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- Grants (explicit for Supabase Data API exposure model)
-- ---------------------------------------------------------------------------

revoke all on table public.nodes from public, anon, authenticated;
revoke all on table public.node_metrics from public, anon, authenticated;
revoke all on table public.billing_events from public, anon, authenticated;

-- Explicitly withhold sensitive/internal node columns from client roles.
-- Do NOT add a table-level `grant select on public.nodes to authenticated`,
-- which would override column-level restrictions and expose `token_hash` and
-- `encrypted_meta` via PostgREST.
revoke select (
  container_id,
  volume_name,
  internal_host,
  token_hash,
  encrypted_meta
) on table public.nodes from public, anon, authenticated;

grant select (
  id,
  user_id,
  rpc_port,
  status,
  plan,
  paid_until,
  suspended_at,
  created_at,
  updated_at
) on table public.nodes to authenticated;

grant select on table public.node_metrics to authenticated;
grant select on table public.billing_events to authenticated;

-- Backend control plane uses `service_role` (bypasses RLS) for all reads and writes.
grant all on table public.nodes, public.node_metrics, public.billing_events to service_role;

commit;
