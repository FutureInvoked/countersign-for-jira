#!/usr/bin/env bash
# Fail if anything that looks like a secret is tracked or staged.
# Usage: tools/secret-scan.sh            (tracked + staged files)
#        tools/secret-scan.sh --history  (every commit)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
PATTERN='ATATT[0-9A-Za-z_-]{20,}|sk-ant-[0-9A-Za-z_-]{10,}|FORGE_API_TOKEN=.+|api_token["'"'"']?\s*[:=]\s*["'"'"'][^"'"'"']{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----'
SELF='tools/secret-scan.sh'
if [[ "${1:-}" == "--history" ]]; then
  hits=$(git log -p --all -- . ":(exclude)$SELF" | grep -E -n "$PATTERN" || true)
else
  hits=$(git grep -E -n --cached "$PATTERN" -- . ":(exclude)$SELF" || true)
fi
if git ls-files --cached | grep -E -q '(^|/)\.env($|\.)'; then
  echo "secret-scan: a .env file is tracked"; exit 1
fi
if [[ -n "$hits" ]]; then
  echo "secret-scan: possible secret found:"; echo "$hits" | cut -c1-160; exit 1
fi
echo "secret-scan: clean"
