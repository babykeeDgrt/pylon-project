# Pylon JSON-RPC and API contract

This reference documents Pylon's JSON-RPC 2.0 gateways (`/v1/rpc` and `/rpc/:nodeId`), the Server-Sent Events stream (`/v1/stream`), the indexer proxy routes, and webhooks.

See also [README](../README.md) and the [deployment guide](./deployment.md).

## Contents

1. [Protocol compatibility](#1-protocol-compatibility)
2. [Endpoints and authentication](#2-endpoints-and-authentication)
3. [Limits, rate limiting, and method policy](#3-limits-rate-limiting-and-method-policy)
4. [Error-code contract](#4-error-code-contract)
5. [Server-Sent Events stream and indexer proxy](#5-server-sent-events-stream-and-indexer-proxy)
6. [Webhooks](#6-webhooks)

## 1. Protocol compatibility

| Property | Rule |
| :--- | :--- |
| Upstream node | `parano1d v2.1.0` (`PARANO1D_VERSION=v2.1.0`). |
| Network | Mainnet only. `parano1d v2.1.0` targets mainnet by default and has no `--network` CLI flag. `PARANO1D_NETWORK` defaults to `mainnet`, and the container entrypoint rejects other values. |
| Transport | JSON-RPC 2.0 over HTTP `POST` with `Content-Type: application/json`. |
| Verbatim body forwarding | Both gateways parse incoming JSON only to validate the envelope and method names. They forward the raw UTF-8 request body and return the raw upstream response body without re-serializing it, so unsigned 64-bit integers (`u64` up to `18446744073709551615`, above `Number.MAX_SAFE_INTEGER`) keep full precision. |
| Duplicate-key guard | Before calling `JSON.parse`, a strict RFC 8259 scanner rejects duplicate object keys (decoding escapes including `\uXXXX` and surrogate pairs) so Pylon and `parano1d` cannot disagree on which key wins. Duplicates return HTTP `400` / `-32600` with `data: { "key": "<name>" }`. |
| Client-side ZK proving | Pylon does not generate zero-knowledge proofs on the server. Clients build proofs locally (for example with `parano1d-prover-wasm`, a separate client-side prover) before submitting signed or authorized transaction intents via `paranoid_submitTxIntent` (optionally prepared with `paranoid_prepareNativeIntent`). |
| Upstream headers and redirects | Pylon strips gateway `Authorization` and browser `Origin` headers before forwarding and sends only `Content-Type: application/json` upstream. Upstream fetches use `redirect: "manual"` and reject `3xx` responses as `502` / `-32098`. |

## 2. Endpoints and authentication

| Feature | Shared pool (`POST /v1/rpc`) | Dedicated node (`POST /rpc/:nodeId`) |
| :--- | :--- | :--- |
| Target | Round-robin across healthy shared-pool `parano1d` nodes | Single tenant `parano1d` container (`http://<internalHost>:<rpcPort>/`, internal port default `9602` forwarding to loopback `9601`) |
| Auth credential | `Authorization: Bearer pyl_sk_<secret>` (API key) | `Authorization: Bearer <token>` (32-byte base64url node token) |
| Anti-oracle `401` | Uniform `401` / `-32091` for invalid or revoked keys | Uniform `401` / `-32091` for non-UUID, unknown, deleted, or wrong-token requests |
| Origin restriction | Per-API-key `allowedOrigins` (`POST /api/shared-keys`, `PATCH /api/shared-keys/:id`) | Per-node `allowedOrigins` (`PATCH /api/nodes/:id/origins`) |
| Method policy | Fail-closed allowlist (`42` methods) | Denylist (`6` blocked process and mining methods) |
| Rate limiter | Sliding window per API key (default `120` RPM) | Fixed window per IP and per node (default `120` RPM each) |
| Billing gate | None | HTTP `402` / `-32092` if `suspended` or `paidUntil <= now` |
| Failover | At most 1 retry to a different healthy node | None (single target) |

### 2.1 Shared pool: `POST /v1/rpc` (and `OPTIONS /v1/rpc`)

The `Authorization` header must match `/^Bearer (\S+)$/i` (case-insensitive scheme, single ASCII space, no internal or trailing whitespace), and the token must start with `SHARED_API_KEY_PREFIX` (`pyl_sk_`) followed by a non-empty suffix. Missing or malformed headers, or tokens without that prefix, return HTTP `401` / `-32091` (`"Missing or malformed API key"`).

Pylon hashes the key with SHA-256 and compares it in constant time (`crypto.timingSafeEqual`). Unknown or revoked (`revokedAt !== null`) keys return HTTP `401` / `-32091` (`"Invalid or revoked API key"`). Both `401` responses include wildcard CORS (`Access-Control-Allow-Origin: *`). Updates to `last_used_at` run asynchronously and are throttled to once every `60,000 ms` per key.

The pool manager polls targets (`SHARED_POOL_URLS`, or Docker-managed containers up to `SHARED_POOL_SIZE`, default `1`, range `0..16`) every `SHARED_POOL_POLL_INTERVAL_MS` (default `12,000 ms`, range `1,000..120,000 ms`) with a `5,000 ms` probe timeout. Each probe calls `paranoid_getChainInfo`, `paranoid_getPeerCount`, and `paranoid_getNodeStatus`. A node counts as `healthy` and routable only when:

- It responds to `paranoid_getChainInfo` or `paranoid_getPeerCount`
- It reports `peers >= 1` (`SHARED_POOL_MIN_PEERS`)
- Its tip lag satisfies `highestTip - tipHeight <= 2` (`SHARED_POOL_MAX_TIP_LAG_BLOCKS`)
- It does not report `synced === false`

When no healthy nodes are available, Pylon returns HTTP `503` / `-32097` (`"No healthy shared pool nodes available"`).

Healthy nodes are selected round-robin. If the first attempt hits a transport error (network failure, timeout or abort, or rejected `3xx` redirect) or returns HTTP `502`, `503`, or `504`, Pylon retries once against a different healthy node. Normal HTTP `200` responses (including HTTP `200` JSON-RPC error objects) and other HTTP statuses are never retried.

### 2.2 Dedicated node: `POST /rpc/:nodeId` (and `OPTIONS /rpc/:nodeId`)

The `Authorization` header must match `/^Bearer (\S+)$/i`; missing or malformed headers return HTTP `401` / `-32091` (`"Missing or malformed Bearer token"`). The per-IP rate limit runs next, before any node lookup.

Before querying the database, Pylon verifies that `:nodeId` is a canonical hyphenated UUID. If `:nodeId` is not a UUID, does not exist, or has `status === "deleted"`, Pylon still runs constant-time SHA-256 verification against a 64-character dummy hex hash (`0` repeated 64 times) and returns the same HTTP `401` / `-32091` (`"Invalid Bearer token"`) response used for a wrong token on a live node. Callers cannot determine whether a node ID exists from timing or error text.

Billing and readiness checks run after authentication, origin validation, and the initial per-node rate limit. If `node.status === "suspended"`, or `node.status === "active"` with `paidUntil <= now`, Pylon returns HTTP `402` / `-32092` (`"Node suspended: payment required"`). If `node.status !== "active"`, `internalHost` is missing, or the internal host and port fail SSRF validation, Pylon returns HTTP `503` / `-32097` (`"Node is not ready"`).

### 2.3 `allowedOrigins` and CORS behavior (both endpoints)

Each API key or node accepts at most `MAX_RPC_ALLOWED_ORIGINS = 10` unique origins. Every entry normalizes to canonical `http(s)://host[:port]`. Pylon rejects empty strings, `"null"`, wildcards (`*`), paths, trailing `/` or `:`, query strings (`?`), fragments (`#`), userinfo (`@`), backslashes (`\`), whitespace, and non-`http:`/`https:` schemes.

Origin checks run after authentication succeeds:

- If `allowedOrigins` is empty (`[]`), Pylon allows any request (including non-browser clients with no `Origin` header), sets `Access-Control-Allow-Origin: *`, and omits `Vary: Origin`.
- If `allowedOrigins` is non-empty, the `Origin` header is required and must normalize to an exact entry in the list. Allowed responses echo the normalized origin in `Access-Control-Allow-Origin` and set `Vary: Origin`. A missing or non-matching `Origin` returns HTTP `403` / `-32094` (`"Origin not allowed for this API key"`) with no `Access-Control-Allow-Origin` header, no rate-limit headers, no quota charge, and no upstream call.

Preflight requests (`OPTIONS /v1/rpc` and `OPTIONS /rpc/:nodeId`) return `204 No Content` with:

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
| Max request body | `MAX_RPC_BODY_BYTES` | `2,237,632` bytes (~2.13 MiB) | Early `Content-Length` check plus strict streaming UTF-8 read; returns HTTP `413` / `-32095` (`PAYLOAD_TOO_LARGE`). Invalid UTF-8 or a stream error returns HTTP `400` / `-32700` (`PARSE_ERROR`). |
| Max upstream response body | `MAX_RPC_BODY_BYTES` | `2,237,632` bytes (~2.13 MiB) | `Content-Length` check plus streaming read on the upstream response; returns HTTP `502` / `-32098` (`UPSTREAM_ERROR`). |
| Max JSON-RPC batch size | `MAX_RPC_BATCH_SIZE` | `20` requests | Empty batch `[]` returns HTTP `400` / `-32600` (`data: { "code": "empty_batch" }`). Length `> 20` returns HTTP `400` / `-32600` (`data: { "code": "batch_too_large" }`). |
| Upstream RPC timeout | `RPC_UPSTREAM_TIMEOUT_MS` | `30,000 ms` (configurable `1,000` to `300,000 ms`) | `AbortSignal.timeout(rpcUpstreamTimeoutMs)` per upstream attempt; returns HTTP `504` / `-32099` (`UPSTREAM_TIMEOUT`). |

Envelope validation (`parseJsonRpcPayload`) accepts either a single request object or a non-empty batch array (`1` to `20` elements). Each element must be a plain JSON object with `"jsonrpc": "2.0"`, a non-empty string `"method"`, an optional `"id"` (string, finite number, or `null`), and optional `"params"` (array or plain object). Anything else fails with HTTP `400` / `-32600` and `data: { "code": "invalid_request" }`.

### 3.2 Rate limits

All rate-limited endpoints return `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` (Unix epoch seconds, rounded up), plus `Retry-After` (integer seconds, minimum `1`) on HTTP `429` rejections. Denials are atomic and do not consume tokens from the bucket.

| Endpoint | Algorithm and scope | Default limit and window | Batch and error weighting |
| :--- | :--- | :--- | :--- |
| `POST /v1/rpc` | In-memory sliding window per API key (`maxBuckets = 10,000`) | `DEFAULT_SHARED_KEY_RATE_LIMIT_RPM = 120` req / `60,000 ms` (stored per key as `rateLimitRpm`) | Valid batches charge `cost = requests.length` (`1..20`). Malformed, oversized, or duplicate-key requests that pass auth and origin checks charge `cost = 1` (returning `429` if exhausted). |
| `POST /rpc/:nodeId` | Two in-memory fixed windows: per-IP (`ip:<ip>`) and per-node (`node:<nodeId>`) (`maxBuckets = 10,000` each) | `RPC_RATE_LIMIT_PER_MIN = 120` req / `60,000 ms` each (configurable `1..100,000`) | Initial `cost = 1` per limiter, plus `requests.length - 1` charged after batch validation. Response headers reflect whichever limiter has fewer remaining tokens. Client IP reads `X-Forwarded-For` (rightmost untrusted entry via `TRUSTED_PROXY_HOPS`, default `1`, range `1..20`) or `X-Real-IP` only when `TRUST_PROXY=true` (default `false`). |

### 3.3 Method policy

#### Shared pool (`POST /v1/rpc`): fail-closed allowlist (`SHARED_RPC_ALLOWLIST`, 42 methods)

Matching is exact and case-sensitive (`SHARED_RPC_ALLOWLIST.has(method)`). Pylon rejects any method outside this list (including wallet, admin, mining, and unknown methods) before hitting upstream, returning HTTP `403`, JSON-RPC `-32093` (`FORBIDDEN_METHOD`), message `"RPC method is blocked on shared pool"`, and `data: { "method": "<name>" }`. In a batch, one disallowed method rejects the entire batch (`id: null`, with `data.method` set to the first disallowed method).

| Category (constant) | Count | Methods |
| :--- | :--- | :--- |
| Chain read (`SHARED_READ_CHAIN_RPC_METHODS`) | 30 | `paranoid_blockCount`, `paranoid_getChainInfo`, `paranoid_getBlockHash`, `paranoid_getBlockHeader`, `paranoid_getBlockHeaderByHash`, `paranoid_getHeaderByHeight`, `paranoid_getHeaderByHash`, `paranoid_getHistoryStepTerminal`, `paranoid_getSlotsByOwner`, `paranoid_getActiveSlotCount`, `paranoid_getStateInfo`, `paranoid_getStateMap`, `paranoid_getTx`, `paranoid_getBlock`, `paranoid_getBlockDetails`, `paranoid_getRecentTransactions`, `paranoid_getMiningInfo`, `paranoid_getPeerCount`, `paranoid_getNodeStatus`, `paranoid_estimateFee`, `paranoid_estimateFeeDetailed`, `paranoid_validateAddress`, `paranoid_getSlotHints`, `paranoid_getSlotHintsSalted`, `paranoid_getEpochAnchor`, `paranoid_getMempoolInfo`, `paranoid_getMempoolSize`, `paranoid_getMempoolStats`, `paranoid_getMempoolEntry`, `paranoid_verifyReceipt` |
| Native protocol read (`SHARED_READ_NATIVE_RPC_METHODS`) | 4 | `paranoid_getNativeProtocol`, `paranoid_getNativeCatalog`, `paranoid_getNativeMarket`, `paranoid_getNativeHoldings` |
| Contracts and objects (`SHARED_CONTRACT_RPC_METHODS`) | 6 | `paranoid_getContractProtocol`, `paranoid_previewObjectCall`, `paranoid_createObject`, `paranoid_getObjectStatus`, `paranoid_getObjectInstances`, `paranoid_verifyObjectReceipt` |
| Transaction intents (`SHARED_TX_INTENT_RPC_METHODS`) | 2 | `paranoid_prepareNativeIntent`, `paranoid_submitTxIntent` |

#### Dedicated node (`POST /rpc/:nodeId`): denylist (`BLOCKED_RPC_METHODS`, 6 methods)

Method names are normalized with `method.trim().toLowerCase()`. Any method outside this denylist is forwarded to the tenant node.

| Category (constant) | Count | Methods |
| :--- | :--- | :--- |
| Process control (`BLOCKED_PROCESS_RPC_METHODS`) | 2 | `stop`, `paranoid_stop` |
| Mining (`BLOCKED_MINING_RPC_METHODS`) | 4 | `getBlockTemplate`, `submitBlock`, `paranoid_getBlockTemplate`, `paranoid_submitBlock` |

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

Pylon omits `data` when there is no extra context. For single requests, `id` echoes the request `id` on post-parse errors (`-32093`, `-32098`, `-32099`, and `-32097` on `/v1/rpc`). For batches and pre-parse errors (including `-32097` on `/rpc/:nodeId`, which runs before body parsing), `id` is `null`.

### 4.1 Pylon gateway error codes (`PYLON_RPC_ERROR_CODES`)

Gateway-only codes occupy `-32091` through `-32099` and always return HTTP status `>= 400`.

| Code | Symbol | HTTP status | Trigger |
| :--- | :--- | :--- | :--- |
| `-32091` | `UNAUTHORIZED` | `401` | Missing or malformed `Authorization: Bearer` header; unknown or revoked API key (`/v1/rpc`); invalid token or unknown, deleted, or non-UUID `:nodeId` (`/rpc/:nodeId`, anti-oracle uniform response). |
| `-32092` | `PAYMENT_REQUIRED` | `402` | Dedicated node is `suspended`, or `active` with `paidUntil <= now` (`/rpc/:nodeId`). |
| `-32093` | `FORBIDDEN_METHOD` | `403` | Method not in `SHARED_RPC_ALLOWLIST` (`/v1/rpc`) or matched by `BLOCKED_RPC_METHODS` (`/rpc/:nodeId`). Includes `data: { "method": "<name>" }`. |
| `-32094` | `ORIGIN_DENIED` | `403` | Request `Origin` is missing or not an exact normalized match for a non-empty `allowedOrigins` list. Omits `Access-Control-Allow-Origin` and rate-limit headers. |
| `-32095` | `PAYLOAD_TOO_LARGE` | `413` | Request `Content-Length` or streamed body exceeds `MAX_RPC_BODY_BYTES` (`2,237,632` bytes). |
| `-32096` | `RATE_LIMITED` | `429` | Per-key sliding-window RPM (`/v1/rpc`) or per-IP / per-node fixed-window RPM (`/rpc/:nodeId`) exceeded. Includes `X-RateLimit-*` and `Retry-After`. |
| `-32097` | `NODE_UNAVAILABLE` | `503` | Zero healthy routable shared-pool nodes (`/v1/rpc`), or dedicated node is not `active` or has no valid internal host and port (`/rpc/:nodeId`). |
| `-32098` | `UPSTREAM_ERROR` | `502` | Upstream transport or network error, rejected `3xx` redirect, upstream response exceeding `MAX_RPC_BODY_BYTES`, or failed upstream body read (after 1 failover retry on `/v1/rpc`). |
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

`PYLON_RPC_ERROR_CODES` (`-32091`..`-32099`) do not overlap with upstream `parano1d` / `noid_rpc` server error codes (including `-32000`, `-32001`, `-32002`, `-32003`, `-32011`, and `-32041`).

Any HTTP `200` response from an upstream `parano1d` node (including JSON-RPC `error` payloads carrying `-32000`, `-32001`, `-32002`, `-32003`, `-32011`, `-32041`, or standard `-32601`, `-32602`, `-32603`) passes through to the caller verbatim with its original body and HTTP `200` status. Pylon never rewrites these responses and never retries them during `/v1/rpc` failover.

In client code, check `httpStatus >= 400` before treating `error.code` as a Pylon gateway error. Treat HTTP `200` payloads with an `error` field strictly as upstream `parano1d` / `noid_rpc` protocol errors.

## 5. Server-Sent Events stream and indexer proxy

When `INDEXER_URL` is configured, the control plane mounts the authenticated SSE proxy at `GET /v1/stream`, authenticated indexer reads under `/v1/indexer/*`, and public console routes under `/api/public/indexer/*`.

### 5.1 SSE stream (`GET /v1/stream` and `OPTIONS /v1/stream`)

`GET /v1/stream` forwards directly to `${INDEXER_URL}/stream` without buffering. It uses the same `pyl_sk_` Bearer API key auth, per-key `allowedOrigins` check, and per-key `rateLimitRpm` sliding-window rate limit (charging 1 token per stream connection in the route's limiter). If no API key store is wired, it returns `503` (`"Stream API key auth is not configured"`).

`OPTIONS /v1/stream` returns `204` with `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers: Authorization, Last-Event-ID`, and `Access-Control-Max-Age: 600`. Responses (other than `403` origin denials) expose `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, `Retry-After`, and `X-Indexer-Lossless-Ints` via `Access-Control-Expose-Headers`.

#### Query parameters and resume

| Parameter | Rule |
| :--- | :--- |
| `since_seq` | Non-negative integer. Non-numeric values return `400` (`"since_seq must be a non-negative integer"`). |
| `types` | Comma-separated event type filter, applied by the indexer. |
| `raw_ints` | `1` sends integers as raw unquoted JSON numbers. Any other value quotes unsafe integers. |

The proxy forwards only these three query parameters when non-empty, plus a non-empty `Last-Event-ID` header. The indexer prefers `since_seq` when present and non-empty, falling back to `Last-Event-ID` otherwise. Because every event frame carries `id: <seq>`, a reconnecting client can pass its last received `id` to resume cleanly after that event.

#### Response format and proxy errors

| Header | Value |
| :--- | :--- |
| `Content-Type` | `text/event-stream; charset=utf-8` |
| `Cache-Control` | `no-cache, no-transform` |
| `Connection` | `keep-alive` |
| `X-Accel-Buffering` | `no` |
| `X-Indexer-Lossless-Ints` | `quoted` (default) or `raw` (`raw_ints=1`) |

Event frames use standard SSE fields: `id: <seq>`, `event: <type>`, and `data: <single-line JSON>`. By default, integers above `Number.MAX_SAFE_INTEGER` inside `data` are quoted as decimal strings so `JSON.parse` does not round them. While the stream is idle, the indexer sends `: keepalive` comment frames every `15s` (`DEFAULT_STREAM_KEEPALIVE_MS`). Clients should ignore lines starting with `:`.

Proxy error responses:
- `400`: `"since_seq must be a non-negative integer"`
- `401`: `"Missing or malformed API key"` or `"Invalid or revoked API key"`
- `403`: `"Origin not allowed for this API key"` (omits `Access-Control-Allow-Origin` and rate-limit headers)
- `429`: `"Rate limit exceeded"` (includes `retryAfterSeconds`)
- `502`: `"Indexer stream returned HTTP <status>"` when the upstream indexer returns a non-2xx status
- `503`: `"Indexer stream unavailable"` (including upstream `3xx` redirects with `reason: "redirect_rejected"`), or `"Stream API key auth is not configured"`

Closing the client connection aborts the upstream fetch to the indexer.

#### Ordering guarantee in the indexer

The indexer's `/stream` handler subscribes to live events before querying SQLite for the backlog. While it replays stored events in bounded batches of `500`, any new live events buffer in memory. Once replay finishes, it flushes the buffer and switches to direct live streaming. Every send checks `seq <= lastSentSeq`, so events committed during the backlog query are neither dropped nor sent twice.

> Browser `EventSource` limitation: Standard browser `new EventSource(url)` cannot send custom `Authorization` headers, so pointing it at `GET /v1/stream` fails with HTTP `401` (`"Missing or malformed API key"`). Use `fetch()` streaming with `ReadableStream` instead, or keep the API key behind your own server-side proxy.

The web console generates a ready-to-use snippet via `buildStreamFetchSnippet(streamUrl, apiKey)` in `apps/web/src/lib/format.ts`. Here is a fuller version:

```ts
const controller = new AbortController();

async function streamEvents(
  baseUrl: string,
  apiKey: string, // pyl_sk_...
  options: { lastEventId?: string; sinceSeq?: number; types?: string } = {},
) {
  const url = new URL('/v1/stream', baseUrl);
  if (options.sinceSeq !== undefined) url.searchParams.set('since_seq', String(options.sinceSeq));
  if (options.types) url.searchParams.set('types', options.types);

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'text/event-stream',
  };
  if (options.lastEventId) {
    headers['Last-Event-ID'] = options.lastEventId;
  }

  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: controller.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`Stream failed with HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        if (!frame || frame.startsWith(':')) continue; // skip keepalives
        let id: string | undefined;
        const dataLines: string[] = [];
        for (const line of frame.split('\n')) {
          if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) {
          console.log({ id, data: dataLines.join('\n') });
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// Call controller.abort() to cleanly close the stream and abort the upstream request.
```

### 5.2 Indexer read endpoints

When `INDEXER_URL` is configured, the control plane proxies indexer read routes with a `15,000 ms` upstream timeout (`INDEXER_UPSTREAM_TIMEOUT_MS`) and a `MAX_RPC_BODY_BYTES` body cap on both requests and responses. It forwards raw response bodies verbatim so `u64` values keep full precision, propagates `X-Indexer-Lossless-Ints`, rejects upstream `3xx` redirects as `503`, and strips `Authorization` and `Origin` headers before forwarding.

| Route | Auth, CORS, and rate limit | Forwarded query params |
| :--- | :--- | :--- |
| `GET /v1/indexer/status`, `/blocks/:heightOrHash`, `/tx/:txid`, `/contracts/openings/:txidOrOpeningHash`, `/mempool` | `Bearer pyl_sk_<secret>`, per-key `allowedOrigins`, per-key `rateLimitRpm` sliding window | None |
| `GET /v1/indexer/blocks`, `/txs` | Same as above | `cursor`, `limit`, `kind` |
| `POST /v1/indexer/receipts/verify` | Same as above | None (JSON body capped at `MAX_RPC_BODY_BYTES`) |
| `GET /api/public/indexer/status`, `/api/public/indexer/proof/:query` | None; CORS via `ALLOWED_ORIGINS`; `30` RPM per IP (`PUBLIC_INDEXER_READ_LIMIT_PER_MIN`) | None |
| `POST /api/public/indexer/receipts/verify` | None; CORS via `ALLOWED_ORIGINS`; `10` RPM per IP (`PUBLIC_INDEXER_VERIFY_LIMIT_PER_MIN`) | None (JSON body capped at `MAX_RPC_BODY_BYTES`) |

`OPTIONS /v1/indexer/*` returns `204` with wildcard CORS; `OPTIONS /api/public/indexer/*` evaluates `ALLOWED_ORIGINS` (`204` when allowed, `403` when denied).

## 6. Webhooks

Webhooks push indexer events to an HTTPS endpoint. When `INDEXER_URL` is set, the control-plane worker polls the indexer, enqueues one delivery row per matching active subscription, and sends signed `POST` requests.

### 6.1 Management API

All routes live under `/api/webhooks`, require user authentication (`userAuth`), enforce CORS via `ALLOWED_ORIGINS` (`GET, POST, PATCH, DELETE, OPTIONS` with `Authorization` and `Content-Type`), and share the `API_NODES_RATE_LIMIT_PER_MIN` per-IP rate limit (`30` RPM by default). Request bodies on `POST` and `PATCH` are capped at `65,536` bytes (`MAX_CONTROL_PLANE_BODY_BYTES`). Subscriptions are scoped to their owner; an invalid UUID or a webhook owned by another user returns `404` (`"Webhook not found"`).

| Route | Behavior |
| :--- | :--- |
| `GET /api/webhooks` | Returns `200` `{ webhooks }`. |
| `POST /api/webhooks` | Body `{ url, eventTypes }` (`event_types` is also accepted). Returns `201` `{ webhook, secret }`. The plaintext `whsec_` secret is returned once here and stored encrypted at rest as `secret_enc`. |
| `PATCH /api/webhooks/:id` | Body with at least one of `url`, `eventTypes`, `active`. Setting `active: true` resets `consecutiveFailures` to `0` and clears `pausedReason`. Returns `200` `{ webhook }`. |
| `DELETE /api/webhooks/:id` | Returns `200` `{ id, deleted: true }`. |
| `GET /api/webhooks/:id/deliveries` | Optional `limit` (default `50`, clamped to `1..100`). Returns `200` `{ deliveries }`. |
| `POST /api/webhooks/:id/test` | Enqueues a `webhook.test` delivery (`eventSeq: 0`). Returns `202` `{ delivery }`. |

Input validation rules:

- `url` is validated by `validateWebhookUrl`: max `2048` characters, no whitespace, credentials, or `#` fragments, `https://` required (loopback `http://` is permitted only in `AUTH_MODE=local-test`), and private, loopback, `.internal`, and cloud metadata hosts are blocked. Before every delivery attempt, the worker resolves DNS again and blocks any non-public IP address.
- `eventTypes` must contain `1..32` unique entries matching `*` or a lowercase dotted name (`/^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,3}$/`).
- Emitted indexer event types: `block.canonical`, `block.finalized`, `tx.mined`, `contract.call`, `contract.close`, `reorg.detected`, `indexer.gap`, `mempool.tx`, `mempool.opening`, and `mempool.evicted` (plus `webhook.test` for test pings).
- Bad input returns `400`, oversized bodies return `413`, and store failures return `500`.

### 6.2 Delivery request and signature

Each delivery sends a `POST` to the subscription URL with `redirect: "manual"` (any `3xx` counts as a failure) and a `10,000 ms` timeout. The JSON body for indexer events carries `seq`, `event_id`, `type`, `block_height`, `block_hash`, `txid`, `payload`, and `created_at` (test pings carry `seq: 0`, `event_id`, `type: "webhook.test"`, `payload`, and `created_at`).

| Header | Value |
| :--- | :--- |
| `Content-Type` | `application/json` |
| `X-Pylon-Signature` | `t=<unix seconds>,v1=<hex>` |
| `X-Pylon-Event-Id` | Event ID |
| `X-Pylon-Event-Type` | Event type |
| `X-Pylon-Timestamp` | Unix seconds, equal to `t` |

The signature is `HMAC-SHA256(secret, "<t>." + rawBody)` encoded as lowercase hex, using the full `whsec_...` string as the key and the exact UTF-8 body bytes. On the receiving side, verify against the raw body before parsing JSON, compare digests in constant time, and reject timestamps more than `300` seconds off from current time (`DEFAULT_SIGNATURE_TOLERANCE_SEC`). `verifyWebhookSignature` in `apps/control-plane/src/webhooks/signing.ts` implements this check and supports multiple `v1` signatures. Any `2xx` response marks the delivery `delivered`.

### 6.3 Event polling and lossless integers

The worker polls `GET ${INDEXER_URL}/events?since_seq=<cursor>&limit=<n>` every `5,000 ms` (default batch `100`). It parses the response with `parseJsonLosslessU64`, which converts integers above `Number.MAX_SAFE_INTEGER` (and any numeric `balance_micronoid` field) into canonical decimal strings. It then serializes each event with `JSON.stringify(event)` and signs those exact bytes, so receivers get lossless `u64` strings covered by the HMAC signature. Events are filtered per subscription (`*` matches everything), and enqueueing is idempotent on `(subscription_id, event_id)`.

### 6.4 Retry, dead letters, and cursor

| Rule | Behavior |
| :--- | :--- |
| Backoff after failures 1 to 5 | `10s`, `1m`, `5m`, `30m`, `2h`. |
| Maximum attempts | `6` total attempts. The sixth failure marks the delivery `dead`. |
| Circuit breaker | After `10` consecutive failures, the subscription is set `active: false` with `pausedReason` set to `Auto-paused after <n> consecutive delivery failures`. Any successful delivery resets the counter and clears `pausedReason`. |
| Paused subscription | Pending non-test deliveries are marked `dead` (`Subscription is paused`). `webhook.test` deliveries still run so operators can verify fixes before re-enabling. |
| Deleted subscription | All pending deliveries (including `webhook.test`) are marked `dead` (`Subscription deleted`). |

The fan-out cursor lives in `webhook_cursor` (`id = 'default'`, column `last_seq`). After deliveries for a polled batch are enqueued, the cursor advances to the highest `seq` in that batch. The SQLite store updates it with `last_seq = MAX(existing, new)` so it never moves backward. The Supabase store currently uses an unconditional `upsert` on `id` and writes whatever value it receives.
