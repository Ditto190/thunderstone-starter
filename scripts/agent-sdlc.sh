#!/usr/bin/env bash
# agent-sdlc.sh — branch -> stage -> draft PR helper (SDLC gates Option B).
# Usage:
#   agent-sdlc.sh start --branch <feat/slug> [--worktree <path>]
#   agent-sdlc.sh check
#   agent-sdlc.sh [stage] [--title <t>] [--brief <path>] [--files <f1,f2>]
#   agent-sdlc.sh ship --approval 'dt:"<exact DT words>"@<ISO>' --files <f1,f2> --message <msg> [--title <t>]
# stage is the default and never commits or pushes. ship needs a DT approval quote, commits only
# the named files, never on main/master, never with --force, --no-verify or git add -A.
# Does not call run-task.sh or scout-gate.sh; it prints a COMMS-SPEC handoff for Git-Scout v2.
set -euo pipefail

here=$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
root=$(git rev-parse --show-toplevel)
cd "$root"

die() { echo "agent-sdlc: $*" >&2; exit 1; }

for arg in "$@"; do
  case "$arg" in
    --force|--force-with-lease|-f|--no-verify) die "refusing $arg" ;;
  esac
done

cmd=stage
if [[ $# -gt 0 && "$1" != --* ]]; then cmd=$1; shift; fi

branch_name="" title="" brief="" files="" message="" approval="" worktree="" approval_set=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --branch) branch_name=${2:-}; shift 2 ;;
    --title) title=${2:-}; shift 2 ;;
    --brief) brief=${2:-}; shift 2 ;;
    --files) files=${2:-}; shift 2 ;;
    --message) message=${2:-}; shift 2 ;;
    --approval) approval=${2:-}; approval_set=1; shift 2 ;;
    --worktree) worktree=${2:-}; shift 2 ;;
    --all|-A|.) die "refusing $1 (no git add -A)" ;;
    *) die "unknown argument: $1" ;;
  esac
done

git_dir=$(git rev-parse --git-dir)
[[ "$git_dir" = /* ]] || git_dir="$root/$git_dir"
current_branch=$(git branch --show-current)

# Build a COMMS-SPEC header (validated by handoff.sh --check where it gates an action).
handoff_header() {
  local goal=$1 ap=$2 evidence=$3
  jq -cn --arg goal "$goal" --arg ev "$evidence" --arg ap "$ap" \
    '{goal:$goal,owner:"git-scout-v2",success:"scout-gate ok",evidence_path:$ev,approval:$ap,return:"path+<=5"}'
}

# Validate the whole --files list before any Git state changes. Each entry must be one
# literal file (existing regular non-symlink file, or a tracked deletion), never a
# directory, wildcard or pathspec.
named=()
validate_files() {
  local f
  named=()
  IFS=',' read -r -a _files <<<"$files"
  for f in "${_files[@]}"; do
    [[ -n "$f" ]] || die "empty entry in --files"
    case "$f" in
      -A|--all|.|:/|-*|../*|/*) die "refusing non-explicit file '$f' (name each file; no git add -A)" ;;
    esac
    if [[ "$f" == *['*?[:]*']* ]]; then die "refusing wildcard or pathspec '$f' (name each file literally)"; fi
    if [[ -L "$f" ]]; then die "refusing symlink '$f'"; fi
    if [[ -d "$f" ]]; then die "refusing directory '$f' (name each file)"; fi
    if [[ ! -f "$f" ]] && ! git --literal-pathspecs ls-files --error-unmatch -- "$f" >/dev/null 2>&1; then
      die "not a file: '$f'"
    fi
    named+=("$f")
  done
  [[ ${#named[@]} -gt 0 ]] || die "no files named"
}

# Stage only the named files, literally.
stage_named() {
  git --literal-pathspecs add -- "${named[@]}"
}

run_validate() {
  local rc=0
  bash "$here/validate.sh" >/dev/null 2>&1 || rc=$?
  return $rc
}

cmd_start() {
  [[ -n "$branch_name" ]] || die "start needs --branch <name>"
  case "$branch_name" in main|master) die "refusing to start on $branch_name" ;; esac
  [[ -z "$(git status --porcelain --untracked-files=all)" ]] || die "working tree dirty (including untracked files); refusing start"
  if [[ -n "$worktree" ]]; then
    git worktree add -b "$branch_name" "$worktree" main
    echo "started: worktree $worktree on $branch_name"
  else
    git switch -c "$branch_name" main
    echo "started: branch $branch_name"
  fi
}

cmd_check() {
  local rc=0 status=pass
  run_validate || rc=$?
  [[ $rc -eq 0 ]] || status=fail
  local receipt="$git_dir/thunderstone-gate-last.log"
  local out="$git_dir/agent-sdlc-check.json"
  jq -cn --arg status "$status" --arg sha "$(git rev-parse HEAD)" --arg receipt "$receipt" \
    --arg branch "$current_branch" --argjson rc "$rc" \
    '{status:$status,sha:$sha,branch:$branch,exit_code:$rc,checks:["validate.sh","gates/check-gitleaks.sh","gates/check-leanctx-hygiene.sh"],receipt_path:$receipt}' >"$out"
  cat "$out"
  return $rc
}

cmd_stage() {
  if [[ -n "$files" ]]; then
    validate_files
    stage_named
  fi
  local rc=0 status=pass
  run_validate || rc=$?
  [[ $rc -eq 0 ]] || status=fail
  staged=()
  while IFS= read -r -d '' sf; do staged+=("$sf"); done < <(git diff --cached --name-only -z)
  local receipt="$git_dir/agent-sdlc-stage.json"
  local prbody="$git_dir/agent-sdlc-pr-body.md"
  local files_json
  files_json=$( (( ${#staged[@]} )) && printf '%s\0' "${staged[@]}" | jq -Rs 'split("\u0000") | map(select(length > 0))' || echo '[]')
  jq -cn --arg status "$status" --arg sha "$(git rev-parse HEAD)" --arg branch "$current_branch" \
    --argjson files "$files_json" --arg receipt "$git_dir/thunderstone-gate-last.log" --arg prbody "$prbody" \
    '{status:$status,mode:"stage",sha:$sha,branch:$branch,files:$files,validate_receipt:$receipt,pr_body:$prbody,committed:false,pushed:false}' >"$receipt"
  {
    echo "## Goal"
    echo "${title:-"(no title given)"}"
    echo
    echo "## Brief"
    echo "${brief:-"(no brief given)"}"
    echo
    echo "## Files (explicit)"
    if [[ ${#staged[@]} -eq 0 ]]; then echo "- (nothing staged)"; else printf -- '- %s\n' "${staged[@]}"; fi
    echo
    echo "## Checks"
    echo "- validate.sh: $status (receipt: $git_dir/thunderstone-gate-last.log)"
    echo
    echo "## Non-goals"
    echo "- No commit, push or PR from stage. Git-Scout v2 reviews; commit/push/PR only after DT approval."
  } >"$prbody"
  echo "status: $status"
  echo "staged files: ${#staged[@]}"
  printf '  %s\n' "${staged[@]}"
  echo "receipt: $receipt"
  echo "pr_body: $prbody"
  handoff_header "review staged SDLC change" "stage" "$receipt"
  return $rc
}

resolve_ops_root() {
  # Same resolution as run-task.sh: env override, else ops tree sibling of this repo.
  local ops_root=""
  if [[ -n "${THUNDERSTONE_OPERATIONAL_ROOT:-}" ]]; then
    ops_root="$THUNDERSTONE_OPERATIONAL_ROOT"
  elif [[ -d "$here/../../thunderstone" ]]; then
    ops_root="$(cd "$here/../../thunderstone" && pwd)"
  fi
  [[ -n "$ops_root" && -d "$ops_root/state" ]] || return 1
  printf '%s' "$ops_root"
}

cmd_ship() {
  case "$current_branch" in ""|main|master) die "refusing ship on '${current_branch:-detached HEAD}'" ;; esac
  [[ $approval_set -eq 1 && -n "$approval" ]] || die "ship needs --approval"
  [[ "$approval" == dt:* ]] || die "ship approval must be a DT quote"
  local hdr
  hdr=$(handoff_header "ship staged SDLC change" "$approval" "$git_dir/agent-sdlc-ship.json")
  bash "$here/handoff.sh" --check "$hdr" >/dev/null 2>&1 || die "approval failed handoff.sh --check"
  [[ -n "$files" ]] || die "ship needs --files <f1,f2> (explicit list)"
  [[ -n "$message" ]] || die "ship needs --message <msg>"
  validate_files
  local ops_root
  ops_root=$(resolve_ops_root) || die "ops root unresolved; cannot log approval"
  local log="$ops_root/state/approvals.log"
  [[ -f "$log" ]] || die "approvals log missing"
  grep -qF -- "$approval" "$log" || die "approval not found in ops approvals log"
  # Bind the approval to this branch and file set, and refuse replay of a consumed approval.
  local files_key
  files_key=$(printf '%s\n' "${named[@]}" | LC_ALL=C sort | sha256sum | cut -c1-16)
  approval_bound=0
  while IFS= read -r aline; do
    [[ " $aline " == *" branch $current_branch "* || " $aline " == *" branch=$current_branch "* ]] || continue
    all_named=1
    for f in "${named[@]}"; do
      [[ " $aline " == *"$f"* ]] || { all_named=0; break; }
    done
    [[ $all_named -eq 1 ]] && { approval_bound=1; break; }
  done < <(grep -F -- "$approval" "$log" || true)
  [[ $approval_bound -eq 1 ]] || die "approval is not recorded for branch $current_branch and every named file"
  if grep -F -- "agent-sdlc ship ok" "$log" | grep -qF -- "$approval"; then
    die "approval already consumed by an earlier ship"
  fi

  # Stage the named paths first, then validate exactly the index content that will be committed.
  stage_named
  local f
  for f in "${named[@]}"; do
    git --literal-pathspecs diff --quiet -- "$f" || die "unstaged changes remain in '$f'"
  done
  bash "$here/gates/check-leanctx-hygiene.sh" >/dev/null 2>&1 || die "lean-ctx hygiene gate failed on staged files"
  bash "$here/gates/check-gitleaks.sh" --staged >/dev/null 2>&1 || die "staged gitleaks gate failed"
  local rc=0
  run_validate || rc=$?
  [[ $rc -eq 0 ]] || die "validate.sh failed (receipt: $git_dir/thunderstone-gate-last.log)"
  bash "$here/gates/check-gitleaks.sh" >/dev/null 2>&1 || die "gitleaks gate failed"

  git --literal-pathspecs commit -m "$message" --only -- "${named[@]}"
  git push -u origin "HEAD:refs/heads/$current_branch"
  local body="$git_dir/agent-sdlc-pr-body.md"
  [[ -f "$body" ]] || printf '%s\n' "$message" >"$body"
  local url
  url=$(gh pr create --draft --title "${title:-$message}" --body-file "$body")
  printf '%s | agent-sdlc ship ok | branch %s | files %s | files-key %s | approval %s\n' \
    "$(date -Iseconds)" "$current_branch" "$(IFS=,; echo "${named[*]}")" "$files_key" "$approval" >>"$log"
  local out="$git_dir/agent-sdlc-ship.json"
  jq -cn --arg sha "$(git rev-parse HEAD)" --arg branch "$current_branch" --arg url "$url" \
    --argjson files "$(printf '%s\0' "${named[@]}" | jq -Rs 'split("\u0000") | map(select(length > 0))')" \
    '{status:"shipped",mode:"ship",sha:$sha,branch:$branch,files:$files,draft_pr:$url}' >"$out"
  echo "status: shipped"
  echo "draft_pr: $url"
  echo "receipt: $out"
  handoff_header "post-PR CI and safety gate" "$approval" "$out"
}

case "$cmd" in
  start) cmd_start ;;
  check) cmd_check ;;
  stage) cmd_stage ;;
  ship) cmd_ship ;;
  *) die "unknown subcommand: $cmd (start|check|stage|ship)" ;;
esac
