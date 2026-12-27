#!/usr/bin/env bash
# lean-ctx staged-file hygiene gate (fast, staged files only).
# Blocks: .lean-ctx cache/tee logs, raw dump logs, blobs > 250 KB, .env / .env.* (except
# .env.example and .env.defaults), private keys, node_modules/, dist/, build/, conflict
# markers, and CRLF line endings in scripts/**/*.sh. Checks a staged .lean-ctx.toml parses.
set -euo pipefail

root=$(git rev-parse --show-toplevel)
cd "$root"

max_bytes=256000
fail=0
note() { echo "leanctx-hygiene: $1 [$2]" >&2; fail=1; }

while IFS= read -r -d '' path; do
  base=${path##*/}
  case "/$path/" in
    */.lean-ctx/*|*/node_modules/*|*/dist/*|*/build/*) note "$path" "forbidden-path"; continue ;;
  esac
  case "$base" in
    .env.example|.env.defaults) ;;
    .env|.env.*) note "$path" "env-file"; continue ;;
    id_rsa|id_ed25519|id_ecdsa|*.pem|*.key|*.p12|*.pfx) note "$path" "private-key"; continue ;;
    *.log) note "$path" "dump-log"; continue ;;
  esac

  size=$(git cat-file -s ":$path" 2>/dev/null || echo 0)
  if (( size > max_bytes )); then
    note "$path" "oversized-blob>${max_bytes}B"
  fi

  if git cat-file -p ":$path" 2>/dev/null | grep -Iq .; then
    if git cat-file -p ":$path" | grep -Eq '^(<<<<<<<|>>>>>>>)( |$)'; then
      note "$path" "conflict-marker"
    fi
    case "$path" in
      scripts/*.sh)
        if git cat-file -p ":$path" | grep -q $'\r'; then
          note "$path" "crlf-line-ending"
        fi
        ;;
    esac
  fi

  if [[ "$base" == ".lean-ctx.toml" ]]; then
    if command -v python3 >/dev/null 2>&1 && python3 -c 'import tomllib' 2>/dev/null; then
      if ! git cat-file -p ":$path" | python3 -c 'import sys, tomllib; tomllib.loads(sys.stdin.buffer.read().decode())' 2>/dev/null; then
        note "$path" "lean-ctx-toml-parse"
      fi
    fi
    if git cat-file -p ":$path" | grep -Eq '(api[_-]?key|secret|token|passw(or)?d)[A-Za-z_]*[[:space:]]*=[[:space:]]*["'"'"']?[A-Za-z0-9/+_-]{20,}'; then
      note "$path" "lean-ctx-toml-secret-like"
    fi
  fi
done < <(git diff --cached --name-only --diff-filter=ACMR -z)

if [[ -f .lean-ctx.toml ]] && [[ ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/lean-ctx/trust" ]]; then
  echo "leanctx-hygiene: warning: lean-ctx workspace trust not confirmed; review .lean-ctx.toml manually" >&2
fi

if [[ $fail -ne 0 ]]; then
  echo "lean-ctx hygiene gate failed." >&2
  exit 1
fi
exit 0
