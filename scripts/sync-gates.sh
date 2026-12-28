#!/usr/bin/env bash
# sync-gates.sh — export/drift helper for the SDLC gate kit.
# The live starter files are the source of truth; templates/sdlc-gates/ is an export mirror.
# Usage: sync-gates.sh [--check|--dry-run|--apply] [--target <repo>]
#   default, --check, --dry-run : report only, write nothing.
#   --check : exit non-zero if the mirror drifts from the starter files, or the target drifts from the mirror.
#   --apply : copy mirror files into --target, only when the target is on a non-main branch. Never commits.
set -euo pipefail

here=$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
mode=report target=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) mode=check; shift ;;
    --dry-run) mode=dry-run; shift ;;
    --apply) mode=apply; shift ;;
    --target) target=${2:-}; shift 2 ;;
    *) echo "sync-gates: unknown argument $1" >&2; exit 2 ;;
  esac
done

# Source of truth: starter when run inside it, else the mirror beside this script's repo.
ssot="$here"
mirror="$here/templates/sdlc-gates"

list_files() {
  local base=$1 f
  for f in .husky/pre-commit .husky/pre-push .gitleaks.toml scripts/validate.sh scripts/agent-sdlc.sh scripts/handoff.sh scripts/check-hygiene.sh .github/workflows/ci.yml; do
    printf '%s\n' "$f"
  done
  if [[ -d "$base/scripts/gates" ]]; then
    ( cd "$base" && find scripts/gates -maxdepth 1 -type f -name '*.sh' | sort )
  fi
}

drift=0
compare() {
  # compare <left-base> <right-base> <label>
  local l=$1 r=$2 label=$3 f
  while IFS= read -r f; do
    if [[ ! -f "$l/$f" ]]; then echo "drift: $label missing source $f"; drift=1
    elif [[ ! -f "$r/$f" ]]; then echo "drift: $label missing $f"; drift=1
    elif ! cmp -s "$l/$f" "$r/$f"; then echo "drift: $label differs $f"; drift=1
    elif [[ -x "$l/$f" && ! -x "$r/$f" ]]; then echo "drift: $label not executable $f"; drift=1
    fi
  done < <( { list_files "$l"; list_files "$r"; } | sort -u )
}

if [[ ! -d "$mirror" ]]; then
  echo "sync-gates: mirror missing: templates/sdlc-gates"
  drift=1
else
  compare "$ssot" "$mirror" "mirror-vs-starter"
  [[ -f "$mirror/GATE-VERSION" ]] || { echo "drift: mirror missing GATE-VERSION"; drift=1; }
fi

if [[ -n "$target" ]]; then
  [[ -d "$target" ]] || { echo "sync-gates: target not found" >&2; exit 2; }
  target=$(cd "$target" && pwd)
  compare "$mirror" "$target" "target-vs-mirror"
  if [[ ! -f "$target/templates/sdlc-gates/GATE-VERSION" ]]; then
    echo "drift: target-vs-mirror missing templates/sdlc-gates/GATE-VERSION"; drift=1
  elif ! cmp -s "$mirror/GATE-VERSION" "$target/templates/sdlc-gates/GATE-VERSION"; then
    echo "drift: target-vs-mirror differs templates/sdlc-gates/GATE-VERSION"; drift=1
  fi
fi

# Refuse to write through symlinks: every destination component must be a real path.
no_symlink_dest() {
  local base=$1 rel=$2 cur=$1 part
  local IFS=/
  for part in $rel; do
    cur="$cur/$part"
    if [[ -L "$cur" ]]; then echo "sync-gates: refusing symlink in target path: $rel" >&2; return 1; fi
  done
  return 0
}

if [[ "$mode" != apply ]]; then
  if [[ $drift -eq 0 ]]; then echo "sync-gates: in sync ($(cat "$mirror/GATE-VERSION"))"; fi
  if [[ "$mode" == check && $drift -ne 0 ]]; then exit 1; fi
  exit 0
fi

# --apply
[[ -n "$target" ]] || { echo "sync-gates: --apply needs --target <repo>" >&2; exit 2; }
drift=0
compare "$ssot" "$mirror" "mirror-vs-starter" >/dev/null
if [[ $drift -ne 0 ]]; then
  echo "sync-gates: mirror drifts from starter; refresh the mirror first" >&2
  exit 1
fi
tbranch=$(git -C "$target" branch --show-current 2>/dev/null || true)
case "$tbranch" in
  ""|main|master) echo "sync-gates: refusing --apply on '${tbranch:-detached HEAD}'; use a feature branch" >&2; exit 1 ;;
esac
apply_list=$( { list_files "$mirror"; echo templates/sdlc-gates/GATE-VERSION; } )
while IFS= read -r f; do
  no_symlink_dest "$target" "$f" || exit 1
  no_symlink_dest "$target" "$(dirname "$f")" || exit 1
done <<<"$apply_list"
while IFS= read -r f; do
  mkdir -p "$target/$(dirname "$f")"
  src="$mirror/$f"
  [[ "$f" == templates/sdlc-gates/GATE-VERSION ]] && src="$mirror/GATE-VERSION"
  cp "$src" "$target/$f"
  if [[ -x "$src" || "$f" == .husky/* ]]; then chmod 755 "$target/$f"; else chmod 644 "$target/$f"; fi
done <<<"$apply_list"
echo "sync-gates: applied $(cat "$mirror/GATE-VERSION") to $tbranch (not committed)"
