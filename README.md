# 01

**01** runs single-tenant, ephemeral dev and staging [Parano1d](https://github.com/ignotusnemo/parano1d) (`v2.1.0`) nodes behind a CORS-enabled JSON-RPC gateway with bearer authentication. It is built for browser IDEs like Clause and dApps talking to `parano1d`.

> **Custody warning: ephemeral dev and staging nodes only**
>
> `parano1d` stores `wallet.key` unencrypted on disk inside each tenant's Docker volume. Do not fund these nodes with mainnet or production funds. Export your backups and destroy nodes when you are done with them.

## Architecture and security model

```text
[Browser / Clause IDE / dApp]
        │  HTTPS + Authorization: Bearer <token> + CORS
        ▼
[Caddy TLS Proxy (:80/:443)]  ──(proxy net)──▶  [Hono Control Plane + RPC Gateway (:8080)]
                                                         │
                                      ┌──────────────────┴──────────────────┐
                                      ▼                                     ▼
                               [SQLite DB]                    [Docker Engine (noid-cloud-net)]
                          (nodes, SHA-256 token           ├── parano1d-<id> (1 CPU, 2 GiB, no host ports)
                           hashes, internal IPs, TTLs)    └── parano1d-<id> (1 CPU, 2 GiB, no host ports)
```

Tenant containers publish no host ports. Only Caddy binds `80/tcp`, `443/tcp`, and `443/udp`, while the control plane listens on internal port `8080`. Caddy shares the `proxy` network with the control plane and never joins `noid-cloud-net`.

Inside each tenant container, `parano1d` binds RPC to `127.0.0.1:9601` and `socat` forwards `0.0.0.0:9602` on `noid-cloud-net` so the control plane can reach `<container-ip>:9602`. The `noid-cloud-net` bridge is non-internal so real `parano1d` nodes keep outbound P2P access on port `9600`.

Before accepting node creation requests, the control plane runs `parano1d --check-hardware` and waits for `NODE READY` in stdout (`SSE4.1` and `PCLMULQDQ` on x86-64, or `NEON` and `PMULL` on ARM64).

### RPC gateway

`POST /rpc/:nodeId` fails closed:

- Compares the bearer token's SHA-256 hash against SQLite using `crypto.timingSafeEqual`.
- Allows all `parano1d v2.1.0` JSON-RPC methods (chain, mempool, wallet, ABI 3 contracts, and native finance methods such as `paranoid_prepareNativeIntent` and `paranoid_submitTxIntent`) **except** the 6-method denylist below, which returns `403`.
- Supports JSON-RPC batch arrays of up to `20` calls. Empty (`[]`) and oversized (`> 20`) batches return `400`. If any item in a batch calls a blocked method, the entire batch is rejected with `403`.
- Caps request bodies at `2,237,632` bytes (`413`), sets a `30s` upstream timeout, and uses `redirect: "manual"`.
- Forwards and returns raw JSON bodies verbatim without re-serializing them, which keeps `u64` values larger than `2^53 - 1` intact.
- Rate limits requests to `120/min` on `/rpc/:nodeId`, `30/min` on `/api/nodes*`, and `5/hr` on `POST /api/nodes`.

### Blocked JSON-RPC methods (denylist)

| Category | Methods |
| :--- | :--- |
| Process control (2) | `stop`, `paranoid_stop` |
| Mining (4) | `getBlockTemplate`, `submitBlock`, `paranoid_getBlockTemplate`, `paranoid_submitBlock` |

### Node wallet and backups

`GET /api/nodes/:id/status` returns a `wallet` field alongside chain and sync telemetry:

```json
{
  "wallet": {
    "address": "o1...",
    "balanceMicronoid": "250000000"
  }
}
```

`balanceMicronoid` is a canonical decimal integer string (`1 NOID = 1,000,000 μNOID`), formatted in the UI with `BigInt` math so precision is never lost.

Funding the built-in node wallet is only needed if you want the node itself to fund or deploy ABI 3 contracts. dApps using `paranoid_prepareNativeIntent` and `paranoid_submitTxIntent` sign client-side and only use **01** for RPC and broadcast.

Backups from `GET /api/nodes/:id/backup` stream a `.tar.gz` of contract journals and receipt state only, leaving out `wallet.key` and `p2p_identity.key`. Only the exact query parameter `?include_wallet=1` includes key material.

### Operations API

All `/api/nodes/:id/*` endpoints require `Authorization: Bearer <token>`.

| Endpoint | Purpose |
| :--- | :--- |
| `POST /api/nodes` | Provision a node (requires `X-Admin-Key` if `ADMIN_API_KEY` is set). Returns `{ nodeId, rpcUrl, token, expiresAt }`. |
| `GET /api/nodes/:id/status` | Live chain height, peer count, sync state, expiry, `wallet: { address, balanceMicronoid }`, and per-node RPC `metrics: { totalRequests, errorCount, lastRequestAt }`. |
| `POST /api/nodes/:id/rotate-token` | Rotates the bearer token atomically and returns `{ token }`. The old token immediately returns `401`. |
| `GET /api/nodes/:id/logs?tail=100` | Fetches container logs with ANSI codes stripped and secrets/tokens redacted. Positive integer `tail` values are clamped to `1..200` (invalid values return `400`). Returns JSON `{ lines, tail, truncated }`, or raw text when `Accept: text/plain` is sent. |
| `GET /api/nodes/:id/backup` | Streams `.tar.gz` state archive. Pass `?include_wallet=1` to include `wallet.key` and `p2p_identity.key`. |
| `DELETE /api/nodes/:id` | Destroys the container and removes its Docker volume. Subsequent RPC calls return `404`. |

### Dashboard (4 tabs)

The **01** web console (`apps/web`) provides:

1. **Overview & Connect** — Telemetry strip, RPC URL and masked bearer token, two-step **Rotate Token**, Clause IDE setup steps, and copyable `curl` and TypeScript `fetch` snippets.
2. **Node Wallet & Backup** — Copyable deposit address, `NOID` and exact `μNOID` balance readout, ABI 3 funding note, and `.tar.gz` backup download with the opt-in `?include_wallet=1` toggle.
3. **RPC Playground** — Editable JSON-RPC payload with byte counter, presets (`getContractProtocol`, `getChainInfo`, `prepareNativeIntent`, `Batch (2 calls)`), raw send, and a lossless pretty/raw response viewer.
4. **Logs & Metrics** — Per-node RPC totals (`Total Requests`, `Error Count`, `Last Request`) and a refreshable container log viewer with `50` / `100` / `200` line tail selector.

The persistent header shows the node status badge, ID, TTL countdown, and a two-step **Destroy Node** confirmation.

## Repository layout

```text
.
├── apps/
│   ├── control-plane/   # Hono API, SQLite (node:sqlite), Docker provisioner, RPC gateway, static server
│   └── web/             # SvelteKit 5 + Tailwind v4 dashboard (static adapter)
├── deploy/              # Production Dockerfile, Caddyfile, Compose file, .env.example, GCP setup script
├── docker/
│   └── parano1d-node/   # Real parano1d v2.1.0 image and lightweight mock node image
├── packages/
│   └── shared/          # Shared TypeScript types, RPC denylist, validation, constants
└── tests/               # Playwright end-to-end tests
```

## Local development

You need Node.js `>= 22` (Node 24 recommended), `pnpm`, and Docker.

### Install, build, typecheck, and run unit tests

```bash
pnpm install
pnpm -r build
pnpm -r typecheck
pnpm -r test
```

### Build the Parano1d images

The mock image mirrors `parano1d v2.1.0` RPC parity for local development and CI: JSON-RPC batches, contract/wallet/native-intent RPCs, status RPCs, non-destructive stubs for blocked methods (so tests prove the gateway enforces the `403` denylist), a stub `parano1d-cli` (`status`, `peers`, `address`, `balance`), and seeded files under `/data`:

```bash
docker build -f docker/parano1d-node/Dockerfile.mock -t noid-cloud/parano1d-node:mock docker/parano1d-node
```

The real `parano1d` `v2.1.0` image downloads the x86-64 release binary and checks it against `SHA256SUMS`:

```bash
docker build -t noid-cloud/parano1d-node:local docker/parano1d-node
docker run --rm --entrypoint parano1d noid-cloud/parano1d-node:local --check-hardware
# Expected final line: NODE READY
```

### Run locally in mock mode

After running `pnpm -r build`, start the control plane with `STATIC_DIR` pointed at the built SvelteKit dashboard:

```bash
PARANO1D_MOCK=1 \
STATIC_DIR=apps/web/build \
DATABASE_PATH=./data/noid-cloud.db \
ALLOWED_ORIGINS=http://127.0.0.1:5173,http://127.0.0.1:8080 \
pnpm --filter @noid-cloud/control-plane start
```

The UI is at `http://127.0.0.1:8080`. For hot reloading while editing the dashboard, run the Vite dev server in another terminal:

```bash
pnpm --filter @noid-cloud/web dev
```

### Key environment variables

| Variable | Default | Notes |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | Control-plane bind address and port. |
| `DATABASE_PATH` | `./data/noid-cloud.db` | SQLite file path. |
| `STATIC_DIR` | unset | Path to built dashboard (`apps/web/build`). |
| `ALLOWED_ORIGINS` | `http://127.0.0.1:5173,http://127.0.0.1:8787` | Comma-separated CORS origins (no trailing slashes). |
| `PUBLIC_BASE_URL` | unset | Public base URL used to construct returned `rpcUrl` values. |
| `ADMIN_API_KEY` | unset | Optional key required on `POST /api/nodes` (`X-Admin-Key`). |
| `TRUST_PROXY` | `false` | Trust proxy forwarding headers when running behind Caddy. |
| `DOCKER_NETWORK` | `noid-cloud-net` | Non-internal bridge network shared with tenant containers. |
| `PARANO1D_IMAGE` | `noid-cloud/parano1d-node:local` | Real `parano1d` container image tag. |
| `PARANO1D_MOCK` / `PARANO1D_MOCK_IMAGE` | `false` / `noid-cloud/parano1d-node:mock` | Switch to mock mode and override the mock image tag. |
| `PARANO1D_NETWORK` | `mainnet` | Network flag passed to `parano1d`. |
| `MAX_CONCURRENT_NODES` | `5` | Maximum active tenant containers. |
| `DEFAULT_NODE_TTL_HOURS` | `24` | Default lifetime (`1..72` hours). |
| `RPC_UPSTREAM_TIMEOUT_MS` | `30000` | Upstream RPC timeout in milliseconds. |
| `RPC_RATE_LIMIT_PER_MIN` | `120` | Rate limit on `/rpc/:nodeId`. |
| `API_NODES_RATE_LIMIT_PER_MIN` | `30` | Rate limit on `/api/nodes*`. |
| `API_CREATE_NODE_RATE_LIMIT_PER_HOUR` | `5` | Rate limit on `POST /api/nodes`. |

### Run end-to-end tests

```bash
pnpm test:e2e
```

## Connecting Clause IDE

1. Set `ALLOWED_ORIGINS` to your Clause IDE origin (or a comma-separated list of origins) with no trailing slashes, for example `https://clause.example.com`.
2. Launch a node from the dashboard or `POST /api/nodes`. Copy the RPC URL and bearer token when they appear, because the token is only shown once (you can rotate it later from **Overview & Connect**).
3. Point Clause at `<rpcUrl>` with the header `Authorization: Bearer <token>`.

Test the endpoint with `curl`:

```bash
curl -sS -X POST "${RPC_URL}" \
  -H "Authorization: Bearer ${NODE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}'
```

Denylisted methods such as `paranoid_stop` and `paranoid_getBlockTemplate` return `403`, both standalone and inside a batch array. After you destroy a node with `DELETE /api/nodes/:id`, calls to its RPC URL return `404`.

## Deploying to Google Cloud Compute Engine with Caddy

### 1. Create the VM and firewall rule

Pick an x86-64 machine family that supports `SSE4.1` and `PCLMULQDQ` (for example `N2` or `C3`). Expose only `80/tcp`, `443/tcp`, and `443/udp` to the public internet, alongside SSH restricted to your team:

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

### 2. Configure `.env` and run setup

On the VM:

```bash
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
# Edit deploy/.env and set:
#   DOMAIN=nodes.yourdomain.com
#   TLS_EMAIL=you@yourdomain.com
#   ALLOWED_ORIGINS=https://clause.yourdomain.com
#   ADMIN_API_KEY=<output of: openssl rand -base64 32>

./deploy/gcp-vm-setup.sh
```

`deploy/gcp-vm-setup.sh` is safe to re-run. It installs Docker Engine and the Compose plugin if they are missing, builds `noid-cloud/parano1d-node:v2.1.0` from `docker/parano1d-node`, runs `parano1d --check-hardware` and exits unless it prints `NODE READY`, configures UFW to allow only `22/tcp`, `80/tcp`, `443/tcp`, and `443/udp`, checks that `DOMAIN` and `TLS_EMAIL` are no longer placeholders, and starts Caddy plus the control plane with `deploy/docker-compose.prod.yml`.

### 3. Day-to-day operations

```bash
# Status and logs
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env ps
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env logs -f control-plane caddy

# Health check
curl -fsS https://nodes.yourdomain.com/health

# Rebuild and deploy updates
docker compose -f deploy/docker-compose.prod.yml --env-file deploy/.env up -d --build
```
