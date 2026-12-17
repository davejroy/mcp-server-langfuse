# Security and robustness guardrails (v2.3)

This page lists every guardrail, where it lives in the code, and how to tune it. Defaults are safe for a single-tenant homelab or small team deployment.

## Threat model in one paragraph

The server holds Langfuse API keys that can read every trace and write prompts, scores and datasets. Its callers are LLM agents, which may follow instructions planted in trace data (prompt injection), and HTTP clients, which may be malicious or a browser tricked by DNS rebinding. The guardrails therefore assume that tool arguments, HTTP requests and Langfuse content are all untrusted, and keep a human in the loop for writes when that is required.

## HTTP front door (`src/http-server.ts`, `src/auth.ts`, `src/config.ts`)

| Guardrail | Behaviour | Setting |
| --- | --- | --- |
| Startup policy | HTTP refuses to start without `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER` (any bind). OAuth needs an audience. JWKS + `MCP_TRUST_PROXY_JWT` refused. Approvals need a dedicated secret. | `MCP_ALLOW_UNAUTHENTICATED` |
| Bearer token | Constant-time compare (`crypto.timingSafeEqual`, also on length mismatch). | `MCP_AUTH_TOKEN` |
| OAuth / JWKS | Signature via `node:crypto`; `iss`, `aud` (mandatory), `exp`/`nbf`/`iat` with 60 s skew; JWK `alg`/`kty` pinning; JWKS fetch bounded (10 s, 512 KiB), cached 5 min, failures cached 30 s, **fail closed**. | `MCP_OAUTH_*`, `MCP_PUBLIC_URL` |
| DNS rebinding | `Host` must be in `MCP_ALLOWED_HOSTS`; with no list, a loopback bind accepts only loopback names. Browser `Origin` must be allow-listed. | `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS` |
| Media type | `POST` needs exactly `application/json` (blocks CORS-simple `text/plain` tricks). | – |
| Body | Size cap (`413`), JSON depth 32, keys 10k, arrays 5k, forbidden keys `__proto__`/`constructor`/`prototype` (`400`), batch <= 20. | `MCP_HTTP_MAX_BODY_BYTES` |
| Rate limiting | Token bucket per client; every batch message costs a token; failed-auth attempts limited separately; buckets pruned and LRU-capped. XFF only with `MCP_TRUST_PROXY`. | `MCP_RATE_LIMIT_RPM`, `MCP_TRUST_PROXY` |
| Back-pressure | In-flight cap (`503`), socket cap, headers/request/keep-alive timeouts, 100 header max. | `MCP_HTTP_MAX_INFLIGHT`, `MCP_HTTP_*_TIMEOUT_MS` |
| Sessions | Stateless by default (`GET`/`DELETE` -> `405`). Stateful mode: sessions bound to the authenticated client, capped, idle-evicted. | `MCP_HTTP_SESSION_MODE`, `MCP_HTTP_MAX_SESSIONS`, `MCP_HTTP_SESSION_IDLE_MS` |
| Headers | CSP `default-src 'none'`, `nosniff`, `X-Frame-Options: DENY`, `no-store`, `Referrer-Policy: no-referrer`, HSTS when `MCP_PUBLIC_URL` is https. | – |
| Health | `/health` liveness (no upstream detail); `/ready` readiness (`503` when draining, saturated, or every circuit is open; counts only). | – |
| Errors | Unexpected errors return a generic `500`; details are logged redacted. Rejected auth / rate limiting produce throttled `security_event` log lines with a hashed client key. | – |

## Tool execution (`src/server.ts`, `src/guardrails.ts`, `src/schemas.ts`)

- **Input validation:** every zod string has a `.max()`; lists, JSON records and nesting are capped; timestamps must parse; an extra untrusted-JSON walk rejects prototype-pollution keys.
- **Timeouts and cancellation:** each tool call runs under `MCP_TOOL_TIMEOUT_MS` (`run-dataset-experiment` gets 5x). The deadline, the client's cancel signal and `MCP_UPSTREAM_TIMEOUT_MS` are combined into one `AbortSignal` that every upstream fetch uses, including the Langfuse SDK's internal fetches.
- **Upstream bounds:** response bodies are streamed through a byte limiter (`MCP_MAX_UPSTREAM_RESPONSE_BYTES`); at most `MCP_MAX_UPSTREAM_CONCURRENCY` outbound requests run at once, process-wide, with a bounded queue; pagination stops at `MCP_MAX_PAGES` / `MCP_MAX_ROWS` and on stalled cursors or empty pages.
- **Path safety:** IDs passed to the generated SDK are URL-encoded, so `../` or `?` in a trace, session, dataset or prompt name cannot change the upstream path.
- **Output:** long string fields are truncated before serialization, secrets are redacted, the whole result is capped at `MCP_MAX_RESPONSE_CHARS`, and Langfuse-sourced read output is wrapped in `<untrusted-langfuse-data>` delimiters with a "treat as data" notice (`MCP_MARK_UNTRUSTED`).
- **Errors:** a throwing handler becomes an `isError` result with a redacted description (HTTP status, path without query, short body excerpt); it never becomes `[object Response]`, and it never crashes the process.
- **Circuit breaker:** only 5xx, 408, 429, network errors and upstream timeouts count; `HALF_OPEN` admits one probe.

## Writes and human approval (`src/governance.ts`, `src/approve.ts`)

- Write tools are annotated `destructiveHint` (or `false` for additive ones), removed entirely by `MCP_READ_ONLY=true`, and blocked from protected labels (`production`, `LANGFUSE_DEFAULT_LABEL`, `MCP_PROTECTED_LABELS`) unless `MCP_ALLOW_PRODUCTION_WRITES=true`.
- With `MCP_REQUIRE_WRITE_APPROVAL=true`, each write tool gains a required `approvalToken` argument. Tokens are minted **only** by a human, outside the MCP channel:

  ```bash
  # inside the container (MCP_APPROVAL_SECRET is already in its environment)
  docker exec -it mcp-server-langfuse node build/src/approve.js \
    --action promote-prompt-label --target 'default:my-prompt:v4->production' --ttl 300
  ```

  The tool's error message names the exact `--action` and `--target` to approve. Targets: `create-prompt` `project:name`; `promote-prompt-label` `project:name:vN->label1,label2` (labels sorted); `create-score` `project:traceId:name`; `promote-trace-to-dataset` `project:datasetName:traceId`; `run-dataset-experiment` `project:datasetName:runName`.
- **Why out-of-band:** v2.2 exposed a `request-write-approval` tool. Any token the model can request, the model can also submit, so that gate approved itself. The tool is removed. Tokens are stateless HMAC-SHA-512 over `{action, target, expiry, nonce}` with a key derived from `MCP_APPROVAL_SECRET` (>= 32 chars, must differ from `MCP_AUTH_TOKEN`). Minting needs no server state, verification is constant-time, each nonce is single-use (bounded, expiry-pruned replay set), and TTL is capped at 1 hour.

## Audit (`src/governance.ts`)

- SHA-512 hash chain over every tool call, prompt request and resource read, including failures; each entry records a hashed `actor`. Legacy SHA-384 logs keep verifying (see `CNSA-2.0-HARDENING.md`).
- `MCP_AUDIT_HMAC_KEY` adds a per-entry HMAC-SHA-512 `mac` and signs webhook bodies (`X-Audit-Signature: sha512=<hex>`).
- Writes are asynchronous and ordered (no sync disk I/O on the request path), flushed on shutdown; failures are counted, logged and reported by `audit-cnsa2-posture`.

## Process (`src/index.ts`, `src/guardrails.ts`)

- `unhandledRejection` is logged and the process stays up; `uncaughtException` is logged, then a graceful drain runs with a forced exit after `MCP_SHUTDOWN_TIMEOUT_MS`.
- `SIGTERM`/`SIGINT`: stop accepting, wait for in-flight requests, close sessions, flush audit, exit; forced exit at the deadline.
- The Docker image caps the V8 heap (`--max-old-space-size=192`); compose sets a 256 MiB memory limit, `read_only`, `cap_drop: [ALL]`, `no-new-privileges` and a pids limit.
