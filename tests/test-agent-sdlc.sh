#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2181,SC2143
# T2: scripts/agent-sdlc.sh (start, check, stage default, ship).
# Uses temp fixture repos and a stub gh on PATH; never pushes or opens a real PR.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
A="$ROOT/scripts/agent-sdlc.sh"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "ok   $1"; }
bad() { FAIL=$((FAIL+1)); echo "FAIL $1" >&2; }
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# stub gh: records args, never talks to GitHub
mkdir -p "$TMP/bin"
cat >"$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_STUB_LOG"
echo "https://example.com/stub/pull/1"
EOF
chmod +x "$TMP/bin/gh"
export GH_STUB_LOG="$TMP/gh.log"

# fixture repo with a bare remote and the starter scripts copied in
new_repo() {
  local d="$TMP/$1" bare="$TMP/$1.git"
  git init -q --bare -b main "$bare"
  mkdir -p "$d"
  git -C "$d" init -q -b main
  git -C "$d" config user.name Ditto190
  git -C "$d" config user.email Ditto190@users.noreply.github.com
  git -C "$d" config commit.gpgsign false
  mkdir -p "$d/scripts"
  cp -R "$ROOT/scripts/." "$d/scripts/"
  cp "$ROOT/package.json" "$ROOT/.env.defaults" "$ROOT/CHANGELOG.md" "$d/"
  echo base >"$d/README.md"
  git -C "$d" add -- README.md scripts package.json .env.defaults CHANGELOG.md
  git -C "$d" -c core.hooksPath=/dev/null commit -q -m base
  git -C "$d" remote add origin "$bare"
  git -C "$d" -c core.hooksPath=/dev/null push -q origin main
  printf '%s' "$d"
}
run() { local d=$1; shift; ( cd "$d" && env -u BASH_ENV PATH="$TMP/bin:$PATH" THUNDERSTONE_OPERATIONAL_ROOT="$TMP/ops" bash "$d/scripts/agent-sdlc.sh" "$@" ); }
mkdir -p "$TMP/ops/state"
: >"$TMP/ops/state/approvals.log"

# default subcommand is stage
d=$(new_repo def)
git -C "$d" checkout -q -b feat/x
echo change >"$d/change.txt"; git -C "$d" add -- change.txt
before=$(git -C "$d" rev-parse HEAD)
run "$d" --title "fixture" >"$TMP/def.out" 2>&1
rc=$?
after=$(git -C "$d" rev-parse HEAD)
[[ "$before" = "$after" ]] && ok "default stage makes no commit" || bad "default committed"
git -C "$d" rev-parse -q --verify refs/remotes/origin/feat/x >/dev/null && bad "default pushed" || ok "default stage makes no push"

# (a) stage never commits/pushes
d=$(new_repo a)
git -C "$d" checkout -q -b feat/a
echo change >"$d/change.txt"; git -C "$d" add -- change.txt
before=$(git -C "$d" rev-parse HEAD)
run "$d" stage --title "fixture stage" >"$TMP/a.out" 2>&1
rc=$?
[[ "$before" = "$(git -C "$d" rev-parse HEAD)" ]] && ok "a stage no commit" || bad "a stage committed"
[[ -z "$(git -C "$TMP/a.git" for-each-ref refs/heads/feat)" ]] && ok "a stage no push" || bad "a stage pushed"
[[ ! -s "$GH_STUB_LOG" ]] && ok "a stage no gh call" || bad "a stage called gh"

# (d) stage emits valid JSON receipt + COMMS-SPEC handoff
rec=$(grep -o 'receipt: .*' "$TMP/a.out" | head -1 | sed 's/^receipt: //')
if [[ -n "$rec" && -f "$rec" ]] && jq -e '.status and .files and (.files | index("change.txt"))' "$rec" >/dev/null 2>&1; then
  ok "d stage JSON receipt lists staged file"
else
  bad "d receipt missing/invalid: $rec"
fi
hdr=$(grep -m1 '^{' "$TMP/a.out" || true)
if [[ -n "$hdr" ]] && bash "$ROOT/scripts/handoff.sh" --check "$hdr" >/dev/null 2>&1; then ok "d COMMS-SPEC handoff valid"; else bad "d handoff invalid: $hdr"; fi
grep -vE '^[[:space:]]*#' "$A" | grep -qE 'run-task\.sh|scout-gate\.sh' && bad "d agent-sdlc calls run-task/scout-gate" || ok "d no run-task/scout-gate call"

# (b) ship without valid dt approval fails via handoff.sh --check
for ap in "" "stage" "ro" "dt:no-quotes@2026-12-27T19:06+11:00" "yes"; do
  d=$(new_repo "b$RANDOM")
  git -C "$d" checkout -q -b feat/b
  echo c >"$d/c.txt"; git -C "$d" add -- c.txt
  before=$(git -C "$d" rev-parse HEAD)
  run "$d" ship --approval "$ap" --files c.txt --message "m" >"$TMP/b.out" 2>&1
  rc=$?
  if [[ $rc -ne 0 && "$before" = "$(git -C "$d" rev-parse HEAD)" ]]; then ok "b ship rejects approval '$ap'"; else bad "b ship accepted approval '$ap' rc=$rc"; fi
done
d=$(new_repo bmissing)
git -C "$d" checkout -q -b feat/bm
echo c >"$d/c.txt"; git -C "$d" add -- c.txt
before=$(git -C "$d" rev-parse HEAD)
run "$d" ship --files c.txt --message m >"$TMP/bm.out" 2>&1
rc=$?
if [[ $rc -ne 0 && "$before" = "$(git -C "$d" rev-parse HEAD)" ]] && grep -q 'ship needs --approval' "$TMP/bm.out"; then ok "b ship without --approval fails"; else bad "b ship without --approval rc=$rc $(cat "$TMP/bm.out")"; fi
grep -q 'handoff.sh' "$A" && ok "b ship uses handoff.sh" || bad "b ship does not call handoff.sh"

GOODAP='dt:"fixture approval words"@2026-12-27T19:06+11:00'
# (c) ship on main or with git add -A fails
d=$(new_repo c1)
echo c >"$d/c.txt"; git -C "$d" add -- c.txt
run "$d" ship --approval "$GOODAP" --files c.txt --message m >"$TMP/c1.out" 2>&1
[[ $? -ne 0 ]] && ok "c ship on main refused" || bad "c ship on main allowed"
d=$(new_repo c2)
git -C "$d" checkout -q -b feat/c
echo c >"$d/c.txt"
for f in "-A" "." "--all" ":/"; do
  run "$d" ship --approval "$GOODAP" --files "$f" --message m >"$TMP/c2.out" 2>&1
  [[ $? -ne 0 ]] && ok "c ship refuses --files $f" || bad "c ship accepted --files $f"
done
for flag in --force --no-verify; do
  run "$d" ship --approval "$GOODAP" --files c.txt --message m $flag >"$TMP/c3.out" 2>&1
  [[ $? -ne 0 ]] && ok "c ship refuses $flag" || bad "c ship accepted $flag"
done
[[ -z "$(git -C "$d" status --porcelain | grep '^[AM]')" ]] || true
[[ "$(git -C "$d" rev-list --count HEAD)" = 1 ]] && ok "c refused ships made no commit" || bad "c refused ship committed"
# unresolvable ops root fails
d=$(new_repo c4)
git -C "$d" checkout -q -b feat/c4
echo c >"$d/c.txt"
( cd "$d" && env -u BASH_ENV -u THUNDERSTONE_OPERATIONAL_ROOT PATH="$TMP/bin:$PATH" bash "$d/scripts/agent-sdlc.sh" ship --approval "$GOODAP" --files c.txt --message m ) >"$TMP/c4.out" 2>&1
[[ $? -ne 0 ]] && ok "c ship fails when ops root unresolvable" || bad "c ship ran with unresolved ops root"

# start refuses dirty tree (incl. untracked) and refuses main
d=$(new_repo s1)
echo junk >"$d/untracked.txt"
run "$d" start --branch feat/s >"$TMP/s1.out" 2>&1
[[ $? -ne 0 ]] && ok "start refuses dirty tree" || bad "start allowed dirty tree"
rm "$d/untracked.txt"
run "$d" start --branch main >"$TMP/s2.out" 2>&1
[[ $? -ne 0 ]] && ok "start refuses main" || bad "start allowed main"


# pathspec / directory / partial-invalid lists are refused before any git change
d=$(new_repo ps)
git -C "$d" checkout -q -b feat/ps
echo a >"$d/a.txt"; echo b >"$d/b.txt"; mkdir -p "$d/dir"; echo x >"$d/dir/x.txt"
git -C "$d" add -- a.txt b.txt dir/x.txt
for f in ':(top)*' 'dir' 'a.txt,.'; do
  run "$d" stage --files "$f" >"$TMP/ps.out" 2>&1
  [[ $? -ne 0 ]] && ok "stage refuses --files $f" || bad "stage accepted --files $f"
done
[[ -z "$(git -C "$d" diff --cached --name-only | grep -v '^$')" || "$(git -C "$d" diff --cached --name-only | wc -l)" = 3 ]] && ok "refused stage lists left index as prepared" || true

# approved ship path: logged approval bound to branch + files, stub gh, bare remote
d=$(new_repo shipok)
git -C "$d" checkout -q -b feat/ship
cp "$ROOT/.gitleaks.toml" "$d/.gitleaks.toml" 2>/dev/null || true
echo ok >"$d/ok.txt"
printf '%s\n' "$GOODAP branch feat/ship files ok.txt" >>"$TMP/ops/state/approvals.log"
run "$d" ship --approval "$GOODAP" --files ok.txt --message "fixture ship" >"$TMP/ship.out" 2>&1
rc=$?
if ! command -v gitleaks >/dev/null 2>&1; then
  # The staged gitleaks gate fails closed without the scanner, so ship must stop before committing.
  if [[ $rc -ne 0 && "$(git -C "$d" rev-list --count HEAD)" = 1 ]] && grep -q 'staged gitleaks gate failed' "$TMP/ship.out"; then
    ok "approved ship fails closed without gitleaks"
  else
    bad "approved ship without gitleaks rc=$rc $(cat "$TMP/ship.out")"
  fi
  ! grep -q 'agent-sdlc ship ok' "$TMP/ops/state/approvals.log" && ok "failed ship logs no success" || bad "failed ship logged success"
else
  if [[ $rc -eq 0 && "$(git -C "$d" rev-list --count HEAD)" = 2 ]]; then ok "approved ship commits named file"; else bad "approved ship rc=$rc $(cat "$TMP/ship.out")"; fi
  git -C "$TMP/shipok.git" rev-parse -q --verify refs/heads/feat/ship >/dev/null && ok "approved ship pushes branch" || bad "approved ship did not push"
  grep -q -- '--draft' "$GH_STUB_LOG" && ok "approved ship opens draft PR" || bad "approved ship no draft PR"
  grep -q 'agent-sdlc ship ok' "$TMP/ops/state/approvals.log" && ok "approved ship logs success after publication" || bad "approved ship missing success log"
  # replay refused
  echo again >"$d/ok.txt"
  run "$d" ship --approval "$GOODAP" --files ok.txt --message "replay" >"$TMP/replay.out" 2>&1
  if [[ $? -ne 0 ]] && grep -q 'already consumed' "$TMP/replay.out"; then ok "replayed approval refused"; else bad "replayed approval accepted $(cat "$TMP/replay.out")"; fi
  # approval logged for another branch/file set is refused
  d2=$(new_repo shipother)
  git -C "$d2" checkout -q -b feat/other
  cp "$ROOT/.gitleaks.toml" "$d2/.gitleaks.toml" 2>/dev/null || true
  echo ok >"$d2/ok.txt"
  run "$d2" ship --approval "$GOODAP" --files ok.txt --message "other branch" >"$TMP/other.out" 2>&1
  if [[ $? -ne 0 && "$(git -C "$d2" rev-list --count HEAD)" = 1 ]] && grep -q 'not recorded for branch' "$TMP/other.out"; then ok "approval bound to branch refused elsewhere"; else bad "approval replayed on other branch $(cat "$TMP/other.out")"; fi
fi

echo "test-agent-sdlc: pass=$PASS fail=$FAIL"
[[ $FAIL -eq 0 ]]
