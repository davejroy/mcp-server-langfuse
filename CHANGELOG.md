# Changelog

All notable changes, improvements, and fixes to `mcp-server-langfuse` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

## [3.0.0] - 2026-12-24

See [`MIGRATION.md`](MIGRATION.md) for upgrade steps.

### BREAKING CHANGES
- **Langfuse SDK replaced.** `langfuse` 3.x is gone; the server uses `@langfuse/client` 6.2.0 for types and prompt compilation. Its HTTP layer cannot take a custom `fetch`, so requests go through a small REST client (`src/langfuse-api.ts`) on `boundedFetch`, which keeps the timeout, cancellation, size cap and concurrency limits on every call. Langfuse v3 servers stay supported.
- **Protected labels ask for approval** instead of being refused. `MCP_ALLOW_PRODUCTION_WRITES=true` still skips the question.
- **`create-prompt` approval target** includes protected labels: `project:name->production`. A token for `project:name` no longer covers making the version live.
- **OAuth tokens need `mcp:read` or `mcp:write`** (`403 insufficient_scope` otherwise; `MCP_OAUTH_REQUIRE_SCOPES=false` to disable). OAuth without a JWKS URI or a verifying proxy refuses to start.
- **Outbound allowlist.** Requests go only to configured hosts plus `MCP_OUTBOUND_ALLOWED_HOSTS`, and redirects are not followed.
- `MCP_APPROVAL_SECRET` must be at least 32 characters whenever it is set.

### Added
- **In-chat approval** through MCP elicitation (`src/hitl.ts`), next to the out-of-band tokens from 2.3. The person ticks approve and types the target name. Works over `stdio` and stateful HTTP. `MCP_APPROVAL_MODE=token` turns it off. Every decision is audited as `approval:<tool>:<outcome>`.
- **New tools:** `list-annotation-queues`, `add-to-annotation-queue`, `add-comment`, `verify-audit-chain`.
- **Native Skills API** for `list-skills` and `get-skill`, falling back to prompts tagged `skill`.
- **Toolsets:** `MCP_TOOLSETS` picks from `platform`, `prompts`, `skills`, `observability`, `evaluation`, `datasets`, `governance`.
- **`structuredContent`** on object results (`MCP_STRUCTURED_OUTPUT`), redacted like the text and carrying the untrusted-data notice.
- **OAuth:** `mcp:read` callers get a read-only tool list and cannot reuse a write session; `MCP_OAUTH_ALLOWED_ALGS`; key curve and use checks; one early JWKS refresh a minute for an unknown `kid`.
- `MCP_TRUSTED_PROXIES`: right-most untrusted `X-Forwarded-For` hop behind listed proxies.
- `mcp-server-langfuse verify-audit <file>` and `--version`.
- Posture checks for scopes, outbound allowlist and protected labels; audit webhook failures are counted.

- **Tools:** `get-usage-breakdown` (tokens and cost by model, tag, environment, trace name, user or release) and `audit-model-prices` (models with usage that Langfuse is not pricing). 36 tools.
- **CI gates:** every tool runs against real Langfuse v4 and v3 servers, plus minimum coverage, SonarQube's lint rules, property-based tests, tool-definition checks, a package install test and OpenSSF Scorecard minimums. Releases need all of them.
- Every tool argument has a description. `server.json` and `glama.json` for the MCP Registry and Glama.

### Changed
- `server.ts` is split into seven toolset modules under `src/tools/`. `src/tools/catalog.ts` is the single source for titles and annotations, and startup fails if a tool is missing from it or a write tool has no approval spec.
- The prompt cache is per project, capped at 500 entries, and cleared for a prompt when this server writes to it.
- `get-trace` and `list-observations` leave out empty columns.
- `run-dataset-experiment` on Langfuse v3 creates each trace synchronously and reports refused ones.
- `@modelcontextprotocol/sdk` 1.32.3, TypeScript 7.1.2.

### Fixed
- A score or trace that Langfuse refused inside a `2xx` reply was reported as success.
- Found by running every tool against real Langfuse 4.104.0 and 3.227.1 servers (`scripts/live-check.mjs`):
  - A value that appeared twice in a result came back empty the second time, for example the tags in `get-trace`.
  - `list-traces` always reported a cost of 0 on v4, and `list-traces` and `list-sessions` counted only root observations. Both now total every observation, and say `null` with a warning when the totals cannot be read.
  - `audit-langfuse-health` reported every trace as unscored on v4.
  - `create-score` said "Accepted" for scores Langfuse later dropped. The score config is checked first, and the score's `id` is returned.
  - `analyze-reasoning-efficiency` missed `output_reasoning_tokens` and similar keys.
  - `get-skill` failed for prompts whose names the Skills API does not accept, such as `team/greeting`.
  - `forecast-spend-burn-rate` divided by calendar days touched, not by the window. `daysSampled` is now `lookbackDays` and `daysWithSpend`.
  - `run-dataset-experiment` sent dataset inputs that are lists to the model as `[object Object]`.
  - Malformed usage values made `analyze-reasoning-efficiency` fail.
  - On v3, `run-dataset-experiment` left no dataset run, `trace-agent-handoffs` had no cost or latency, and `scan-traces-for-policy-violations` read only trace input and output.
- Trailing slashes in URLs and token claims are trimmed in linear time.
- Malformed prompt or dataset names no longer count towards the circuit breaker.
- `run-dataset-experiment` records failed items with their error. They were dropped from the experiment, and one network error aborted the whole run. The result now has `failedItems`.
- `detect-agent-anomalies` judges loops and context growth within each trace, so unrelated requests that share a name are no longer reported as a loop. Loops now name their trace.
- Self-tracing exports a returned tool error as a failed span.

### Documentation and project (previously unreleased)
- `docs/COMPARISON.md`: factual side-by-side of Langfuse's built-in MCP server (`/api/public/mcp`, about 113 tools) and this server, with what each does that the other does not and how to run both in one client.
- `docs/LANGFUSE-ADOPTION-GUIDE.md`: profile-based (solo, team, governed) "now / later / skip" checklist across eight Langfuse capability areas.
- `docs/specs/adoption-advisor/`: SPEC and tickets for the read-only `audit-langfuse-adoption` tool, `langfuse-adoption-plan` prompt and `langfuse://adoption/guide` resource. Not implemented yet.
- `GLOSSARY.md`: shared terms for docs, spec, code and tickets.
- `SECURITY.md`: supported versions and private reporting.

### Changed
- README positions the project as an open-source complement to the built-in server rather than a fork tracking the archived upstream.
- npm package renamed to the scoped `@davejroy/mcp-server-langfuse` (`publishConfig.access: public`); `files` now ships CHANGELOG, SECURITY and LICENSE. The MCP `serverInfo.name` stays `mcp-server-langfuse`.
- CI test matrix adds Node 26 (LTS) alongside 22 and 24.
- Test fixtures use neutral names.

## [2.3.0] - 2026-12-17

### BREAKING CHANGES
- **HTTP mode refuses to start without authentication** on any bind address (loopback included). Set `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER`, or `MCP_ALLOW_UNAUTHENTICATED=true` if a proxy enforces auth.
- **OAuth mode requires an audience** (`MCP_OAUTH_AUDIENCE`, else `MCP_PUBLIC_URL` + `MCP_HTTP_PATH`). `nbf`/`iat`/`exp` are checked with 60 s skew; a JWK's `alg`/`kty` must match the token. JWKS failures fail closed; `MCP_OAUTH_JWKS_URI` together with `MCP_TRUST_PROXY_JWT` is refused.
- **`request-write-approval` tool removed.** Approval tokens are now stateless `v1.<claims>.<HMAC-SHA-512>` tokens minted out-of-band with `node build/src/approve.js` and a dedicated `MCP_APPROVAL_SECRET` (falls back to `MCP_HITL_SECRET`; never derived from `MCP_AUTH_TOKEN`). `MCP_REQUIRE_WRITE_APPROVAL=true` without a >= 32-char secret refuses to start. 30 tools are registered (was 31).
- **`/health` is minimal** (`status`, `server`, `version`, `transport`, `sessionMode`, `uptimeSeconds`). Upstream project names, base URLs and circuit details are no longer disclosed; `/ready` reports counts only.
- **Stateless HTTP mode answers `GET`/`DELETE /mcp` with `405`** instead of holding an SSE stream open.
- **`Content-Type` must be exactly `application/json`** (`415` otherwise); `Host` and `Origin` are validated (`403`).
- **JSON-RPC batches are capped at 20 messages and each message costs a rate-limit token.**
- **`X-Forwarded-For` is ignored** unless `MCP_TRUST_PROXY=true`.
- **Tool inputs are length/size-capped** (IDs 512, names 512, labels 128, cursors 4096, comments 8192, free text 200 000, lists 50, JSON 256 000 chars / depth 16); `__proto__`/`constructor`/`prototype` keys are rejected.
- **Langfuse-sourced read output is wrapped** in `<untrusted-langfuse-data>` delimiters (`MCP_MARK_UNTRUSTED=false` to disable).
- **Default limits lowered:** HTTP body 1 MiB, upstream response 8 MiB.
- **Dependencies:** `@modelcontextprotocol/sdk` 1.32.2, `zod` 4.6.7 (schema API changes), `langfuse` 3.39.2, TypeScript 7.0.2, `@types/node` 24. Node >= 22.20; the Docker image runs Node 24 (OpenSSL 3.5.x).

### Added
- Crash guardrails: process-level `unhandledRejection`/`uncaughtException` handlers, every tool/prompt/resource handler wrapped (errors become redacted `isError` results; no more `[object Response]`), per-tool timeout (`MCP_TOOL_TIMEOUT_MS`) that aborts upstream fetches via `AbortSignal`, bounded upstream fetch (`MCP_UPSTREAM_TIMEOUT_MS`, `MCP_MAX_UPSTREAM_RESPONSE_BYTES`, `MCP_MAX_UPSTREAM_CONCURRENCY`), bounded pagination (`MCP_MAX_PAGES`, `MCP_MAX_ROWS`; stalls on repeated cursors / empty pages), result size cap applied to every tool, HTTP body cap and server timeouts, in-flight cap, stateful session cap with idle eviction (`MCP_HTTP_SESSION_MODE=stateful`), rate-limiter bucket pruning, circuit breaker that counts only 5xx/408/429/network/timeouts with a single HALF_OPEN probe, `SIGTERM` drain with hard deadline, `/ready` endpoint, `--max-old-space-size` in the image.
- Security: DNS-rebinding `Host`/`Origin` checks (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`), security headers (CSP, nosniff, frame-deny, no-store, HSTS on https public URLs), linear-time prompt template lint (ReDoS fix), URL-encoding of path parameters passed to the generated SDK, IPv4-mapped IPv6 / IMDSv6 SSRF denylist entries, configurable protected labels (`MCP_PROTECTED_LABELS`; `LANGFUSE_DEFAULT_LABEL` always protected), MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), throttled `security_event` log lines for rejected auth and rate limiting.
- Audit: optional `MCP_AUDIT_HMAC_KEY` (HMAC-SHA-512 MAC per entry, `verifyAuditChain(entries, { hmacKey })`), `X-Audit-Signature: sha512=<hex>` on webhook deliveries with a 5 s timeout, `actor` (hashed client key / JWT `sub`) bound into the entry hash, prompts/list, prompts/get and resource reads audited, asynchronous ordered writes flushed on shutdown, write failures counted and surfaced by `audit-cnsa2-posture`, which now computes every status (runtime OpenSSL, keyed chain, approval gate, webhook signing, sink health).
- CI: SHA-pinned actions, least-privilege permissions, blocking `npm audit`, gitleaks, semgrep (SARIF), trivy fs/image, zizmor, CodeQL, CycloneDX SBOM, container smoke test, signed (cosign keyless) image with provenance/SBOM on tags; Dependabot for npm, actions and Docker.
- Docker: multi-stage digest-pinned `node:24-alpine`, `npm ci --omit=dev --ignore-scripts`, npm/corepack removed, non-root, read-only-rootfs friendly, `HEALTHCHECK` on `/health`, OCI labels; compose adds `read_only`, `cap_drop: [ALL]`, `no-new-privileges`, pids/memory limits and requires `MCP_AUTH_TOKEN`.

### Fixed
- Malformed `Host` header no longer crashes the process (C1).
- `metricsDaily`, `scoreGet` and chat prompt message types updated for langfuse 3.39.
- Security advisories resolved by the dependency upgrade: GHSA-345p-7cg4-v4c7, GHSA-w48q-cv73-mx4w, GHSA-8r9q-7v3j-jr4g, GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq, GHSA-f897-62hf-6gxq, GHSA-6prh-2h8m-c8cw, GHSA-mrhx-c7xc-m3w5.

### Upgrade notes
- Existing Docker deployments that already set `MCP_AUTH_TOKEN` keep working unchanged (bind `0.0.0.0` with a token is allowed; any `Host` is accepted on a `0.0.0.0` bind unless `MCP_ALLOWED_HOSTS` is set).
- If a reverse proxy sets `X-Forwarded-For`, set `MCP_TRUST_PROXY=true` to keep per-client rate limiting.
- Health checks should keep using `/health`; use `/ready` for load-balancer readiness.

### Changed (2.3.0, SHA-512 migration)
- **Audit hash chain now uses SHA-512 (`src/governance.ts`):** New `GovernanceAuditLogger` entries are hashed with SHA-512 and record `"alg": "sha512"`. The argument digest field is renamed from `argsHashSha384` to `argsHash`. The house standard is SHA-512 wherever possible.
- **HITL approval tokens now use HMAC-SHA-512** with a 512-bit derived key (see the BREAKING CHANGES above for the out-of-band minting flow).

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
