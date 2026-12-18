#!/usr/bin/env bash
# End-to-end startup verification for mcp-server-langfuse
set -euo pipefail

GREEN='\033[0;32m'
RED='\033[0;31m'
CYAN='\033[0;36m'
NC='\033[0m'

pass() { printf "${GREEN}  [PASS]${NC} %s\n" "$*"; }
fail() { printf "${RED}  [FAIL]${NC} %s\n" "$*" >&2; exit 1; }
step() { printf "${CYAN}==> %s${NC}\n" "$*"; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BASE_URL="${MCP_TEST_URL:-http://127.0.0.1:3080}"

if [ -z "${MCP_AUTH_TOKEN:-}" ] && [ -f "${REPO_DIR}/.env" ]; then
  MCP_AUTH_TOKEN="$(grep -E '^MCP_AUTH_TOKEN=' "${REPO_DIR}/.env" | head -n1 | cut -d= -f2- | tr -d "\"'\r")"
fi

step "1/5 Waiting for /health on ${BASE_URL}"
HEALTH=""
for _ in $(seq 1 20); do
  if HEALTH="$(curl -fsS --max-time 3 "${BASE_URL}/health" 2>/dev/null)"; then
    break
  fi
  sleep 1
done
[ -n "${HEALTH}" ] || fail "Server did not respond on ${BASE_URL}/health"
pass "/health returned 200 OK"

step "2/5 Checking unauthenticated access is rejected (expect 401)"
if [ -n "${MCP_AUTH_TOKEN:-}" ]; then
  CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST "${BASE_URL}/mcp" \
    -H 'Content-Type: application/json' -d '{}')"
  [ "${CODE}" = "401" ] || fail "Expected HTTP 401 without token, got ${CODE}"
  pass "Unauthenticated request properly rejected with HTTP 401"
else
  pass "No MCP_AUTH_TOKEN configured; skipping 401 auth check"
fi

AUTH_ARGS=()
[ -n "${MCP_AUTH_TOKEN:-}" ] && AUTH_ARGS=(-H "Authorization: Bearer ${MCP_AUTH_TOKEN}")

# v3 HTTP is stateful: open a session with initialize, then send its id.
HDR_FILE="$(mktemp)"
trap 'rm -f "${HDR_FILE}"' EXIT
curl -fsS --max-time 10 -X POST "${BASE_URL}/mcp" \
  "${AUTH_ARGS[@]}" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -D "${HDR_FILE}" -o /dev/null \
  -d '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke-test","version":"1"}}}' \
  || fail "initialize failed"
SESSION_ID="$(grep -i '^mcp-session-id:' "${HDR_FILE}" | awk '{print $2}' | tr -d '\r')"
[ -n "${SESSION_ID}" ] || fail "initialize did not return an Mcp-Session-Id header"
AUTH_ARGS+=(-H "Mcp-Session-Id: ${SESSION_ID}" -H "Mcp-Protocol-Version: 2025-06-18")
curl -fsS --max-time 5 -X POST "${BASE_URL}/mcp" "${AUTH_ARGS[@]}" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -o /dev/null -d '{"jsonrpc":"2.0","method":"notifications/initialized"}' || true

step "3/5 Listing registered MCP tools (validates Zod schemas)"
TOOLS_RES="$(curl -fsS --max-time 10 -X POST "${BASE_URL}/mcp" \
  "${AUTH_ARGS[@]}" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}')"
echo "${TOOLS_RES}" | grep -q '"list-projects"' || fail "tools/list did not return expected tools: ${TOOLS_RES:0:250}"
echo "${TOOLS_RES}" | grep -q '"error"' && fail "tools/list returned JSON-RPC error: ${TOOLS_RES:0:250}"
pass "tools/list succeeded with valid tool schemas"

step "4/5 Calling list-projects tool"
PROJ_RES="$(curl -fsS --max-time 10 -X POST "${BASE_URL}/mcp" \
  "${AUTH_ARGS[@]}" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list-projects","arguments":{}}}')"
echo "${PROJ_RES}" | grep -q 'profiles' || fail "list-projects failed: ${PROJ_RES:0:250}"
pass "list-projects succeeded"

step "5/5 Calling get-prompts (live Langfuse API & TLS check)"
PROMPTS_RES="$(curl -fsS --max-time 15 -X POST "${BASE_URL}/mcp" \
  "${AUTH_ARGS[@]}" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get-prompts","arguments":{"limit":3}}}')"
echo "${PROMPTS_RES}" | grep -q '"isError":true' && fail "get-prompts returned an error: ${PROMPTS_RES:0:300}"
echo "${PROMPTS_RES}" | grep -q '"error":{' && fail "get-prompts returned JSON-RPC error: ${PROMPTS_RES:0:300}"
pass "get-prompts connected to Langfuse over TLS"

printf "\n${GREEN}All 5 startup checks passed!${NC}\n"
