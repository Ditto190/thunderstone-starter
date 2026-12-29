#!/usr/bin/env bash
# Receipt-first validation. Full verbose output goes to
# "$(git rev-parse --git-dir)/thunderstone-gate-last.log"; stdout gets <=5 lines
# (status, failing check if any, receipt path). Exit status stays non-zero on failure.
# Functions below run indirectly through run_check "$@".
# shellcheck disable=SC2317,SC2329
set -uo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")/.." || exit 1

git_dir=$(git rev-parse --git-dir)
[[ "$git_dir" = /* ]] || git_dir="$PWD/$git_dir"
receipt="$git_dir/thunderstone-gate-last.log"
# A nested run (from tests/test-sdlc-gates.sh) writes its own receipt so it cannot
# truncate the outer run.
if [[ -n "${SDLC_GATES_INNER:-}" ]]; then receipt="$git_dir/thunderstone-gate-last.inner.log"; fi
: >"$receipt"

failed=""
run_check() {
  local name=$1 rc=0
  shift
  printf '== %s ==\n' "$name" >>"$receipt"
  "$@" >>"$receipt" 2>&1 || rc=$?
  if [[ $rc -ne 0 && -z "$failed" ]]; then
    failed="$name"
    failed_rc=$rc
  fi
  return 0
}

syntax_checks() {
  local script rc=0
  if [[ -f scripts/bootstrap.sh ]]; then sh -n scripts/bootstrap.sh || rc=1; fi
  for script in scripts/*.sh scripts/gates/*.sh; do
    [[ -f "$script" ]] || continue
    bash -n "$script" || rc=1
  done
  for script in scripts/*.mjs; do
    [[ -f "$script" ]] || continue
    node --check "$script" || rc=1
  done
  if compgen -G ".cursor/hooks/*.mjs" > /dev/null; then
    for script in .cursor/hooks/*.mjs; do node --check "$script" || rc=1; done
  fi
  return "$rc"
}

json_checks() {
  node -e 'const fs=require("fs"); for (const f of ["package.json",".cursor/environment.json",".cursor/hooks.json","config/dev-stack/mcp.example.json","config/browser/mcp.example.json",".devcontainer/devcontainer.json"]) if (fs.existsSync(f)) JSON.parse(fs.readFileSync(f))'
}

shellcheck_checks() {
  command -v shellcheck >/dev/null || { echo "ShellCheck required"; return 1; }
  local files=() f
  for f in scripts/*.sh scripts/gates/*.sh .cursor/hooks/*.sh tests/*.sh; do
    [[ -f "$f" ]] && files+=("$f")
  done
  shellcheck "${files[@]}"
}

# Local runs fail closed on gitleaks. In CI the required gitleaks job lives in security.yml,
# and the validate runner may not ship the binary, so skip only there when it is absent.
gitleaks_check() {
  if [[ -n "${CI:-}" ]] && ! command -v gitleaks >/dev/null 2>&1 && [[ -f .github/workflows/security.yml ]]; then
    echo "gitleaks: not installed in CI; covered by the required gitleaks job in security.yml"
  else
    bash scripts/gates/check-gitleaks.sh || return 1
  fi
  # Also scan staged-but-uncommitted changes when the index differs from HEAD.
  if command -v gitleaks >/dev/null 2>&1 && ! git diff --cached --quiet; then
    bash scripts/gates/check-gitleaks.sh --staged || return 1
  fi
  return 0
}

changelog_check() {
  local entry
  entry="$(bash scripts/changelog-entry.sh --from-json tests/fixtures/pr.json)"
  grep -qF "(#7) [ci, security]" <<<"$entry"
}

failed_rc=1
run_check syntax syntax_checks
run_check json json_checks
run_check hygiene bash scripts/check-hygiene.sh
run_check shellcheck shellcheck_checks
if git diff --cached --quiet; then
  run_check leanctx-hygiene bash scripts/gates/check-leanctx-hygiene.sh --tracked
else
  run_check leanctx-hygiene bash scripts/gates/check-leanctx-hygiene.sh
fi
run_check gitleaks gitleaks_check

if [[ -z "${SDLC_GATES_INNER:-}" ]]; then
  if [[ -f tests/test-sdlc-gates.sh ]]; then run_check test-sdlc-gates bash tests/test-sdlc-gates.sh; fi
  if [[ -f tests/test-agent-sdlc.sh ]]; then run_check test-agent-sdlc env -u BASH_ENV bash tests/test-agent-sdlc.sh; fi
  if [[ -f tests/test-sync-gates.sh ]]; then run_check test-sync-gates env -u BASH_ENV bash tests/test-sync-gates.sh; fi
fi

if [[ -f tests/stage-router-test.sh ]]; then run_check test-stage-router bash tests/stage-router-test.sh; fi
if [[ -f tests/check-hygiene-identity-test.sh ]]; then run_check test-check-hygiene-identity bash tests/check-hygiene-identity-test.sh; fi
if [[ -f tests/run-task-usage-limit-test.sh ]]; then run_check test-run-task-usage-limit bash tests/run-task-usage-limit-test.sh; fi
if [[ -f tests/run-task-guard-test.sh ]]; then run_check test-run-task-guard bash tests/run-task-guard-test.sh; fi
if [[ -f tests/run-task-bashenv-test.sh ]]; then run_check test-run-task-bashenv bash tests/run-task-bashenv-test.sh; fi
if [[ -f tests/run-task-model-test.sh ]]; then run_check test-run-task-model bash tests/run-task-model-test.sh; fi
if [[ -f tests/run-task-ledger-test.sh ]]; then run_check test-run-task-ledger bash tests/run-task-ledger-test.sh; fi
if [[ -f tests/ci-mimic-test.sh ]]; then run_check test-ci-mimic bash tests/ci-mimic-test.sh; fi
if [[ -f tests/verify-lane-test.sh ]]; then run_check test-verify-lane bash tests/verify-lane-test.sh; fi
if [[ -f tests/thunderstone-workspace-test.sh ]]; then run_check test-thunderstone-workspace bash tests/thunderstone-workspace-test.sh; fi
if [[ -f tests/thunderstone-workspace-agent-test.sh ]]; then run_check test-thunderstone-workspace-agent bash tests/thunderstone-workspace-agent-test.sh; fi
if [[ -f tests/ts-session-ledger-hook-test.sh ]]; then run_check test-ts-session-ledger-hook bash tests/ts-session-ledger-hook-test.sh; fi
if [[ -f tests/ts-session-test.sh ]]; then run_check test-ts-session bash tests/ts-session-test.sh; fi
if [[ -f tests/session-snapshot-test.sh ]]; then run_check test-session-snapshot bash tests/session-snapshot-test.sh; fi
if [[ -f tests/cursor-worker-test.sh ]]; then
run_check test-cursor-worker env CURSOR_WORKER_NAME=grok-shared \
  CURSOR_WORKER_SESSION="thunderstone-worker-test-$$" \
  CURSOR_WORKER_DIR="$PWD" \
  CURSOR_WORKER_AUTOSTART=0 \
  bash tests/cursor-worker-test.sh
fi
if [[ -f scripts/env-run.mjs ]]; then run_check env-run-default node scripts/env-run.mjs node -e 'if(process.env.CLAN_NAME!=="thunderstone")process.exit(1)'; fi
if [[ -f scripts/env-run.mjs ]]; then run_check env-run-override env CLAN_NAME=override node scripts/env-run.mjs node -e 'if(process.env.CLAN_NAME!=="override")process.exit(1)'; fi
if [[ -f scripts/changelog-entry.sh && -f tests/fixtures/pr.json ]]; then run_check changelog changelog_check; fi
run_check changelog-file test -f CHANGELOG.md
if [[ -f tests/agent-collection-invariants.sh ]]; then
  run_check test-agent-collection-invariants bash tests/agent-collection-invariants.sh
fi
if [[ -f tests/validate-brief-test.sh ]]; then run_check test-validate-brief bash tests/validate-brief-test.sh; fi
if [[ -f tests/collection-hooks-test.sh ]]; then run_check test-collection-hooks bash tests/collection-hooks-test.sh; fi
if [[ -f tests/infisical-run-test.sh ]]; then
  run_check test-infisical-run bash tests/infisical-run-test.sh
fi
if [[ -f tests/skills-catalog.mjs ]]; then
  run_check test-skills-catalog node tests/skills-catalog.mjs
fi
if [[ -f tests/handoff-check-test.sh ]]; then
  run_check test-handoff-check env -u BASH_ENV bash tests/handoff-check-test.sh
fi

if [[ -n "$failed" ]]; then
  printf 'validation failed: %s\n' "$failed" >>"$receipt"
  echo "status: fail"
  echo "failed: $failed"
  echo "receipt: $receipt"
  # CI logs cannot read the runner receipt, so expose its tail there only.
  if [[ -n "${CI:-}" || -n "${GITHUB_ACTIONS:-}" ]]; then
    echo "--- receipt tail (last 40 lines): $receipt ---" >&2
    tail -n 40 "$receipt" >&2 || true
  fi
  [[ $failed_rc -ne 0 ]] || failed_rc=1
  exit "$failed_rc"
fi

echo "Infrastructure validation passed." >>"$receipt"
echo "status: pass"
echo "receipt: $receipt"
exit 0
