# Pylon

Pylon is a multi-tenant RPC gateway and node-as-a-service (NaaS) platform for Parano1d (`v2.1.0`). It serves an authenticated Shared RPC Pool at `/v1/rpc` and isolated Dedicated Nodes at `/rpc/:nodeId`.

## The problem

Building on Parano1d currently means setting up, hosting, and maintaining your own node before you can write app code. For frontend, mobile, or first-time developers, that puts server ops ahead of shipping a product: keeping nodes synced, securing endpoints, and handling uptime.

## What Pylon solves

- Inside each container, `parano1d v2.1.0` listens on `127.0.0.1:9601` (which rejects browser `Origin` headers with HTTP `403`). An internal `socat` forwarder exposes it on `0.0.0.0:9602` over a private Docker bridge with no published host ports. The control plane strips browser `Origin` and gateway `Authorization` headers, rejects duplicate JSON keys, caps request bodies at `2,237,632` bytes and batches at `20` calls, and forwards raw JSON verbatim so `u64` values above `2^53 - 1` do not lose precision.
- Shared mainnet access goes through `POST /v1/rpc` with `pyl_sk_` Bearer API keys. Keys support up to `10` exact `allowedOrigins` (or wildcard `*` when left empty), a fail-closed `42`-method allowlist, and batch-weighted sliding-window rate limits (`120 rpm` by default). On transport errors or HTTP `502`/`503`/`504`, requests fail over to another healthy pool node.
- Dedicated Nodes run on `POST /rpc/:nodeId` as isolated single-tenant containers (`1 vCPU` and `2 GiB RAM` by default). Each node has per-node Bearer auth, per-node `allowedOrigins`, a `6`-method process and mining denylist, HTTP `402` suspension gating, and AES-256-GCM sealing of `wallet.key` and `p2p_identity.key` during suspend and unseal.
- Gateway rejections use `-32091..-32099` (`PYLON_RPC_ERROR_CODES`), so they do not collide with upstream errors. Standard JSON-RPC 2.0 codes (`-32700`, `-32600`, `-32601`, `-32602`, `-32603`) stay unchanged, and `parano1d` / `noid_rpc` codes (`-32000..-32003`, `-32011`, `-32041`) pass through verbatim.
- Startup runs a fail-closed `parano1d --check-hardware` check and expects `NODE READY`. On shutdown, containers get `docker stop -t 30` and the control plane gets `stop_grace_period: 60s` so MDBX can close cleanly. Caddy's `60s` upstream keepalive stays below Node's `65s` `keepAliveTimeout` (`headersTimeout: 66s`) to avoid `502` races.

## Monorepo layout

| Directory | Contents |
| :--- | :--- |
| `packages/shared` | `@noid-cloud/shared`: TypeScript contract types, `PYLON_RPC_ERROR_CODES` (`-32091..-32099`), `SHARED_RPC_ALLOWLIST` (`42` methods), `BLOCKED_RPC_METHODS` (`6` methods), origin and payload validation, duplicate-key scanner, and lossless `u64` helpers. |
| `apps/control-plane` | `@noid-cloud/control-plane`: Hono HTTP API, Supabase Postgres and `local-test` SQLite repositories, AES-256-GCM metadata encryption and dormant key sealing, Docker provisioner, shared-pool health and routing manager, and the `/v1/rpc` and `/rpc/:nodeId` gateways. |
| `apps/web` | `@noid-cloud/web`: static SvelteKit 5 and Tailwind v4 developer console (`Overview`, `RPC API`, `Dedicated Node`, `Playground`, `Plans & Billing`). |
| `docker/parano1d-node` | `parano1d v2.1.0` x86-64 `Dockerfile` (verified against `SHA256SUMS`) and `entrypoint.sh` (`--check-hardware` gate, `127.0.0.1:9601` loopback RPC, `0.0.0.0:9602` internal `socat` forwarder). |
| `deploy` | Production `Dockerfile.control-plane`, `Caddyfile`, `docker-compose.prod.yml`, `.env.example`, and an idempotent `vm-setup.sh`. |
| `supabase/migrations` | Ordered Postgres migrations: `001_init.sql` (`nodes`, `node_metrics`, `billing_events`, RLS, column grants), `002_shared_api_keys.sql` (`shared_api_keys`), and `003_rpc_allowed_origins.sql` (per-key and per-node `allowed_origins`). |
| `tests/e2e` | Playwright suite running in `AUTH_MODE=local-test` against an ephemeral in-memory `parano1d v2.1.0` RPC stub (`v210-rpc-stub.ts`). Opt in to real Docker Dedicated Node specs with `E2E_REAL_NODE_IMAGE`. |
| `docs` | Reference docs for the RPC gateway contract (`rpc-contract.md`) and production deployment (`deployment.md`). |

## Local development and verification

Requires Node.js `>= 22`, `pnpm`, and Docker. Running the `parano1d v2.1.0` image also needs an x86-64 host with `SSE4.1` and `PCLMULQDQ`.

### Install, typecheck, unit test, and build

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### Build the `parano1d v2.1.0` node image

At startup, the control plane runs `parano1d --check-hardware` against `PARANO1D_IMAGE` (default `noid-cloud/parano1d-node:local`) and exits if stdout does not contain `NODE READY`:

```bash
docker build -t noid-cloud/parano1d-node:local docker/parano1d-node
docker run --rm --entrypoint parano1d noid-cloud/parano1d-node:local --check-hardware
```

### Playwright E2E tests

Run `pnpm build` first. The offline suite runs the built control plane in `AUTH_MODE=local-test` against an ephemeral in-memory `parano1d v2.1.0` stub on `SHARED_POOL_URLS`, skipping real Docker Dedicated Node specs unless `E2E_REAL_NODE_IMAGE` is set:

```bash
# Offline specs (in-memory v2.1.0 RPC stub; skips real Docker Dedicated Node specs)
pnpm test:e2e

# Include real Docker Dedicated Node lifecycle specs
E2E_REAL_NODE_IMAGE=noid-cloud/parano1d-node:local pnpm test:e2e
```

## Docs

- [docs/rpc-contract.md](docs/rpc-contract.md): Gateway contract for Shared Pool (`/v1/rpc`) and Dedicated Node (`/rpc/:nodeId`) auth, per-key and per-node `allowedOrigins`, method allowlist and denylist, `-32091..-32099` error codes, rate limits, failover, and lossless `u64` forwarding.
- [docs/deployment.md](docs/deployment.md): Production deployment and ops, covering environment variables, Supabase migrations, Docker and Caddy setup, keepalive and shutdown tuning, cold-boot and readiness caveats, and VM setup.
- [examples/nft-minter/README.md](examples/nft-minter/README.md): Standalone NFT minter dApp with browser-local WASM proving via `@parano1d/sdk` and the separate standalone `parano1d-prover-wasm` package.
