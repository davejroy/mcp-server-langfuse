# Changelog

All notable changes, improvements, and fixes to `mcp-server-langfuse` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Conventional Commits](https://www.conventionalcommits.org/).

## [3.0.0] - 2026-12-18

Breaking release. See [`MIGRATION.md`](MIGRATION.md) for upgrade steps.

### Breaking
- **Langfuse SDK replaced.** `langfuse` 3.x is gone; the server uses `@langfuse/client` 6.2.0 and `@langfuse/core` 6.2.0 (the Langfuse v4 SDK). Reads that only exist on Langfuse v3 servers (v1 traces and sessions, v1 metrics, legacy dataset run items) go through a small built-in REST client, so Langfuse v3 servers keep working under `LANGFUSE_API_VERSION=auto` or `v1`.
- **`request-write-approval` removed, `MCP_HITL_SECRET` removed.** The old flow let the agent mint its own approval nonce and never consumed it. Production label changes now ask a person through MCP elicitation (see Added). Clients without elicitation support are refused unless `MCP_ALLOW_PRODUCTION_WRITES=true`.
- **OAuth is fail-closed.** With `MCP_OAUTH_ISSUER` set, startup needs an audience (`MCP_OAUTH_AUDIENCE`, or derived from `MCP_PUBLIC_URL` + `MCP_HTTP_PATH`) and either `MCP_OAUTH_JWKS_URI` or `MCP_TRUST_PROXY_JWT=true`. Tokens must carry `mcp:read` or `mcp:write` unless `MCP_OAUTH_REQUIRE_SCOPES=false`.
- **Streamable HTTP is stateful.** Clients send `initialize` first and then the returned `Mcp-Session-Id` header. Standard MCP clients do this already; hand-written `curl` scripts need the handshake (see `scripts/smoke-test.sh`).
- **`/health` returns only `status`, `server` and `version`.** It no longer lists project profiles, base URLs or settings.
- **Outbound allowlist.** Outbound calls go only to hosts derived from the configuration. Add any other host your deployment needs to `MCP_OUTBOUND_ALLOWED_HOSTS`.
- **`X-Forwarded-For` ignored by default.** Rate limits key on the TCP peer unless it is listed in `MCP_TRUSTED_PROXIES`.

### Added
- **Toolsets.** Tools are grouped into `platform`, `prompts`, `skills`, `observability`, `evaluation`, `datasets` and `governance`; `MCP_TOOLSETS` picks which to expose. A tool catalog (`src/tools/catalog.ts`) is the single source of truth, and registration fails if code and catalog disagree.
- **Tool annotations and titles** on every tool (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), via `registerTool`.
- **`structuredContent`** on object results (`MCP_STRUCTURED_OUTPUT`, default on), redacted like the text block.
- **Human approval through MCP elicitation (`src/hitl.ts`).** `create-prompt` and `promote-prompt-label` ask a person before assigning `production`; the person must tick approve and type the prompt name. Every decision is audit-logged as `hitl:<action>`.
- **New tools:** `list-annotation-queues`, `add-to-annotation-queue`, `add-comment`, `verify-audit-chain` (34 tools in all).
- **Native Skills API** for `list-skills` and `get-skill`, falling back to prompts tagged `skill` on older Langfuse servers.
- **OAuth scopes.** `mcp:read` tokens get a read-only tool list; `mcp:write` tokens get everything.
- **Stateful HTTP sessions** bound to the authenticated caller, with idle eviction (`MCP_HTTP_SESSION_IDLE_MS`) and a cap (`MCP_HTTP_MAX_SESSIONS`).
- **Outbound policy (`src/net.ts`).** Every outbound request has a timeout (`MCP_HTTP_TIMEOUT_MS`), a host allowlist, the metadata-address block and no automatic redirects.
- **`verify-audit` CLI subcommand** (`mcp-server-langfuse verify-audit <file>`) and `--version`.
- **SHA-512 audit chain** (from the Unreleased 2.x work): new entries use SHA-512 with `"alg": "sha512"` and `argsHash`; `verifyAuditChain` / `verifyAuditLogFile` verify mixed legacy SHA-384 and SHA-512 chains and reject downgrades. The logger resumes from the log tail and writes one `alg-transition` entry after a legacy tip.
- **Audit sink health.** File and webhook failures are counted, logged to stderr and reported by `audit-cnsa2-posture` and `verify-audit-chain`.
- Tests: in-process server tests over `InMemoryTransport` (catalog, toolsets, read-only gating, structured output, every approval path), OAuth (scopes, audience, `nbf`, algorithm pinning, key binding, forged signatures), egress policy, `X-Forwarded-For` handling and rate-limiter eviction. 97 tests.

### Changed
- `server.ts` split into seven toolset modules under `src/tools/`; HTTP serving moved to `src/http.ts`.
- `audit-cnsa2-posture` reports outbound policy, approval mode, OAuth pinning and audit sink failures.
- Rate-limit buckets are evicted once full and capped in number.
- JWKS keys are refetched (at most once a minute) when a token names an unknown `kid`.
- Host/Origin checks run before authentication and session lookup.
- GitHub Actions pinned to commit SHAs (checkout v7.0.1, setup-node v7.2.0, setup-buildx v4.4.1, metadata v6.2.0, login v4.8.0, build-push v7.4.0); checkouts no longer persist credentials; release images carry an SBOM and `mode=max` provenance.
- `@modelcontextprotocol/sdk` 1.32.3; TypeScript 7.1.2 (tsconfig now lists `"types": ["node"]`, which TS 7 requires). `@types/node` stays on the 22 line to match the minimum supported Node.
- Docker base image pinned by digest: `node:26.15.1-alpine@sha256:5f34ae84...1e33`. Node `>=22.20.0`.

### Fixed
- Approval nonces could be minted by the agent itself and replayed (removed with the nonce flow).
- No outbound request had a timeout; a hung Langfuse or webhook could hold a tool call forever.
- JWTs were accepted without `nbf`, without an audience when none was configured, and with any key regardless of algorithm.
- A client could pick its own rate-limit key with `X-Forwarded-For`; rate-limit memory grew with every distinct key.
- Audit webhook failures and non-2xx responses were silently ignored.

## [2.2.0] - 2026-12-10

### Added
- **Agentic Governance Tools (`src/governance.ts`, `src/server.ts`):** `detect-agent-anomalies`, `analyze-reasoning-efficiency`, `forecast-spend-burn-rate`, `scan-traces-for-policy-violations`, `trace-agent-handoffs`, `audit-evaluator-drift`, `request-write-approval` (HMAC-SHA-384 human-in-the-loop nonces), and `audit-cnsa2-posture`.
- **SHA-384 Hash-Chained Audit Log:** every tool call appended to `MCP_AUDIT_LOG_PATH` (JSONL) with `prevHash -> entryHash` chaining, optional `MCP_AUDIT_WEBHOOK_URL` streaming.
- **Native JWKS JWT verification (`src/auth.ts`):** RS256/384/512 and ES256/384/512 via `node:crypto`, keyed by `MCP_OAUTH_JWKS_URI`.
- **Langfuse v4 read adapter (`src/v4-read.ts`):** `list-observations`, `list-scores`, `get-daily-metrics` and dataset experiment reads try v2/v4 endpoints first and fall back to v1 (`LANGFUSE_API_VERSION=auto|v4|v1`).
- **Guided installer and smoke test (`scripts/install.sh`, `scripts/smoke-test.sh`):** interactive Docker setup with hidden key entry, internal CA trust, generated 256-bit `MCP_AUTH_TOKEN`, and five startup checks.
- **Fail-closed Streamable HTTP startup:** the server refuses a non-loopback bind with no `MCP_AUTH_TOKEN` and no `MCP_OAUTH_ISSUER`. Override only with `MCP_ALLOW_UNAUTHENTICATED_HTTP=true`.
- **DNS-rebinding protection:** Host/Origin allowlists (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`) with safe defaults for loopback binds and `MCP_PUBLIC_URL`; mismatches return `403`.
- **Dataset promotion fallback and OTel experiments (`src/experiments.ts`, `src/v4-read.ts`):** `promote-trace-to-dataset` uses the first observation with input when the root span has none; `run-dataset-experiment` records results on Langfuse v4 as OTLP spans with `langfuse.experiment.*` attributes, with the legacy path kept under `LANGFUSE_API_VERSION=v1`. Numeric tool arguments accept numbers sent as strings (`z.coerce.number()`).
- `SECURITY.md`, `.github/dependabot.yml`, `docs/CNSA-2.0-HARDENING.md`.

### Changed
- **Dependencies:** `@modelcontextprotocol/sdk` 1.11.4 -> 1.32.2 and `zod` 3.24.2 -> 4.6.7. This clears ten published advisories (cross-client data leak, missing DNS-rebinding protection, ReDoS, unbounded request bodies, bearer audience confusion, redirect header leak, zod memory exhaustion). `npm audit --omit=dev` is now clean and enforced in CI.
- **CI:** Node 22/24/26 matrix, `workflow_dispatch`, `docker/metadata-action` tags (fixes the invalid `1/merge` tag on pull requests), `packages: write` scoped to the Docker job.
- **Docker base image:** `node:20-alpine` -> `node:26-alpine`.
- **Package metadata:** published as `@davejroy/mcp-server-langfuse`; `repository`, `homepage` and `bugs` point at this repository. Original author credited in `contributors` and `LICENSE`.
- README rewritten around the archived upstream, the built-in Langfuse MCP endpoint, the full 31-tool catalog and the security defaults. `.env.example` now documents every variable `src/config.ts` reads.

### Fixed
- OWASP hardening pass: SSRF guard on `check-ai-gateway`, fail-closed JWT handling, timing-safe token compare, secret redaction, `MCP_ALLOW_PRODUCTION_WRITES` guardrail.
- Single pinned `zod` and a Streamable HTTP smoke test that catches schema-library mismatches.

## [2.1.0] - 2026-12-10

### Added
- **Langfuse v4 / v2 Read API Adapter with Automatic v1 Fallback (`src/langfuse-client.ts`):** `list-observations` and `get-daily-metrics` try Langfuse v4's high-performance `/api/public/v2/observations` and `/api/public/v2/metrics` endpoints first (`LANGFUSE_API_VERSION=auto|v4|v1`) and fall back transparently to v1 SDK endpoints on self-hosted Langfuse v3.
- **OpenTelemetry Self-Tracing (`src/telemetry.ts`):** Opt-in zero-dependency OTLP/HTTP JSON span exporter (`MCP_SELF_TRACE=true`) sending every MCP tool call to `${LANGFUSE_BASEURL}/api/public/otel/v1/traces` with the `x-langfuse-ingestion-version: 4` header.
- **Read-Only Safety Mode & Tool Allowlists (`src/config.ts`, `src/server.ts`):** Added `MCP_READ_ONLY=true` to strip all write/mutation tools and `MCP_ENABLED_TOOLS` to restrict exposed tools to an explicit allowlist.
- **OAuth 2.1 (RFC 9728) Protected Resource Metadata (`src/auth.ts`, `src/index.ts`):** Added `GET /.well-known/oauth-protected-resource`, `WWW-Authenticate` `resource_metadata` discovery headers, and JWT issuer/audience/expiry checks for ChatGPT and Codex remote MCP OAuth flows.
- **MCP Native Resources & Resource Templates (`src/server.ts`):** Added `langfuse://health`, `langfuse://prompts/{name}/{label}`, `langfuse://traces/{traceId}`, and `langfuse://datasets/{name}`.
- **Langfuse Skill Management Tools (`src/server.ts`):** Added `list-skills` and `get-skill` for progressive discovery and loading of versioned skills tagged in Langfuse.
- **Automated Dataset Experiment Runner (`run-dataset-experiment`):** Runs a Langfuse prompt version against dataset items via the Langfuse AI Gateway, logs traces, and links dataset run items in one tool call.
- **Rate Limiting & Circuit Breaker (`src/resilience.ts`):** Added per-client `TokenBucketRateLimiter` (HTTP 429 + `Retry-After`) and per-project `CircuitBreaker` to protect self-hosted ClickHouse/PostgreSQL instances from runaway agent loops.
- **Multi-Project / Environment Switching (`src/langfuse-client.ts`):** Added `LANGFUSE_PROJECTS_JSON` + `list-projects` tool and an optional `project` selector across tools.
- **GitHub Actions CI (`.github/workflows/ci.yml`):** Added automated Node 20/22 typecheck, unit tests, dependency audit, and Docker build/GHCR publish workflow.

## [2.0.0] - 2026-12-10

### Added
- **Dual MCP Transport (`stdio` + Stateless Streamable HTTP):** Added `StreamableHTTPServerTransport` support alongside `StdioServerTransport` with optional Bearer auth (`MCP_AUTH_TOKEN`), CORS headers, and `/health` probe.
- **Multi-Client Configurations (`configs/`):** Added setup templates for Claude Desktop, Claude Code, OpenAI Codex, and ChatGPT Custom MCP Servers.
- **Prompt Lifecycle, Observability, Evaluation, Dataset & Ops Tools:** Added `create-prompt`, `promote-prompt-label`, `list-traces`, `get-trace`, `list-observations`, `list-sessions`, `get-session`, `get-daily-metrics`, `create-score`, `list-scores`, `list-score-configs`, `list-datasets`, `list-dataset-runs`, `promote-trace-to-dataset`, `check-ai-gateway`, and `audit-langfuse-health`.
- **Production Hardening & Contributor Scaffolding:** Added `src/config.ts`, graceful `SIGINT`/`SIGTERM` shutdown, `Dockerfile`, `docker-compose.yml`, `test/utils.test.ts`, `CONTRIBUTING.md`, and GitHub PR/issue templates.

### Fixed
- Eliminated the N+1 uncached prompt fetch storm in `listPromptsHandler` via bounded concurrency and SDK caching.
- Removed hardcoded `production` label restriction and fixed double-fetch chat/text fallback and mustache variable regex.
- Fixed `package.json` metadata (`main`, `repository.url`, `engines`) and added `#!/usr/bin/env node` shebang.
