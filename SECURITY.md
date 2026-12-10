# Security Policy

## Supported versions

Only the latest released minor version (currently 2.2.x) receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability"). Include the version, transport (`stdio` or `http`), a reproduction, and the impact you see. You should get an acknowledgement within 7 days.

## Scope

In scope: the server code in `src/`, the Docker image built from this repository, the installer and smoke-test scripts, and the shipped client configurations.

Out of scope: Langfuse itself, the Langfuse AI Gateway, your reverse proxy or TLS termination, and third-party MCP clients. Report Langfuse issues to the Langfuse project.

## Hardening defaults worth knowing

- Streamable HTTP refuses to start on a non-loopback host unless `MCP_AUTH_TOKEN` or `MCP_OAUTH_ISSUER` is set. Override only for trusted networks with `MCP_ALLOW_UNAUTHENTICATED_HTTP=true`.
- Host and Origin header checks (DNS rebinding protection) are on when bound to loopback or when `MCP_ALLOWED_HOSTS` / `MCP_ALLOWED_ORIGINS` are set.
- Write tools are removed entirely with `MCP_READ_ONLY=true`. Writes to the `production` label are blocked unless `MCP_ALLOW_PRODUCTION_WRITES=true`.
- Secrets matching common key formats are redacted from tool output and errors by default.
