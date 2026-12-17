# Langfuse MCP Server (`mcp-server-langfuse`)

An enhanced Model Context Protocol (MCP) server for **self-hosted and Cloud Langfuse** deployments. It extends the original prompt-only MCP server with full prompt lifecycle automation, bounded trace/observation observability, daily cost/usage analytics, evaluation scoring, trace-to-dataset regression pipelines, self-hosted AI Gateway diagnostics, and dual **`stdio` + Streamable HTTP** transports for **Claude Desktop, Claude Code, OpenAI Codex, and ChatGPT**.

> **Note on Langfuse's built-in MCP server:** Newer Langfuse deployments also include a built-in MCP endpoint at `<LANGFUSE_BASEURL>/api/public/mcp`. This custom server remains ideal when you want local `stdio` access, self-hosted Docker/VPS Streamable HTTP hosting with custom Bearer auth, AI Gateway diagnostics (`check-ai-gateway`), or opinionated automations like `promote-trace-to-dataset` and `audit-langfuse-health`.

## 60-Second Guided Setup (Docker — Recommended)

New to MCP or self-hosting? Run the interactive installer—it prompts for your Langfuse URL and API keys (hidden input), detects internal/self-signed TLS certificates, generates a secure `MCP_AUTH_TOKEN`, builds the container, and runs all 5 startup health/TLS checks automatically:

```bash
git clone https://github.com/davejroy/mcp-server-langfuse.git
cd mcp-server-langfuse
./scripts/install.sh
```

To re-run the verification checks at any time (works with `.env` or `infisical run`):

```bash
./scripts/smoke-test.sh
```

## Tool Catalog (30 Tools + Native MCP Prompts + Resources)

| Category | Tools / Capabilities | Purpose |
| --- | --- | --- |
| **Native MCP Prompts** | `prompts/list`, `prompts/get` | Cached, concurrency-bounded prompt discovery & variable compilation |
| **Resources** | `langfuse://health`, `langfuse://prompts/{name}/{label}`, `langfuse://traces/{traceId}`, `langfuse://datasets/{name}` | Read-only context (honours `MCP_ENABLED_TOOLS`, audited) |
| **Projects** | `list-projects` | Multi-project / environment profiles |
| **Prompt Lifecycle** | `get-prompts`, `get-prompt`, `create-prompt`, `promote-prompt-label`, `diff-prompt-versions` | Filter by label/tag, inspect model `config` + lint warnings, create versions, promote/rollback labels |
| **Skills** | `list-skills`, `get-skill` | Progressive discovery of versioned skills stored as prompts |
| **Observability** | `list-traces`, `get-trace`, `list-observations`, `list-sessions`, `get-session`, `get-daily-metrics`, `trace-agent-handoffs` | Bounded-window trace/span/generation inspection, sessions, daily cost & token metrics |
| **Evaluations** | `create-score`, `list-scores`, `list-score-configs`, `audit-evaluator-drift` | Scores, ScoreConfig schemas, evaluator drift |
| **Datasets** | `list-datasets`, `list-dataset-runs`, `promote-trace-to-dataset`, `run-dataset-experiment` | Regression datasets from production traces, experiment runs |
| **Self-Hosted Ops** | `check-ai-gateway`, `audit-langfuse-health` | AI Gateway TLS/models and Langfuse config hygiene |
| **Agent Governance** | `detect-agent-anomalies`, `analyze-reasoning-efficiency`, `forecast-spend-burn-rate`, `scan-traces-for-policy-violations`, `audit-cnsa2-posture` | Loop/cost anomalies, policy scans, deployment crypto posture |

Write tools (`create-prompt`, `promote-prompt-label`, `create-score`, `promote-trace-to-dataset`, `run-dataset-experiment`) carry MCP `destructiveHint`/`idempotentHint` annotations, are removed by `MCP_READ_ONLY=true`, and can be gated behind a human approval token (see below). Read tools are annotated `readOnlyHint: true`.

## Security & Robustness Guardrails (v2.3)

Full details: [`docs/SECURITY-GUARDRAILS.md`](docs/SECURITY-GUARDRAILS.md).

- **HTTP refuses to start without authentication** (`MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER`) on any bind address, unless `MCP_ALLOW_UNAUTHENTICATED=true` (for a proxy that enforces auth itself).
- **DNS-rebinding / CSRF protection:** `Host` and `Origin` are validated (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`); `Content-Type` must be exactly `application/json`.
- **Limits everywhere:** body size, JSON depth/keys, batch size (20, each message rate-limited), per-tool timeout with cancellation of upstream requests, upstream response size and concurrency, pagination pages/rows, session count + idle eviction, in-flight requests, server header/request/keep-alive timeouts.
- **Crash safety:** every tool/prompt/resource handler is wrapped (errors become redacted `isError` results), process-level `unhandledRejection`/`uncaughtException` guards, `SIGTERM` drain with a hard deadline, `/health` (liveness, minimal) vs `/ready` (readiness).
- **Untrusted content:** Langfuse-sourced output is wrapped in `<untrusted-langfuse-data>` delimiters (`MCP_MARK_UNTRUSTED`), secrets are redacted, sizes capped.
- **Human-in-the-loop writes:** with `MCP_REQUIRE_WRITE_APPROVAL=true`, write tools need a single-use HMAC-SHA-512 token that only a human can mint, out-of-band, with `MCP_APPROVAL_SECRET`:
  ```bash
  docker exec -it mcp-server-langfuse node build/src/approve.js \
    --action promote-prompt-label --target 'default:my-prompt:v4->production'
  ```
- **Tamper-evident audit:** SHA-512 hash chain (legacy SHA-384 logs still verify), optional `MCP_AUDIT_HMAC_KEY` MAC per entry and signed webhook deliveries (`X-Audit-Signature: sha512=<hex>`), actor recorded per entry.

### Guardrail environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `MCP_ALLOW_UNAUTHENTICATED` | `false` | Allow HTTP without `MCP_AUTH_TOKEN`/OAuth (only behind an authenticating proxy) |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind; any on `0.0.0.0` | Comma list of accepted `Host` names |
| `MCP_ALLOWED_ORIGINS` | `MCP_CORS_ORIGIN` | Comma list of accepted browser `Origin`s |
| `MCP_TRUST_PROXY` | `false` | Use `X-Forwarded-For` for rate-limit keys (only behind a proxy that overwrites it) |
| `MCP_TOOL_TIMEOUT_MS` | `60000` | Per-tool deadline (upstream requests are aborted) |
| `MCP_UPSTREAM_TIMEOUT_MS` | `30000` | Per-request upstream timeout |
| `MCP_MAX_UPSTREAM_RESPONSE_BYTES` | `8388608` | Upstream response body cap |
| `MCP_MAX_UPSTREAM_CONCURRENCY` | `32` | Process-wide concurrent outbound requests |
| `MCP_MAX_PAGES` / `MCP_MAX_ROWS` | `50` / `5000` | Pagination bounds |
| `MCP_MAX_RESPONSE_CHARS` / `MCP_REDACT_SECRETS` | `64000` / `true` | Output size cap and redaction for every tool |
| `MCP_MARK_UNTRUSTED` | `true` | Wrap Langfuse data in untrusted-data delimiters |
| `MCP_HTTP_MAX_BODY_BYTES` | `1048576` | Request body cap |
| `MCP_HTTP_HEADERS_TIMEOUT_MS` / `MCP_HTTP_REQUEST_TIMEOUT_MS` / `MCP_HTTP_KEEPALIVE_TIMEOUT_MS` | `15000` / `60000` / `5000` | Node HTTP server timeouts |
| `MCP_HTTP_MAX_INFLIGHT` | `64` | Concurrent MCP requests before `503` |
| `MCP_HTTP_SESSION_MODE` | `stateless` | `stateless` or `stateful` (SSE + sessions) |
| `MCP_HTTP_MAX_SESSIONS` / `MCP_HTTP_SESSION_IDLE_MS` | `100` / `900000` | Stateful session cap and idle eviction |
| `MCP_SHUTDOWN_TIMEOUT_MS` | `10000` | Hard deadline for graceful drain |
| `MCP_REQUIRE_WRITE_APPROVAL` | `false` | Require an out-of-band approval token for write tools |
| `MCP_APPROVAL_SECRET` | – | Key for approval tokens (>= 32 chars, distinct from `MCP_AUTH_TOKEN`) |
| `MCP_PROTECTED_LABELS` | – | Extra labels guarded like `production` (the `LANGFUSE_DEFAULT_LABEL` is always protected) |
| `MCP_AUDIT_HMAC_KEY` | – | MAC key for audit entries and webhook signatures |
| `MCP_OAUTH_AUDIENCE` | `MCP_PUBLIC_URL` + `MCP_HTTP_PATH` | Required audience in OAuth mode |

## Build & Test

Requires Node.js >= 22.20 (Node 24 recommended: it ships OpenSSL 3.5.x).

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
```

## Client Setup

### 1. Claude Desktop (`stdio`)
Copy `configs/claude-desktop.json` into your `claude_desktop_config.json` and replace `/ABSOLUTE/PATH/TO/mcp-server-langfuse` and your Langfuse credentials.

### 2. Claude Code (`stdio` or Streamable `http`)
**Local stdio (CLI):**
```bash
claude mcp add --transport stdio langfuse \
  -e LANGFUSE_PUBLIC_KEY="pk-lf-..." \
  -e LANGFUSE_SECRET_KEY="sk-lf-..." \
  -e LANGFUSE_BASEURL="https://langfuse.yourdomain.com" \
  -- node /ABSOLUTE/PATH/TO/mcp-server-langfuse/build/src/index.js
```

**Remote Streamable HTTP (Self-Hosted Docker / VPS):**
```bash
claude mcp add --transport http langfuse https://mcp-langfuse.yourdomain.com/mcp \
  --header "Authorization: Bearer YOUR_MCP_AUTH_TOKEN"
```
You can also commit `configs/claude-code.mcp.json` as `.mcp.json` at a project root.

### 3. OpenAI Codex (`stdio` or Streamable `http`)
**CLI (stdio):**
```bash
codex mcp add langfuse \
  --env LANGFUSE_PUBLIC_KEY="pk-lf-..." \
  --env LANGFUSE_SECRET_KEY="sk-lf-..." \
  --env LANGFUSE_BASEURL="https://langfuse.yourdomain.com" \
  -- node /ABSOLUTE/PATH/TO/mcp-server-langfuse/build/src/index.js
```

**CLI (Streamable HTTP):**
```bash
codex mcp add langfuse --url https://mcp-langfuse.yourdomain.com/mcp
```
Or copy `configs/codex-config.toml` into `~/.codex/config.toml` (or `.codex/config.toml`).

### 4. ChatGPT (Custom MCP Server via Streamable HTTP)
ChatGPT web requires an HTTPS Streamable HTTP endpoint. Deploy the included `Dockerfile` / `docker-compose.yml` on your self-hosted server behind TLS (Caddy, Nginx, Traefik, or Cloudflare Tunnel) and follow [`configs/chatgpt-mcp-setup.md`](configs/chatgpt-mcp-setup.md).

## Self-Hosted + AI Gateway Notes

- Set `LANGFUSE_BASEURL` to your self-hosted Langfuse origin (e.g., `https://langfuse.yourdomain.com`).
- Set `LANGFUSE_AI_GATEWAY_PUBLIC_URL` to your public HTTPS AI Gateway origin (not the Docker Compose default `http://localhost:3031`) and optionally `LANGFUSE_GATEWAY_KEY` so `check-ai-gateway` can verify `/openai/v1/models`.
- Keep `LANGFUSE_CACHE_TTL_SECONDS=60` and `LANGFUSE_MAX_CONCURRENCY=5` to protect self-hosted CPU/RAM from prompt-list bursts.

## Contributing

See [`CHANGELOG.md`](CHANGELOG.md) for the full list of improvements and fixes, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for branching, Conventional Commits, testing, and PR guidelines.
