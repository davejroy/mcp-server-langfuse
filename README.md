# Langfuse MCP Server (`@davejroy/mcp-server-langfuse`)

A standalone Model Context Protocol (MCP) server for **self-hosted and Cloud Langfuse** deployments. It runs locally over `stdio` for Claude Desktop, Claude Code and Codex, or as a self-hosted **Streamable HTTP** service with your own Bearer or OAuth 2.1 auth for ChatGPT and remote agents. On top of prompt management it adds bounded trace and observation reads, daily cost metrics, scoring, trace-to-dataset regression pipelines, AI Gateway diagnostics, and a set of agentic governance tools (anomaly detection, spend forecasting, policy scans, SHA-384 hash-chained audit logging, human-in-the-loop write approvals).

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

## Tool Catalog (31 Tools, 4 Resources, Native MCP Prompts)

| Category | Tools / Capabilities | Purpose |
| --- | --- | --- |
| **Native MCP Prompts** | `prompts/list`, `prompts/get` | Cached, concurrency-bounded prompt discovery and variable compilation |
| **MCP Resources** | `langfuse://health`, `langfuse://prompts/{name}/{label}`, `langfuse://traces/{traceId}`, `langfuse://datasets/{name}` | Addressable read-only resources for clients that support them |
| **Prompt Lifecycle** | `get-prompts`, `get-prompt`, `diff-prompt-versions`, `create-prompt`*, `promote-prompt-label`* | Filter by label/tag, inspect model `config` and lint warnings, diff versions, create versions, promote or roll back labels |
| **Skills** | `list-skills`, `get-skill` | Progressive discovery and loading of versioned skills tagged in Langfuse |
| **Observability** | `list-traces`, `get-trace`, `list-observations`, `list-sessions`, `get-session`, `get-daily-metrics` | Bounded-window trace, span and generation inspection, multi-turn sessions, daily cost and token metrics (v4 Metrics API with v1 fallback) |
| **Evaluations** | `create-score`*, `list-scores`, `list-score-configs` | Attach `NUMERIC`/`CATEGORICAL`/`BOOLEAN` scores and inspect ScoreConfig schemas |
| **Datasets & Experiments** | `list-datasets`, `list-dataset-runs`, `promote-trace-to-dataset`*, `run-dataset-experiment`* | Turn production traces into regression dataset items linked via `sourceTraceId`; run a prompt version against a dataset through the AI Gateway |
| **Agentic Governance** | `detect-agent-anomalies`, `analyze-reasoning-efficiency`, `forecast-spend-burn-rate`, `scan-traces-for-policy-violations`, `trace-agent-handoffs`, `audit-evaluator-drift`, `request-write-approval` | Loop and cost anomaly detection, reasoning-token efficiency, burn-rate forecasts, policy scans, multi-agent handoff tracing, evaluator drift, HMAC-SHA-384 human-in-the-loop approval nonces |
| **Self-Hosted Ops** | `list-projects`, `check-ai-gateway`, `audit-langfuse-health`, `audit-cnsa2-posture` | Multi-project profiles, AI Gateway TLS and model checks, Langfuse config and telemetry hygiene, CNSA 2.0 crypto posture |

`*` write tools. All five are removed when `MCP_READ_ONLY=true`, and `MCP_ENABLED_TOOLS` can allowlist any subset. Writes to the `production` label are blocked unless `MCP_ALLOW_PRODUCTION_WRITES=true`.

## Security Defaults

- **Fail-closed HTTP.** Streamable HTTP refuses to start on a non-loopback host unless `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER` is set. `MCP_ALLOW_UNAUTHENTICATED_HTTP=true` overrides this for trusted private networks only.
- **DNS-rebinding protection.** Host and Origin headers are checked. Loopback binds allow `127.0.0.1:<port>` and `localhost:<port>`; non-loopback binds derive the allowed Host from `MCP_PUBLIC_URL`. Set `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` (comma-separated) when a reverse proxy rewrites the Host header. A mismatch returns `403`.
- **Constant-time Bearer compare**, native JWKS JWT verification (RS256/384/512, ES256/384/512), RFC 9728 protected-resource metadata for OAuth 2.1 clients.
- **Outbound SSRF guard** against cloud metadata and link-local addresses, **secret redaction** in tool output, **response truncation**, per-client **rate limiting** (HTTP 429) and per-project **circuit breakers**.
- **Audit trail.** `MCP_AUDIT_LOG_PATH` writes a SHA-384 hash-chained JSONL log of every tool call; `MCP_AUDIT_WEBHOOK_URL` streams entries to a SIEM.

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
