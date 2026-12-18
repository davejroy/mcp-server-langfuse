# Langfuse MCP Server (`@davejroy/mcp-server-langfuse`)

A standalone Model Context Protocol (MCP) server for **self-hosted and Cloud Langfuse** deployments. It runs locally over `stdio` for Claude Desktop, Claude Code and Codex, or as a self-hosted **Streamable HTTP** service with your own Bearer or OAuth 2.1 auth for ChatGPT and remote agents. On top of prompt management it adds bounded trace and observation reads, daily cost metrics, scoring, trace-to-dataset regression pipelines, AI Gateway diagnostics, and annotation queues and comments for human review, and a set of agentic governance tools (anomaly detection, spend forecasting, policy scans, a SHA-512 hash-chained audit log, and human approval of production changes through MCP elicitation).

> **Upgrading from 2.x?** v3.0 has breaking changes. Read [`MIGRATION.md`](MIGRATION.md) first.

> **About the original repository.** This project started as a fork of [`langfuse/mcp-server-langfuse`](https://github.com/langfuse/mcp-server-langfuse) by Marc Klingen and the Langfuse team. Langfuse archived that repository on 2026-11-26 in favor of the MCP server built into Langfuse at `<LANGFUSE_BASEURL>/api/public/mcp` ([docs](https://langfuse.com/docs/api-and-data-platform/features/mcp-server)). This fork continues as an independent project under the same MIT license.
>
> **When to use which.** Use Langfuse's built-in endpoint when you want Langfuse's own, officially maintained tool set over HTTPS with a project API key. Use this server when you need local `stdio` transport, a self-hosted HTTP endpoint with your own auth token, OAuth 2.1 or allowlisted hosts, `check-ai-gateway` for a self-hosted AI Gateway, or the governance and audit tooling. The two can run side by side.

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

## Tool Catalog (34 Tools in 7 Toolsets, 4 Resources, Native MCP Prompts)

| Toolset (`MCP_TOOLSETS`) | Tools | Purpose |
| --- | --- | --- |
| **MCP prompts and resources** | `prompts/list`, `prompts/get`, `langfuse://health`, `langfuse://prompts/{name}/{label}`, `langfuse://traces/{traceId}`, `langfuse://datasets/{name}` | Cached, concurrency-bounded prompt discovery and addressable read-only resources |
| `prompts` | `get-prompts`, `get-prompt`, `diff-prompt-versions`, `create-prompt`*, `promote-prompt-label`* | Filter by label/tag, inspect model `config` and lint warnings, diff versions, create versions, promote or roll back labels |
| `skills` | `list-skills`, `get-skill` | Native Langfuse Skills API, with a fallback to prompts tagged `skill` on older servers |
| `observability` | `list-traces`, `get-trace`, `list-observations`, `list-sessions`, `get-session`, `get-daily-metrics` | Bounded-window trace, span and generation reads, sessions, daily cost and token metrics (v2 Metrics API with v1 fallback) |
| `evaluation` | `create-score`*, `list-scores`, `list-score-configs`, `list-annotation-queues`, `add-to-annotation-queue`*, `add-comment`* | Scores and ScoreConfigs, routing traces to human review queues, comments on traces, observations, sessions and prompts |
| `datasets` | `list-datasets`, `list-dataset-runs`, `promote-trace-to-dataset`*, `run-dataset-experiment`* | Turn production traces into regression dataset items; run a prompt version against a dataset through the AI Gateway |
| `governance` | `detect-agent-anomalies`, `analyze-reasoning-efficiency`, `forecast-spend-burn-rate`, `scan-traces-for-policy-violations`, `trace-agent-handoffs`, `audit-evaluator-drift`, `audit-cnsa2-posture`, `verify-audit-chain` | Loop and cost anomalies, reasoning efficiency, burn-rate forecasts, policy scans, multi-agent handoffs, evaluator drift, CNSA 2.0 posture, audit chain verification |
| `platform` | `list-projects`, `check-ai-gateway`, `audit-langfuse-health` | Multi-project profiles, AI Gateway TLS and model checks, Langfuse config hygiene |

`*` write tools. Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and a title, and object results are also returned as `structuredContent`.

- `MCP_TOOLSETS=prompts,observability` exposes only those toolsets (default: all). `MCP_ENABLED_TOOLS` can narrow further to named tools.
- `MCP_READ_ONLY=true` removes all write tools. Over HTTP, a token with only the `mcp:read` scope gets the same read-only tool list.
- **Human approval for production.** `create-prompt` and `promote-prompt-label` ask a person before assigning the `production` label: the client shows an approval form (MCP elicitation) and the person must tick approve and type the prompt name. Clients without elicitation support are refused. `MCP_ALLOW_PRODUCTION_WRITES=true` skips the prompt (the decision is still audit-logged).

## Security Defaults

- **Fail-closed HTTP.** Streamable HTTP refuses to start on a non-loopback host unless `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER` is set. `MCP_ALLOW_UNAUTHENTICATED_HTTP=true` overrides this for trusted private networks only.
- **Fail-closed OAuth.** With `MCP_OAUTH_ISSUER` set, startup also needs an audience (`MCP_OAUTH_AUDIENCE`, or derived from `MCP_PUBLIC_URL` + `MCP_HTTP_PATH`) and a verifier (`MCP_OAUTH_JWKS_URI`, or `MCP_TRUST_PROXY_JWT=true` behind a verifying proxy). Tokens are checked for signature, `iss`, `aud`, `exp` and `nbf`; algorithms are pinned with `MCP_OAUTH_ALLOWED_ALGS` and each key must match the token's algorithm. Scopes `mcp:read` and `mcp:write` map to read-only or full access (`MCP_OAUTH_REQUIRE_SCOPES=true` by default).
- **Stateful sessions bound to the caller.** Each HTTP session belongs to the identity that opened it; another caller's session id gets `404`. Idle sessions close after `MCP_HTTP_SESSION_IDLE_MS` (default 30 min) and at most `MCP_HTTP_MAX_SESSIONS` (default 100) are open at once.
- **DNS-rebinding protection.** Host and Origin headers are checked before anything else. Loopback binds allow `127.0.0.1:<port>` and `localhost:<port>`; non-loopback binds derive the allowed Host from `MCP_PUBLIC_URL`. Set `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` when a reverse proxy rewrites the Host header. A mismatch returns `403`.
- **Outbound egress policy.** Every outbound request (Langfuse, AI Gateway, JWKS, audit webhook, self-tracing) has a timeout (`MCP_HTTP_TIMEOUT_MS`, default 15 s), goes only to hosts derived from the configuration plus `MCP_OUTBOUND_ALLOWED_HOSTS`, never to cloud metadata addresses, and does not follow redirects.
- **Rate limiting** per client (HTTP 429). `X-Forwarded-For` is believed only from `MCP_TRUSTED_PROXIES`. Idle buckets are evicted. Per-project **circuit breakers**, **secret redaction** and **response truncation** stay on.
- **`/health` is liveness only:** status, server name and version.
- **Audit trail.** `MCP_AUDIT_LOG_PATH` writes a SHA-512 hash-chained JSONL log of every tool call and every approval decision; `MCP_AUDIT_WEBHOOK_URL` streams entries to a SIEM. Verify a log with the `verify-audit-chain` tool or offline with `mcp-server-langfuse verify-audit <file>`.

See [`SECURITY.md`](SECURITY.md) for the reporting policy and [`.env.example`](.env.example) for every setting.

## Build & Test

```bash
npm install
npm run build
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

See [`CHANGELOG.md`](CHANGELOG.md) for the full list of improvements and fixes, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for branching, Conventional Commits, testing, and PR guidelines. Security issues go through [`SECURITY.md`](SECURITY.md), not public issues.

## License

MIT. Copyright (c) 2025 Langfuse for the original code; later changes copyright their contributors. See [`LICENSE`](LICENSE).
