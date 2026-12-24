#!/usr/bin/env bash
# Interactive beginner-friendly installer for mcp-server-langfuse (v2.2+)
# Supports Docker Compose (recommended) or local Node.js, self-hosted or Cloud Langfuse,
# optional internal/self-signed CA trust, and automatic startup verification.
set -euo pipefail

BOLD='\033[1m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
RED='\033[0;31m'
NC='\033[0m'

info()  { printf "${CYAN}==> %s${NC}\n" "$*"; }
ok()    { printf "${GREEN}  ✓ %s${NC}\n" "$*"; }
warn()  { printf "${YELLOW}  ! %s${NC}\n" "$*"; }
fail()  { printf "${RED}  ✗ %s${NC}\n" "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

printf "\n${BOLD}Langfuse MCP Server — Guided Setup${NC}\n"
printf "Directory: %s\n\n" "${REPO_DIR}"

# 1. Check prerequisites
command -v docker >/dev/null 2>&1 || fail "Docker is required. Install Docker first: https://docs.docker.com/get-docker/"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 plugin is required ('docker compose')."
command -v curl >/dev/null 2>&1 || fail "curl is required."
ok "Docker, Docker Compose, and curl detected."

# 2. Collect Langfuse connection details
printf "\n${BOLD}Step 1/4 — Langfuse Connection${NC}\n"
read -rp "Langfuse URL [https://cloud.langfuse.com]: " LF_URL
LF_URL="${LF_URL:-https://cloud.langfuse.com}"
LF_URL="${LF_URL%/}"

read -rsp "LANGFUSE_PUBLIC_KEY (pk-lf-...): " LF_PK && echo
[ -n "${LF_PK}" ] || fail "LANGFUSE_PUBLIC_KEY cannot be empty."

read -rsp "LANGFUSE_SECRET_KEY (sk-lf-...): " LF_SK && echo
[ -n "${LF_SK}" ] || fail "LANGFUSE_SECRET_KEY cannot be empty."

# 3. Optional internal / self-signed CA certificate
printf "\n${BOLD}Step 2/4 — TLS Certificate (Self-Hosted Only)${NC}\n"
CA_PATH=""
if ! curl -fsS --max-time 5 "${LF_URL}/api/public/health" >/dev/null 2>&1; then
  warn "Could not verify TLS certificate for ${LF_URL} using system CAs."
  read -rp "Path to internal root CA PEM/CRT (or Enter to skip): " CA_INPUT
  if [ -n "${CA_INPUT}" ]; then
    [ -f "${CA_INPUT}" ] || fail "CA file not found: ${CA_INPUT}"
    mkdir -p "${REPO_DIR}/certs"
    cp "${CA_INPUT}" "${REPO_DIR}/certs/custom-ca.crt"
    chmod 644 "${REPO_DIR}/certs/custom-ca.crt"
    CA_PATH="${REPO_DIR}/certs/custom-ca.crt"
    ok "Copied internal CA to certs/custom-ca.crt"
  fi
else
  ok "TLS verified against ${LF_URL}/api/public/health"
fi

# 4. Security & governance defaults
printf "\n${BOLD}Step 3/4 — Security & Governance${NC}\n"
read -rp "Enable read-only mode (blocks prompt/score writes)? [y/N]: " RO_ANS
if [[ "${RO_ANS:-n}" =~ ^[Yy]$ ]]; then
  MCP_READ_ONLY="true"
else
  MCP_READ_ONLY="false"
fi

read -rsp "MCP_AUTH_TOKEN (press Enter to auto-generate a secure 256-bit token): " MCP_TOK && echo
if [ -z "${MCP_TOK}" ]; then
  if command -v openssl >/dev/null 2>&1; then
    MCP_TOK="$(openssl rand -hex 32)"
  else
    MCP_TOK="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
  fi
  ok "Generated a 256-bit MCP_AUTH_TOKEN (stored only in chmod 600 .env)."
fi
# Separate 256-bit key that MACs audit entries and signs webhook deliveries.
if command -v openssl >/dev/null 2>&1; then
  AUDIT_KEY="$(openssl rand -hex 32)"
else
  AUDIT_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
fi

# 5. Write .env (chmod 600) and docker-compose.override.yml
mkdir -p "${REPO_DIR}/audit"
chown -R 1000:1000 "${REPO_DIR}/audit" 2>/dev/null || sudo chown -R 1000:1000 "${REPO_DIR}/audit" 2>/dev/null || true

umask 077
cat <<ENV > "${REPO_DIR}/.env"
LANGFUSE_BASEURL=${LF_URL}
LANGFUSE_PUBLIC_KEY=${LF_PK}
LANGFUSE_SECRET_KEY=${LF_SK}
LANGFUSE_API_VERSION=auto
LANGFUSE_DEFAULT_LABEL=production
MCP_TRANSPORT=http
MCP_HTTP_HOST=0.0.0.0
MCP_HTTP_PORT=3080
MCP_HTTP_PATH=/mcp
MCP_AUTH_TOKEN=${MCP_TOK}
MCP_READ_ONLY=${MCP_READ_ONLY}
MCP_ALLOW_PRODUCTION_WRITES=false
MCP_REDACT_SECRETS=true
MCP_SELF_TRACE=true
MCP_AUDIT_LOG_PATH=/app/audit/mcp-audit.jsonl
MCP_AUDIT_HMAC_KEY=${AUDIT_KEY}
ENV
chmod 600 "${REPO_DIR}/.env"
unset LF_PK LF_SK MCP_TOK AUDIT_KEY
ok "Wrote .env (permissions 600)."

cat <<YAML > "${REPO_DIR}/docker-compose.override.yml"
services:
  mcp-server-langfuse:
    volumes:
      - ./audit:/app/audit
$( [ -n "${CA_PATH}" ] && printf '      - ./certs/custom-ca.crt:/certs/custom-ca.crt:ro\n' )
    environment:
$( [ -n "${CA_PATH}" ] && printf '      NODE_EXTRA_CA_CERTS: /certs/custom-ca.crt\n' )
      LANGFUSE_API_VERSION: \${LANGFUSE_API_VERSION:-auto}
      MCP_READ_ONLY: \${MCP_READ_ONLY:-false}
      MCP_ALLOW_PRODUCTION_WRITES: \${MCP_ALLOW_PRODUCTION_WRITES:-false}
      MCP_REDACT_SECRETS: \${MCP_REDACT_SECRETS:-true}
      MCP_SELF_TRACE: \${MCP_SELF_TRACE:-true}
      MCP_AUDIT_LOG_PATH: /app/audit/mcp-audit.jsonl
      MCP_AUDIT_HMAC_KEY: \${MCP_AUDIT_HMAC_KEY:-}
    extra_hosts:
      - "host.docker.internal:host-gateway"
YAML
ok "Wrote docker-compose.override.yml."

# 6. Build, start, and verify
printf "\n${BOLD}Step 4/4 — Build, Start & Verify${NC}\n"
info "Building and starting mcp-server-langfuse..."
docker compose up -d --build --force-recreate

"${SCRIPT_DIR}/smoke-test.sh"

printf "\n${GREEN}${BOLD}Setup complete!${NC}\n"
printf "Next steps:\n"
printf "  • Health endpoint:  http://127.0.0.1:3080/health\n"
printf "  • MCP endpoint:     http://127.0.0.1:3080/mcp\n"
printf "  • Audit log:        %s/audit/mcp-audit.jsonl\n" "${REPO_DIR}"
printf "  • Client configs:   see configs/ (Claude Desktop, Claude Code, Codex, ChatGPT)\n\n"
