# Pylon

Pylon is a multi-tenant RPC gateway and node-as-a-service (NaaS) platform for Parano1d (`v2.1.0`). It runs an authenticated Shared RPC Pool, isolated Dedicated Nodes, a SQLite-backed chain indexer, a Server-Sent Events stream, and signed webhooks.

## Endpoints at a glance

| Endpoint | Purpose | Auth |
| :--- | :--- | :--- |
| `POST /v1/rpc` | Shared mainnet RPC pool (`42`-method allowlist, round-robin failover) | `Bearer pyl_sk_<secret>` |
| `POST /rpc/:nodeId` | Dedicated single-tenant node (`6`-method denylist, billing gate) | `Bearer <node-token>` |
| `GET /v1/indexer/*`, `POST /v1/indexer/receipts/verify` | Authenticated indexed chain reads and receipt verification | `Bearer pyl_sk_<secret>` |
| `GET /v1/stream` | Authenticated Server-Sent Events stream of indexer events | `Bearer pyl_sk_<secret>` |
| `GET/POST/PATCH/DELETE /api/webhooks*` | Manage HMAC-signed webhook subscriptions and inspect deliveries | User session (`userAuth`) |
| `GET /api/public/indexer/*`, `POST /api/public/indexer/receipts/verify` | Public status, proof lookup, and receipt verification for the console | None (IP rate limited) |

## Why I built this

Building on Parano1d currently means spinning up and maintaining your own node before you can write any application code. If you are working on a frontend, a mobile client, or trying the chain for the first time, you end up spending your first weekend on server ops: keeping nodes synced, locking down RPC ports, and babysitting uptime.

Pylon sits in front of `parano1d` containers and takes care of hosting, auth, origin restrictions, failover, and chain indexing so app developers can call an HTTPS endpoint and get on with their work.

## How it works

### Container isolation and lossless JSON-RPC forwarding

Inside each node container, `parano1d v2.1.0` binds to `127.0.0.1:9601` and rejects browser `Origin` headers with HTTP `403`. To let the control plane reach nodes without exposing them on the host, an internal `socat` forwarder listens on `0.0.0.0:9602` over a private Docker bridge with no published host ports.

Before forwarding a request upstream, the control plane strips browser `Origin` and gateway `Authorization` headers, rejects duplicate JSON object keys, caps request bodies at `2,237,632` bytes, and caps batches at `20` calls. It parses the JSON only to validate the JSON-RPC 2.0 envelope and method names, then forwards the raw UTF-8 request and response bodies verbatim. Skipping re-serialization means unsigned 64-bit integers (`u64`) above `2^53 - 1` never get rounded by JavaScript's `Number` type.

Gateway errors use codes `-32091` through `-32099` (`PYLON_RPC_ERROR_CODES`), which sit outside upstream error ranges. Standard JSON-RPC 2.0 codes (`-32700`, `-32600`, `-32601`, `-32602`, `-32603`) stay unchanged, and `parano1d` / `noid_rpc` codes (`-32000..-32003`, `-32011`, `-32041`) pass through untouched.

### Shared RPC pool (`/v1/rpc`)

Shared mainnet traffic goes through `POST /v1/rpc` using `pyl_sk_` Bearer API keys. Each key supports up to `10` exact `allowedOrigins` (or wildcard `*` when left empty), a fail-closed `42`-method allowlist, and a batch-weighted sliding-window rate limit (`120` RPM by default). On transport errors or HTTP `502`, `503`, or `504`, the gateway retries once against a different healthy pool node.

### Dedicated nodes (`/rpc/:nodeId`)

Dedicated Nodes run at `POST /rpc/:nodeId` as single-tenant containers (`1 vCPU` and `2 GiB RAM` by default). Each node gets its own Bearer token, per-node `allowedOrigins`, a `6`-method denylist blocking process control and mining calls, and HTTP `402` suspension gating. When a node is suspended, `wallet.key` and `p2p_identity.key` are sealed with AES-256-GCM at rest and unsealed when the node returns to active service.

### Indexer and SSE stream (`/v1/indexer/*`, `/v1/stream`)

`apps/indexer` (`@noid-cloud/indexer`) is a companion Hono service backed by SQLite in WAL mode. It listens on `0.0.0.0:8090` by default, pulls chain data from `INDEXER_RPC_URLS`, stores it at `INDEXER_DB_PATH` (default `/data/indexer.db`), and serves `/health`, `/status`, `/events`, `/stream`, `/blocks`, `/blocks/:heightOrHash`, `/tx/:txid`, `/txs`, `/contracts/openings/:txidOrOpeningHash`, `/mempool`, `/proof/:query`, and `POST /receipts/verify`.

When `INDEXER_URL` is configured, the control plane mounts authenticated read proxies under `/v1/indexer/*`, public console routes under `/api/public/indexer/*`, and the SSE stream at `GET /v1/stream`.

`GET /v1/stream` proxies the indexer's `/stream` endpoint using `pyl_sk_` Bearer auth and forwards only `since_seq`, `types`, and `raw_ints` query parameters plus `Last-Event-ID`. Browser `EventSource` cannot send an `Authorization` header (requests fail with HTTP `401`), so clients should use `fetch()` streaming with `Accept: text/event-stream`. The web console generates a working snippet via `buildStreamFetchSnippet`, and CORS preflight allows `Last-Event-ID`.

### Webhooks (`/api/webhooks`)

Authenticated users manage webhook subscriptions at `/api/webhooks` (list, create, update, delete, `/:id/deliveries`, and `/:id/test`). When `INDEXER_URL` is set, a background worker polls `${INDEXER_URL}/events` every `5s` (`100` events per fetch) with lossless `u64` JSON parsing and persists its sequence position in `webhook_cursor`.

Deliveries are signed with HMAC-SHA256 using `whsec_` secrets (stored encrypted as `secret_enc`) and send `X-Pylon-Signature`, `X-Pylon-Event-Id`, `X-Pylon-Event-Type`, and `X-Pylon-Timestamp`. Each delivery gets up to `6` total attempts (`5` retries with backoff from `10s` to `2h` before moving to `dead`), and a subscription automatically pauses after `10` consecutive failures.

### Hardware checks, shutdowns, and proxy tuning

Startup fails closed: `parano1d --check-hardware` must exit `0` and print `NODE READY` before the control plane binds HTTP or a node container starts. On shutdown, node containers receive `docker stop -t 30`, the indexer gets `stop_grace_period: 30s`, and the control plane gets `stop_grace_period: 60s` so MDBX and in-flight lifecycle operations can finish cleanly.

In front of Node, Caddy's `60s` upstream keepalive stays strictly below Node's `65s` `keepAliveTimeout` (`headersTimeout: 66s`) to avoid `502` connection-close races. Caddy also disables response buffering and compression for `/v1/stream` and `/api/nodes/*/backup`.

## Repo layout

| Directory | Contents |
| :--- | :--- |
| `packages/shared` | `@noid-cloud/shared`: contract types, `PYLON_RPC_ERROR_CODES` (`-32091..-32099`), `SHARED_RPC_ALLOWLIST` (`42` methods), `BLOCKED_RPC_METHODS` (`6` methods), origin and payload validation, duplicate-key scanner, and lossless `u64` helpers. |
| `apps/control-plane` | `@noid-cloud/control-plane`: Hono HTTP API, Supabase Postgres and `local-test` SQLite repositories, AES-256-GCM encryption and key sealing, Docker provisioner, shared-pool manager, webhook worker, and the `/v1/rpc`, `/rpc/:nodeId`, `/v1/indexer/*`, and `/v1/stream` gateways. |
| `apps/indexer` | `@noid-cloud/indexer`: SQLite WAL indexer service with capture loops and a Hono read API, packaged via `apps/indexer/Dockerfile.indexer`. |
| `apps/web` | `@noid-cloud/web`: static SvelteKit 5 and Tailwind v4 developer console (`Overview`, `RPC API`, `Dedicated Node`, `Playground`, `Plans & Billing`). |
| `docker/parano1d-node` | `parano1d v2.1.0` x86-64 `Dockerfile` (verified against `SHA256SUMS` and pinned SHA-256) and `entrypoint.sh` (`--check-hardware` gate, `127.0.0.1:9601` loopback RPC, `0.0.0.0:9602` internal `socat` forwarder). |
| `deploy` | Production `Dockerfile.control-plane`, `Caddyfile`, `docker-compose.prod.yml`, `.env.example`, and idempotent `vm-setup.sh`. |
| `supabase/migrations` | Ordered Postgres migrations: `001_init.sql` (nodes, metrics, billing, RLS, column grants), `002_shared_api_keys.sql` (shared API keys), `003_rpc_allowed_origins.sql` (per-key and per-node `allowed_origins`), and `004_webhooks.sql` (subscriptions, deliveries, cursor). |
| `tests/e2e` | Playwright suite running in `AUTH_MODE=local-test` against an ephemeral in-memory `parano1d v2.1.0` RPC stub (`v210-rpc-stub.ts`). Set `E2E_REAL_NODE_IMAGE` to run real Docker Dedicated Node specs. |
| `docs` | Reference docs for the RPC gateway contract (`rpc-contract.md`) and production deployment (`deployment.md`). |

## Local development

Prerequisites: Node.js `>= 22`, `pnpm`, and Docker. Building or running the `parano1d v2.1.0` node image requires an `x86_64` machine with `SSE4.1` and `PCLMULQDQ`.

### Install, typecheck, test, and build

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### Build the `parano1d v2.1.0` node image

At startup, the control plane runs `parano1d --check-hardware` against `PARANO1D_IMAGE` (default `noid-cloud/parano1d-node:local`) and aborts unless stdout contains `NODE READY`:

```bash
docker build -t noid-cloud/parano1d-node:local docker/parano1d-node
docker run --rm --entrypoint parano1d noid-cloud/parano1d-node:local --check-hardware
```

### Run Playwright E2E tests

Build the workspace first with `pnpm build`. The default run starts the control plane in `AUTH_MODE=local-test` against an in-memory `parano1d v2.1.0` stub on `SHARED_POOL_URLS`. Real Docker Dedicated Node specs are skipped unless `E2E_REAL_NODE_IMAGE` is set:

```bash
# Offline specs (in-memory v2.1.0 RPC stub; skips real Docker Dedicated Node specs)
pnpm test:e2e

# Include real Docker Dedicated Node lifecycle specs
E2E_REAL_NODE_IMAGE=noid-cloud/parano1d-node:local pnpm test:e2e
```

## Documentation

- [RPC contract](docs/rpc-contract.md): Shared Pool (`/v1/rpc`), Dedicated Nodes (`/rpc/:nodeId`), SSE streaming (`/v1/stream`), indexer proxy routes, webhooks, `allowedOrigins`, method policies, `-32091..-32099` error codes, rate limits, failover, and lossless `u64` forwarding.
- [Deployment and operations](docs/deployment.md): Host prerequisites, Supabase migrations, environment variables, timeout and keepalive tuning, operational caveats, and the production VM setup flow.
