# Deployment and operations reference

This guide covers host requirements, database migrations, configuration, timeouts, and production deployment for Pylon (Dedicated Parano1d Node-as-a-Service).

## 1. Prerequisites and hardware gate

### Host and runtime requirements

- An `x86_64` Linux host with SSE4.1 and PCLMULQDQ support. [`docker/parano1d-node/Dockerfile`](../docker/parano1d-node/Dockerfile) checks `uname -m == x86_64` at build time and downloads `parano1d-core-v2.1.0-linux-x86_64.tar.gz`.
- Docker Engine and the Docker Compose plugin (`docker compose`). The control plane mounts `/var/run/docker.sock` to manage tenant and shared-pool containers.
- Node.js `>=22` ([`package.json`](../package.json)) for local builds outside Docker. The production image builds on `node:24-bookworm-slim` with `pnpm@11.8.0` ([`deploy/Dockerfile.control-plane`](../deploy/Dockerfile.control-plane)).
- A Supabase project (Postgres 13+ with built-in `gen_random_uuid()` and Supabase Auth) for production (`AUTH_MODE=supabase`).
- A public DNS record for `DOMAIN` pointing to the VM's external IP, with inbound ports `80/tcp`, `443/tcp`, and `443/udp` open to Caddy (plus `22/tcp` for SSH). Keep ports `8080`, `9601`, and `9602` private.

### `parano1d v2.1.0` node image

The node image builds from [`docker/parano1d-node/Dockerfile`](../docker/parano1d-node/Dockerfile) on `debian:bookworm-slim`. At build time it downloads `parano1d-core-${PARANO1D_VERSION}-linux-x86_64.tar.gz` (default `PARANO1D_VERSION=v2.1.0`) from GitHub Releases, verifies the SHA-256 digest against both upstream `SHA256SUMS` and the pinned `PARANO1D_SHA256` (`f7c0ca22899e6a157fd61d0e140ba67b8c69c5a60d5bad19c6d2269adc6973fa`), and installs `/usr/local/bin/parano1d`, `/usr/local/bin/parano1d-cli`, `/usr/local/bin/entrypoint.sh`, and `socat`. The container runs as the non-root `parano1d` user (UID/GID `10001`) with `/data` set to mode `0700`.

Default container environment:

- `PARANO1D_DATA_DIR=/data`
- `PARANO1D_P2P_LISTEN=0.0.0.0:9600`
- `PARANO1D_RPC_LOOPBACK=127.0.0.1:9601` (validated as loopback only: `127.0.0.1:*`, `localhost:*`, or `[::1]:*`)
- `PARANO1D_RPC_LISTEN=0.0.0.0:9602` (exposed on the internal Docker bridge only; never published on the host)
- Optional pass-through flags in [`docker/parano1d-node/entrypoint.sh`](../docker/parano1d-node/entrypoint.sh): `PARANO1D_CONFIG`, `PARANO1D_SEEDS` (comma-separated), and `PARANO1D_LOG`.

### Fail-closed `--check-hardware` gate

Hardware verification (`parano1d --check-hardware` printing `NODE READY` with exit code `0`) fails closed at three layers:

1. During VM setup, [`deploy/vm-setup.sh`](../deploy/vm-setup.sh) runs `docker run --rm --entrypoint parano1d <PARANO1D_IMAGE> --check-hardware` right after building the node image and aborts if the exit code is non-zero or `NODE READY` is missing.
2. Before the control plane binds HTTP, [`apps/control-plane/src/index.ts`](../apps/control-plane/src/index.ts) and [`apps/control-plane/src/security/hardware.ts`](../apps/control-plane/src/security/hardware.ts) run `docker run --rm --entrypoint parano1d <PARANO1D_IMAGE> --check-hardware` (`shell: false`, `HARDWARE_CHECK_TIMEOUT_MS = 30_000`). Any timeout, spawn error, non-zero exit, or missing `NODE READY` token on stdout aborts startup (`process.exit(1)`). At runtime, both `GET /health` and `POST /api/nodes` return HTTP `503` if a failed hardware check result is present.
3. On every container start, [`docker/parano1d-node/entrypoint.sh`](../docker/parano1d-node/entrypoint.sh) runs `parano1d --check-hardware` and exits `1` unless the command succeeds and prints `NODE READY`.

### Mainnet-only enforcement

- `PARANO1D_NETWORK` defaults to `mainnet` in [`apps/control-plane/src/config.ts`](../apps/control-plane/src/config.ts) and [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml).
- `parano1d v2.1.0` targets mainnet by default and has no `--network` CLI flag.
- [`docker/parano1d-node/entrypoint.sh`](../docker/parano1d-node/entrypoint.sh) exits `1` if `PARANO1D_NETWORK` is set to any non-empty value other than `mainnet`.

## 2. Database migrations

When running with `AUTH_MODE=supabase`, apply all migrations in [`supabase/migrations/`](../supabase/migrations/) to your Supabase Postgres database in exact numeric order before first boot. (`AUTH_MODE=local-test` initializes its own SQLite database at `DATABASE_PATH`.)

| Order | File | Summary |
| :--- | :--- | :--- |
| 1 | [`001_init.sql`](../supabase/migrations/001_init.sql) | Creates `public.nodes`, `public.node_metrics`, and `public.billing_events`; adds `nodes_one_live_per_user_idx` (partial unique index enforcing one non-`deleted` node per `user_id`), `nodes_user_id_idx`, `nodes_status_idx`, `nodes_due_suspend_idx`, `nodes_due_delete_idx`, and `billing_events_user_created_idx`; adds the `public.set_updated_at()` trigger on `public.nodes`; enables RLS with owner-scoped read-only `SELECT` policies for `authenticated`; grants column-level `SELECT` on safe `public.nodes` columns only (withholding `container_id`, `volume_name`, `internal_host`, `token_hash`, `encrypted_meta`); grants `ALL` to `service_role`. |
| 2 | [`002_shared_api_keys.sql`](../supabase/migrations/002_shared_api_keys.sql) | Creates `public.shared_api_keys` (SHA-256 `key_hash`, display `key_prefix`, `rate_limit_rpm` default `120`, `last_used_at`, soft-revocation `revoked_at`); adds `shared_api_keys_user_created_idx` and partial index `shared_api_keys_active_hash_idx` (`where revoked_at is null`); enables RLS with owner-scoped `SELECT` for `authenticated`; grants column-level `SELECT` withholding `key_hash`; grants `ALL` to `service_role`. |
| 3 | [`003_rpc_allowed_origins.sql`](../supabase/migrations/003_rpc_allowed_origins.sql) | Adds `allowed_origins text[] not null default '{}'::text[]` with `cardinality(allowed_origins) <= 10` check constraints to `public.shared_api_keys` and `public.nodes`; extends column-level `SELECT` grants on `allowed_origins` to `authenticated` without granting table-level `SELECT`. |
| 4 | [`004_webhooks.sql`](../supabase/migrations/004_webhooks.sql) | Creates `public.webhook_subscriptions`, `public.webhook_deliveries`, and `public.webhook_cursor`, with indexes, RLS, and grants described in "Webhook tables (`004_webhooks.sql`)" below. |

> Security note: Never add table-level `GRANT SELECT` to `authenticated` on `public.nodes` or `public.shared_api_keys`. Doing so overrides the column-level restrictions and exposes `token_hash`, `encrypted_meta`, and `key_hash` through PostgREST.
> Security note (webhooks): Never add a table-level `GRANT SELECT` on `public.webhook_subscriptions` to `authenticated`. It would expose `secret_enc` (the AES-256-GCM encrypted signing secret). `public.webhook_cursor` has no client-role access at all.

### Webhook tables (`004_webhooks.sql`)

The migration runs in one transaction (`begin; ... commit;`).

| Table | Columns | Indexes |
| :--- | :--- | :--- |
| `public.webhook_subscriptions` | `id uuid` (primary key, `gen_random_uuid()`), `owner_id uuid not null` (references `auth.users (id)` on delete cascade), `url text not null` (length `1..2048`), `secret_enc text not null`, `event_types text[] not null` (default `'{}'`, cardinality `1..32`), `active boolean not null default true`, `consecutive_failures integer not null default 0` (`>= 0`), `paused_reason text`, `created_at`, `updated_at` (`timestamptz`, default `now()`) | `webhook_subscriptions_owner_created_idx` on `(owner_id, created_at desc)`; `webhook_subscriptions_active_idx` on `(id)` where `active = true` |
| `public.webhook_deliveries` | `id uuid` (primary key, `gen_random_uuid()`), `subscription_id uuid not null` (references `public.webhook_subscriptions (id)` on delete cascade), `event_seq bigint not null default 0` (`>= 0`), `event_id text not null` (length `1..256`), `event_type text not null` (length `1..128`), `payload_json text not null` (raw JSON string, preserves lossless u64 integers), `status text not null default 'pending'` (one of `pending`, `delivered`, `dead`), `attempts integer not null default 0` (`>= 0`), `next_retry_at timestamptz not null default now()`, `last_status_code integer`, `last_error text`, `created_at`, `updated_at` (`timestamptz`, default `now()`) | `webhook_deliveries_sub_event_idx`, unique on `(subscription_id, event_id)` (idempotent fan-out guard); `webhook_deliveries_sub_created_idx` on `(subscription_id, created_at desc)`; `webhook_deliveries_pending_due_idx` on `(next_retry_at)` where `status = 'pending'` |
| `public.webhook_cursor` | `id text` (primary key), `last_seq bigint not null default 0` (`>= 0`), `updated_at timestamptz not null default now()` | primary key only |

The control-plane webhook worker stores its position in the indexer event stream in the `webhook_cursor` row with `id = 'default'` (`DEFAULT_CURSOR_ID`).

RLS and grants:

- RLS is enabled on all three tables.
- Policy `webhook_subscriptions_select_own` (`for select to authenticated`): `(select auth.uid()) = owner_id`.
- Policy `webhook_deliveries_select_own` (`for select to authenticated`): allowed when the parent subscription has `owner_id = (select auth.uid())`.
- `webhook_cursor` has RLS enabled and no policies, so client roles cannot read or write it.
- All privileges on the three tables are revoked from `public`, `anon`, and `authenticated`, and `SELECT (secret_enc)` on `webhook_subscriptions` is revoked explicitly.
- `authenticated` receives column-level `SELECT` on `webhook_subscriptions (id, owner_id, url, event_types, active, consecutive_failures, paused_reason, created_at, updated_at)`, which excludes `secret_enc`, and table-level `SELECT` on `webhook_deliveries`.
- `service_role` receives `GRANT ALL` on `webhook_subscriptions`, `webhook_deliveries`, and `webhook_cursor`. The control plane performs all writes through `service_role`.

## 3. Environment variables reference

These variables reflect [`apps/control-plane/src/config.ts`](../apps/control-plane/src/config.ts), [`packages/shared/src/constants.ts`](../packages/shared/src/constants.ts), [`.env.example`](../.env.example), [`deploy/.env.example`](../deploy/.env.example), and [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml).

### Control-plane variables (`config.ts`)

| Variable | Code default | Prod Compose (`docker-compose.prod.yml`) | Range, constraints, and notes |
| :--- | :--- | :--- | :--- |
| `NODE_ENV` | unset | `production` | When set to `production`, `ENCRYPTION_MASTER_KEY` is required even if `AUTH_MODE=local-test`. |
| `HOST` | `0.0.0.0` | `0.0.0.0` | Bind address for the Hono HTTP server. |
| `PORT` | `8080` | `8080` | Integer `1..65535`. Internal `expose` only in prod Compose (never host-published). |
| `DATABASE_PATH` | `./data/noid-cloud.db` | `/data/noid-cloud.db` | SQLite path used only when `AUTH_MODE=local-test`. |
| `AUTH_MODE` | `supabase` | `${AUTH_MODE:-supabase}` | `supabase` or `local-test`. Use `supabase` in production; `local-test` is for CI, E2E, and offline dev only. |
| `SUPABASE_URL` | unset | `${SUPABASE_URL:-}` | Required when `AUTH_MODE=supabase`. Trailing slashes are stripped. |
| `SUPABASE_ANON_KEY` | unset | `${SUPABASE_ANON_KEY:-}` | Required when `AUTH_MODE=supabase`. Public anon key exposed via `GET /api/config`. |
| `SUPABASE_SERVICE_ROLE_KEY` | unset | `${SUPABASE_SERVICE_ROLE_KEY:-}` | Required when `AUTH_MODE=supabase`. Server-only secret that bypasses RLS; never expose it to browsers. |
| `ENCRYPTION_MASTER_KEY` | Dev fallback only (`local-test` + non-prod) | `${ENCRYPTION_MASTER_KEY:-}` | Required when `AUTH_MODE=supabase` or `NODE_ENV=production`. Exactly 32 bytes encoded as 64-char hex, canonical base64 (`43` chars + `=`), or base64url (`43` chars, optional `=`). Generate with `openssl rand -base64 32`. Encrypts `encrypted_meta` and seals dormant `wallet.key` and `p2p_identity.key`. |
| `SUSPENDED_GRACE_DAYS` | `7` | `${SUSPENDED_GRACE_DAYS:-7}` | Integer `1..365`. Days a suspended node and its sealed volume are kept before permanent deletion. |
| `PAID_PERIOD_DAYS` | `30` | `${PAID_PERIOD_DAYS:-30}` | Integer `1..3650`. Default paid duration for new nodes and `POST /api/admin/nodes/:id/extend`. |
| `DOCKER_NETWORK` | `noid-cloud-net` | `${DOCKER_NETWORK:-noid-cloud-net}` | Standard (non-internal) Docker bridge network so tenant containers retain outbound P2P (`:9600`). |
| `PARANO1D_IMAGE` | `noid-cloud/parano1d-node:local` | `${PARANO1D_IMAGE:-noid-cloud/parano1d-node:v2.1.0}` | Docker image reference for tenant and Docker-managed shared-pool nodes. |
| `PARANO1D_NETWORK` | `mainnet` | `${PARANO1D_NETWORK:-mainnet}` | Must stay `mainnet`; the container entrypoint rejects other values. |
| `NODE_MEMORY_LIMIT` | `2g` | `${NODE_MEMORY_LIMIT:-2g}` | Matches `/^[0-9]+(?:\.[0-9]+)?[bkmgBKMG]?$/`. Real `parano1d v2.1.0` mainnet sync requires `>= 2g`. |
| `NODE_CPU_LIMIT` | `1` | `${NODE_CPU_LIMIT:-1}` | Matches `/^[0-9]+(?:\.[0-9]+)?[bkmgBKMG]?$/`. Per-container `--cpus` cap. |
| `MAX_CONCURRENT_NODES` | `5` | `${MAX_CONCURRENT_NODES:-5}` | Integer `1..1000`. Max active Dedicated tenant containers on the host (shared pool nodes do not count). |
| `ADMIN_API_KEY` | unset | `${ADMIN_API_KEY:-}` | Optional Bearer secret (no whitespace allowed). If unset, `/api/admin/nodes/:id/{extend,suspend}` fail closed with HTTP `503`. Generate with `openssl rand -base64 32`. |
| `ALLOWED_ORIGINS` | `http://127.0.0.1:5173`, `http://127.0.0.1:8787`, `http://127.0.0.1:4173` | `${ALLOWED_ORIGINS:-}` | Comma-separated CORS origins for `/api/*` (trailing slashes stripped; supports `*`). Empty falls back to the code defaults. |
| `PUBLIC_BASE_URL` | unset (`http://127.0.0.1:${PORT}`) | `${PUBLIC_BASE_URL:-https://${DOMAIN}}` | Base URL used to build client-facing `/rpc/:nodeId` URLs (trailing slashes stripped). |
| `STATIC_DIR` | unset (disabled) | `/app/apps/web/build` | Directory for built web SPA static assets. Disabled with a warning if the path does not exist. |
| `TRUST_PROXY` | `false` | `true` | Boolean (`1`/`true`/`yes`/`on` or `0`/`false`/`no`/`off`). Set to `true` behind Caddy so rate limits key on the client IP instead of Caddy's bridge IP. |
| `TRUSTED_PROXY_HOPS` | unset (defaults to `1` in IP extractor) | Not mapped in Compose (remains `1`) | Integer `1..20`. Number of trusted proxies appending to `X-Forwarded-For` (reads the `hops`-th entry from right). Add to Compose `environment:` if placing a CDN or LB in front of Caddy. |
| `RPC_GATEWAY_PORT` | `9602` | Not mapped in Compose (remains `9602`) | Integer `1..65535`. Internal container `socat` RPC port. Must match `PARANO1D_RPC_LISTEN` in the node image. |
| `RPC_UPSTREAM_TIMEOUT_MS` | `30000` | `${RPC_UPSTREAM_TIMEOUT_MS:-30000}` | Integer `1000..300000` ms. Upstream fetch timeout for `/rpc/:nodeId` and `/v1/rpc`. |
| `RPC_RATE_LIMIT_PER_MIN` | `120` | `${RPC_RATE_LIMIT_PER_MIN:-120}` | Integer `1..100000`. Per-IP and per-node fixed-window limit on `/rpc/:nodeId` (batches are charged by element count, max `20`). |
| `API_NODES_RATE_LIMIT_PER_MIN` | `30` | `${API_NODES_RATE_LIMIT_PER_MIN:-30}` | Integer `1..100000`. Per-IP limit on `/api/nodes*` and shared-key management routes. |
| `API_CREATE_NODE_RATE_LIMIT_PER_HOUR` | `5` | `${API_CREATE_NODE_RATE_LIMIT_PER_HOUR:-5}` | Integer `1..100000`. Per-IP limit on `POST /api/nodes`. |
| `SHARED_POOL_SIZE` | `1` | `${SHARED_POOL_SIZE:-2}` | Integer `0..16`. Count of Docker-managed shared pool containers (`parano1d-shared-pool-<n>`). Ignored when `SHARED_POOL_URLS` is set; `0` disables Docker-managed pool nodes. |
| `SHARED_POOL_URLS` | `[]` (unset) | `${SHARED_POOL_URLS:-}` | Comma-separated `http://` or `https://` URLs for externally managed pool nodes. Rejects whitespace, non-HTTP(S) schemes, missing hostnames, embedded credentials, query strings, and `#` fragments; strips trailing slashes. |
| `SHARED_POOL_POLL_INTERVAL_MS` | `12000` | `${SHARED_POOL_POLL_INTERVAL_MS:-12000}` | Integer `1000..120000` ms. Interval for shared-pool health and tip-height polling. |

### Indexer and webhook variables

The `indexer` service ([`apps/indexer/Dockerfile.indexer`](../apps/indexer/Dockerfile.indexer), [`apps/indexer/src/config.ts`](../apps/indexer/src/config.ts)) is an internal companion service. In [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) it exposes `8090` on `noid-cloud-net` only (no host port), stores SQLite data at `/data/indexer.db` on the `indexer_data` volume, and has a Docker healthcheck on `GET /health` (`interval: 15s`, `timeout: 5s`, `start_period: 20s`, `retries: 5`). Compose sets `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=8090`, `INDEXER_DB_PATH`, and `INDEXER_RPC_URLS`. The other variables below use the code defaults unless you add them to the compose `environment:` block. Invalid values throw at startup.

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | Indexer bind address. |
| `PORT` | `8090` | Integer `1..65535`. |
| `INDEXER_DB_PATH` | `/data/indexer.db` | SQLite file path. |
| `INDEXER_RPC_URLS` | `${INDEXER_RPC_URLS:-${SHARED_POOL_URLS:-http://parano1d-shared-pool-1:9602,http://parano1d-shared-pool-2:9602}}` in Compose | Comma-separated `http://` or `https://` upstream RPC URLs (at least one). Falls back to `SHARED_POOL_URLS`, then to the two default shared pool containers. |
| `INDEXER_RPC_TIMEOUT_MS` | `10000` | Integer `500..120000`. |
| `INDEXER_MEMPOOL_POLL_MS` | `1500` | Integer `200..60000`. |
| `INDEXER_BLOCK_POLL_MS` | `2500` | Integer `200..60000`. |
| `INDEXER_BACKFILL_INTERVAL_MS` | `1000` | Integer `100..60000`. |
| `INDEXER_BACKFILL_BATCH_SIZE` | `5` | Integer `1..50`. |
| `INDEXER_MEMPOOL_CONCURRENCY` | `4` | Integer `1..16`. |
| `INDEXER_EVICTION_GRACE_MS` | `600000` | Integer `1000..86400000`. |
| `INDEXER_STALE_POLL_MS` | `60000` | Integer `5000..600000`. |
| `INDEXER_HEALTH_MAX_LAG_BLOCKS` | `20` | Integer `1..41`. |
| `INDEXER_EVENT_MAX_ROWS` | `500000` | Integer `1000..10000000`. |
| `INDEXER_EVENT_PRUNE_INTERVAL_MS` | `3600000` | Integer `60000..86400000`. |

The retention window (`42` blocks) and finality depth (`18` blocks) are fixed in code and have no environment variable.

Control-plane variable:

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `INDEXER_URL` | unset in `config.ts`; `${INDEXER_URL:-http://indexer:8090}` in prod Compose | Optional base URL of the indexer (trailing slashes are stripped). When set, the control plane mounts the indexer routes and `GET /v1/stream`, and starts the webhook worker, which polls `${INDEXER_URL}/events`. When unset, none of these start. |

The webhook worker has no environment variables. It uses code defaults: poll interval `5000` ms, delivery timeout `10000` ms, fetch limit `100`, `6` max attempts, and a circuit breaker that pauses a subscription after `10` consecutive failures.

### Removed mock-mode variables (fail-closed startup rejection)

[`loadConfig()`](../apps/control-plane/src/config.ts) rejects removed mock-mode variables on startup:

- `PARANO1D_MOCK` throws and aborts startup if set to any truthy value (`1`, `true`, `yes`, `on`, case-insensitive) or any unrecognized non-empty string. Leave it unset, or set it to `0`, `false`, `no`, or `off`.
- `PARANO1D_MOCK_IMAGE` throws and aborts startup if set to any non-empty value. Leave it unset.

### Compose, Caddy, and setup-script variables

| Variable | Required in | Default | Notes |
| :--- | :--- | :--- | :--- |
| `DOMAIN` | `deploy/.env` | none (required) | Public DNS hostname for Caddy TLS and `PUBLIC_BASE_URL` (no scheme, no trailing slash). |
| `TLS_EMAIL` | `deploy/.env` | none (required) | Email address Caddy uses for Let's Encrypt certificates. |
| `PARANO1D_VERSION` | `deploy/vm-setup.sh` / build arg | `v2.1.0` | Passed as `--build-arg PARANO1D_VERSION` when building `docker/parano1d-node`. |

### Dev vs. prod Compose differences

| Variable | Local default | Prod Compose (`deploy/docker-compose.prod.yml`) |
| :--- | :--- | :--- |
| `NODE_ENV` | unset | `production` |
| `DATABASE_PATH` | `./data/noid-cloud.db` | `/data/noid-cloud.db` (persisted on the `control_plane_data` volume) |
| `STATIC_DIR` | unset (disabled) | `/app/apps/web/build` |
| `TRUST_PROXY` | `false` | `true` |
| `PUBLIC_BASE_URL` | falls back to `http://127.0.0.1:${PORT}` | defaults to `https://${DOMAIN}` |
| `PARANO1D_IMAGE` | `noid-cloud/parano1d-node:local` | `noid-cloud/parano1d-node:v2.1.0` |
| `SHARED_POOL_SIZE` | `1` | `2` |

## 4. Timeouts, keepalive, and operational caveats

### Timeout, keepalive, and grace-period table

| Constant / setting | Value | Source | Scope and behavior |
| :--- | :--- | :--- | :--- |
| `HARDWARE_CHECK_TIMEOUT_MS` | `30s` (`30_000` ms) | [`apps/control-plane/src/security/hardware.ts`](../apps/control-plane/src/security/hardware.ts) | Timeout for startup `docker run --rm --entrypoint parano1d ... --check-hardware`. |
| `DOCKER_LIFECYCLE_TIMEOUT_MS` | `60s` (`60_000` ms) | [`apps/control-plane/src/provisioner/docker.ts`](../apps/control-plane/src/provisioner/docker.ts) | Timeout for `docker run`, `docker stop`, `docker start`, volume key seal/unseal/shred helpers, and stopped-volume backup preflight. |
| `DOCKER_STOP_GRACE_SECONDS` | `30s` (`docker stop -t 30`) | [`apps/control-plane/src/provisioner/docker.ts`](../apps/control-plane/src/provisioner/docker.ts) | SIGTERM grace period sent to tenant containers before SIGKILL so `entrypoint.sh` can stop `socat` and flush `parano1d`. |
| `DEFAULT_EXEC_TIMEOUT_MS` | `30s` (`30_000` ms) | [`apps/control-plane/src/provisioner/docker.ts`](../apps/control-plane/src/provisioner/docker.ts) | Fallback timeout for Docker CLI calls (`inspect`, `network`, `volume create/rm`, `rm -f`). |
| `BACKUP_PREFLIGHT_TIMEOUT_MS` | `15s` (`15_000` ms) | [`apps/control-plane/src/provisioner/docker.ts`](../apps/control-plane/src/provisioner/docker.ts) | Timeout for checking existing `BACKUP_STATE_PATHS` inside a running container before streaming a default backup. |
| `DEFAULT_BACKUP_STALL_TIMEOUT_MS` | `120s` (`120_000` ms) | [`apps/web/src/lib/api.ts`](../apps/web/src/lib/api.ts) | Web console client-side stall timeout for `GET /api/nodes/:id/backup`; aborts if no headers or stream bytes arrive within 120s. |
| `CLI_STATUS_TIMEOUT_MS` | `5s` (`5_000` ms) | [`apps/control-plane/src/provisioner/docker.ts`](../apps/control-plane/src/provisioner/docker.ts) | Timeout per `parano1d-cli` fallback command (`status`, `peers`, `address`, `balance`). |
| `STATUS_RPC_TIMEOUT_MS` | `5s` (`5_000` ms) | [`apps/control-plane/src/provisioner/status.ts`](../apps/control-plane/src/provisioner/status.ts) | Timeout per internal JSON-RPC status probe (`paranoid_getChainInfo`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`, `paranoid_walletStatus`). |
| Shared pool `DEFAULT_REQUEST_TIMEOUT_MS` | `5s` (`5_000` ms) | [`apps/control-plane/src/shared-pool/pool.ts`](../apps/control-plane/src/shared-pool/pool.ts) | Timeout per JSON-RPC probe during shared-pool health polling (runs every `SHARED_POOL_POLL_INTERVAL_MS`, default `12s`). |
| `CONTAINER_LOGS_TIMEOUT_MS` | `10s` (`10_000` ms) | [`apps/control-plane/src/provisioner/docker.ts`](../apps/control-plane/src/provisioner/docker.ts) | Timeout for `docker logs --tail` (clamped `1..200`, default `100`, max buffer `2 MiB`). |
| `DEFAULT_LIFECYCLE_INTERVAL_MS` | `60s` (`60_000` ms) | [`apps/control-plane/src/provisioner/reaper.ts`](../apps/control-plane/src/provisioner/reaper.ts) | Billing lifecycle sweep interval (suspends active nodes past `paidUntil`; deletes suspended nodes past `SUSPENDED_GRACE_DAYS`). |
| `RPC_UPSTREAM_TIMEOUT_MS` | `30s` default (`1s..300s`) | [`packages/shared/src/constants.ts`](../packages/shared/src/constants.ts) / [`config.ts`](../apps/control-plane/src/config.ts) | Upstream JSON-RPC fetch timeout on `/rpc/:nodeId` and `/v1/rpc` (returns HTTP `504`, JSON-RPC `-32099`). |
| `HTTP_SERVER_TIMEOUT_MS` | `0` (disabled) | [`apps/control-plane/src/index.ts`](../apps/control-plane/src/index.ts) | Disables the Node socket inactivity timeout so streaming `.tar.gz` backups are not cut off mid-transfer. |
| `HTTP_SERVER_REQUEST_TIMEOUT_MS` | `300s` (`300_000` ms) | [`apps/control-plane/src/index.ts`](../apps/control-plane/src/index.ts) | Node HTTP server `requestTimeout`. |
| `HTTP_SERVER_KEEP_ALIVE_TIMEOUT_MS` | `65s` (`65_000` ms) | [`apps/control-plane/src/index.ts`](../apps/control-plane/src/index.ts) | Node HTTP server `keepAliveTimeout` (strictly greater than Caddy's `60s` upstream keepalive). |
| `HTTP_SERVER_HEADERS_TIMEOUT_MS` | `66s` (`66_000` ms) | [`apps/control-plane/src/index.ts`](../apps/control-plane/src/index.ts) | Node HTTP server `headersTimeout` (strictly greater than `keepAliveTimeout`). |
| Caddy `transport http { keepalive }` | `60s` | [`deploy/Caddyfile`](../deploy/Caddyfile) | Kept strictly below Node's `65s` `keepAliveTimeout` (`caddy:2.11-alpine`) to prevent `502` connection-close races. |
| Caddy `flush_interval` (`/api/nodes/*/backup`) | `-1` (unbuffered) | [`deploy/Caddyfile`](../deploy/Caddyfile) | Disables proxy response buffering for streaming `.tar.gz` node backups. |
| Caddy `flush_interval` (`/v1/stream`) | `-1` (unbuffered) | [`deploy/Caddyfile`](../deploy/Caddyfile) | Disables proxy response buffering for Server-Sent Events. The control plane sets `Cache-Control: no-cache, no-transform` on the stream response. |
| Caddy `encode` scope | `@compressible not path /v1/stream /api/nodes/*/backup`, then `encode @compressible zstd gzip` | [`deploy/Caddyfile`](../deploy/Caddyfile) | Compression applies to every path except the SSE stream and node backups, so Caddy never compresses or buffers those two responses. |
| Caddy `request_body { max_size }` | `3MB` | [`deploy/Caddyfile`](../deploy/Caddyfile) | Exceeds `MAX_RPC_BODY_BYTES` (`2,237,632` bytes) so oversized requests reach the control plane and return structured HTTP `413` / JSON-RPC `-32095` errors. |
| Control-plane `stop_grace_period` | `60s` | [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) | Gives in-flight `docker stop -t 30` and key seal/unseal operations time to finish on redeploy. |
| Control-plane Docker `HEALTHCHECK` | `interval: 15s`, `timeout: 5s`, `start_period: 20s`, `retries: 5` | [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) | Polls `http://127.0.0.1:8080/health`; Caddy's `depends_on` waits for `service_healthy`. |

### Operational caveats

#### Cold-boot and unseal latency

Real `parano1d v2.1.0` containers take about 46s locally and 60 to 90s on a VPS to finish cold boot, unseal, and bind RPC. Initial `wallet.key` creation alone accounts for roughly 25 to 50s of that time. Status endpoints return partial or null fields while initialization is still running.

#### Why TCP-only probes against `:9602` are invalid

In [`docker/parano1d-node/entrypoint.sh`](../docker/parano1d-node/entrypoint.sh), `parano1d` runs with `--rpc-listen 127.0.0.1:9601` (loopback only) while `socat` starts in parallel on `0.0.0.0:9602` and forwards to `127.0.0.1:9601`. Because `socat` binds and accepts TCP connections on `:9602` before `parano1d` binds `127.0.0.1:9601`, a TCP-only health check against `:9602` gives a false positive and immediately drops when forwarded. Check readiness with JSON-RPC (`paranoid_getChainInfo`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`) or `parano1d-cli --json status`.

#### Shared pool routing gate

In [`apps/control-plane/src/shared-pool/pool.ts`](../apps/control-plane/src/shared-pool/pool.ts), Docker-managed pool containers are named `parano1d-shared-pool-<n>` with volumes `noid-shared-pool-<n>`. A pool node is marked `healthy` and routable only when it is reachable, has `peers >= 1` (`SHARED_POOL_MIN_PEERS`), has `highestTip - tipHeight <= 2` (`SHARED_POOL_MAX_TIP_LAG_BLOCKS`), and has `synced !== false`. If container creation fails at startup, the control plane logs a warning and continues booting so the API stays reachable.

#### Webhook cursor persistence

The SQLite store (`AUTH_MODE=local-test`) advances the cursor monotonically: `setCursor` upserts with `last_seq = MAX(webhook_cursor.last_seq, excluded.last_seq)`, and only updates `updated_at` when the new value is not lower. The Supabase store's `setCursor` is currently an unconditional upsert on `webhook_cursor (id)`, so a lower value overwrites a higher one. This is safe with a single control-plane instance, which is the supported deployment. Running several control-plane replicas against one Supabase project needs a monotonic update first (an RPC, or an update that uses `GREATEST(last_seq, new_value)`).

#### Streaming backups and CPU isolation

Full backups (`?include_wallet=1`) exclude `mdbx.dat`, `mdbx.lck`, and snapshot staging directories (`BACKUP_FULL_EXCLUDES`) because chain state resyncs from snapshots. For active nodes, uncompressed tar streams out of the container and compresses on the host at gzip level 1 so compression does not compete with `parano1d` inside its `1`-CPU quota. For suspended nodes, `wallet.key.enc` and `p2p_identity.key.enc` are decrypted in memory directly into the outgoing gzip stream without writing plaintext keys to disk.

## 5. Production setup flow

These steps match [`deploy/vm-setup.sh`](../deploy/vm-setup.sh), [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml), and [`deploy/Caddyfile`](../deploy/Caddyfile).

### 1. Provision the VM and cloud firewall

Provision an `x86_64` Ubuntu 24.04 LTS VM with SSE4.1 and PCLMULQDQ and configure your host/provider firewall to allow only `22/tcp` (SSH), `80/tcp`, `443/tcp`, and `443/udp` (Caddy). Keep ports `8080`, `9601`, and `9602` private.

Point your DNS `A` record (`DOMAIN`) to the VM's external IP before starting Caddy so Let's Encrypt ACME validation succeeds.

### 2. Apply Supabase migrations

Run [`001_init.sql`](../supabase/migrations/001_init.sql), [`002_shared_api_keys.sql`](../supabase/migrations/002_shared_api_keys.sql), [`003_rpc_allowed_origins.sql`](../supabase/migrations/003_rpc_allowed_origins.sql), and [`004_webhooks.sql`](../supabase/migrations/004_webhooks.sql) in order against your Supabase Postgres database.

### 3. Configure `deploy/.env`

On the VM, copy [`deploy/.env.example`](../deploy/.env.example) to `deploy/.env`, set mode `0600`, and fill in the production values:

```bash
cp deploy/.env.example deploy/.env
chmod 0600 deploy/.env
```

[`deploy/vm-setup.sh`](../deploy/vm-setup.sh) validates these required fields:

- `DOMAIN` (non-placeholder public hostname)
- `TLS_EMAIL` (non-placeholder Let's Encrypt email)
- `AUTH_MODE=supabase`
- `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- `ENCRYPTION_MASTER_KEY` (`openssl rand -base64 32`)

Also recommended: `ALLOWED_ORIGINS` (your hosted Clause IDE origin, with no trailing slash) and `ADMIN_API_KEY` (`openssl rand -base64 32`).

### 4. Run setup and start the stack

Run the idempotent setup script:

```bash
./deploy/vm-setup.sh
```

[`deploy/vm-setup.sh`](../deploy/vm-setup.sh) runs these steps in order:

1. Installs Docker Engine and the Docker Compose plugin if they are missing.
2. Creates `deploy/.env` (`0600`) from [`deploy/.env.example`](../deploy/.env.example) if it does not exist yet.
3. Builds `PARANO1D_IMAGE` (default `noid-cloud/parano1d-node:v2.1.0`) from [`docker/parano1d-node/`](../docker/parano1d-node/Dockerfile) with `--build-arg PARANO1D_VERSION=v2.1.0`.
4. Runs `docker run --rm --entrypoint parano1d <PARANO1D_IMAGE> --check-hardware` and aborts unless `NODE READY` is printed.
5. Configures UFW (`default deny incoming`, `default allow outgoing`, allowing only `22/tcp`, `80/tcp`, `443/tcp`, and `443/udp`).
6. Validates required values in `deploy/.env`, exiting non-zero with a checklist if any required value is missing or still a placeholder.
7. Builds and starts the stack with `docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env up -d --build`.

### 5. Network topology and verification

Container isolation in [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) and [`deploy/Caddyfile`](../deploy/Caddyfile) separates the stack by network:

- `caddy` (`caddy:2.11-alpine`) publishes `80:80`, `443:443`, and `443:443/udp`, and attaches only to the `proxy` bridge network so it never shares a network with tenant containers. It terminates TLS, enables `zstd` and `gzip` for all paths except `/v1/stream` and `/api/nodes/*/backup`, sets security headers (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, and strips `Server`), enforces the `3MB` request body limit, streams `/api/nodes/*/backup` and `/v1/stream` with `flush_interval -1`, and proxies to `control-plane:8080` with `transport http { keepalive 60s }`.
- `control-plane` ([`deploy/Dockerfile.control-plane`](../deploy/Dockerfile.control-plane)) exposes `8080` internally with no host ports, mounts `/var/run/docker.sock` and `control_plane_data:/data`, and joins both `proxy` and `noid-cloud-net`.
- Tenant and shared-pool containers (`parano1d-<nodeId>` and `parano1d-shared-pool-<n>`) attach to `noid-cloud-net` (a standard non-internal bridge for outbound P2P `:9600`) with no published host ports. Only `control-plane` can reach them at `<container-ip>:9602`.

Verify deployment health:

```bash
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env ps
curl -fsS "https://${DOMAIN}/health"
```

`GET /health` returns HTTP `200` with `{"status":"ok","db":"ok","hardwareCheck":"pass",...}` when healthy, or HTTP `503` if database connectivity fails (`db: "error"`) or the hardware gate fails (`hardwareCheck: "fail"`).

### 6. Post-deploy verification

Run these checks after the stack is live. They are not part of `vm-setup.sh`.

#### Supabase Postgres parity check

After `control-plane` points at the live Supabase project with `004_webhooks.sql` applied, create a webhook through the API, send a test ping, then restart the `control-plane` container. Confirm that reads and writes by `service_role` on `secret_enc`, the delivery rows, and `webhook_cursor` (`id = 'default'`) complete with no RLS or column-grant errors in the control-plane logs, and that the cursor value is still present after the restart.

#### Live Caddy flush check

`caddy validate` checks syntax only. It does not show runtime buffering. With a shared API key, run:

```bash
curl -N -H "Authorization: Bearer pyl_sk_..." "https://${DOMAIN}/v1/stream"
```

`: keepalive` comments and the first live block event should print as they arrive. If output is delayed or arrives in bursts, check for proxy or compression buffering in front of the control plane.
