# Changelog

All notable changes, improvements, and fixes to `mcp-server-langfuse` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

### Changed
- **Audit hash chain now uses SHA-512 (`src/governance.ts`):** New `GovernanceAuditLogger` entries are hashed with SHA-512 and record `"alg": "sha512"`. The argument digest field is renamed from `argsHashSha384` to `argsHash`. The house standard is SHA-512 wherever possible.
- **HITL approval tokens now use HMAC-SHA-512** with a 512-bit derived key. Tokens are in-memory and single-use, so no migration is needed.

### Added
- **`verifyAuditChain` / `verifyAuditLogFile`:** These verify mixed legacy SHA-384 and SHA-512 chains, and reject a SHA-512 to SHA-384 downgrade.

### Migration
- Existing SHA-384 audit logs keep verifying. On start-up the logger resumes from the log tail. If the tail is a legacy entry, it writes one `alg-transition` entry linked to the legacy SHA-384 tip, then continues in SHA-512. Entries with no `alg` field are treated as legacy SHA-384. Webhook/SIEM parsers should read `alg` and `argsHash`. See `docs/CNSA-2.0-HARDENING.md`.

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
