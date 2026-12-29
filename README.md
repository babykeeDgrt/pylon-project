# Pylon

**Pylon** is a standalone multi-tenant node-as-a-service (NaaS) platform for [Parano1d](https://github.com/ignotusnemo/parano1d) (`v2.1.0`). Each user gets one dedicated single-tenant container (`1 vCPU`, `2 GiB RAM`, zero published host ports) behind a CORS-enabled JSON-RPC gateway with per-node bearer authentication.

## Architecture and security model

```text
[Browser / Clause IDE / dApp]
        │  HTTPS + CORS
        │  /api/*  -> User JWT (Supabase Auth or local-test session)
        │  /rpc/*  -> Per-node RPC Bearer token
        ▼
[Caddy TLS Proxy (:80/:443)] ──(proxy net)──▶ [Hono Control Plane + RPC Gateway (:8080)]
                                                        │
                     ┌──────────────────────────────────┴──────────────────────────────────┐
                     ▼                                                                     ▼
       [Supabase Auth & Postgres]                                           [Docker Engine (noid-cloud-net)]
       (or local SQLite in local-test)                                      ├── parano1d-<id> (1 vCPU, 2 GiB, no host ports)
       RLS, 1 live node per user,                                           └── parano1d-<id> (1 vCPU, 2 GiB, no host ports)
       AES-256-GCM encrypted_meta
```

Tenant containers publish no host ports. Only Caddy binds `80/tcp`, `443/tcp`, and `443/udp`, while the control plane listens on internal port `8080`. Caddy stays on the `proxy` network and never joins `noid-cloud-net`.

Inside each tenant container, `parano1d` binds RPC to `127.0.0.1:9601` and `socat` forwards `0.0.0.0:9602` on `noid-cloud-net` so the control plane can reach `<container-ip>:9602`. The `noid-cloud-net` bridge is non-internal so real `parano1d` nodes keep outbound P2P connectivity on port `9600`.

Cold-booting or unsealing a real `parano1d v2.1.0` container takes roughly **46–47s locally** (expect **60–90s on a VPS**) before `127.0.0.1:9601` starts serving RPC. Because `entrypoint.sh` starts `socat` immediately alongside `parano1d`, TCP-only connect probes against `:9602` succeed prematurely and are **invalid** readiness checks — callers must poll HTTP JSON-RPC (e.g. `paranoid_getContractProtocol`) instead.

Before allowing node creation, the control plane runs `parano1d --check-hardware` and waits for `NODE READY` on stdout (`SSE4.1` and `PCLMULQDQ` on x86-64, or `NEON` and `PMULL` on ARM64).

### Auth and database

Production uses Supabase Auth (email/password plus Google and GitHub OAuth) and Supabase Postgres defined in [`supabase/migrations/001_init.sql`](supabase/migrations/001_init.sql), [`supabase/migrations/002_shared_api_keys.sql`](supabase/migrations/002_shared_api_keys.sql), and [`supabase/migrations/003_rpc_allowed_origins.sql`](supabase/migrations/003_rpc_allowed_origins.sql):

- `public.nodes`, `public.node_metrics`, and `public.billing_events` enable Row Level Security (RLS). Read policies use `to authenticated` with `(select auth.uid())`, and `anon` / `public` have no access.
- Column-level grants withhold `container_id`, `volume_name`, `internal_host`, `token_hash`, and `encrypted_meta` from client roles. All writes go through the control plane using `service_role`.
- A partial unique index (`nodes_one_live_per_user_idx` on `(user_id) where status <> 'deleted'`) limits each user to one live node while retaining terminated rows so a user can deploy again after deleting a node.

For local CI and Playwright E2E runs, `AUTH_MODE=local-test` switches auth and storage to a local SQLite database (`node:sqlite`) and enables `/api/auth/*`.

### Encryption and dormant key sealing

The control plane requires a 32-byte `ENCRYPTION_MASTER_KEY` (64-char hex, base64, or base64url) and never exposes it to browsers, tenant containers, or Postgres.

- Database metadata (`nodes.encrypted_meta`) is encrypted with AES-256-GCM before storage.
- When a node moves to `suspended`, the control plane stops the container, reads `/data/wallet.key` and `/data/p2p_identity.key`, writes AES-256-GCM envelopes to `wallet.key.enc` and `p2p_identity.key.enc`, verifies decryption, and securely removes the plaintext key files from the volume.
- Requesting `GET /api/nodes/:id/backup?include_wallet=1` while `suspended` decrypts those `.enc` entries in memory while streaming the `.tar.gz` archive, leaving plaintext keys off disk.
- Reactivating a suspended node restores `wallet.key` and `p2p_identity.key`, removes the `.enc` files, and restarts the container.

### Billing lifecycle

Nodes move through three main lifecycle states (after initial `provisioning`):

1. `active`: container running, `/rpc/:nodeId` accepts requests with the per-node RPC bearer token, `paid_until` tracks the end of the current paid period (`PAID_PERIOD_DAYS=30`).
2. `suspended`: container stopped, `/rpc/:nodeId` returns HTTP `402` (`Node suspended: payment required`) after verifying the bearer token, wallet and P2P keys are sealed on disk, and backups stay available.
3. `deleted`: after `SUSPENDED_GRACE_DAYS=7` in `suspended` (or on user termination), the container and Docker volume are removed and `/rpc/:nodeId` returns uniform HTTP `401` (`-32091`).

### RPC gateway

`POST /rpc/:nodeId` fails closed:

- Checks CORS against `ALLOWED_ORIGINS` and verifies the per-node bearer token's SHA-256 hash using `crypto.timingSafeEqual` before checking suspension state.
- Returns HTTP `402` when the node is `suspended` or past `paid_until`.
- Allows `parano1d v2.1.0` JSON-RPC methods (chain, mempool, wallet, ABI 3 contracts, and native finance methods such as `paranoid_prepareNativeIntent` and `paranoid_submitTxIntent`) except the 6-method denylist below, which returns `403`.
- Supports JSON-RPC batch arrays of up to `20` calls. Empty (`[]`) and oversized (`> 20`) batches return `400`. If any item in a batch calls a blocked method, the entire batch returns `403`.
- Caps request bodies at `2,237,632` bytes (`413`), sets a `30s` upstream timeout, and uses `redirect: "manual"`.
- Forwards and returns raw JSON bodies verbatim without re-serializing them, preserving `u64` values larger than `2^53 - 1`.
- Rate limits requests to `120/min` on `/rpc/:nodeId`, `30/min` on `/api/nodes*`, and `5/hr` on `POST /api/nodes`.

Blocked JSON-RPC methods:

| Category | Methods |
| :--- | :--- |
| Process control (2) | `stop`, `paranoid_stop` |
| Mining (4) | `getBlockTemplate`, `submitBlock`, `paranoid_getBlockTemplate`, `paranoid_submitBlock` |

Pylon gateway JSON-RPC error codes (`PYLON_RPC_ERROR_CODES`, disjoint from upstream `parano1d` / `noid_rpc` codes `-32000..-32003`, `-32011`, and `-32041`, which pass through verbatim):

| Code | Constant | HTTP Status | Meaning |
| :--- | :--- | :--- | :--- |
| `-32091` | `UNAUTHORIZED` | `401` | Missing, invalid, or revoked bearer token / API key, or unknown/deleted node. |
| `-32092` | `PAYMENT_REQUIRED` | `402` | Node is `suspended` or past `paid_until`. |
| `-32093` | `FORBIDDEN_METHOD` | `403` | Blocked or non-allowlisted JSON-RPC method (single or batch). |
| `-32094` | `ORIGIN_DENIED` | `403` | Missing or disallowed `Origin` header for the key or gateway CORS policy. |
| `-32095` | `PAYLOAD_TOO_LARGE` | `413` | Request body exceeds `2,237,632` bytes. |
| `-32096` | `RATE_LIMITED` | `429` | Rate limit exceeded. |
| `-32097` | `NODE_UNAVAILABLE` | `503` | Node is inactive/provisioning, `internalHost` is missing/unsafe, or no healthy shared pool nodes are available. |
| `-32098` | `UPSTREAM_ERROR` | `502` | Upstream fetch failure, redirect, oversized/stream error, or invalid UTF-8 response. |
| `-32099` | `UPSTREAM_TIMEOUT` | `504` | Upstream RPC request timed out. |

Standard JSON-RPC 2.0 protocol error codes (`JSON_RPC_ERROR_CODES`: `-32700`, `-32600`, `-32601`, `-32602`, `-32603`) remain unchanged.

### API surface

| Endpoint | Auth | Purpose |
| :--- | :--- | :--- |
| `GET /health` | None | Control-plane health, database status, hardware check result, and active capacity. |
| `GET /api/config` | None | Public runtime config (`authMode`, `supabaseUrl`, `supabaseAnonKey`, `suspendedGraceDays`, `planSpec`). Never returns secrets. |
| `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout` | None / local session | Local test auth routes. Returns `404` when `AUTH_MODE=supabase`. |
| `GET /api/account` | User JWT | Returns `{ user, node, billingEvents }` using a safe public node summary. |
| `GET /api/nodes/current` | User JWT | Returns the caller's live node summary or `null`. |
| `POST /api/nodes` | User JWT | Provisions the caller's dedicated node (`201`). Returns `409` if the user already has a live node. |
| `GET /api/nodes/:id/status` | User JWT | Live chain height, peer count, sync state, `paidUntil`, `suspendedAt`, `wallet`, and RPC `metrics` (works while `active`, `provisioning`, or `suspended`). |
| `POST /api/nodes/:id/rotate-token` | User JWT | Rotates the per-node RPC bearer token atomically. Old token immediately returns `401`. Returns `402` while `suspended`. |
| `GET /api/nodes/:id/logs?tail=100` | User JWT | Redacted container logs with ANSI stripped (`tail` clamped to `1..200`). Returns `503` while `suspended`. |
| `GET /api/nodes/:id/backup` | User JWT | Streams a `.tar.gz` state archive (excludes key files by default). Add `?include_wallet=1` to include `wallet.key` and `p2p_identity.key` (decrypted in memory if `suspended`). |
| `DELETE /api/nodes/:id` | User JWT | Terminates the node, removes the container and volume, and marks the row `deleted`. |
| `POST /api/admin/nodes/:id/extend` | `ADMIN_API_KEY` | Extends `paid_until` (default `PAID_PERIOD_DAYS`) and reactivates a suspended node (unsealing keys). Returns `503` if `ADMIN_API_KEY` is unset. |
| `POST /api/admin/nodes/:id/suspend` | `ADMIN_API_KEY` | Stops a node immediately, seals wallet and P2P keys, and sets status to `suspended`. Returns `503` if `ADMIN_API_KEY` is unset. |
| `POST /rpc/:nodeId` | Per-node RPC token | Authenticated CORS JSON-RPC gateway to the tenant container. |

Cross-tenant requests to `/api/nodes/:id/*` return `404`.

### Web console

The static SvelteKit console (`apps/web`) includes `/login`, `/register`, and a 5-tab node console:

1. **Overview & Connect** presents telemetry (block height, peers, sync state, paid until), RPC URL, masked bearer token, two-step token rotation, and copyable `curl` and TypeScript `fetch` snippets.
2. **Node Wallet & Backup** shows the deposit address, exact `NOID` and `μNOID` balances (formatted with `BigInt`), ABI 3 funding guidance, and `.tar.gz` backup downloads with the opt-in `?include_wallet=1` toggle (stays enabled while `suspended`).
3. **RPC Playground** runs raw JSON-RPC requests and batches with presets (`getContractProtocol`, `getChainInfo`, `prepareNativeIntent`, `Batch (2 calls)`) and a lossless response viewer.
4. **Logs & Metrics** displays per-node RPC counts and a refreshable redacted log tail (`50`, `100`, or `200` lines).
5. **Billing & Settings** shows plan details, billing status and events, payment rail placeholders (`Pay with NOID` and `Pay with Card`, disabled until live), and the Danger Zone two-step **Terminate Node** flow.

## Repository layout

```text
.
├── .env.example                 # Root env template (local dev and reference)
├── apps/
│   ├── control-plane/           # Hono API, Supabase/SQLite stores, AES-256-GCM sealing, Docker provisioner, RPC gateway
│   └── web/                     # SvelteKit 5 + Tailwind v4 console (static adapter)
├── deploy/                      # Production Dockerfile, Caddyfile, Compose file, .env.example, GCP setup script
├── docker/
│   └── parano1d-node/           # Real parano1d v2.1.0 image and entrypoint
├── packages/
│   └── shared/                  # Shared TypeScript types, RPC denylist, validation, constants
├── supabase/
│   └── migrations/
│       ├── 001_init.sql                # Postgres schema, partial unique index, RLS policies, column grants
│       ├── 002_shared_api_keys.sql     # Shared-pool API keys table & policies
│       └── 003_rpc_allowed_origins.sql # Per-key / per-node RPC allowed origins column
└── tests/
    └── e2e/                     # Playwright end-to-end suite
```

## Local development

Requirements: Node.js `>= 22` (Node 24 recommended), `pnpm`, and Docker.

### Install, build, typecheck, and unit test

```bash
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

### Build the Parano1d image

The `parano1d` `v2.1.0` image downloads the x86-64 release binary and verifies it against `SHA256SUMS`:

```bash
docker build -t noid-cloud/parano1d-node:local docker/parano1d-node
docker run --rm --entrypoint parano1d noid-cloud/parano1d-node:local --check-hardware
# Expected final line: NODE READY
```

### Run locally in `local-test` mode

After `pnpm -r build`, build the real `parano1d` `v2.1.0` image above (startup runs `parano1d --check-hardware` and fails closed without `NODE READY`), then start the control plane with the built dashboard:

```bash
AUTH_MODE=local-test \
PARANO1D_IMAGE=noid-cloud/parano1d-node:local \
ENCRYPTION_MASTER_KEY="$(openssl rand -base64 32)" \
ADMIN_API_KEY="$(openssl rand -base64 32)" \
STATIC_DIR=apps/web/build \
DATABASE_PATH=./data/noid-cloud.db \
ALLOWED_ORIGINS=http://127.0.0.1:5173,http://127.0.0.1:8080 \
pnpm --filter @noid-cloud/control-plane start
```

Open `http://127.0.0.1:8080` and register an account. For frontend hot reload, run `pnpm --filter @noid-cloud/web dev` in a second terminal.

### End-to-end tests

The Playwright suite runs in `AUTH_MODE=local-test` against an ephemeral in-memory `parano1d v2.1.0` JSON-RPC stub for offline shared-pool `/v1/rpc`, auth, API key, allowed-origin, and Playground coverage. Dedicated Node Docker lifecycle specs (real container logs, backup exports, suspension/reactivation, and termination) are opt-in and gated behind `E2E_REAL_NODE_IMAGE`:

```bash
# Offline specs (in-memory v2.1.0 RPC stub; skips real Docker Dedicated Node specs)
pnpm test:e2e

# Include real Docker Dedicated Node lifecycle specs
E2E_REAL_NODE_IMAGE=noid-cloud/parano1d-node:local pnpm test:e2e
```

## Connecting Clause IDE

1. Add your Clause IDE origin to `ALLOWED_ORIGINS` without a trailing slash (for example `https://clause.example.com`).
2. Sign in to **Pylon**, deploy a dedicated node, and copy the RPC URL and bearer token from **Overview & Connect** (tokens are stored hash-only; rotate if you open a new browser session).
3. Configure Clause with `<rpcUrl>` and header `Authorization: Bearer <token>`.

```bash
curl -sS -X POST "${RPC_URL}" \
  -H "Authorization: Bearer ${NODE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}'
```

## Environment variables

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `AUTH_MODE` | `supabase` | `supabase` for production; `local-test` for local CI/E2E only. |
| `SUPABASE_URL` | unset | Supabase project URL (required when `AUTH_MODE=supabase`). |
| `SUPABASE_ANON_KEY` | unset | Public anon key served to the browser via `/api/config`. |
| `SUPABASE_SERVICE_ROLE_KEY` | unset | Server-only key (bypasses RLS). Required when `AUTH_MODE=supabase`. |
| `ENCRYPTION_MASTER_KEY` | unset | 32-byte AES-256-GCM key (`openssl rand -base64 32`). Required in `supabase` mode and in production. |
| `SUSPENDED_GRACE_DAYS` | `7` | Retention window before suspended nodes are permanently deleted. |
| `PAID_PERIOD_DAYS` | `30` | Default paid period applied on creation and admin extend. |
| `NODE_MEMORY_LIMIT` | `2g` | Docker memory limit per tenant container. |
| `NODE_CPU_LIMIT` | `1` | Docker CPU limit per tenant container. |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Control-plane bind address and port. |
| `DATABASE_PATH` | `./data/noid-cloud.db` | SQLite file path used in `local-test` mode. |
| `STATIC_DIR` | unset | Path to built dashboard (`apps/web/build`). |
| `ALLOWED_ORIGINS` | `http://127.0.0.1:5173,http://127.0.0.1:8787,http://127.0.0.1:4173` | Comma-separated CORS origins (no trailing slashes). |
| `PUBLIC_BASE_URL` | unset | Public base URL used in returned `rpcUrl` values. |
| `ADMIN_API_KEY` | unset | Bearer token required on `/api/admin/nodes/:id/{extend,suspend}` (`503` if unset). |
| `TRUST_PROXY` | `false` | Trust proxy forwarding headers behind Caddy. |
| `TRUSTED_PROXY_HOPS` | unset | Optional number of trusted reverse-proxy hops (`1..20`) when `TRUST_PROXY=true`. |
| `DOCKER_NETWORK` | `noid-cloud-net` | Non-internal bridge network shared with tenant containers. |
| `PARANO1D_IMAGE` | `noid-cloud/parano1d-node:local` | Real `parano1d` container image tag (`:local` default in code/local dev; `deploy/docker-compose.prod.yml` defaults to `noid-cloud/parano1d-node:v2.1.0`). |
| `PARANO1D_NETWORK` | `mainnet` | Network validated by `docker/parano1d-node/entrypoint.sh` (`parano1d v2.1.0` has no `--network` flag and rejects values other than `mainnet`). |
| `MAX_CONCURRENT_NODES` | `5` | Maximum concurrent active tenant containers. |
| `SHARED_POOL_SIZE` | `1` | Shared RPC pool container count (`1` default in code; `2` in `deploy/docker-compose.prod.yml`). |
| `SHARED_POOL_URLS` | unset | Optional comma-separated internal HTTP/HTTPS URLs for externally managed shared pool nodes. |
| `SHARED_POOL_POLL_INTERVAL_MS` | `12000` | Shared pool health/block poll interval in milliseconds (`1000..120000`). |
| `RPC_GATEWAY_PORT` | `9602` | In-container `socat` forwarder port exposed on `DOCKER_NETWORK`. |
| `RPC_UPSTREAM_TIMEOUT_MS` | `30000` | Upstream RPC timeout in milliseconds (`1000..300000`); wired in `deploy/docker-compose.prod.yml`. |
| `RPC_RATE_LIMIT_PER_MIN` | `120` | Rate limit on `/rpc/:nodeId`. |
| `API_NODES_RATE_LIMIT_PER_MIN` | `30` | Rate limit on `/api/nodes*`. |
| `API_CREATE_NODE_RATE_LIMIT_PER_HOUR` | `5` | Rate limit on `POST /api/nodes`. |

## Deploying to Google Cloud Compute Engine with Caddy

### 1. Apply the Supabase migrations

In your Supabase project, apply [`supabase/migrations/001_init.sql`](supabase/migrations/001_init.sql), [`supabase/migrations/002_shared_api_keys.sql`](supabase/migrations/002_shared_api_keys.sql), and [`supabase/migrations/003_rpc_allowed_origins.sql`](supabase/migrations/003_rpc_allowed_origins.sql) in order before starting the stack. Enable Google and/or GitHub OAuth providers if you want social sign-in alongside email and password.

### 2. Create the VM and firewall rule

Choose an x86-64 machine family supporting `SSE4.1` and `PCLMULQDQ` (such as `N2` or `C3`). Expose only `80/tcp`, `443/tcp`, and `443/udp` to the public internet, with SSH restricted to your team:

```bash
export GCP_PROJECT="your-gcp-project-id"
export GCP_ZONE="us-central1-a"

gcloud compute instances create noid-cloud-vm \
  --project="${GCP_PROJECT}" \
  --zone="${GCP_ZONE}" \
  --machine-type="n2-standard-4" \
  --image-family="ubuntu-2404-lts-amd64" \
  --image-project="ubuntu-os-cloud" \
  --boot-disk-size="100GB" \
  --tags="noid-cloud-http"

gcloud compute firewall-rules create noid-cloud-allow-web \
  --project="${GCP_PROJECT}" \
  --allow="tcp:80,tcp:443,udp:443" \
  --target-tags="noid-cloud-http" \
  --description="Allow HTTP/HTTPS/HTTP3 to Caddy only (never 8080, 9601, or 9602)"
```

Point a DNS `A` record for your domain (such as `nodes.yourdomain.com`) at the VM's external IP.

### 3. Configure `deploy/.env` and run setup

On the VM:

```bash
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
# Fill in DOMAIN, TLS_EMAIL, AUTH_MODE=supabase, SUPABASE_URL, SUPABASE_ANON_KEY,
# SUPABASE_SERVICE_ROLE_KEY, ENCRYPTION_MASTER_KEY, ALLOWED_ORIGINS, and ADMIN_API_KEY.

./deploy/gcp-vm-setup.sh
```

`deploy/gcp-vm-setup.sh` is idempotent. It installs Docker Engine and the Compose plugin if missing, builds `noid-cloud/parano1d-node:v2.1.0`, runs `parano1d --check-hardware` and aborts unless stdout contains `NODE READY`, configures UFW for `22/tcp`, `80/tcp`, `443/tcp`, and `443/udp`, verifies required env vars are filled in (without printing secrets), and starts Caddy plus the control plane via `deploy/docker-compose.prod.yml`.

### 4. Operations

```bash
# Status and logs
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env ps
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env logs -f control-plane caddy

# Health check
curl -fsS https://nodes.yourdomain.com/health

# Admin lifecycle operations
curl -fsS -X POST "https://nodes.yourdomain.com/api/admin/nodes/${NODE_ID}/suspend" \
  -H "Authorization: Bearer ${ADMIN_API_KEY}"

curl -fsS -X POST "https://nodes.yourdomain.com/api/admin/nodes/${NODE_ID}/extend" \
  -H "Authorization: Bearer ${ADMIN_API_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"days":30}'

# Rebuild and deploy updates
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env up -d --build
```
