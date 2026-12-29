# Pylon JSON-RPC contract

This document specifies Pylon's authenticated JSON-RPC 2.0 gateways (`/v1/rpc` and `/rpc/:nodeId`).
See also [README](../README.md) and [deployment guide](./deployment.md).

## 1. Protocol compatibility

| Property | Value / rule |
| :--- | :--- |
| Upstream node | `parano1d v2.1.0` (`PARANO1D_VERSION=v2.1.0`) |
| Network | Mainnet only. `parano1d v2.1.0` defaults to mainnet and exposes no `--network` CLI flag. `PARANO1D_NETWORK` defaults to `mainnet`, and the node container entrypoint rejects any other value. |
| Transport | JSON-RPC 2.0 over HTTP `POST`, `Content-Type: application/json` |
| Verbatim body forwarding | Both gateways parse incoming JSON only to validate the envelope and method. They forward the raw UTF-8 request body and return the raw upstream response body verbatim, without re-serialization, so unsigned 64-bit integers (`u64` up to `18446744073709551615`, above `Number.MAX_SAFE_INTEGER`) keep full precision in transit. |
| Duplicate-key guard | Before `JSON.parse`, a strict RFC 8259 scanner checks for duplicate object keys (decoding escapes including `\uXXXX` and surrogate pairs) to prevent parser differentials. Duplicates fail with HTTP `400` / `-32600` and `data: { "key": "<name>" }`. |
| Client-side ZK proving | Pylon does not generate zero-knowledge proofs on the server. Clients generate proofs locally (for example, using `parano1d-prover-wasm`, a separate standalone client-side prover package) before submitting signed or authorized transaction intents through `paranoid_submitTxIntent` (optionally prepared via `paranoid_prepareNativeIntent`). |
| Upstream header and redirect policy | Pylon strips gateway `Authorization` and browser `Origin` headers before forwarding and sends only `Content-Type: application/json` upstream. Upstream fetches use `redirect: "manual"` and reject `3xx` responses as `502` / `-32098`. |

## 2. Endpoints and authentication

Pylon exposes two JSON-RPC gateway endpoints:

| Feature | Shared pool (`POST /v1/rpc`) | Dedicated node (`POST /rpc/:nodeId`) |
| :--- | :--- | :--- |
| Target | Round-robin across healthy shared-pool `parano1d` nodes | Single tenant `parano1d` container (`http://<internalHost>:<rpcPort>/`, internal port default `9602` to loopback `9601`) |
| Auth credential | `Authorization: Bearer pyl_sk_<secret>` (API key) | `Authorization: Bearer <token>` (32-byte base64url node token) |
| Anti-oracle `401` | Uniform `401` / `-32091` for invalid or revoked keys | Uniform `401` / `-32091` for non-UUID, unknown, deleted, or wrong-token requests |
| Origin restriction | Per-API-key `allowedOrigins` (`POST /api/shared-keys`, `PATCH /api/shared-keys/:id`) | Per-node `allowedOrigins` (`PATCH /api/nodes/:id/origins`) |
| Method policy | Fail-closed allowlist (`42` methods) | Denylist (`6` blocked process/mining methods) |
| Rate limiter | Sliding window per API key (default `120` RPM) | Fixed window per IP and per node (default `120` RPM each) |
| Billing gate | None | HTTP `402` / `-32092` if `suspended` or `paidUntil <= now` |
| Failover | At most 1 retry to an alternate healthy node | None (single target) |

### 2.1 Shared pool: `POST /v1/rpc` (and `OPTIONS /v1/rpc`)

The `Authorization` header must match `/^Bearer (\S+)$/i` (case-insensitive scheme, single ASCII space, no internal or trailing whitespace), and the token must start with `SHARED_API_KEY_PREFIX` (`pyl_sk_`) followed by a non-empty suffix. A missing or malformed header, or a token without the `pyl_sk_` prefix, returns HTTP `401` / `-32091` (`"Missing or malformed API key"`). Pylon hashes the key with SHA-256 and compares it in constant time (`crypto.timingSafeEqual`). Unknown or revoked (`revokedAt !== null`) keys return HTTP `401` / `-32091` (`"Invalid or revoked API key"`). Both `401` responses include wildcard CORS (`Access-Control-Allow-Origin: *`). Updates to `last_used_at` run asynchronously and are throttled to once per `60_000 ms` per key.

The pool manager polls targets (`SHARED_POOL_URLS`, or Docker-managed containers up to `SHARED_POOL_SIZE`, default `1`, range `0..16`) every `SHARED_POOL_POLL_INTERVAL_MS` (default `12_000 ms`, range `1_000..120_000 ms`) with a `5_000 ms` probe timeout, calling `paranoid_getChainInfo`, `paranoid_getPeerCount`, and `paranoid_getNodeStatus`. A node is routable (`healthy`) only when it is reachable (`paranoid_getChainInfo` or `paranoid_getPeerCount` succeeded), reports `peers >= 1` (`SHARED_POOL_MIN_PEERS`), has `highestTip - tipHeight <= 2` (`SHARED_POOL_MAX_TIP_LAG_BLOCKS`), and does not report `synced === false`. When no healthy nodes are available, Pylon returns HTTP `503` / `-32097` (`"No healthy shared pool nodes available"`).

Requests select a healthy node round-robin. If the primary attempt fails with a transport error (network error, timeout/abort, or `3xx` redirect) or returns HTTP `502`, `503`, or `504`, Pylon performs at most 1 failover retry against a different healthy node. Normal HTTP `200` responses (including HTTP `200` JSON-RPC error objects) and other HTTP statuses are never retried.

### 2.2 Dedicated node: `POST /rpc/:nodeId` (and `OPTIONS /rpc/:nodeId`)

The `Authorization` header must match `/^Bearer (\S+)$/i`; a missing or malformed header returns HTTP `401` / `-32091` (`"Missing or malformed Bearer token"`). The per-IP rate limit runs next, before node lookup.

Before querying the node record, Pylon checks that `:nodeId` is a canonical hyphenated UUID. If `:nodeId` is not a UUID, does not exist, or has `status === "deleted"`, Pylon still runs constant-time SHA-256 verification against a 64-character dummy hex hash (`0` repeated 64 times) and returns the same HTTP `401` / `-32091` (`"Invalid Bearer token"`) response used for a wrong token on a live node. This uniform anti-oracle response prevents callers from probing whether a node ID exists.

Billing and readiness gates run after authentication, origin validation, and the initial per-node rate limit. If `node.status === "suspended"`, or `node.status === "active"` with `paidUntil <= now`, Pylon returns HTTP `402` / `-32092` (`"Node suspended: payment required"`). If `node.status !== "active"`, `internalHost` is missing, or the internal host and port fail SSRF validation, Pylon returns HTTP `503` / `-32097` (`"Node is not ready"`).

### 2.3 `allowedOrigins` and CORS behavior (both endpoints)

Each API key or node supports at most `MAX_RPC_ALLOWED_ORIGINS = 10` unique origins. Every entry is normalized to canonical `http(s)://host[:port]`. Pylon rejects empty strings, `"null"`, wildcards (`*`), paths, trailing `/` or `:`, query strings (`?`), fragments (`#`), userinfo (`@`), backslashes (`\`), whitespace, and non-`http:`/`https:` schemes.

Origin checks run after authentication succeeds:

- When `allowedOrigins` is empty (`[]`), any request is permitted (including non-browser requests without an `Origin` header). Responses set `Access-Control-Allow-Origin: *` and omit `Vary: Origin`.
- When `allowedOrigins` is non-empty, the `Origin` header is required and must normalize to an exact entry in `allowedOrigins`. Permitted responses echo the normalized origin in `Access-Control-Allow-Origin` and set `Vary: Origin`. A missing or non-matching `Origin` returns HTTP `403` / `-32094` (`"Origin not allowed for this API key"`) with no `Access-Control-Allow-Origin` header, no rate-limit headers, no key or node quota charge, and no upstream call.

Preflight requests (`OPTIONS /v1/rpc` and `OPTIONS /rpc/:nodeId`) return `204 No Content` with these headers:

- `Access-Control-Allow-Origin: *`
- `Access-Control-Allow-Methods: POST, OPTIONS`
- `Access-Control-Allow-Headers: Authorization, Content-Type`
- `Access-Control-Max-Age: 600`
- `Access-Control-Expose-Headers: X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After`

Actual `POST` responses (except `403` origin denials) also include `Access-Control-Expose-Headers: X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After`.

## 3. Limits, rate limiting, and method policy

### 3.1 Payload, batch, and timeout limits

| Limit | Constant / env var | Value / default | Enforcement and error |
| :--- | :--- | :--- | :--- |
| Max request body | `MAX_RPC_BODY_BYTES` | `2,237,632` bytes (~2.13 MiB) | Early `Content-Length` check plus strict streaming UTF-8 read; returns HTTP `413` / `-32095` (`PAYLOAD_TOO_LARGE`). Invalid UTF-8 or stream error returns HTTP `400` / `-32700` (`PARSE_ERROR`). |
| Max upstream response body | `MAX_RPC_BODY_BYTES` | `2,237,632` bytes (~2.13 MiB) | `Content-Length` check plus streaming read on upstream response; returns HTTP `502` / `-32098` (`UPSTREAM_ERROR`). |
| Max JSON-RPC batch size | `MAX_RPC_BATCH_SIZE` | `20` requests | Empty batch `[]` returns HTTP `400` / `-32600` (`data: { "code": "empty_batch" }`). Length `> 20` returns HTTP `400` / `-32600` (`data: { "code": "batch_too_large" }`). |
| Upstream RPC timeout | `RPC_UPSTREAM_TIMEOUT_MS` | `30,000 ms` (configurable `1,000` to `300,000 ms`) | `AbortSignal.timeout(rpcUpstreamTimeoutMs)` per upstream attempt; returns HTTP `504` / `-32099` (`UPSTREAM_TIMEOUT`). |

Envelope validation (`parseJsonRpcPayload`) accepts a single request object or a non-empty batch array (`1` to `20` elements). Each item must be a plain JSON object with `"jsonrpc": "2.0"`, a non-empty string `"method"`, an optional `"id"` (string, finite number, or `null`), and optional `"params"` (array or plain object). Validation failures return HTTP `400` / `-32600` with `data: { "code": "invalid_request" }`.

### 3.2 Rate limits

All rate-limited endpoints attach `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` (Unix epoch seconds, rounded up), plus `Retry-After` (integer seconds, minimum `1`) on HTTP `429` / `-32096` rejections. Denials are atomic and do not mutate bucket counts.

| Endpoint | Algorithm and scope | Default limit and window | Batch and error weighting |
| :--- | :--- | :--- | :--- |
| `POST /v1/rpc` | In-memory sliding window per API key (`maxBuckets = 10,000`) | `DEFAULT_SHARED_KEY_RATE_LIMIT_RPM = 120` req / `60,000 ms` (stored per key as `rateLimitRpm`) | Valid batch charges `cost = requests.length` (`1..20`). Malformed, oversized, or duplicate-key requests after auth and origin checks charge `cost = 1` (returning `429` if exhausted). |
| `POST /rpc/:nodeId` | Two in-memory fixed windows: per-IP (`ip:<ip>`) and per-node (`node:<nodeId>`) (`maxBuckets = 10,000` each) | `RPC_RATE_LIMIT_PER_MIN = 120` req / `60,000 ms` each (configurable via env from `1` to `100,000`) | Initial `cost = 1` per limiter, plus `requests.length - 1` charged after batch validation. Response headers reflect whichever limiter has fewer remaining tokens. Client IP reads `X-Forwarded-For` (rightmost untrusted entry via `TRUSTED_PROXY_HOPS`, default `1`, range `1` to `20`) or `X-Real-IP` only when `TRUST_PROXY=true` (default `false`). |

### 3.3 Method policy

#### Shared pool (`POST /v1/rpc`): fail-closed allowlist (`SHARED_RPC_ALLOWLIST`, 42 methods)

Matching is exact and case-sensitive (`SHARED_RPC_ALLOWLIST.has(method)`). Pylon rejects any method not listed below (including wallet, admin, mining, or unrecognized methods) before forwarding upstream, returning HTTP `403`, JSON-RPC `-32093` (`FORBIDDEN_METHOD`), message `"RPC method is blocked on shared pool"`, and `data: { "method": "<name>" }`. For batches, a single disallowed method rejects the entire batch (`id: null`, with `data.method` set to the first disallowed method).

Chain read (`SHARED_READ_CHAIN_RPC_METHODS`, 30):
`paranoid_blockCount`, `paranoid_getChainInfo`, `paranoid_getBlockHash`, `paranoid_getBlockHeader`, `paranoid_getBlockHeaderByHash`, `paranoid_getHeaderByHeight`, `paranoid_getHeaderByHash`, `paranoid_getHistoryStepTerminal`, `paranoid_getSlotsByOwner`, `paranoid_getActiveSlotCount`, `paranoid_getStateInfo`, `paranoid_getStateMap`, `paranoid_getTx`, `paranoid_getBlock`, `paranoid_getBlockDetails`, `paranoid_getRecentTransactions`, `paranoid_getMiningInfo`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`, `paranoid_estimateFee`, `paranoid_estimateFeeDetailed`, `paranoid_validateAddress`, `paranoid_getSlotHints`, `paranoid_getSlotHintsSalted`, `paranoid_getEpochAnchor`, `paranoid_getMempoolInfo`, `paranoid_getMempoolSize`, `paranoid_getMempoolStats`, `paranoid_getMempoolEntry`, `paranoid_verifyReceipt`

Native protocol read (`SHARED_READ_NATIVE_RPC_METHODS`, 4):
`paranoid_getNativeProtocol`, `paranoid_getNativeCatalog`, `paranoid_getNativeMarket`, `paranoid_getNativeHoldings`

Contracts and objects (`SHARED_CONTRACT_RPC_METHODS`, 6):
`paranoid_getContractProtocol`, `paranoid_previewObjectCall`, `paranoid_createObject`, `paranoid_getObjectStatus`, `paranoid_getObjectInstances`, `paranoid_verifyObjectReceipt`

Transaction intents (`SHARED_TX_INTENT_RPC_METHODS`, 2):
`paranoid_prepareNativeIntent`, `paranoid_submitTxIntent`

#### Dedicated node (`POST /rpc/:nodeId`): denylist (`BLOCKED_RPC_METHODS`, 6 methods)

Method matching normalizes names with `method.trim().toLowerCase()`. Pylon forwards all other `parano1d` methods to the tenant node.

Process control (`BLOCKED_PROCESS_RPC_METHODS`, 2): `stop`, `paranoid_stop`

Mining (`BLOCKED_MINING_RPC_METHODS`, 4): `getBlockTemplate`, `submitBlock`, `paranoid_getBlockTemplate`, `paranoid_submitBlock`

A blocked single request returns HTTP `403`, JSON-RPC `-32093` (`FORBIDDEN_METHOD`), message `"RPC method is blocked"`, `id: request.id ?? null`, and `data: { "method": "<name>" }`. A batch containing any blocked method rejects the entire batch with HTTP `403`, `-32093`, message `"Batch contains a blocked RPC method"`, `id: null`, and `data: { "method": "<first_blocked>" }`.

## 4. Error-code contract

All Pylon gateway errors use the standard JSON-RPC 2.0 error envelope:

```json
{
  "jsonrpc": "2.0",
  "error": {
    "code": -32093,
    "message": "RPC method is blocked on shared pool",
    "data": { "method": "paranoid_stop" }
  },
  "id": 1
}
```

`data` is omitted when absent. `id` echoes the request `id` on post-parse single-request errors (`-32093`, `/v1/rpc` `-32097`, `-32098`, `-32099`) and is `null` for batches and pre-parse errors.

### 4.1 Pylon gateway error codes (`PYLON_RPC_ERROR_CODES`)

Gateway-only codes occupy `-32091` through `-32099` and always return with HTTP status `>= 400`.

| Code | Symbol | HTTP status | Trigger |
| :--- | :--- | :--- | :--- |
| `-32091` | `UNAUTHORIZED` | `401` | Missing or malformed `Authorization: Bearer` header; unknown or revoked API key (`/v1/rpc`); invalid token or unknown, deleted, or non-UUID `:nodeId` (`/rpc/:nodeId`, anti-oracle uniform response). |
| `-32092` | `PAYMENT_REQUIRED` | `402` | Dedicated node is `suspended`, or `active` with `paidUntil <= now` (`/rpc/:nodeId`). |
| `-32093` | `FORBIDDEN_METHOD` | `403` | Method not in `SHARED_RPC_ALLOWLIST` (`/v1/rpc`) or matched by `BLOCKED_RPC_METHODS` (`/rpc/:nodeId`). Includes `data: { "method": "<name>" }`. |
| `-32094` | `ORIGIN_DENIED` | `403` | Request `Origin` is missing or not an exact normalized match for a non-empty `allowedOrigins` list. Omits `Access-Control-Allow-Origin` and rate-limit headers. |
| `-32095` | `PAYLOAD_TOO_LARGE` | `413` | Request `Content-Length` or streamed body exceeds `MAX_RPC_BODY_BYTES` (`2,237,632` bytes). |
| `-32096` | `RATE_LIMITED` | `429` | Per-key sliding-window RPM (`/v1/rpc`) or per-IP / per-node fixed-window RPM (`/rpc/:nodeId`) exceeded. Includes `X-RateLimit-*` and `Retry-After`. |
| `-32097` | `NODE_UNAVAILABLE` | `503` | Zero healthy routable shared-pool nodes (`/v1/rpc`), or dedicated node is not `active` or has no valid internal host and port (`/rpc/:nodeId`). |
| `-32098` | `UPSTREAM_ERROR` | `502` | Upstream transport/network error, rejected `3xx` redirect, upstream response exceeding `MAX_RPC_BODY_BYTES`, or failed upstream body read (after 1 failover retry on `/v1/rpc`). |
| `-32099` | `UPSTREAM_TIMEOUT` | `504` | Upstream request timed out (`RPC_UPSTREAM_TIMEOUT_MS`, default `30,000 ms`) or aborted (`TimeoutError` / `AbortError`), after 1 failover retry on `/v1/rpc`. |

### 4.2 Standard JSON-RPC 2.0 error codes (`JSON_RPC_ERROR_CODES`)

| Code | Symbol | HTTP status | Source and trigger |
| :--- | :--- | :--- | :--- |
| `-32700` | `PARSE_ERROR` | `400` (gateway) / `200` (upstream) | Gateway returns `400` on invalid UTF-8, stream read failure, or malformed JSON (`JSON.parse` error). |
| `-32600` | `INVALID_REQUEST` | `400` (gateway) / `200` (upstream) | Gateway returns `400` on duplicate JSON object key (`data: { "key": "<name>" }`), invalid JSON-RPC 2.0 envelope (`data: { "code": "invalid_request" }`), empty batch (`data: { "code": "empty_batch" }`), or batch `> 20` (`data: { "code": "batch_too_large" }`). |
| `-32601` | `METHOD_NOT_FOUND` | `200` (upstream) | Returned verbatim by upstream `parano1d` when a forwarded method does not exist. |
| `-32602` | `INVALID_PARAMS` | `200` (upstream) | Returned verbatim by upstream `parano1d` on invalid method parameters. |
| `-32603` | `INTERNAL_ERROR` | `200` (upstream) | Returned verbatim by upstream `parano1d` on internal node errors. |

### 4.3 Upstream `noid_rpc` pass-through guarantee

`PYLON_RPC_ERROR_CODES` (`-32091`..`-32099`) are disjoint from upstream `parano1d` / `noid_rpc` server error codes (including `-32000`, `-32001`, `-32002`, `-32003`, `-32011`, and `-32041`).

Any HTTP `200` response from an upstream `parano1d` node (including JSON-RPC `error` responses carrying `-32000`, `-32001`, `-32002`, `-32003`, `-32011`, `-32041`, or standard `-32601`, `-32602`, `-32603`) passes through to the caller verbatim, with its original body and HTTP `200` status unchanged. Pylon never rewrites these responses and never retries them during `/v1/rpc` failover.

Clients must guard Pylon gateway error handling on `httpStatus >= 400` before interpreting `error.code` as a `PYLON_RPC_ERROR_CODES` gateway failure. Treat HTTP `200` payloads with an `error` field strictly as upstream `parano1d` / `noid_rpc` protocol errors.
