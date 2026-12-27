#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")/.."
sh -n scripts/bootstrap.sh
for script in scripts/*.sh; do bash -n "$script"; done
for script in scripts/*.mjs; do node --check "$script"; done
if compgen -G ".cursor/hooks/*.mjs" > /dev/null; then
  for script in .cursor/hooks/*.mjs; do node --check "$script"; done
fi
git ls-files -z '*.json' | xargs -0 node -e 'for (const f of process.argv.slice(1)) JSON.parse(require("fs").readFileSync(f))'
bash scripts/check-hygiene.sh
command -v shellcheck >/dev/null || { echo "ShellCheck required"; exit 1; }
shellcheck scripts/*.sh .cursor/hooks/*.sh tests/*.sh
# Tests are discovered, not listed: add tests/<name>-test.sh or tests/<name>.test.mjs and it runs.
# A hand-kept list here was the most common merge conflict between open PRs.
export CURSOR_WORKER_NAME=grok-shared CURSOR_WORKER_DIR="$PWD" CURSOR_WORKER_AUTOSTART=0
export CURSOR_WORKER_SESSION="thunderstone-worker-test-$$"
for t in tests/*-test.sh; do
  env -u BASH_ENV bash "$t" || { echo "FAILED: $t" >&2; exit 1; }
done
unset CURSOR_WORKER_NAME CURSOR_WORKER_DIR CURSOR_WORKER_AUTOSTART CURSOR_WORKER_SESSION
if [[ -n "${CI:-}" ]]; then node --test .agentloop/*.test.mjs >/dev/null || { echo "FAILED: agentloop tests" >&2; exit 1; }; fi
if compgen -G "tests/*.test.mjs" >/dev/null; then node --test tests/*.test.mjs; fi
node scripts/env-run.mjs node -e 'if(process.env.CLAN_NAME!=="thunderstone")process.exit(1)'
CLAN_NAME=override node scripts/env-run.mjs node -e 'if(process.env.CLAN_NAME!=="override")process.exit(1)'
entry="$(bash scripts/changelog-entry.sh --from-json tests/fixtures/pr.json)"
grep -qF "(#7) [ci, security]" <<<"$entry"
test -f CHANGELOG.md
if [[ -f tests/agent-collection-invariants.sh ]]; then
  bash tests/agent-collection-invariants.sh
fi
if [[ -f tests/skills-catalog.mjs ]]; then
  node tests/skills-catalog.mjs
fi
echo "Infrastructure validation passed."
