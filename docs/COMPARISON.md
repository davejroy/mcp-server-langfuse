# Built-in Langfuse MCP server vs. this server

Built-in server last verified 2026-12-18 against https://mcp.reference.langfuse.com and
https://langfuse.com/docs/api-and-data-platform/features/mcp-server, This server: version 3.0.0, `src/tools/catalog.ts` (36 tools).

## One-paragraph answer

Langfuse ships its own MCP server inside every Langfuse deployment at
`<LANGFUSE_BASEURL>/api/public/mcp`. It is the broadest and most current way for an
agent to *operate* Langfuse: about 113 tools across 18 toolsets that create, read,
update and delete nearly every Langfuse object. This repository is **not** a
replacement for it. It is an open-source **complement** that adds what the built-in
server does not do: a local `stdio` transport, a self-hostable HTTP gateway with its
own authentication and audit trail, operator safety rails around write actions,
opinionated analysis tools over traces and spend, and (planned) guided adoption
help that tells a team which Langfuse capabilities to turn on next and which to skip.
Use both. Point the built-in server at the breadth, point this one at governance,
analysis and guidance.

## Side by side

| Dimension | Built-in Langfuse MCP (`/api/public/mcp`) | This server (`@davejroy/mcp-server-langfuse`) |
| --- | --- | --- |
| Where it runs | Inside the Langfuse web container. Nothing to deploy. | Your laptop (`stdio`) or your own container/VPS (Streamable HTTP). |
| Transports | Streamable HTTP only. | `stdio` and Streamable HTTP (stateless or stateful). |
| Authentication | `Authorization: Bearer <sk-lf-...>` (a Langfuse project or org secret key). Access scope = the key's permissions. | Your own `MCP_AUTH_TOKEN` (timing-safe compare) or OAuth 2.1 JWT verified against a JWKS (`MCP_OAUTH_ISSUER`, audience and `nbf` checked). The Langfuse key never leaves the server. Refuses to start on HTTP without auth. |
| Tool surface | ~113 tools in 18 toolsets: prompts, skills, observations, annotation queues, comments, datasets, scores, metrics, models, LLM connections, media, evaluators, evaluation rules, dashboards and widgets, experiments, alerts, topics, platform. | 34 tools: 27 read, 7 write. Prompt lifecycle, bounded trace/observation reads, sessions, daily metrics, scores, datasets, AI Gateway check, Langfuse health audit, and 5 agent-governance analyses. Plus MCP resources (`langfuse://...`) and native `prompts/list` and `prompts/get`. |
| Writes | Read and write by default. Restrict with API key permissions. `?toolsets=` only filters the list, it is not a security boundary. | Writes are a separate class: `MCP_READ_ONLY` removes them, `MCP_ENABLED_TOOLS` allow-lists tools, `MCP_PROTECTED_LABELS` and `MCP_ALLOW_PRODUCTION_WRITES` guard promotions, `MCP_REQUIRE_WRITE_APPROVAL` demands a person's approval, in chat (MCP elicitation) or with a single-use HMAC token minted out of band. |
| Audit trail | Langfuse's own server logs. | SHA-512 hash-chained audit log (`MCP_AUDIT_LOG_PATH`), optional per-entry HMAC and signed webhook deliveries, actor recorded per entry. |
| Network hardening | `LANGFUSE_MCP_ALLOWED_HOSTS` on the Langfuse server. | Host and Origin allow-lists (DNS-rebinding and CSRF defence), strict `Content-Type`, body/depth/key/batch limits, per-tool timeouts with upstream cancellation, rate limiting, circuit breaker, session caps, `/health` and `/ready`. |
| Untrusted content | Returns Langfuse data as is. | Wraps Langfuse-sourced text in `<untrusted-langfuse-data>` markers, redacts secrets, caps response size. |
| Multi-project | One key = one project (org keys add `listProjects`). | Named project profiles (`LANGFUSE_PROJECTS_JSON`), `project` argument on every tool. |
| Langfuse version coupling | Always matches the deployment it ships with. | Reads route through v4 APIs with v1 fallback (`LANGFUSE_API_VERSION`). Lags Langfuse by design. |
| Analysis tools | Metrics query and schema tools; dashboards and widgets. | `detect-agent-anomalies`, `analyze-reasoning-efficiency`, `forecast-spend-burn-rate`, `get-usage-breakdown`, `audit-model-prices`, `scan-traces-for-policy-violations`, `trace-agent-handoffs`, `audit-evaluator-drift`, `diff-prompt-versions`, `audit-langfuse-health`, `audit-cnsa2-posture`. |
| Self-hosted ops | None. | `check-ai-gateway` (TLS and model list of a self-hosted Langfuse AI Gateway), `audit-langfuse-health`. |
| Guided adoption | None. A separate docs MCP server (`https://langfuse.com/api/mcp`) answers documentation questions. | Planned: the Langfuse Adoption Advisor (see `docs/specs/adoption-advisor/SPEC.md`). |
| Setup help | Documentation. | `scripts/install.sh` guided installer, `scripts/smoke-test.sh`, client configs for Claude Desktop, Claude Code, Codex and ChatGPT. |
| Supply chain | Part of Langfuse releases. | SHA-pinned GitHub Actions, gitleaks, Semgrep, Trivy, CodeQL, zizmor, CycloneDX SBOM, signed GHCR images on tags. |

## What the built-in server does that this one does not

Do not look for these here. Use the built-in server for them.

- Evaluators, evaluation rules, default evaluation model, batch evaluation runs.
- Managing annotation queues and assignments (this server lists queues and adds items).
- Reading comments (this server only adds them).
- Dashboards, widgets, chart rendering (MCP Apps).
- Model definitions and LLM connections.
- Alerts, topics, media assets, external media storage.
- Full CRUD on dataset items and dataset runs, batch score creation, score config writes.
- Skill versions, labels and tags (this server only reads skills).

## What this server adds on top of the built-in server

- A `stdio` transport for Claude Desktop, Claude Code and Codex on a workstation.
- A self-hosted HTTP gateway that holds the Langfuse key server-side and fronts it with your own Bearer token or OAuth, so the Langfuse secret key is never handed to a chat client.
- Read-only mode, tool allow-lists, protected labels, production-write guard and human approval tokens for writes.
- A tamper-evident audit chain with webhook delivery.
- Bounded, paginated reads with size caps, secret redaction and untrusted-data markers, so a large trace cannot flood or hijack an agent context.
- Agent-governance analyses: loop and cost anomalies, reasoning-token efficiency, spend burn-rate forecasts, PII and secret scans over traces, multi-agent handoff timelines, judge-vs-human drift.
- Prompt version diffs and label promotion with rollback.
- Trace-to-dataset promotion and dataset experiments through a self-hosted AI Gateway.
- Self-hosted operations checks: Langfuse health audit and AI Gateway diagnostics.
- A crypto-posture audit of the MCP deployment itself (`audit-cnsa2-posture`).
- Planned: the Adoption Advisor, which reads the state of a project and returns a prioritized "do now, do later, skip" plan for turning on more of Langfuse.

## Recommended pairing

| You are | Use |
| --- | --- |
| A developer on a laptop who wants an agent to read traces and edit prompts | Built-in server over HTTP for breadth, plus this server over `stdio` for diffs, promotions with guard rails and analyses. |
| A platform team exposing Langfuse to many agents | This server as the only thing agents can reach, in read-only mode or with approval tokens, with the Langfuse key held server-side. Built-in server reserved for humans and CI. |
| A team deciding what to set up next in Langfuse | This server's `audit-langfuse-health` today, the Adoption Advisor when it ships. Then act with the built-in server's tools. |
| A compliance-sensitive deployment | This server for the audit chain, write approvals, PII scans and crypto posture. |

## How to run both in one client

Claude Code example (`.mcp.json`):

```json
{
  "mcpServers": {
    "langfuse-builtin": {
      "type": "http",
      "url": "https://<your-langfuse-host>/api/public/mcp?toolsets=prompts,datasets,scores",
      "headers": { "Authorization": "Bearer ${LANGFUSE_SECRET_KEY}" }
    },
    "langfuse-governance": {
      "command": "node",
      "args": ["build/src/index.js"],
      "env": { "LANGFUSE_BASEURL": "https://<your-langfuse-host>", "MCP_READ_ONLY": "true" }
    }
  }
}
```

Both servers read the same Langfuse project. Give the built-in server the narrowest
API key that covers its job; give this server its own keys and never reuse a
production write key where read-only would do.

## Sources

- Langfuse MCP server docs: https://langfuse.com/docs/api-and-data-platform/features/mcp-server
- Built-in tool reference (toolsets and tool list): https://mcp.reference.langfuse.com
- Langfuse docs MCP server: https://langfuse.com/docs/docs-mcp
- Langfuse public API (OpenAPI, version 4): https://cloud.langfuse.com/generated/api/openapi.yml
- This server's tool list: `src/server.ts`; guardrails: `docs/SECURITY-GUARDRAILS.md`
