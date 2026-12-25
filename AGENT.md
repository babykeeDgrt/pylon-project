# Parano1d Node-as-a-Service (NaaS) MVP — Swarm Execution Plan

> **Working Codename:** `noid-cloud` (renameable via `package.json` and UI config).
> **Target Environment:** Build and verify 100% locally with Docker; deploy to a single Linux VM (Google Cloud Compute Engine) behind Caddy.
> **Positioning:** Ephemeral, single-tenant **dev/staging** Parano1d nodes with authenticated CORS-enabled RPC for browser IDEs (such as Clause) and one-click backup/destroy.

---

## 1. Architecture & Hard Security Constraints

```text
[Browser / Clause IDE]
        │  HTTPS + Authorization: Bearer <token> + CORS
        ▼
[Caddy TLS Proxy] ──▶ [Hono Control Plane + RPC Gateway (:8080)]
                              │
                  ┌───────────┴───────────┐
                  ▼                       ▼
           [SQLite DB]             [Docker Engine]
       (nodes, sha256 tokens,      ├── parano1d-<id> (internal net, vol, 1g/1cpu)
        internal IPs, TTLs)        └── parano1d-<id> (internal net, vol, 1g/1cpu)
```

### Non-Negotiable Rules for All Agents
1. **No Host Port Exposure on Tenant Nodes:** Every `parano1d` container runs on an internal Docker bridge network (`noid-cloud-net`). Only the Hono RPC Gateway talks to tenant containers over the internal network.
2. **Fail-Closed RPC Gateway:**
   - Constant-time token validation (`crypto.timingSafeEqual` against SHA-256 hash in SQLite).
   - Reject batch JSON-RPC arrays (`Array.isArray(body)` -> `400`).
   - Enforce a strict method allowlist (the 6 read-only methods + 4 contract wallet methods; general raw-spend wallet methods permanently blocked).
   - Cap request/response bodies (`2,237,632` bytes) and upstream timeouts (`30s`).
3. **Hardware Gate:** Provisioning must verify `parano1d --check-hardware` (`SSE4.1`+`PCLMULQDQ` on x86-64 or `NEON`+`PMULL` on ARM64) before accepting node creation requests.
4. **Honest Custody Model:** Because `parano1d` stores its wallet key unencrypted on disk, UI and API responses must clearly label nodes as **Ephemeral Dev/Staging Nodes (do not fund with mainnet/production funds)** and provide one-click backup + destroy.
5. **No Unnecessary Dependencies:** Keep the stack lightweight (`pnpm`, TypeScript, Hono, `better-sqlite3` or Node's built-in `node:sqlite`, `dockerode` or child-process `docker` CLI with `shell: false`, SvelteKit 5 + Tailwind v4).

---

## 2. Repository Structure

```text
noid-cloud/
├── docker/
│   └── parano1d-node/       # FEAT-02: Non-root parano1d + parano1d-cli image
├── packages/
│   └── shared/              # FEAT-01: Shared TS types, RPC allowlist, schemas
├── apps/
│   ├── control-plane/       # FEAT-03, FEAT-04, FEAT-05: Hono API, SQLite, Docker provisioner, RPC gateway
│   └── web/                 # FEAT-06: SvelteKit 5 dashboard UI
├── deploy/                  # FEAT-08: docker-compose.prod.yml, Caddyfile, GCP VM setup script
├── agent.md
└── package.json
```

---

## 3. Feature Dependency Graph (DAG)

Agents may execute independent branches in parallel once their dependencies pass verification:

```text
FEAT-01 (Monorepo & Shared Contract Types)
   ├──▶ FEAT-02 (Parano1d Node Docker Image & Hardware Check)
   └──▶ FEAT-03 (Control Plane Core: SQLite + Auth + Config)
           │
           ├──▶ FEAT-04 (Docker Provisioner, TTL Reaper & Backup)  [also depends on FEAT-02]
           └──▶ FEAT-05 (Authenticated CORS RPC Gateway)
                   │
                   ├──▶ FEAT-06 (SvelteKit Dashboard UI)           [depends on FEAT-04, FEAT-05]
                   └──▶ FEAT-07 (Local E2E & Clause Integration)   [depends on FEAT-04, FEAT-05, FEAT-06]
                           │
                           └──▶ FEAT-08 (GCP Compute Engine + Caddy Deploy Pack)
```

---

## 4. Feature Specifications

### `FEAT-01`: Monorepo Scaffold & Shared Types
- **Depends on:** None
- **Owned Paths:** `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `packages/shared/**`
- **Requirements:**
  - Initialize `pnpm` workspace (`Node >= 22`) with strict TypeScript (`tsconfig.base.json`) and Vitest.
  - In `packages/shared`:
    - Define canonical types: `NodeRecord`, `NodeStatus`, `CreateNodeResponse`, `RpcErrorResponse`.
    - Export the exact `ALLOWED_RPC_METHODS` set:
      - Read-only: `paranoid_getContractProtocol`, `paranoid_createObject`, `paranoid_getObjectStatus`, `paranoid_getObjectInstances`, `paranoid_verifyReceipt`, `paranoid_verifyObjectReceipt`
      - Contract owner: `paranoid_walletWatchObject`, `paranoid_walletFundObject`, `paranoid_previewObjectCall`, `paranoid_walletCallObject`
    - Export shared constants (`MAX_RPC_BODY_BYTES = 2_237_632`, `DEFAULT_NODE_TTL_HOURS = 24`, `MAX_CONCURRENT_NODES = 5`).
- **Verification:**
  - `pnpm -r typecheck` and `pnpm --filter @noid-cloud/shared test` pass.

---

### `FEAT-02`: Parano1d Node Docker Image & Hardware Gate
- **Depends on:** `FEAT-01`
- **Owned Paths:** `docker/parano1d-node/**`
- **Requirements:**
  - Create a multi-stage `Dockerfile` that builds/packages `parano1d` and `parano1d-cli` (pinned commit/release) into a minimal Debian slim runtime under a non-root `parano1d` user.
  - Configure RPC to bind inside the container on `0.0.0.0:9601` (safe because the container only attaches to the internal Docker network, never published to host ports).
  - Add an entrypoint script that:
    1. Runs `parano1d --check-hardware` on startup and exits non-zero with a clear error if unsupported.
    2. Persists data under `/data` (mounted volume).
  - Add a mock/stub mode (`PARANO1D_MOCK=1` or a lightweight mock node image `Dockerfile.mock`) so CI and local tests can run without waiting for live network sync.
- **Verification:**
  - `docker build -t noid-cloud/parano1d-node:local docker/parano1d-node` succeeds.
  - Running with `--check-hardware` succeeds on the local dev machine.

---

### `FEAT-03`: Control Plane Core (Hono + SQLite + Token Security)
- **Depends on:** `FEAT-01`
- **Owned Paths:** `apps/control-plane/src/db/**`, `apps/control-plane/src/security/**`, `apps/control-plane/src/config.ts`, `apps/control-plane/package.json`
- **Requirements:**
  - Scaffold `@noid-cloud/control-plane` using Hono.
  - Implement SQLite schema (`nodes` table): `id` (UUID/nanoid), `container_id`, `volume_name`, `internal_host`, `rpc_port`, `token_hash` (SHA-256 hex), `status` (`provisioning | running | error | destroyed`), `created_at`, `expires_at`.
  - Implement token utilities:
    - `generateBearerToken()`: 32 random bytes, base64url encoded.
    - `hashToken(token)`: SHA-256 hex.
    - `verifyToken(token, expectedHash)`: `crypto.timingSafeEqual`.
  - Add `/health` endpoint reporting DB status, active node count, max capacity, and host hardware-check status.
- **Verification:**
  - Unit tests covering DB CRUD, token generation/hashing, and constant-time verification pass.

---

### `FEAT-04`: Docker Provisioner, Status Poller, Backup & TTL Reaper
- **Depends on:** `FEAT-02`, `FEAT-03`
- **Owned Paths:** `apps/control-plane/src/provisioner/**`, `apps/control-plane/src/routes/nodes.ts`
- **Requirements:**
  - Implement a Docker runner (using `execFile("docker", ..., { shell: false })` or `dockerode`) that:
    - Ensures internal Docker network `noid-cloud-net` exists.
    - `POST /api/nodes`: Enforces `MAX_CONCURRENT_NODES`, creates a named volume `noid-node-<id>`, starts container with `--network noid-cloud-net`, `--memory=1g`, `--cpus=1`, `--restart=unless-stopped`, stores record + hashed token in SQLite, and returns `{ nodeId, rpcUrl, token, expiresAt }` (token shown once).
    - `GET /api/nodes/:id/status` (Bearer-protected): Queries container state + internal RPC (`paranoid_getContractProtocol` / status) to return `{ status, blockHeight, peers, synced, expiresAt }`.
    - `GET /api/nodes/:id/backup` (Bearer-protected): Streams a `.tar.gz` archive of the node's contract terms and portable receipts from its volume.
    - `DELETE /api/nodes/:id` (Bearer-protected): Stops/removes container, removes named volume, marks record `destroyed`.
  - Implement a background TTL reaper (runs every 5 minutes) that automatically destroys expired nodes.
- **Verification:**
  - Integration tests (using the mock node image) verify full lifecycle: create -> status -> backup tarball -> destroy -> volume removed.

---

### `FEAT-05`: Authenticated CORS RPC Gateway
- **Depends on:** `FEAT-01`, `FEAT-03`
- **Owned Paths:** `apps/control-plane/src/routes/rpc.ts`, `apps/control-plane/src/middleware/**`
- **Requirements:**
  - Expose `POST /rpc/:nodeId` and `OPTIONS /rpc/:nodeId`.
  - **CORS:** Allow configurable `ALLOWED_ORIGINS` (defaulting to `*` in local dev, configurable for hosted Clause domain in prod), allowing `Authorization` and `Content-Type` headers.
  - **Auth:** Require `Authorization: Bearer <token>`; validate against `nodes.token_hash` using `verifyToken`. Return `401` on mismatch/missing, `404` on unknown/destroyed node.
  - **JSON-RPC Guardrails:**
    - Reject bodies exceeding `MAX_RPC_BODY_BYTES` (`413`).
    - Parse JSON; reject arrays/batches (`400`) and non-object payloads (`400`).
    - Verify `method` is in `ALLOWED_RPC_METHODS`; return `403` for any other method (including general wallet spend methods).
  - Forward validated payload to `http://<internal_host>:<rpc_port>/` with a `30s` timeout and `redirect: "manual"`, returning the upstream JSON response.
  - Add per-IP / per-node rate limiting (e.g., `120` req/min).
- **Verification:**
  - Unit + HTTP tests verifying: CORS preflight passes, invalid token returns `401`, batch array returns `400`, disallowed RPC method returns `403`, oversized body returns `413`, and valid allowed method proxies cleanly.

---

### `FEAT-06`: SvelteKit 5 Dashboard UI
- **Depends on:** `FEAT-04`, `FEAT-05`
- **Owned Paths:** `apps/web/**`
- **Requirements:**
  - Clean, minimal, dark-mode engineering UI (SvelteKit 5 + Tailwind v4, static adapter served by Hono or standalone).
  - Clear banner: **"Ephemeral Dev/Staging Nodes — Do not fund with production funds."**
  - **Launch View:** One-click **"Launch Dev Node"** button (shows capacity e.g. `2 / 5 slots active`).
  - **Active Node View** (persists `{ nodeId, rpcUrl, token }` in `sessionStorage` with a copy-now warning):
    - Live status badge (`Provisioning` / `Running` / `Synced`), block tip, peer count, and TTL countdown.
    - Copyable **RPC Endpoint URL** and **Bearer Token**.
    - Quick-connect instructions for **Clause IDE** and `curl` test snippet.
    - **Download Backup (.tar.gz)** button.
    - **Destroy Node** button (with confirmation).
- **Verification:**
  - `pnpm --filter @noid-cloud/web typecheck` and `pnpm --filter @noid-cloud/web build` pass.

---

### `FEAT-07`: Local End-to-End Verification & Clause Compatibility
- **Depends on:** `FEAT-04`, `FEAT-05`, `FEAT-06`
- **Owned Paths:** `tests/e2e/**`
- **Requirements:**
  - Add Playwright E2E tests against the locally running control plane + web UI (with mock node image):
    1. Launch a dev node from the UI.
    2. Verify live status updates and RPC URL + Bearer token render.
    3. Send an allowed JSON-RPC request (`paranoid_getContractProtocol`) with CORS origin + Bearer token and assert `200`.
    4. Send a blocked JSON-RPC request and assert `403`.
    5. Download backup `.tar.gz` and verify non-empty archive.
    6. Destroy node and confirm subsequent RPC calls return `404`.
- **Verification:**
  - `pnpm test:e2e` passes 100% locally.

---

### `FEAT-08`: Google Cloud Compute Engine + Caddy Deployment Pack
- **Depends on:** `FEAT-07`
- **Owned Paths:** `deploy/**`, `README.md`
- **Requirements:**
  - `deploy/Caddyfile`: Automatic HTTPS reverse proxy forwarding `/api/*`, `/rpc/*`, and static web assets to the Hono control plane.
  - `deploy/docker-compose.prod.yml`: Runs Caddy + Control Plane (with Docker socket mounted read/write for container provisioning and persistent SQLite volume).
  - `deploy/gcp-vm-setup.sh`: Idempotent Ubuntu setup script that installs Docker, checks `parano1d --check-hardware`, configures UFW (`22`, `80`, `443` only), and starts the stack.
  - Concise, human-written `README.md` with local run commands, security model, and GCP VM deployment steps.
- **Verification:**
  - `docker compose -f deploy/docker-compose.prod.yml config` validates cleanly.

---

## 5. Swarm Execution Protocol

1. **Claim & Isolate:** Each agent claims one `FEAT-XX` whose dependencies are merged, works only within its **Owned Paths**, and never modifies another feature's files.
2. **Verify Before Handoff:** Every feature must pass:
   - `pnpm -r typecheck`
   - `pnpm -r test`
   - Feature-specific verification listed above.
3. **Final Report Format:** When completing a feature, report:
   - Feature ID (`FEAT-XX`)
   - Files created/modified
   - Exact test & build command results
   - Any discovered edge cases for downstream features.