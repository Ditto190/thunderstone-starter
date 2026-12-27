#!/usr/bin/env bash
# Mandatory gitleaks gate (fail-closed). Usage: check-gitleaks.sh [--staged]
#   --staged : scan staged changes (pre-commit)  -> gitleaks git --staged --redact --no-banner
#   default  : scan repository history (pre-push) -> gitleaks git --no-banner --redact .
# Loads .gitleaks.toml from the repository root automatically when present.
set -euo pipefail

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "gitleaks: missing; install gitleaks >= 8.19 (https://github.com/gitleaks/gitleaks#installing). Failing closed." >&2
  exit 1
fi

root=$(git rev-parse --show-toplevel)
cd "$root"

case "${1:-}" in
  --staged)
    exec gitleaks git --staged --redact --no-banner .
    ;;
  "")
    exec gitleaks git --no-banner --redact .
    ;;
  *)
    echo "usage: check-gitleaks.sh [--staged]" >&2
    exit 2
    ;;
esac
