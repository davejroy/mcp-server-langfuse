# Migrating to 3.0

Most `stdio` users only need to rebuild. OAuth deployments and scripts that push to `production` need the checks below. Coming from 2.2 or earlier, read the 2.3.0 breaking changes in [`CHANGELOG.md`](CHANGELOG.md) first.

## 1. Everyone

1. `npm ci --ignore-scripts && npm run build`, or rebuild the Docker image. Node >= 22.20, unchanged.
2. Langfuse v4 and v3 servers both keep working. Leave `LANGFUSE_API_VERSION=auto`.
3. If your client validates tool lists, expect 36 tools (was 30). `MCP_TOOLSETS` and `MCP_ENABLED_TOOLS` narrow the list.

## 2. Protected labels (`production` and others)

In 2.3, assigning a protected label was refused outright unless `MCP_ALLOW_PRODUCTION_WRITES=true`. In 3.0 a person can approve it.

| Your setup | What happens | What to do |
| --- | --- | --- |
| `stdio`, client supports MCP elicitation | A form appears. The person ticks approve and types the prompt name. | Nothing |
| HTTP with `MCP_HTTP_SESSION_MODE=stateful`, client supports elicitation | Same form | Nothing |
| HTTP in the default stateless mode, or a client without elicitation | Refused, unless the call carries a token minted with `build/src/approve.js` | Set `MCP_APPROVAL_SECRET` to use tokens, or switch to stateful sessions |
| Unattended automation | Refused | Set `MCP_ALLOW_PRODUCTION_WRITES=true` for that deployment only |

To keep approvals fully outside the chat client, set `MCP_APPROVAL_MODE=token`.

Two details for scripts that mint tokens:

- A `create-prompt` token now covers a protected label only if the target says so: `default:my-prompt->production`. A token for `default:my-prompt` creates a version but cannot make it live.
- `MCP_APPROVAL_SECRET` must be at least 32 characters whenever it is set.

## 3. `MCP_REQUIRE_WRITE_APPROVAL=true`

Tokens work as before. Clients with elicitation now get the form instead of an error when no token is passed. Set `MCP_APPROVAL_MODE=token` for the 2.3 behaviour.

## 4. OAuth deployments

- Tokens need a scope: `mcp:write` for all tools, `mcp:read` for read tools only. A valid token with neither gets `403 insufficient_scope`. Set `MCP_OAUTH_REQUIRE_SCOPES=false` to keep full access for scope-less tokens while you update the issuer.
- `MCP_OAUTH_ISSUER` now needs `MCP_OAUTH_JWKS_URI`, or `MCP_TRUST_PROXY_JWT=true` behind a proxy that verifies signatures. Before, the server started and refused every token.
- Optional: pin algorithms, for example `MCP_OAUTH_ALLOWED_ALGS=ES384,ES512,RS512`.

## 5. Outbound hosts

The server only calls hosts found in its own configuration (Langfuse base URLs, AI Gateway, JWKS, audit webhook) and does not follow redirects. If `LANGFUSE_BASEURL` redirects, for example from `http` to `https`, set it to the final URL. Add any extra host to `MCP_OUTBOUND_ALLOWED_HOSTS`.

## 6. Reverse proxies (optional)

`MCP_TRUST_PROXY=true` still works and trusts the first `X-Forwarded-For` hop. `MCP_TRUSTED_PROXIES` is safer: list the proxy's IP as the server sees it, and the address the proxy itself observed is used, which a client cannot spoof.

## 7. Check the result

```bash
npm test
./scripts/smoke-test.sh                                  # HTTP deployments
node build/src/index.js verify-audit /path/to/audit.jsonl   # if MCP_AUDIT_LOG_PATH is set
```

Then run the `audit-cnsa2-posture` tool and look at every `WARN`.
