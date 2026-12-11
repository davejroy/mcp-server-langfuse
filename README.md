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

## Tool Catalog (16 Tools + Native MCP Prompts)

| Category | Tools / Capabilities | Purpose |
| --- | --- | --- |
| **Native MCP Prompts** | `prompts/list`, `prompts/get` | Cached, concurrency-bounded prompt discovery & variable compilation |
| **Prompt Lifecycle** | `get-prompts`, `get-prompt`, `create-prompt`, `promote-prompt-label` | Filter by label/tag, inspect model `config` + lint warnings, create versions, promote/rollback labels |
| **Observability** | `list-traces`, `get-trace`, `list-observations`, `list-sessions`, `get-session`, `get-daily-metrics` | Bounded-window trace/span/generation inspection, multi-turn sessions, daily cost & token metrics |
| **Evaluations** | `create-score`, `list-scores`, `list-score-configs` | Attach `NUMERIC`/`CATEGORICAL`/`BOOLEAN` scores and inspect ScoreConfig schemas |
| **Datasets** | `list-datasets`, `list-dataset-runs`, `promote-trace-to-dataset` | Turn production traces into regression test dataset items linked via `sourceTraceId` |
| **Self-Hosted Ops** | `check-ai-gateway`, `audit-langfuse-health` | Verify self-hosted AI Gateway TLS/models and audit Langfuse config & telemetry hygiene |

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

See [`CHANGELOG.md`](CHANGELOG.md) for the full list of improvements and fixes, and [`CONTRIBUTING.md`](CONTRIBUTING.md) for branching, Conventional Commits, testing, and PR guidelines.
