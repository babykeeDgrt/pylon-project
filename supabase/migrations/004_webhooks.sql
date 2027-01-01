-- Pylon (Dedicated Parano1d Node-as-a-Service) — Webhook subscriptions & deliveries schema
--
-- Notes:
-- - `public.webhook_subscriptions` stores AES-256-GCM encrypted signing secrets in
--   `secret_enc`. `authenticated` clients may read only their own rows and never
--   receive `secret_enc` (enforced via column-level SELECT grants).
-- - `public.webhook_deliveries` tracks per-subscription delivery attempts, backoff
--   schedule, HTTP status codes, and errors. `payload_json` stores the raw JSON
--   string to preserve lossless u64 integer representations.
-- - `public.webhook_cursor` tracks the last indexer event sequence fanned out by
--   the control-plane webhook worker. It is accessible only to `service_role`.
-- - All mutations are performed exclusively by the control plane via `service_role`.

begin;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.webhook_subscriptions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  url text not null check (char_length(url) between 1 and 2048),
  secret_enc text not null,
  event_types text[] not null default '{}'::text[]
    check (cardinality(event_types) between 1 and 32),
  active boolean not null default true,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  paused_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.webhook_subscriptions (id) on delete cascade,
  event_seq bigint not null default 0 check (event_seq >= 0),
  event_id text not null check (char_length(event_id) between 1 and 256),
  event_type text not null check (char_length(event_type) between 1 and 128),
  payload_json text not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'dead')),
  attempts integer not null default 0 check (attempts >= 0),
  next_retry_at timestamptz not null default now(),
  last_status_code integer,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.webhook_cursor (
  id text primary key,
  last_seq bigint not null default 0 check (last_seq >= 0),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------

create index webhook_subscriptions_owner_created_idx
  on public.webhook_subscriptions (owner_id, created_at desc);

create index webhook_subscriptions_active_idx
  on public.webhook_subscriptions (id)
  where active = true;

-- Idempotent fan-out guard: at most one delivery row per (subscription_id, event_id).
create unique index webhook_deliveries_sub_event_idx
  on public.webhook_deliveries (subscription_id, event_id);

create index webhook_deliveries_sub_created_idx
  on public.webhook_deliveries (subscription_id, created_at desc);

create index webhook_deliveries_pending_due_idx
  on public.webhook_deliveries (next_retry_at)
  where status = 'pending';

-- ---------------------------------------------------------------------------
-- Row Level Security (RLS)
-- ---------------------------------------------------------------------------

alter table public.webhook_subscriptions enable row level security;
alter table public.webhook_deliveries enable row level security;
alter table public.webhook_cursor enable row level security;

create policy "webhook_subscriptions_select_own"
  on public.webhook_subscriptions
  for select
  to authenticated
  using ((select auth.uid()) = owner_id);

create policy "webhook_deliveries_select_own"
  on public.webhook_deliveries
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.webhook_subscriptions s
      where s.id = webhook_deliveries.subscription_id
        and s.owner_id = (select auth.uid())
    )
  );

-- ---------------------------------------------------------------------------
-- Grants (explicit least-privilege model for Supabase Data API)
-- ---------------------------------------------------------------------------

revoke all on table public.webhook_subscriptions from public, anon, authenticated;
revoke all on table public.webhook_deliveries from public, anon, authenticated;
revoke all on table public.webhook_cursor from public, anon, authenticated;

-- Explicitly withhold `secret_enc` on SELECT from client roles. Do NOT add a
-- table-level `grant select` for `authenticated`.
revoke select (secret_enc) on table public.webhook_subscriptions from public, anon, authenticated;

grant select (
  id,
  owner_id,
  url,
  event_types,
  active,
  consecutive_failures,
  paused_reason,
  created_at,
  updated_at
) on table public.webhook_subscriptions to authenticated;

grant select on table public.webhook_deliveries to authenticated;

-- Backend control plane uses `service_role` (bypasses RLS) for all reads and writes.
grant all on table public.webhook_subscriptions to service_role;
grant all on table public.webhook_deliveries to service_role;
grant all on table public.webhook_cursor to service_role;

commit;
