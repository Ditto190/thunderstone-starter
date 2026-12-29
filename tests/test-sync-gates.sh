#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2181,SC2143
# T3: templates/sdlc-gates export mirror + scripts/sync-gates.sh.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
S="$ROOT/scripts/sync-gates.sh"
M="$ROOT/templates/sdlc-gates"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1" >&2; }
TMP=$(mktemp -d)
restore_mirror() {
  if [[ -f "$TMP/mirror-validate.bak" ]] && ! cmp -s "$TMP/mirror-validate.bak" "$M/scripts/validate.sh"; then
    cp "$TMP/mirror-validate.bak" "$M/scripts/validate.sh"
  fi
}
trap 'restore_mirror; rm -rf "$TMP"; rm -rf "$ROOT/templates/sdlc-gates/.drift-test"' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

snap() { ( cd "$1" && find . -path ./.git -prune -o -type f -print0 | sort -z | xargs -0 sha256sum 2>/dev/null; git status --porcelain 2>/dev/null ); }

[[ "$(cat "$M/GATE-VERSION" 2>/dev/null)" = "1.0.0" ]] && ok "GATE-VERSION 1.0.0" || bad "GATE-VERSION missing"
[[ ! -e "$M/.husky/_" && ! -e "$ROOT/.github/workflows/validate.yml" && ! -e "$M/.github/workflows/validate.yml" ]] && ok "no .husky/_ or validate.yml" || bad "forbidden template path exists"

# baseline check passes in starter
( cd "$ROOT" && env -u BASH_ENV bash "$S" --check ) >"$TMP/base.out" 2>&1
[[ $? -eq 0 ]] && ok "check clean" || bad "check clean failed: $(cat "$TMP/base.out")"

# default and --dry-run write nothing
before=$(snap "$ROOT")
( cd "$ROOT" && env -u BASH_ENV bash "$S" ) >/dev/null 2>&1
( cd "$ROOT" && env -u BASH_ENV bash "$S" --dry-run ) >/dev/null 2>&1
[[ "$before" = "$(snap "$ROOT")" ]] && ok "default/--dry-run write nothing in starter" || bad "default/--dry-run wrote"

# (a) mirror drift from SSOT fails --check
cp "$M/scripts/validate.sh" "$TMP/mirror-validate.bak" 2>/dev/null
echo "# drift" >>"$M/scripts/validate.sh" 2>/dev/null
( cd "$ROOT" && env -u BASH_ENV bash "$S" --check ) >"$TMP/drift.out" 2>&1
[[ $? -ne 0 ]] && ok "a mirror drift fails --check" || bad "a mirror drift not detected"
cp "$TMP/mirror-validate.bak" "$M/scripts/validate.sh" 2>/dev/null

# fixture target repo on a feature branch
T="$TMP/target"
# Fixture target = a clone of this repo's tracked + staged/untracked working files,
# so the copied validate.sh can run its full suite there.
mkdir -p "$T"
( cd "$ROOT" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - ) | tar -xf - -C "$T"
git -C "$T" init -q -b main
git -C "$T" config user.name Ditto190
git -C "$T" config user.email Ditto190@users.noreply.github.com
git -C "$T" config commit.gpgsign false
git -C "$T" add -- .
git -C "$T" -c core.hooksPath=/dev/null commit -q -m base

# --apply on main refused. Snapshot BEFORE the command, with a gate file that differs
# from the mirror, so a write followed by a non-zero exit is still detected.
echo "# main-drift" >>"$T/scripts/validate.sh"
before_main=$(snap "$T")
( cd "$ROOT" && env -u BASH_ENV bash "$S" --apply --target "$T" ) >"$TMP/main.out" 2>&1
rc_main=$?
[[ $rc_main -ne 0 && "$before_main" = "$(snap "$T")" ]] && ok "apply on main refused" || bad "apply on main wrote"
git -C "$T" checkout -q -- scripts/validate.sh

git -C "$T" checkout -q -b feat/gates
# (b) --dry-run / default / --check against target write nothing
before=$(snap "$T")
( cd "$ROOT" && env -u BASH_ENV bash "$S" --target "$T" ) >/dev/null 2>&1
( cd "$ROOT" && env -u BASH_ENV bash "$S" --dry-run --target "$T" ) >/dev/null 2>&1
( cd "$ROOT" && env -u BASH_ENV bash "$S" --check --target "$T" ) >/dev/null 2>&1
[[ "$before" = "$(snap "$T")" ]] && ok "b dry-run/default/check write nothing to target" || bad "b wrote to target"
echo "# drift" >>"$T/scripts/validate.sh"
( cd "$ROOT" && env -u BASH_ENV bash "$S" --check --target "$T" ) >/dev/null 2>&1
[[ $? -ne 0 ]] && ok "a target drift from mirror fails --check" || bad "a target drift not detected"
# Leave the target drift in place so --apply must repair it.

# (c) --apply to fixture branch
( cd "$ROOT" && env -u BASH_ENV bash "$S" --apply --target "$T" ) >"$TMP/apply.out" 2>&1
[[ $? -eq 0 ]] && ok "c apply ok" || bad "c apply failed: $(cat "$TMP/apply.out")"
( cd "$ROOT" && env -u BASH_ENV bash "$S" --check --target "$T" ) >"$TMP/chk.out" 2>&1
[[ $? -eq 0 ]] && ok "c target matches mirror after apply" || bad "c target drift after apply: $(cat "$TMP/chk.out")"
[[ "$(git -C "$T" rev-list --count HEAD)" = 1 ]] && ok "c apply made no commit" || bad "c apply committed"
after1=$(snap "$T")
( cd "$ROOT" && env -u BASH_ENV bash "$S" --apply --target "$T" ) >/dev/null 2>&1
[[ "$after1" = "$(snap "$T")" ]] && ok "c apply idempotent" || bad "c apply not idempotent"
( cd "$T" && env -u BASH_ENV SDLC_GATES_INNER=1 bash scripts/validate.sh ) >"$TMP/tv.out" 2>&1
if [[ $? -eq 0 ]] && grep -q '^status: pass' "$TMP/tv.out"; then ok "c fixture passes validate.sh after apply"; else bad "c fixture validate failed: $(cat "$TMP/tv.out")"; fi

echo "# drift" >>"$T/scripts/gates/check-gitleaks.sh"
( cd "$ROOT" && env -u BASH_ENV bash "$S" --check --target "$T" ) >/dev/null 2>&1
[[ $? -ne 0 ]] && ok "a target drift fails --check" || bad "a target drift missed"

echo "test-sync-gates: pass=$PASS fail=$FAIL"
[[ $FAIL -eq 0 ]]
