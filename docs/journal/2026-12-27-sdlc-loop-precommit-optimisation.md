# Journal 2026-12-27 — SDLC loop and pre-commit gate optimisation

## Context
DT approved Option B (stage-only) for the agentic SDLC loop: harden the starter
pre-commit gates, add `scripts/agent-sdlc.sh`, and ship an opt-in template kit.
This entry records the staged T1–T4 build. Nothing is committed, pushed or merged
until DT gives the next yes.

## The 6-step loop
1. Brief and spec: Clash of Clans to Chief Thunder-Terminal v2.
2. Implement: Cursor-Runner in an isolated worktree branch.
3. Local pre-commit: husky hooks plus `scripts/validate.sh`.
4. Stage, then push and draft PR: `scripts/agent-sdlc.sh` (stage by default).
5. CI and safety review: Git-Scout v2 plus required checks `validate`, `hygiene`, `gitleaks`.
6. DT approval: batched via Clash of Clans; merge only on DT's exact yes.

## Mandatory gates (T1)
- `scripts/gates/check-gitleaks.sh`: `--staged` runs `gitleaks git --staged --redact --no-banner`;
  the default runs `gitleaks git --no-banner --redact .`. A missing binary exits non-zero
  with a one-line install hint. The old optional skip in `.husky/pre-push` is removed.
- `scripts/gates/check-leanctx-hygiene.sh`: staged files only; blocks `.lean-ctx` caches,
  dump logs, blobs over 250 KB, `.env` files, private keys, `node_modules/`, `dist/`, `build/`,
  conflict markers and CRLF in `scripts/**/*.sh`.
- `.husky/pre-commit`: `npm test`, then staged gitleaks and lean-ctx hygiene.
- `.husky/pre-push`: `npm test`, then fail-closed gitleaks.
- `scripts/validate.sh` is receipt-first: full output goes to
  `$(git rev-parse --git-dir)/thunderstone-gate-last.log` (works in worktrees), and stdout
  shows at most five lines. Failure still exits non-zero. In CI, where `CI` is set and
  gitleaks is absent, the gitleaks step is left to the required `gitleaks` job in `security.yml`.
- `.gitleaks.toml` allowlists one documented historical fake fixture commit only.

## agent-sdlc.sh: stage versus ship (T2)
- `start` creates a branch or worktree from `main` and refuses a dirty tree, untracked files included.
- `check` runs validation and prints a JSON receipt.
- `stage` (default) never commits or pushes. It lists the explicit staged files and writes a
  PR body, a JSON receipt and a COMMS-SPEC handoff for Git-Scout v2.
- `ship` needs `--approval 'dt:"..."@<ISO>'`, checked through `scripts/handoff.sh --check`,
  and the quote must appear in the ops `state/approvals.log`. It refuses `main`/`master`,
  `--force`, `--no-verify` and `git add -A`, commits only named files, pushes the branch and
  opens a draft PR with `gh pr create --draft`.

## Template kit (T3)
- The live starter files are the source of truth. `templates/sdlc-gates/` is an export mirror
  (`GATE-VERSION` 1.0.0) of the hooks, `.gitleaks.toml`, `validate.sh`, `scripts/gates/`,
  `agent-sdlc.sh` and `.github/workflows/ci.yml`.
- `scripts/sync-gates.sh`: default, `--check` and `--dry-run` write nothing. `--check` fails on
  mirror or target drift. `--apply --target <repo>` writes only on a non-main branch and never commits.

## Token-saving baseline
Hooks and validation used to print full verbose output into agent context. They now print a
short status plus a receipt path; agents read the receipt only when a check fails.
The Token optimizer transcript-mining report will supply measured before/after figures.

## Rollback
Revert the staged files on the feature branch, or restore `.husky/pre-commit`,
`.husky/pre-push`, `scripts/validate.sh` and `package.json` from `main`. Remove
`scripts/gates/`, `scripts/agent-sdlc.sh`, `scripts/sync-gates.sh`, `templates/sdlc-gates/`
and `.gitleaks.toml`. No data migration is involved.
