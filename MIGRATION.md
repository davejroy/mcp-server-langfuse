# Migrating from 2.x to 3.0

v3.0 is a breaking release. Most stdio users only need to rebuild. HTTP and OAuth deployments need the checks below.

## 1. Everyone

1. Pull, then `npm ci && npm run build` (or rebuild the Docker image). Node `>=22.20.0` is required; the image uses Node 26.15.1.
2. Remove `MCP_HITL_SECRET` from your environment. It is no longer read.
3. If an agent or script called `request-write-approval`, remove that step. Production changes now ask a person directly (section 3).

## 2. Langfuse server version

- **Langfuse v4 servers:** no change.
- **Langfuse v3 servers:** keep `LANGFUSE_API_VERSION=auto` (default) or set `v1`. Trace, session, metrics and legacy dataset reads still work through the built-in v1 client.

## 3. Production label approvals

`create-prompt` and `promote-prompt-label` now ask a person before assigning the `production` label. The MCP client shows a form; the person ticks approve and types the prompt name.

| Your client | What happens | What to do |
| --- | --- | --- |
| Supports MCP elicitation (for example current Claude Code) | Approval form appears | Nothing |
| No elicitation support | The change is refused, nothing is written | Promote in the Langfuse UI, or set `MCP_ALLOW_PRODUCTION_WRITES=true` |
| Unattended automation (CI) | Refused | Set `MCP_ALLOW_PRODUCTION_WRITES=true` for that deployment only |

Every decision, including operator bypasses, is written to the audit log as `hitl:<action>`.

## 4. HTTP deployments

1. **Sessions.** The server is now stateful. MCP clients handle this. Custom `curl` scripts must send `initialize`, keep the `Mcp-Session-Id` response header, and send it on every later request. `scripts/smoke-test.sh` shows the handshake.
2. **`/health`.** It returns `{status, server, version}` only. Monitoring that parsed `projects`, `readOnly` or `apiVersion` from it must change; use the `list-projects` tool instead.
3. **Reverse proxies.** If you relied on `X-Forwarded-For` for per-client rate limits, set `MCP_TRUSTED_PROXIES` to your proxy's address as the server sees it (for example `172.18.0.1`).
4. **Outbound hosts.** The server calls only the Langfuse base URLs, the AI Gateway URL, the JWKS URI and the audit webhook. If a request fails with "blocked: host is not in the outbound allowlist", add that host to `MCP_OUTBOUND_ALLOWED_HOSTS`.
5. **Timeouts.** Outbound calls time out after 15 s. Raise `MCP_HTTP_TIMEOUT_MS` for slow self-hosted instances.

## 5. OAuth deployments

Startup now fails unless all of these hold when `MCP_OAUTH_ISSUER` is set:

- An audience: `MCP_OAUTH_AUDIENCE`, or `MCP_PUBLIC_URL` (the audience becomes `MCP_PUBLIC_URL` + `MCP_HTTP_PATH`). The issuer must put this value in `aud`.
- A verifier: `MCP_OAUTH_JWKS_URI`, or `MCP_TRUST_PROXY_JWT=true` only behind a proxy that verifies signatures.

Tokens also need a scope:

- `mcp:write`: all tools.
- `mcp:read`: read tools only.
- Neither: refused. Set `MCP_OAUTH_REQUIRE_SCOPES=false` to grant full access to scope-less tokens while you update the issuer.

Optional: pin algorithms with `MCP_OAUTH_ALLOWED_ALGS`, for example `ES384,ES512,RS512`.

## 6. Narrowing the tool list (optional)

`MCP_TOOLSETS=prompts,observability,evaluation` exposes only those groups. Toolsets: `platform`, `prompts`, `skills`, `observability`, `evaluation`, `datasets`, `governance`.

## 7. Check the result

```bash
npm test
./scripts/smoke-test.sh            # HTTP deployments
mcp-server-langfuse verify-audit /path/to/audit.jsonl   # if MCP_AUDIT_LOG_PATH is set
```

Then run the `audit-cnsa2-posture` tool and resolve any `WARN`.
