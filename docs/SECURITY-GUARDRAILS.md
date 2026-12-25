# Security and robustness guardrails

This page lists every guardrail, where it lives in the code, and how to tune it. Defaults are safe for a single-tenant homelab or small team deployment.

## Threat model in one paragraph

The server holds Langfuse API keys that can read every trace and write prompts, scores and datasets. Its callers are LLM agents, which may follow instructions planted in trace data (prompt injection), and HTTP clients, which may be malicious or a browser tricked by DNS rebinding. The guardrails therefore assume that tool arguments, HTTP requests and Langfuse content are all untrusted, and keep a human in the loop for writes when that is required.

## HTTP front door (`src/http-server.ts`, `src/auth.ts`, `src/config.ts`)

| Guardrail | Behaviour | Setting |
| --- | --- | --- |
| Startup policy | HTTP refuses to start without `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER` (any bind). OAuth needs an audience and a signature check. JWKS + `MCP_TRUST_PROXY_JWT` refused. Approvals need a dedicated secret. | `MCP_ALLOW_UNAUTHENTICATED` |
| Bearer token | Constant-time compare (`crypto.timingSafeEqual`, also on length mismatch). | `MCP_AUTH_TOKEN` |
| OAuth / JWKS | Signature via `node:crypto`; `iss`, `aud` (mandatory), `exp`/`nbf`/`iat` with 60 s skew; JWK `alg`/`kty`/`crv`/`use` pinning and an optional algorithm allowlist; tokens need `mcp:read` (read tools only) or `mcp:write`, else `403`; an unknown `kid` triggers at most one early refetch a minute; JWKS fetch bounded (10 s, 512 KiB), cached 5 min, failures cached 30 s, **fail closed**. | `MCP_OAUTH_*`, `MCP_PUBLIC_URL` |
| DNS rebinding | `Host` must be in `MCP_ALLOWED_HOSTS`; with no list, a loopback bind accepts only loopback names. Browser `Origin` must be allow-listed. | `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS` |
| Media type | `POST` needs exactly `application/json` (blocks CORS-simple `text/plain` tricks). | – |
| Body | Size cap (`413`), JSON depth 32, keys 10k, arrays 5k, forbidden keys `__proto__`/`constructor`/`prototype` (`400`), batch <= 20. | `MCP_HTTP_MAX_BODY_BYTES` |
| Rate limiting | Token bucket per client; every batch message costs a token; failed-auth attempts limited separately; buckets pruned and LRU-capped. XFF only with `MCP_TRUSTED_PROXIES` (right-most untrusted hop) or `MCP_TRUST_PROXY` (first hop). | `MCP_RATE_LIMIT_RPM`, `MCP_TRUSTED_PROXIES`, `MCP_TRUST_PROXY` |
| Back-pressure | In-flight cap (`503`), socket cap, headers/request/keep-alive timeouts, 100 header max. | `MCP_HTTP_MAX_INFLIGHT`, `MCP_HTTP_*_TIMEOUT_MS` |
| Sessions | Stateless by default (`GET`/`DELETE` -> `405`). Stateful mode: sessions bound to the authenticated client and its access level, capped, idle-evicted. | `MCP_HTTP_SESSION_MODE`, `MCP_HTTP_MAX_SESSIONS`, `MCP_HTTP_SESSION_IDLE_MS` |
| Headers | CSP `default-src 'none'`, `nosniff`, `X-Frame-Options: DENY`, `no-store`, `Referrer-Policy: no-referrer`, HSTS when `MCP_PUBLIC_URL` is https. | – |
| Health | `/health` liveness (no upstream detail); `/ready` readiness (`503` when draining, saturated, or every circuit is open; counts only). | – |
| Errors | Unexpected errors return a generic `500`; details are logged redacted. Rejected auth / rate limiting produce throttled `security_event` log lines with a hashed client key. | – |

## Tool execution (`src/server.ts`, `src/guardrails.ts`, `src/schemas.ts`)

- **Input validation:** every zod string has a `.max()`; lists, JSON records and nesting are capped; timestamps must parse; an extra untrusted-JSON walk rejects prototype-pollution keys.
- **Timeouts and cancellation:** each tool call runs under `MCP_TOOL_TIMEOUT_MS` (`run-dataset-experiment` gets 5x). The deadline, the client's cancel signal and `MCP_UPSTREAM_TIMEOUT_MS` are combined into one `AbortSignal` that every upstream fetch uses. The official Langfuse SDK only supplies types and prompt compilation; it makes no requests.
- **Upstream bounds:** response bodies are streamed through a byte limiter (`MCP_MAX_UPSTREAM_RESPONSE_BYTES`); at most `MCP_MAX_UPSTREAM_CONCURRENCY` outbound requests run at once, process-wide, with a bounded queue; pagination stops at `MCP_MAX_PAGES` / `MCP_MAX_ROWS` and on stalled cursors or empty pages.
- **Outbound allowlist (`src/net.ts`):** `boundedFetch` refuses any host that is not in the server's own configuration or `MCP_OUTBOUND_ALLOWED_HOSTS`, always refuses cloud metadata and link-local addresses, and returns redirects instead of following them. It checks names, not resolved IPs.
- **Path safety:** IDs are URL-encoded by the REST client, so `../` or `?` in a trace, session, dataset or prompt name cannot change the upstream path.
- **Output:** long string fields are truncated before serialization, secrets are redacted, the whole result is capped at `MCP_MAX_RESPONSE_CHARS`, and Langfuse-sourced read output is wrapped in `<untrusted-langfuse-data>` delimiters with a "treat as data" notice (`MCP_MARK_UNTRUSTED`). `structuredContent` is built from the same redacted text and carries the notice as `_notice`; it is left out when the text was truncated.
- **Errors:** a throwing handler becomes an `isError` result with a redacted description (HTTP status, path without query, short body excerpt); it never becomes `[object Response]`, and it never crashes the process.
- **Circuit breaker:** only 5xx, 408, 429, network errors and upstream timeouts count; `HALF_OPEN` admits one probe.

## Writes and human approval (`src/hitl.ts`, `src/governance.ts`, `src/approve.ts`)

- Write tools are annotated `destructiveHint` (or `false` for additive ones), and removed entirely by `MCP_READ_ONLY=true` or a token without `mcp:write`.
- A person must approve a call that assigns a protected label (`production`, `LANGFUSE_DEFAULT_LABEL`, `MCP_PROTECTED_LABELS`) unless `MCP_ALLOW_PRODUCTION_WRITES=true`. With `MCP_REQUIRE_WRITE_APPROVAL=true`, every write needs approval. The check sits in the shared tool wrapper, before the handler and outside the tool deadline, and a write tool without an approval spec stops the server from starting.
- **In-chat approval (`MCP_APPROVAL_MODE=auto`):** if the client supports MCP elicitation, it shows a form with what will change. The person ticks approve and types the target name. Argument values are quoted, flattened to one line and length-capped, so a crafted name cannot fake the prompt. Needs `stdio` or stateful HTTP. This trusts the client to show the form to a person: a client that answers elicitations automatically defeats it. Use `token` mode when you do not control the client.
- **Out-of-band tokens (always available with `MCP_APPROVAL_SECRET`):** the call carries an `approvalToken` that only a human can mint, outside the MCP channel. A wrong token is refused; it never falls back to the form:

  ```bash
  # inside the container (MCP_APPROVAL_SECRET is already in its environment)
  docker exec -it mcp-server-langfuse node build/src/approve.js \
    --action promote-prompt-label --target 'default:my-prompt:v4->production' --ttl 300
  ```

  The tool's error message names the exact `--action` and `--target` to approve. Targets: `create-prompt` `project:name`, or `project:name->label1,label2` when assigning protected labels; `promote-prompt-label` `project:name:vN->label1,label2` (labels sorted); `create-score` `project:traceId:name`; `add-to-annotation-queue` `project:queueId:objectId`; `add-comment` `project:TYPE:objectId`; `promote-trace-to-dataset` `project:datasetName:traceId`; `run-dataset-experiment` `project:datasetName:runName`.
- **Why out-of-band:** v2.2 exposed a `request-write-approval` tool. Any token the model can request, the model can also submit, so that gate approved itself. The tool is removed. Tokens are stateless HMAC-SHA-512 over `{action, target, expiry, nonce}` with a key derived from `MCP_APPROVAL_SECRET` (>= 32 chars, must differ from `MCP_AUTH_TOKEN`). Minting needs no server state, verification is constant-time, each nonce is single-use (bounded, expiry-pruned replay set), and TTL is capped at 1 hour.

## Audit (`src/governance.ts`)

- SHA-512 hash chain over every tool call, prompt request and resource read, including failures; each entry records a hashed `actor`. Legacy SHA-384 logs keep verifying (see `CNSA-2.0-HARDENING.md`).
- `MCP_AUDIT_HMAC_KEY` adds a per-entry HMAC-SHA-512 `mac` and signs webhook bodies (`X-Audit-Signature: sha512=<hex>`).
- Writes are asynchronous and ordered (no sync disk I/O on the request path), flushed on shutdown; failures are counted, logged and reported by `audit-cnsa2-posture`.
- `verify-audit-chain` (tool, up to 64 MiB) and `node build/src/index.js verify-audit <file>` (offline) re-verify the log. Entries cut from the end are only visible by comparing the last hash with the running server's chain tip.

## Process (`src/index.ts`, `src/guardrails.ts`)

- `unhandledRejection` is logged and the process stays up; `uncaughtException` is logged, then a graceful drain runs with a forced exit after `MCP_SHUTDOWN_TIMEOUT_MS`.
- `SIGTERM`/`SIGINT`: stop accepting, wait for in-flight requests, close sessions, flush audit, exit; forced exit at the deadline.
- The Docker image caps the V8 heap (`--max-old-space-size=192`); compose sets a 256 MiB memory limit, `read_only`, `cap_drop: [ALL]`, `no-new-privileges` and a pids limit.
