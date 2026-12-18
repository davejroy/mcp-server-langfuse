# Security Policy

## Supported versions

Only the latest released minor version (currently 3.0.x) receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability"). Include the version, transport (`stdio` or `http`), a reproduction, and the impact you see. You should get an acknowledgement within 7 days.

## Scope

In scope: the server code in `src/`, the Docker image built from this repository, the installer and smoke-test scripts, and the shipped client configurations.

Out of scope: Langfuse itself, the Langfuse AI Gateway, your reverse proxy or TLS termination, and third-party MCP clients. Report Langfuse issues to the Langfuse project.

## Hardening defaults worth knowing

- Streamable HTTP refuses to start on a non-loopback host unless `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER` is set. Override only for trusted networks with `MCP_ALLOW_UNAUTHENTICATED_HTTP=true`.
- Host and Origin header checks (DNS rebinding protection) are on when bound to loopback or when `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` are set.
- With `MCP_OAUTH_ISSUER` set, startup requires an audience and a JWKS URI (or a verifying proxy). Tokens must pass signature, `iss`, `aud`, `exp` and `nbf` checks, use an allowed algorithm that matches the key, and carry `mcp:read` or `mcp:write`.
- HTTP sessions are bound to the caller that opened them, close when idle and are capped in number.
- Outbound requests have a timeout, go only to configured hosts, never to cloud metadata addresses, and do not follow redirects.
- Write tools are removed entirely with `MCP_READ_ONLY=true` or for `mcp:read` tokens. Assigning the `production` label needs a person's approval through MCP elicitation, unless `MCP_ALLOW_PRODUCTION_WRITES=true`.
- `X-Forwarded-For` is ignored unless the peer is listed in `MCP_TRUSTED_PROXIES`.
- Secrets matching common key formats are redacted from tool output and errors by default.
