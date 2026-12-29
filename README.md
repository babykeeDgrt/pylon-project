# Pylon

Pylon is a multi-tenant RPC gateway and node-as-a-service (NaaS) platform for Parano1d (`v2.1.0`). It serves an authenticated Shared RPC Pool at `/v1/rpc` and isolated Dedicated Nodes at `/rpc/:nodeId`.

## The problem

Right now, anyone who wants to build an app on Parano1d has to set up, host, and maintain their own node first. That turns a quick build into a server-management headache, especially for frontend, mobile, or first-time developers who just want to start coding. Instead of shipping products, builders spend time managing servers, keeping nodes synced, and securing endpoints, which slows down onboarding across the ecosystem.

## What Pylon solves

- Each node binds `parano1d v2.1.0` to `127.0.0.1:9601` (which rejects browser `Origin` headers with HTTP `403`) behind an internal `socat` forwarder on `0.0.0.0:9602` over a private Docker bridge with no published host ports. The control plane strips browser `Origin` and gateway `Authorization` headers, rejects duplicate JSON keys, enforces a `2,237,632`-byte body cap and a `20`-call batch cap, and forwards raw JSON bodies verbatim so `u64` values above `2^53 - 1` keep full precision.
- Shared mainnet access runs on `POST /v1/rpc` with `pyl_sk_` Bearer API keys, per-key `allowedOrigins` (up to `10` exact origins, or wildcard `*` when empty), a strict fail-closed `42`-method allowlist, batch-weighted sliding-window rate limits (`120 rpm` default), and automatic retry failover across healthy nodes on transport errors or HTTP `502`/`503`/`504`. Isolated single-tenant Dedicated Nodes run on `POST /rpc/:nodeId` (`1 vCPU`, `2 GiB RAM` default) with per-node Bearer auth, per-node `allowedOrigins`, a `6`-method process and mining denylist, HTTP `402` suspension gating, and AES-256-GCM sealing of `wallet.key` and `p2p_identity.key` on suspend and unseal.
- Gateway rejections use the non-colliding `-32091..-32099` range (`PYLON_RPC_ERROR_CODES`). Standard JSON-RPC 2.0 protocol codes (`-32700`, `-32600`, `-32601`, `-32602`, `-32603`) stay intact, and upstream `parano1d` / `noid_rpc` server error codes (`-32000..-32003`, `-32011`, `-32041`) pass through verbatim.
- Startup runs a fail-closed `parano1d --check-hardware` gate that requires `NODE READY`. Shutdown gives MDBX clean grace time via `docker stop -t 30` on node containers and `stop_grace_period: 60s` on the control plane, while Caddy's `60s` upstream keepalive sits strictly below Node's `65s` `keepAliveTimeout` (`headersTimeout: 66s`) to prevent `502` races.

## Monorepo layout

| Directory | Contents |
| :--- | :--- |
| `packages/shared` | `@noid-cloud/shared` package containing shared TypeScript contract types, `PYLON_RPC_ERROR_CODES` (`-32091..-32099`), the `42`-method `SHARED_RPC_ALLOWLIST`, the `6`-method `BLOCKED_RPC_METHODS`, origin and payload validation, a duplicate-key scanner, and lossless `u64` helpers. |
| `apps/control-plane` | `@noid-cloud/control-plane` service with the Hono HTTP API, Supabase Postgres and `local-test` SQLite repositories, AES-256-GCM metadata encryption and dormant key sealing, Docker provisioner, shared-pool health and routing manager, and `/v1/rpc` and `/rpc/:nodeId` gateways. |
| `apps/web` | `@noid-cloud/web` static SvelteKit 5 and Tailwind v4 developer console (`Overview`, `RPC API`, `Dedicated Node`, `Playground`, `Plans & Billing`). |
| `docker/parano1d-node` | `parano1d v2.1.0` x86-64 release `Dockerfile` (verified against `SHA256SUMS`) and `entrypoint.sh` (`--check-hardware` gate, `127.0.0.1:9601` loopback RPC, `0.0.0.0:9602` internal `socat` forwarder). |
| `deploy` | Production `Dockerfile.control-plane`, `Caddyfile`, `docker-compose.prod.yml`, `.env.example`, and an idempotent `gcp-vm-setup.sh` script. |
| `supabase/migrations` | Ordered Postgres migrations: `001_init.sql` (`nodes`, `node_metrics`, `billing_events`, RLS, column grants), `002_shared_api_keys.sql` (`shared_api_keys`), and `003_rpc_allowed_origins.sql` (per-key and per-node `allowed_origins`). |
| `examples/nft-minter` | Standalone Vite, Svelte 5, and TypeScript NFT minter dApp (outside the pnpm workspace) using `@parano1d/sdk` (`0.1.1`) and browser-local WASM proving via the separate standalone `parano1d-prover-wasm` package. |
| `tests/e2e` | Playwright end-to-end suite running in `AUTH_MODE=local-test` against an ephemeral in-memory `parano1d v2.1.0` RPC stub (`v210-rpc-stub.ts`), with opt-in real Docker Dedicated Node lifecycle specs via `E2E_REAL_NODE_IMAGE`. |
| `docs` | Reference documentation for the RPC gateway contract (`rpc-contract.md`) and production deployment (`deployment.md`). |

## Quick local development and verification

You need Node.js `>= 22`, `pnpm`, and Docker. Running the `parano1d v2.1.0` image also requires an x86-64 host with `SSE4.1` and `PCLMULQDQ`.

### Install, typecheck, unit test, and build

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

### Build the `parano1d v2.1.0` node image

At startup, the control plane runs `parano1d --check-hardware` against `PARANO1D_IMAGE` (default `noid-cloud/parano1d-node:local`) and fails closed unless stdout contains `NODE READY`:

```bash
docker build -t noid-cloud/parano1d-node:local docker/parano1d-node
docker run --rm --entrypoint parano1d noid-cloud/parano1d-node:local --check-hardware
```

### Playwright E2E verification

Run `pnpm build` first. The offline E2E suite runs the built control plane in `AUTH_MODE=local-test` against an ephemeral in-memory `parano1d v2.1.0` stub wired to `SHARED_POOL_URLS`. It skips real Docker Dedicated Node specs unless you set `E2E_REAL_NODE_IMAGE`:

```bash
# Offline specs (in-memory v2.1.0 RPC stub; skips real Docker Dedicated Node specs)
pnpm test:e2e

# Include real Docker Dedicated Node lifecycle specs
E2E_REAL_NODE_IMAGE=noid-cloud/parano1d-node:local pnpm test:e2e
```

## Documentation links

- [docs/rpc-contract.md](docs/rpc-contract.md): RPC gateway contract for Shared Pool (`/v1/rpc`) and Dedicated Node (`/rpc/:nodeId`) auth, per-key and per-node `allowedOrigins`, method allowlist and denylist, `-32091..-32099` error codes, rate limits, failover, and lossless `u64` forwarding.
- [docs/deployment.md](docs/deployment.md): Production deployment and operations, including environment variables, Supabase migrations, Docker and Caddy architecture, keepalive and shutdown tuning, cold-boot and readiness caveats, and Google Cloud VM setup.
- [examples/nft-minter/README.md](examples/nft-minter/README.md): Standalone NFT minter dApp with browser-local WASM proving via `@parano1d/sdk` and the separate standalone `parano1d-prover-wasm` package.
