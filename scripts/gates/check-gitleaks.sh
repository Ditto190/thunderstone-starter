#!/usr/bin/env bash
# Mandatory gitleaks gate (fail-closed). Usage: check-gitleaks.sh [--staged]
#   --staged : scan staged changes (pre-commit)  -> gitleaks git --staged --redact --no-banner
#   default  : scan repository history (pre-push) -> gitleaks git --no-banner --redact .
# Loads .gitleaks.toml from the repository root automatically when present.
set -euo pipefail

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "gitleaks: missing; install gitleaks >= 8.20 (https://github.com/gitleaks/gitleaks#installing). Failing closed." >&2
  exit 1
fi

# gitleaks < 8.20 accepts --staged but scans history instead, so a staged secret can pass.
ver=$(gitleaks version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1 || true)
if [[ -z "$ver" ]]; then
  echo "gitleaks: cannot read version; need gitleaks >= 8.20. Failing closed." >&2
  exit 1
fi
IFS=. read -r vmaj vmin _ <<<"$ver"
if (( vmaj < 8 || (vmaj == 8 && vmin < 20) )); then
  echo "gitleaks: version $ver is too old; install gitleaks >= 8.20 (staged scan needs it). Failing closed." >&2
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
