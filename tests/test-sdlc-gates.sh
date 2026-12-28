#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2181,SC2143
# T1: SDLC gates (gitleaks fail-closed, lean-ctx staged hygiene, receipt-first validate.sh).
# Dummy secrets below are assembled at runtime and are fake fixtures, never real credentials.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1" >&2; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

new_repo() {
  local d="$TMP/$1"
  mkdir -p "$d"
  git -C "$d" init -q -b main
  git -C "$d" config user.name fixture
  git -C "$d" config user.email fixture@example.com
  git -C "$d" config commit.gpgsign false
  echo base >"$d/README.md"
  git -C "$d" add -- README.md
  git -C "$d" -c core.hooksPath=/dev/null commit -q -m base
  printf '%s' "$d"
}

GL="$ROOT/scripts/gates/check-gitleaks.sh"
LH="$ROOT/scripts/gates/check-leanctx-hygiene.sh"

# (a) staged dummy secret fails check-gitleaks.sh --staged
r=$(new_repo a)
fake="gh""p_$(printf 'A1b2C3d4%.0s' 1 2 3 4 5)Z9"
printf 'token = "%s"\n' "$fake" >"$r/leak.txt"
git -C "$r" add -- leak.txt
( cd "$r" && env -u BASH_ENV bash "$GL" --staged ) >"$TMP/a.out" 2>&1
rc=$?
if ! command -v gitleaks >/dev/null 2>&1; then
  # Scanner absent: only fail-closed behaviour can be asserted, never detection.
  if [[ $rc -ne 0 ]] && grep -qi 'install' "$TMP/a.out"; then ok "a staged dummy secret fails closed without gitleaks"; else bad "a without gitleaks rc=$rc"; fi
elif [[ $rc -ne 0 ]] && ! grep -qF "$fake" "$TMP/a.out" && grep -qiE 'leak|finding' "$TMP/a.out"; then
  ok "a staged dummy secret fails (redacted)"
else
  bad "a rc=$rc $(cat "$TMP/a.out")"
fi
r2=$(new_repo a2)
( cd "$r2" && env -u BASH_ENV bash "$GL" --staged ) >"$TMP/a2.out" 2>&1
rc=$?
if command -v gitleaks >/dev/null 2>&1; then
  [[ $rc -eq 0 ]] && ok "a clean staged passes" || bad "a clean rc=$rc $(cat "$TMP/a2.out")"
elif [[ -n "${CI:-}" || -n "${GITHUB_ACTIONS:-}" ]]; then
  # CI validate runner has no gitleaks (security.yml owns the required gitleaks job).
  # The gate must still fail closed here.
  if [[ $rc -ne 0 ]] && grep -qi 'install' "$TMP/a2.out"; then ok "a clean staged fails closed without gitleaks in CI"; else bad "a clean without gitleaks rc=$rc"; fi
else
  bad "a clean rc=$rc $(cat "$TMP/a2.out")"
fi

# (b) missing gitleaks fails closed with a 1-line install hint
mkdir -p "$TMP/nogitleaks"
for b in git bash sh env grep sed awk cat mktemp dirname basename tr cut head tail wc sort rm mkdir jq node; do
  p=$(command -v "$b" 2>/dev/null) && ln -sf "$p" "$TMP/nogitleaks/$b"
done
( cd "$r2" && env -u BASH_ENV PATH="$TMP/nogitleaks" bash "$GL" --staged ) >"$TMP/b.out" 2>&1
rc=$?
if [[ $rc -ne 0 ]] && grep -qi 'install' "$TMP/b.out"; then ok "b missing gitleaks fails closed"; else bad "b rc=$rc $(cat "$TMP/b.out")"; fi
grep -q 'command -v gitleaks' "$ROOT/.husky/pre-push" && bad "b pre-push still skips missing gitleaks" || ok "b pre-push has no optional gitleaks skip"
# Complete fixture: npm stub succeeds and the gitleaks gate is present, so the only
# possible failure is the missing gitleaks binary itself.
mkdir -p "$TMP/npmstub" "$r2/scripts/gates"
printf '#!/bin/sh\nexit 0\n' >"$TMP/npmstub/npm"
chmod 755 "$TMP/npmstub/npm"
cp "$ROOT/package.json" "$r2/package.json"
cp "$GL" "$r2/scripts/gates/check-gitleaks.sh"
( cd "$r2" && env -u BASH_ENV PATH="$TMP/npmstub:$TMP/nogitleaks" sh "$ROOT/.husky/pre-push" ) >"$TMP/b2.out" 2>&1
rc=$?
if [[ $rc -ne 0 ]] && grep -qi 'gitleaks: missing' "$TMP/b2.out"; then ok "b pre-push fails closed without gitleaks"; else bad "b2 pre-push rc=$rc $(cat "$TMP/b2.out")"; fi

# (c) staged .env / >250KB blob / conflict marker fail lean-ctx hygiene
hyg_case() {
  local name=$1 file=$2
  local d; d=$(new_repo "c-$name")
  shift 2
  mkdir -p "$(dirname "$d/$file")"
  "$@" "$d/$file"
  git -C "$d" add -f -- "$file"
  ( cd "$d" && env -u BASH_ENV bash "$LH" ) >"$TMP/c-$name.out" 2>&1
  local rc=$?
  [[ $rc -ne 0 ]] && ok "c $name fails" || bad "c $name passed"
}
w_env() { echo "X=1" >"$1"; }
w_big() { head -c 260000 /dev/zero | tr '\0' 'x' >"$1"; }
w_conf() { printf 'a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> other\n' >"$1"; }
w_cache() { echo x >"$1"; }
w_crlf() { printf $'#!/usr/bin/env bash\\r\\necho hi\\r\\n' >"$1"; }
hyg_case env .env w_env
hyg_case big big.txt w_big
hyg_case conflict notes.md w_conf
hyg_case leanctx .lean-ctx/tee/x.log w_cache
hyg_case crlf scripts/x.sh w_crlf
d=$(new_repo c-clean)
echo fine >"$d/ok.md"; echo 'EXAMPLE=1' >"$d/.env.example"
git -C "$d" add -f -- ok.md .env.example
( cd "$d" && env -u BASH_ENV bash "$LH" ) >"$TMP/c-clean.out" 2>&1
[[ $? -eq 0 ]] && ok "c clean staged passes" || bad "c clean $(cat "$TMP/c-clean.out")"
t0=$(date +%s%N)
( cd "$ROOT" && env -u BASH_ENV bash "$LH" ) >/dev/null 2>&1
t1=$(date +%s%N)
[[ $(( (t1 - t0) / 1000000 )) -lt 2000 ]] && ok "c hygiene <2s" || bad "c hygiene slow"

# hooks keep npm test
grep -qx 'npm test || exit 1' "$ROOT/.husky/pre-commit" && ok "pre-commit keeps npm test (fail-fast)" || bad "pre-commit lost npm test"
grep -q 'check-gitleaks.sh --staged' "$ROOT/.husky/pre-commit" && ok "pre-commit runs staged gitleaks" || bad "pre-commit no staged gitleaks"
grep -q 'check-leanctx-hygiene.sh' "$ROOT/.husky/pre-commit" && ok "pre-commit runs leanctx hygiene" || bad "pre-commit no hygiene"
grep -qx 'npm test || exit 1' "$ROOT/.husky/pre-push" && ok "pre-push keeps npm test (fail-fast)" || bad "pre-push lost npm test"
[[ ! -e "$ROOT/scripts/check-leanctx-hygiene.sh" ]] && ok "single gate dir" || bad "duplicate scripts/check-leanctx-hygiene.sh"

# (d) clean validate.sh: <=5 stdout lines + receipt at git-dir
if [[ -z "${SDLC_GATES_INNER:-}" ]]; then
  gd=$(cd "$ROOT" && git rev-parse --git-dir)
  [[ "$gd" = /* ]] || gd="$ROOT/$gd"
  rm -f "$gd/thunderstone-gate-last.inner.log"
  ( cd "$ROOT" && env -u BASH_ENV SDLC_GATES_INNER=1 bash scripts/validate.sh ) >"$TMP/d.out" 2>"$TMP/d.err"
  rc=$?
  lines=$(wc -l <"$TMP/d.out")
  [[ $rc -eq 0 ]] && ok "d validate exit 0" || bad "d validate rc=$rc $(cat "$TMP/d.out")"
  [[ $lines -le 5 && $lines -ge 1 ]] && ok "d stdout $lines lines" || bad "d stdout $lines lines"
  grep -q '^status: pass' "$TMP/d.out" && ok "d status line" || bad "d no status line"
  [[ -s "$gd/thunderstone-gate-last.inner.log" ]] && ok "d receipt written" || bad "d receipt missing $gd/thunderstone-gate-last.inner.log"
  grep -qF "$gd/thunderstone-gate-last.inner.log" "$TMP/d.out" && ok "d receipt path printed" || bad "d receipt path not printed"
  grep -q 'Infrastructure validation passed' "$gd/thunderstone-gate-last.inner.log" 2>/dev/null && ok "d receipt has verbose output" || bad "d receipt lacks verbose output"
fi

# top-level receipt name is checked by the caller through validate stdout
echo "test-sdlc-gates: pass=$PASS fail=$FAIL"
[[ $FAIL -eq 0 ]]
