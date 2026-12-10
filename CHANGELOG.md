# Changelog

All notable changes, improvements, and fixes to `mcp-server-langfuse` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Conventional Commits](https://www.conventionalcommits.org/).

## [2.0.0] - 2026-12-10

### Added
- **Dual MCP Transport (`stdio` + Stateless Streamable HTTP):** Added `StreamableHTTPServerTransport` support in `src/index.ts` alongside `StdioServerTransport` (controlled via `MCP_TRANSPORT=stdio|http`), with optional Bearer token authentication (`MCP_AUTH_TOKEN`), CORS headers, and an unauthenticated `/health` probe for container/proxy health checks.
- **Multi-Client Configurations (`configs/`):** Added ready-to-use setup templates and documentation for **Claude Desktop** (`configs/claude-desktop.json`), **Claude Code** (`configs/claude-code.mcp.json`), **OpenAI Codex** (`configs/codex-config.toml`), and **ChatGPT Custom MCP Servers** (`configs/chatgpt-mcp-setup.md`).
- **Prompt Lifecycle Write & Promotion Tools (`src/server.ts`):**
  - `create-prompt`: Create versioned text or chat prompts with labels, tags, model `config`, and commit messages.
  - `promote-prompt-label`: Promote or roll back specific prompt versions across labels (e.g., `staging` -> `production`) without code deploys.
- **Observability & Analytics Tools (`src/server.ts`):**
  - `list-traces` and `get-trace`: Bounded-window trace listing and full trace inspection with nested observations and scores.
  - `list-observations`: Bounded-window `GENERATION`, `SPAN`, and `EVENT` inspection with optional severity `level` filtering.
  - `list-sessions` and `get-session`: Multi-turn conversation and agent workflow session inspection.
  - `get-daily-metrics`: Pre-aggregated daily spend, token usage, and trace/model analytics via Langfuse's Metrics API.
- **Evaluation & Dataset Automation Tools (`src/server.ts`):**
  - `create-score`, `list-scores`, and `list-score-configs`: Attach `NUMERIC`, `CATEGORICAL`, and `BOOLEAN` scores with optional `configId`, `observationId`, and idempotency `id`.
  - `list-datasets`, `list-dataset-runs`, and `promote-trace-to-dataset`: Convert production or failed traces directly into regression dataset items linked via `sourceTraceId`.
- **Self-Hosted Operations & Audit Tools (`src/server.ts`):**
  - `check-ai-gateway`: Validates `LANGFUSE_AI_GATEWAY_PUBLIC_URL` (checking TLS and catching `localhost:3031` defaults) and discovers available `<connection>:<model>` routes via `/openai/v1/models`.
  - `audit-langfuse-health`: Audits `/api/public/health`, project metadata, recent `ERROR` observations, prompt label hygiene, unscored/untagged traces, and AI Gateway readiness with prioritized recommendations.
- **Production Hardening & Deployment:**
  - `src/config.ts`: Fail-fast environment variable validation for Langfuse credentials, base URLs, caching, concurrency, and HTTP transport settings.
  - Graceful `SIGINT`/`SIGTERM` shutdown calling `langfuse.shutdownAsync()`.
  - Multi-stage `Dockerfile` and resource-bounded `docker-compose.yml` for self-hosted Streamable HTTP deployments.
  - Automated unit test suite (`test/utils.test.ts`) using Node's built-in `node:test` runner.
- **Contributor Scaffolding:** Added `CONTRIBUTING.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/bug_report.md`, and `.github/ISSUE_TEMPLATE/feature_request.md`.

### Fixed
- **Eliminated N+1 Uncached Prompt Storm (`src/server.ts`):** Replaced unbounded `Promise.all` with `cacheTtlSeconds: 0` in `listPromptsHandler` with bounded concurrency (`LANGFUSE_MAX_CONCURRENCY`, default `5`), configurable SDK caching (`LANGFUSE_CACHE_TTL_SECONDS`, default `60`), and per-prompt error isolation.
- **Removed Hardcoded `production` Label & Double-Fetch Fallback (`src/server.ts`):** Made the default label configurable (`LANGFUSE_DEFAULT_LABEL`), added `label`, `version`, and `tag` parameters to prompt tools, fixed the chat-then-text double fetch that previously swallowed auth/network errors, and surfaced `prompt.config` alongside compiled messages.
- **Fixed Mustache Variable Extraction & Added Linting (`src/utils.ts`):** Updated `VARIABLE_REGEX` to support digits (`^[a-zA-Z][a-zA-Z0-9_]*$`), trimmed whitespace inside `{{ var }}`, and added `lintPromptTemplate()` to flag unclosed and multiline placeholders.
- **Fixed Package Metadata & CLI Execution (`package.json`, `src/index.ts`):** Added `#!/usr/bin/env node` shebang, fixed `main` (`build/src/index.js`) and `repository.url` (previously `"hu"`), added `engines.node >= 18.18.0`, and added `typecheck`, `start`, `start:http`, and `test` npm scripts.

### Changed
- Upgraded `@modelcontextprotocol/sdk` from `^1.5.0` to `1.11.4` to enable `StreamableHTTPServerTransport` while remaining compatible with `zod@^3.24.2` and Node 18+.
- Refactored monolithic `src/index.ts` into modular `src/config.ts`, `src/utils.ts`, `src/server.ts`, and `src/index.ts` with JSDoc documentation throughout.
