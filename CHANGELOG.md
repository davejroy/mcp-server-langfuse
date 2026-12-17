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
