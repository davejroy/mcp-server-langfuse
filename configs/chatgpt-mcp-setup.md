# Connecting mcp-server-langfuse to ChatGPT

ChatGPT connects to custom MCP servers over **Streamable HTTP** (HTTPS). Local `stdio` servers cannot be reached directly from ChatGPT web.

## 1. Run the server in Streamable HTTP mode on your KVM4 host

Use the included `docker-compose.yml` or start directly:

```bash
export LANGFUSE_PUBLIC_KEY="pk-lf-..."
export LANGFUSE_SECRET_KEY="sk-lf-..."
export LANGFUSE_BASEURL="https://langfuse.yourdomain.com"
export LANGFUSE_AI_GATEWAY_PUBLIC_URL="https://gateway.yourdomain.com"
export MCP_TRANSPORT="http"
export MCP_HTTP_HOST="0.0.0.0"
export MCP_HTTP_PORT="3080"
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"

npm run start:http
```

## 2. Expose over HTTPS with TLS

Terminate TLS in front of port `3080` using Caddy, Nginx, Traefik, or a Cloudflare Tunnel so the endpoint is reachable at:

- MCP endpoint: `https://mcp-langfuse.yourdomain.com/mcp`
- Health probe: `https://mcp-langfuse.yourdomain.com/health`

## 3. Add as a Custom MCP Server in ChatGPT

1. Open ChatGPT web -> **Apps / Plugins** -> **+** -> **Add custom MCP server**.
2. Set **Name** to `Langfuse`.
3. Set **Server URL** to `https://mcp-langfuse.yourdomain.com/mcp`.
4. Under **Authentication**, configure Bearer token / OAuth matching your reverse proxy or `MCP_AUTH_TOKEN`.
5. Confirm the trust warning and save.
6. Test by asking ChatGPT: *"Run `audit-langfuse-health` on my Langfuse instance and summarize any warnings."*
