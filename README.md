# Langfuse MCP Server (`mcp-server-langfuse`)

An enhanced Model Context Protocol (MCP) server for **self-hosted and Cloud Langfuse** deployments. It extends the original prompt-only MCP server with full prompt lifecycle automation, bounded trace/observation observability, daily cost/usage analytics, evaluation scoring, trace-to-dataset regression pipelines, self-hosted AI Gateway diagnostics, and dual **`stdio` + Streamable HTTP** transports for **Claude Desktop, Claude Code, OpenAI Codex, and ChatGPT**.

## Open-source complement to Langfuse's built-in MCP server

Langfuse ships its own MCP server inside every deployment at `<LANGFUSE_BASEURL>/api/public/mcp` (about 113 tools, HTTP only, authenticated with a Langfuse secret key). This project does not replace it and does not track the archived upstream `langfuse/mcp-server-langfuse`. It adds what the built-in server leaves out:

- **Transports and hosting:** local `stdio` for Claude Desktop, Claude Code and Codex, and a self-hosted Streamable HTTP gateway that keeps the Langfuse key server-side behind your own Bearer token or OAuth 2.1.
- **Operator safety rails:** read-only mode, tool allow-lists, protected labels, production-write guard, human approval tokens for writes, and a SHA-512 hash-chained audit log with signed webhooks.
- **Analysis over traces and spend:** agent loop and cost anomalies, reasoning-token efficiency, burn-rate forecasts, PII and secret scans, multi-agent handoff timelines, judge-vs-human drift, prompt version diffs.
- **Self-hosted operations:** Langfuse health audit and AI Gateway diagnostics.
- **Guided adoption (in design):** the Langfuse Adoption Advisor tells a team which Langfuse capabilities to turn on now, later, or skip, with evidence from the project. Read the human version today: [`docs/LANGFUSE-ADOPTION-GUIDE.md`](docs/LANGFUSE-ADOPTION-GUIDE.md).

Full side-by-side, including what the built-in server does that this one does not: [`docs/COMPARISON.md`](docs/COMPARISON.md). Terms: [`GLOSSARY.md`](GLOSSARY.md). Run both servers in one client; the built-in one is the hands, this one is the guard rails, the analyst and the guide.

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

## Tool Catalog (36 Tools + Native MCP Prompts + Resources)

| Category | Tools / Capabilities | Purpose |
| --- | --- | --- |
| **Native MCP Prompts** | `prompts/list`, `prompts/get` | Cached, concurrency-bounded prompt discovery & variable compilation |
| **Resources** | `langfuse://health`, `langfuse://prompts/{name}/{label}`, `langfuse://traces/{traceId}`, `langfuse://datasets/{name}` | Read-only context (honours `MCP_ENABLED_TOOLS`, audited) |
| **Projects** | `list-projects` | Multi-project / environment profiles |
| **Prompt Lifecycle** | `get-prompts`, `get-prompt`, `create-prompt`, `promote-prompt-label`, `diff-prompt-versions` | Filter by label/tag, inspect model `config` + lint warnings, create versions, promote/rollback labels |
| **Skills** | `list-skills`, `get-skill` | Versioned skills from the native Skills API, or prompts tagged `skill` on older Langfuse |
| **Observability** | `list-traces`, `get-trace`, `list-observations`, `list-sessions`, `get-session`, `get-daily-metrics`, `trace-agent-handoffs` | Bounded-window trace/span/generation inspection, sessions, daily cost & token metrics |
| **Evaluations** | `create-score`, `list-scores`, `list-score-configs`, `list-annotation-queues`, `add-to-annotation-queue`, `add-comment`, `audit-evaluator-drift` | Scores, ScoreConfig schemas, human review queues, comments, evaluator drift |
| **Datasets** | `list-datasets`, `list-dataset-runs`, `promote-trace-to-dataset`, `run-dataset-experiment` | Regression datasets from production traces, experiment runs |
| **Self-Hosted Ops** | `check-ai-gateway`, `audit-langfuse-health` | AI Gateway TLS/models and Langfuse config hygiene |
| **Agent Governance** | `detect-agent-anomalies`, `analyze-reasoning-efficiency`, `forecast-spend-burn-rate`, `get-usage-breakdown`, `audit-model-prices`, `scan-traces-for-policy-violations`, `audit-cnsa2-posture`, `verify-audit-chain` | Loop/cost anomalies, usage and cost by client tag, model, environment or user, unpriced models, policy scans, deployment crypto posture, audit log verification |

Write tools (`create-prompt`, `promote-prompt-label`, `create-score`, `add-to-annotation-queue`, `add-comment`, `promote-trace-to-dataset`, `run-dataset-experiment`) carry MCP `destructiveHint`/`idempotentHint` annotations, are removed by `MCP_READ_ONLY=true` and for OAuth callers without `mcp:write`, and can be gated behind human approval (see below). Read tools are annotated `readOnlyHint: true`.

Upgrading from 2.x? See [`MIGRATION.md`](MIGRATION.md).

## Security & Robustness Guardrails

Full details: [`docs/SECURITY-GUARDRAILS.md`](docs/SECURITY-GUARDRAILS.md).

- **HTTP refuses to start without authentication** (`MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER`) on any bind address, unless `MCP_ALLOW_UNAUTHENTICATED=true` (for a proxy that enforces auth itself).
- **DNS-rebinding / CSRF protection:** `Host` and `Origin` are validated (`MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS`); `Content-Type` must be exactly `application/json`.
- **Limits everywhere:** body size, JSON depth/keys, batch size (20, each message rate-limited), per-tool timeout with cancellation of upstream requests, upstream response size and concurrency, pagination pages/rows, session count + idle eviction, in-flight requests, server header/request/keep-alive timeouts.
- **Crash safety:** every tool/prompt/resource handler is wrapped (errors become redacted `isError` results), process-level `unhandledRejection`/`uncaughtException` guards, `SIGTERM` drain with a hard deadline, `/health` (liveness, minimal) vs `/ready` (readiness).
- **Untrusted content:** Langfuse-sourced output is wrapped in `<untrusted-langfuse-data>` delimiters (`MCP_MARK_UNTRUSTED`), secrets are redacted, sizes capped.
- **Outbound allowlist:** the server only calls hosts found in its own configuration (plus `MCP_OUTBOUND_ALLOWED_HOSTS`), never cloud metadata addresses, and does not follow redirects.
- **OAuth scopes:** `mcp:read` tokens see read tools only; `mcp:write` tokens see everything.
- **Human-in-the-loop writes:** assigning a protected label such as `production` needs a person's approval; with `MCP_REQUIRE_WRITE_APPROVAL=true` every write does. Clients that support MCP elicitation show a form where the person types the target name (`stdio` or stateful HTTP). Everywhere else, or with `MCP_APPROVAL_MODE=token`, a person mints a single-use HMAC-SHA-512 token out-of-band with `MCP_APPROVAL_SECRET`:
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
| `MCP_REQUIRE_WRITE_APPROVAL` | `false` | Require a person's approval for every write tool |
| `MCP_APPROVAL_MODE` | `auto` | `auto`: in-chat form or token. `token`: out-of-band token only |
| `MCP_ALLOW_PRODUCTION_WRITES` | `false` | Assign protected labels without asking a person |
| `MCP_APPROVAL_SECRET` | – | Key for approval tokens (>= 32 chars, distinct from `MCP_AUTH_TOKEN`) |
| `MCP_PROTECTED_LABELS` | – | Extra labels that need approval like `production` (the `LANGFUSE_DEFAULT_LABEL` is always protected) |
| `MCP_AUDIT_HMAC_KEY` | – | MAC key for audit entries and webhook signatures |
| `MCP_OAUTH_AUDIENCE` | `MCP_PUBLIC_URL` + `MCP_HTTP_PATH` | Required audience in OAuth mode |
| `MCP_OAUTH_REQUIRE_SCOPES` | `true` | Refuse OAuth tokens without `mcp:read` or `mcp:write` |
| `MCP_OAUTH_ALLOWED_ALGS` | all supported | Subset of `RS256,RS384,RS512,ES256,ES384,ES512` |
| `MCP_TRUSTED_PROXIES` | – | Proxy IPs whose `X-Forwarded-For` is trusted (safer than `MCP_TRUST_PROXY`) |
| `MCP_OUTBOUND_ALLOWED_HOSTS` | – | Extra hosts (`host` or `host:port`) the server may call |
| `MCP_TOOLSETS` | `all` | Tool groups: `platform,prompts,skills,observability,evaluation,datasets,governance` |
| `MCP_STRUCTURED_OUTPUT` | `true` | Return `structuredContent` beside the text block |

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

## Documentation

- [`docs/COMPARISON.md`](docs/COMPARISON.md): built-in Langfuse MCP server vs this server, and how to run both.
- [`docs/LANGFUSE-ADOPTION-GUIDE.md`](docs/LANGFUSE-ADOPTION-GUIDE.md): what to turn on in Langfuse, what to skip, by profile.
- [`docs/specs/adoption-advisor/SPEC.md`](docs/specs/adoption-advisor/SPEC.md): design of the `audit-langfuse-adoption` tool (not built yet).
- [`docs/SECURITY-GUARDRAILS.md`](docs/SECURITY-GUARDRAILS.md): every limit, guard and env var.
- [`docs/CNSA-2.0-HARDENING.md`](docs/CNSA-2.0-HARDENING.md): crypto posture.
- [`MIGRATION.md`](MIGRATION.md), [`GLOSSARY.md`](GLOSSARY.md), [`CHANGELOG.md`](CHANGELOG.md), [`SECURITY.md`](SECURITY.md), [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Contributing

See [`CHANGELOG.md`](CHANGELOG.md) for the full list of improvements and fixes, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for branching, Conventional Commits, testing, and PR guidelines.
