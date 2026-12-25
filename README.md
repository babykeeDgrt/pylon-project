# noid-cloud

`noid-cloud` runs single-tenant, ephemeral dev and staging [Parano1d](https://github.com/ignotusnemo/parano1d) (`v2.1.0`) nodes behind a CORS-enabled JSON-RPC gateway with bearer authentication, built for browser IDEs like Clause.

> **Custody warning: ephemeral dev and staging nodes only**
>
> `parano1d` stores `wallet.key` unencrypted on disk inside each tenant's Docker volume. Do not fund these nodes with mainnet or production funds. Export your backups and destroy nodes when you are done with them.

## Architecture and security model

```text
[Browser / Clause IDE]
        │  HTTPS + Authorization: Bearer <token> + CORS
        ▼
[Caddy TLS Proxy (:80/:443)]  ──(proxy net)──▶  [Hono Control Plane + RPC Gateway (:8080)]
                                                         │
                                      ┌──────────────────┴──────────────────┐
                                      ▼                                     ▼
                               [SQLite DB]                    [Docker Engine (noid-cloud-net)]
                          (nodes, SHA-256 token           ├── parano1d-<id> (1 CPU, 1 GiB, no host ports)
                           hashes, internal IPs, TTLs)    └── parano1d-<id> (1 CPU, 1 GiB, no host ports)
```

Tenant containers publish no host ports. Only Caddy binds `80/tcp`, `443/tcp`, and `443/udp`, while the control plane listens on internal port `8080`. Caddy shares the `proxy` network with the control plane and never joins `noid-cloud-net`.

Inside each tenant container, `parano1d` binds RPC to `127.0.0.1:9601` and `socat` forwards `0.0.0.0:9602` on `noid-cloud-net` so the control plane can reach `<container-ip>:9602`. The `noid-cloud-net` bridge is non-internal so real `parano1d` nodes keep outbound P2P access on port `9600`.

The RPC gateway at `POST /rpc/:nodeId` fails closed:

- It compares the bearer token's SHA-256 hash against SQLite using `crypto.timingSafeEqual`.
- It rejects batch JSON-RPC arrays and non-object payloads with `400`.
- It allows 10 methods (6 read-only and 4 contract-owner). Raw wallet spend methods return `403`.
- It caps request bodies at `2,237,632` bytes (`413`), sets a `30s` upstream timeout, and uses `redirect: "manual"`.
- It forwards and returns raw JSON bodies without re-serializing them, which keeps `u64` values larger than `2^53 - 1` intact.
- It rate limits requests to `120/min` on `/rpc/:nodeId`, `30/min` on `/api/nodes*`, and `5/hr` on `POST /api/nodes`.

Backups from `GET /api/nodes/:id/backup` stream a `.tar.gz` of contract and receipt state only, leaving out `wallet.key` and `p2p_identity.key`. Only the exact query parameter `?include_wallet=1` includes key material.

Before accepting node creation requests, the control plane runs `parano1d --check-hardware` and waits for `NODE READY` in stdout (`SSE4.1` and `PCLMULQDQ` on x86-64, or `NEON` and `PMULL` on ARM64).

### Allowed JSON-RPC methods

| Category | Methods |
| :--- | :--- |
| Read-only (6) | `paranoid_getContractProtocol`, `paranoid_createObject`, `paranoid_getObjectStatus`, `paranoid_getObjectInstances`, `paranoid_verifyReceipt`, `paranoid_verifyObjectReceipt` |
| Contract owner (4) | `paranoid_walletWatchObject`, `paranoid_walletFundObject`, `paranoid_previewObjectCall`, `paranoid_walletCallObject` |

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
│   └── shared/          # Shared TypeScript types, RPC allowlist, validation, constants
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

The mock image implements the 10 allowlisted RPCs, the status RPCs, a stub `parano1d-cli`, and seeded files under `/data` for local development and tests:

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

The UI is at `http://127.0.0.1:8080`. If you want hot reloading while editing the dashboard, run the Vite dev server in another terminal:

```bash
pnpm --filter @noid-cloud/web dev
```

### Run end-to-end tests

```bash
pnpm test:e2e
```

## Connecting Clause IDE

1. Set `ALLOWED_ORIGINS` to your Clause IDE origin (or a comma-separated list of origins) with no trailing slashes, for example `https://clause.example.com`.
2. Launch a node from the dashboard or `POST /api/nodes`. Copy the RPC URL and bearer token when they appear, because the token is only returned once.
3. Point Clause at `<rpcUrl>` with the header `Authorization: Bearer <token>`.

Test the endpoint with `curl`:

```bash
curl -sS -X POST "${RPC_URL}" \
  -H "Authorization: Bearer ${NODE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"paranoid_getContractProtocol","params":[]}'
```

Blocked methods such as `paranoid_getBalance` return `403`. After you destroy a node with `DELETE /api/nodes/:id`, calls to its RPC URL return `404`.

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
