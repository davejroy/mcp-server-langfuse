#!/usr/bin/env bash
# Runs the OpenSSF Scorecard checks that work on a checkout and enforces a
# minimum for each. Checks that need GitHub settings (branch protection, code
# review) run in scorecard.yml. SCORECARD_BIN uses a local binary, not Docker.
set -euo pipefail
cd "$(dirname "$0")/.."

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
if [ -n "${SCORECARD_BIN:-}" ]; then
  "$SCORECARD_BIN" --local=. --format=json > "$out"
else
  docker run --rm -v "$PWD:/src:ro" "${SCORECARD_IMAGE:?}" --local=/src --format=json > "$out"
fi

jq -r '.checks[] | "\(.score)\t\(.name)\t\(.reason)"' "$out"
# License: a local run cannot see that GitHub recognises it as MIT.
# Pinned-Dependencies: the package job installs our own tarball, which has no hash.
low="$(jq -r '
  {"License": 9, "Pinned-Dependencies": 9} as $min
  | .checks[] | select(.score >= 0 and .score < ($min[.name] // 10))
  | "\(.name): \(.score), \(.details // [] | join("; "))"' "$out")"
if [ -n "$low" ]; then
  printf 'Below the minimum:\n%s\n' "$low" >&2
  exit 1
fi
