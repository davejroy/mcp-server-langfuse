#!/usr/bin/env bash
# Crypto baseline gate: fail when a container base image predates OpenSSL 3.5
# (ML-KEM / X25519MLKEM768), and warn on SHA-256 defaults where SHA-512 fits.
#
# Policy:
#   - Debian >= 13 (trixie), Ubuntu >= 26.04, Alpine >= 3.22  (ship OpenSSL >= 3.5)
#   - Node >= 22.20 (bundles OpenSSL >= 3.5), Go >= 1.24 (X25519MLKEM768 default)
#   - SHA-512 wherever possible (warn-only; SHA-384 accepted where SHA-512 cannot be used)
#
# Paths listed in .crypto-baseline-ignore (one glob per line) are skipped,
# e.g. intentionally-vulnerable test fixtures.
set -euo pipefail
root="${1:-.}"
cd "$root"

ignore_file=".crypto-baseline-ignore"
ignored() {
  [ -f "$ignore_file" ] || return 1
  local p
  while IFS= read -r p; do
    case "$p" in ''|'#'*) continue ;; esac
    # shellcheck disable=SC2254
    case "$1" in $p) return 0 ;; esac
  done < "$ignore_file"
  return 1
}

bad_re='^(node:(1[0-9]|2[01])([.:@-]|$)|node:22\.(1?[0-9])([.@-]|$)|.*(bullseye|bookworm|buster|focal|jammy|noble)|ubuntu:(1[0-9]|2[0-4])\.[0-9]+|debian:(9|10|11|12)([.@-]|$)|alpine:3\.([0-9]|1[0-9]|2[01])([.@-]|$)|golang:1\.(1[0-9]|2[0-3])([.@-]|$)|.*-alpine3\.([0-9]|1[0-9]|2[01])([.@-]|$))'

fail=0
while IFS= read -r -d '' f; do
  f="${f#./}"
  ignored "$f" && continue
  while IFS= read -r img; do
    [ -z "$img" ] && continue
    case "$img" in scratch|'$'*) continue ;; esac
    if printf '%s\n' "$img" | grep -Eq "$bad_re"; then
      echo "::error file=$f::base image '$img' predates the OpenSSL 3.5 baseline (use trixie / ubuntu:26.04 / alpine>=3.22 / node>=22.20 / golang>=1.24)"
      fail=1
    fi
  done < <(grep -iE '^[[:space:]]*FROM[[:space:]]' "$f" | sed -E 's/^[[:space:]]*[Ff][Rr][Oo][Mm][[:space:]]+(--platform=[^ ]+[[:space:]]+)?([^ ]+).*/\2/')
done < <(find . \( -name node_modules -o -name .git \) -prune -o -type f \( -name 'Dockerfile' -o -name 'Dockerfile.*' -o -name '*.Dockerfile' \) -print0)

# Warn-only: SHA-256 used where SHA-512 would fit the house standard.
warn=$(grep -rnE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=testdata \
  "createHash\(['\"]sha256['\"]\)|hashlib\.sha256\(|sha256\.New\(\)|MessageDigest\.getInstance\(\"SHA-256\"\)" . 2>/dev/null || true)
if [ -n "$warn" ]; then
  printf '%s\n' "$warn" | while IFS= read -r l; do echo "::warning::SHA-256 in use (house standard is SHA-512 where possible): $l"; done
fi

[ "$fail" -eq 0 ] && echo "crypto baseline: OK" || { echo "crypto baseline: FAILED"; exit 1; }
