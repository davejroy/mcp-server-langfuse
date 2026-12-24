#!/usr/bin/env bash
# Starts a throwaway Langfuse in Docker, runs every tool against it, removes it.
#
#   bash scripts/live-langfuse.sh v4      current Langfuse v4
#   bash scripts/live-langfuse.sh v3      last Langfuse v3
#
# Needs Docker and a finished `npm run build`. Extra arguments go to live-check.mjs.
set -euo pipefail

case "${1:-v4}" in
  v4)
    export LANGFUSE_WEB_IMAGE=langfuse/langfuse:4.104.0@sha256:4f72a88205d13b84467f96565af8a587eac76f87831caa40bb56d5f5fea8a2ce
    export LANGFUSE_WORKER_IMAGE=langfuse/langfuse-worker:4.104.0@sha256:58e98e4bc370dabc22985d20ffc69d40d02cbf80ee1368d0484ea5ef4b904ac0
    ;;
  v3)
    export LANGFUSE_WEB_IMAGE=langfuse/langfuse:3.227.1@sha256:314f4d79d6761299e4299dc646943f01bfabbc1daff286ab818245549aa5e9d6
    export LANGFUSE_WORKER_IMAGE=langfuse/langfuse-worker:3.227.1@sha256:02c87eda9a9c6be5b3bf9a78041db86f06bad568d9dd434be3b3c1159f8d0579
    ;;
  *) echo "usage: $0 v3|v4 [live-check options]" >&2; exit 2 ;;
esac
version=${1:-v4}
[ $# -gt 0 ] && shift

cd "$(dirname "$0")/.."
export LIVE_PORT="${LIVE_PORT:-3000}"
LIVE_SECRET="$(openssl rand -hex 32)"
LANGFUSE_PUBLIC_KEY="pk-lf-$(openssl rand -hex 16)"
LANGFUSE_SECRET_KEY="sk-lf-$(openssl rand -hex 16)"
export LIVE_SECRET LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY
export LANGFUSE_BASEURL="http://127.0.0.1:${LIVE_PORT}"

compose() { docker compose -p "langfuse-live-${version}" -f test/live/docker-compose.yml "$@"; }
cleanup() {
  status=$?
  [ "$status" -eq 0 ] || compose logs --tail 40 langfuse-web langfuse-worker || true
  compose down --volumes --timeout 2 >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

compose up --detach --quiet-pull
for _ in $(seq 1 90); do
  if curl -fsS -m 2 "${LANGFUSE_BASEURL}/api/public/health" 2>/dev/null; then ready=1; break; fi
  sleep 2
done
[ "${ready:-}" = 1 ] || { echo "Langfuse did not become ready." >&2; exit 1; }
echo
node scripts/live-check.mjs --seed "$@"
