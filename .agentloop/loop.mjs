#!/usr/bin/env node
// agentloop: one deterministic push/pull/commit loop for humans and coding agents.
// No dependencies, no LLM calls. Output is one JSON line, so agents read little.
// Commands: status pull pre-commit commit-msg pre-push check ci pr handoff guard stop edited stats install
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const WIN = process.platform === "win32";
const ZERO = /^0+$/;

const git = (args, opt = {}) => {
  const r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 28, ...opt });
  return { ok: r.status === 0, code: r.status, out: (r.stdout || "").trimEnd(), err: (r.stderr || "").trim() };
};
const lines = (s) => s.split(/\r?\n/).filter(Boolean);
const say = (o) => console.log(JSON.stringify(o));
const pass = (o) => { say({ ok: true, ...o }); process.exit(0); };
let failCode = 1; // Claude Code hooks need 2 to send the reason back to the model.
const fail = (o) => { console.error(JSON.stringify({ ok: false, ...o })); process.exit(failCode); };

function config() {
  try { return JSON.parse(readFileSync(join(HERE, "loop.json"), "utf8")); }
  catch (e) { return fail({ stage: "config", why: `loop.json unreadable: ${e.message}` }); }
}
function stateDir() {
  const d = git(["rev-parse", "--git-common-dir"]).out;
  const p = join(isAbsolute(d) ? d : join(ROOT, d), "agentloop");
  mkdirSync(join(p, "pass"), { recursive: true });
  return p;
}
const ledger = (row) => {
  try { appendFileSync(join(stateDir(), "ledger.jsonl"), JSON.stringify({ t: new Date().toISOString(), ...row }) + "\n"); } catch { /* never block on metrics */ }
};
const branch = () => git(["symbolic-ref", "--short", "-q", "HEAD"]).out || "";
const dirty = () => git(["status", "--porcelain"]).out !== "";
const hasRef = (r) => git(["rev-parse", "--verify", "-q", r]).ok;

// Checks must not inherit the GIT_* variables git sets inside hooks: a test that
// makes its own temp repo would otherwise write into this one.
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
}
function run(cmd, timeoutSec = 120) {
  const t0 = Date.now();
  const r = spawnSync(cmd[0], cmd.slice(1), {
    cwd: ROOT, env: cleanEnv(), encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: 1 << 28,
    shell: WIN && ["npm", "npx", "pnpm", "yarn"].includes(cmd[0]),
  });
  return {
    missing: r.error?.code === "ENOENT", timedOut: r.error?.code === "ETIMEDOUT",
    code: r.status, out: `${r.stdout || ""}${r.stderr || ""}`, sec: +((Date.now() - t0) / 1000).toFixed(1),
  };
}
const tail = (s, n = 15) => lines(s).slice(-n).map((l) => l.slice(0, 300));

// Rule names only are ever printed, never the matched text.
const SECRETS = [
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["github-token", /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["gitlab-token", /\bgl(pat|ft|imt)-[A-Za-z0-9_.-]{18,}/],
  ["anthropic-openai-key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["xai-key", /\bxai-[A-Za-z0-9]{20,}/],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["google-key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["huggingface-token", /\bhf_[A-Za-z0-9]{30,}/],
  ["supabase-secret", /\b(sbp_[a-f0-9]{30,}|sb_secret_[A-Za-z0-9_-]{20,})/],
  ["context7-key", /\bctx7sk-[a-f0-9-]{30,}/],
  ["1password-token", /\bops_[A-Za-z0-9_-]{40,}/],
  ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ["url-password", /\b[a-z][a-z0-9+]*:\/\/[^\s:/@]+:[^\s:/@${}<]{8,}@(?!localhost|127\.0\.0\.1)/],
];

function preCommit(cfg) {
  const t0 = Date.now();
  if (branch() === cfg.base) fail({ stage: "pre-commit", check: "branch", why: `no commits on ${cfg.base}`, next: "git switch -c type/short-name" });
  const files = git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]).out.split("\0").filter(Boolean);

  const env = files.filter((f) => /(^|\/)\.env(\.(local|production|development))?$/.test(f));
  if (env.length) fail({ stage: "pre-commit", check: "env-file", files: env, next: "git restore --staged <file>, then add it to .gitignore" });
  const big = files.filter((f) => +git(["cat-file", "-s", `:${f}`]).out > cfg.limits.fileKb * 1024);
  if (big.length) fail({ stage: "pre-commit", check: "file-size", files: big, limitKb: cfg.limits.fileKb });

  let file = "", no = 0;
  const hits = [];
  for (const l of git(["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=ACMR"]).out.split("\n")) {
    if (l.startsWith("+++ ")) { file = l.slice(6); continue; }
    const h = /^@@ -\S+ \+(\d+)/.exec(l);
    if (h) { no = +h[1]; continue; }
    if (!l.startsWith("+")) continue;
    for (const [id, re] of SECRETS) if (re.test(l)) hits.push(`${file}:${no} [${id}]`);
    // Repo rules from loop.json. "allow" is matched against the text that hit, so placeholders can pass.
    for (const c of cfg.content ?? []) {
      if (c.skip?.includes(file)) continue;
      const found = [...l.slice(1).matchAll(new RegExp(c.match, "g"))].some((m) => !(c.allow && new RegExp(c.allow).test(m[0])));
      if (found) hits.push(`${file}:${no} [${c.id}]`);
    }
    if (/^\+(<{7} |>{7} )/.test(l)) hits.push(`${file}:${no} [merge-marker]`);
    no++;
  }
  if (hits.length) fail({ stage: "pre-commit", check: "content", hits: hits.slice(0, 20), next: "remove it; if a real key was ever pushed or pasted, rotate it" });

  // A file staged in part is checked as staged, from a temporary copy, not as it looks on disk.
  const partial = new Set(git(["diff", "--name-only", "-z"]).out.split("\0").filter((f) => f && files.includes(f)));
  const tmp = partial.size ? mkdtempSync(join(tmpdir(), "agentloop-")) : "";
  if (tmp) {
    git(["checkout-index", `--prefix=${tmp.split("\\").join("/")}/`, "--", ...partial]);
    process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
  }

  const skipped = [];
  for (const c of cfg.fast) {
    const m = files.filter((f) => new RegExp(c.match).test(f)).map((f) => (partial.has(f) ? join(tmp, f) : f));
    if (!m.length) continue;
    const cmds = c.cmd.includes("{file}") ? m.map((f) => c.cmd.map((a) => (a === "{file}" ? f : a)))
      : [c.cmd.flatMap((a) => (a === "{files}" ? m : [a]))];
    for (const cmd of cmds) {
      const r = run(cmd);
      if (r.missing && c.optional) { skipped.push(c.id); break; }
      if (r.code !== 0) fail({ stage: "pre-commit", check: c.id, exit: r.code, why: r.missing ? `${cmd[0]} not installed` : undefined, tail: tail(r.out) });
    }
  }
  const sec = +((Date.now() - t0) / 1000).toFixed(1);
  ledger({ op: "pre-commit", sec });
  pass({ stage: "pre-commit", files: files.length, sec, ...(skipped.length && { skipped }) });
}

// The tree of everything on disk (tracked and untracked, minus ignored), without touching the real index.
function workTree() {
  const idx = join(stateDir(), `index-${process.pid}`);
  const env = { ...process.env, GIT_INDEX_FILE: idx };
  git(["read-tree", "HEAD"], { env });
  git(["add", "-A"], { env });
  const t = git(["write-tree"], { env }).out;
  rmSync(idx, { force: true });
  return t;
}
// Full checks run once per commit (history matters: identity and secret scans read it), or once per
// on-disk state for the Stop hook. A pass that skipped a tool is dropped when that tool appears.
function fullChecks(cfg, stage, useCache, state = "") {
  const isDirty = !state && dirty();
  const key = createHash("sha256").update((state || git(["rev-parse", "HEAD"]).out) + JSON.stringify(cfg.full)).digest("hex").slice(0, 32);
  const mark = join(stateDir(), "pass", key);
  if (useCache && !isDirty && existsSync(mark)) {
    const was = JSON.parse(readFileSync(mark, "utf8")).skipped;
    if (!cfg.full.some((c) => was.includes(c.id) && !run([c.cmd[0], "--version"], 10).missing)) {
      ledger({ op: stage, cached: true, sec: 0 });
      return { cached: true, sec: 0, ...(was.length && { skipped: was }) };
    }
  }
  let sec = 0;
  const skipped = [];
  for (const c of cfg.full) {
    const r = run(c.cmd, c.timeoutSec);
    sec += r.sec;
    if (r.missing && c.optional) { skipped.push(c.id); continue; }
    if (r.code !== 0) {
      const log = join(stateDir(), "last-failure.log");
      writeFileSync(log, r.out);
      ledger({ op: stage, check: c.id, failed: true, sec });
      fail({ stage, check: c.id, exit: r.code, ...(r.timedOut && { why: "timed out" }), ...(r.missing && { why: `${c.cmd[0]} not installed` }), tail: tail(r.out), log, next: "fix, commit, then: node .agentloop/loop.mjs check" });
    }
  }
  sec = +sec.toFixed(1);
  if (!isDirty) writeFileSync(mark, JSON.stringify({ skipped }));
  ledger({ op: stage, sec });
  return { cached: false, sec, ...(skipped.length && { skipped }), ...(isDirty && { note: "uncommitted files present: result not cached" }) };
}
function conflictsWithBase(cfg, sha = "HEAD") {
  const ref = `origin/${cfg.base}`;
  if (!hasRef(ref)) return [];
  const r = git(["merge-tree", "--write-tree", "--name-only", "--no-messages", ref, sha]);
  if (r.code === 0) return [];
  if (r.code === 1) return lines(r.out).slice(1);
  return fail({ stage: "conflict-check", why: r.err.slice(0, 200), next: "needs git 2.38+ and shared history (git fetch --unshallow)" });
}
const fetchBase = () => git(["fetch", "--quiet", "--prune", "origin"], { timeout: 60000 }).ok;

function prePush(cfg) {
  const refs = lines(readFileSync(0, "utf8")).map((l) => l.split(" ")).filter(([, sha]) => sha && !ZERO.test(sha));
  const heads = refs.filter(([, , remote]) => remote?.startsWith("refs/heads/"));
  if (heads.some(([, , remote]) => remote === `refs/heads/${cfg.base}`)) fail({ stage: "pre-push", check: "branch", why: `no direct pushes to ${cfg.base}`, next: "push a branch, then: node .agentloop/loop.mjs pr" });
  // A tag may only publish commits that are already on the remote, or the commit under test.
  const at = git(["rev-parse", "HEAD"]).out;
  const tags = refs.filter(([, , remote]) => remote?.startsWith("refs/tags/")).map(([, sha]) => git(["rev-parse", `${sha}^{commit}`]).out);
  const fresh = tags.filter((c) => !git(["branch", "-r", "--contains", c]).out);
  if (fresh.some((c) => c !== at)) fail({ stage: "pre-push", check: "tag", why: "the tag points at commits that were never pushed or tested", next: "push the branch first" });
  if (!heads.length && !fresh.length) pass({ stage: "pre-push", note: "nothing new to check" });
  if (dirty()) fail({ stage: "pre-push", check: "clean-tree", why: "uncommitted files would be tested but not pushed", next: "commit them, or git stash -u" });
  const head = git(["rev-parse", "HEAD"]).out;
  if (heads.some(([, sha]) => sha !== head)) fail({ stage: "pre-push", check: "head", why: "pushing a branch that is not checked out, so it cannot be tested", next: "git switch <branch> first" });
  const online = fetchBase();
  const files = conflictsWithBase(cfg);
  if (files.length) fail({ stage: "pre-push", check: "conflict", files, next: "node .agentloop/loop.mjs pull" });
  pass({ stage: "pre-push", ...fullChecks(cfg, "pre-push", true), ...(!online && { warn: "could not fetch; conflict check used the last known base" }) });
}

function pull(cfg) {
  const b = branch(), ref = `origin/${cfg.base}`;
  if (dirty()) fail({ stage: "pull", why: "uncommitted changes", next: "commit them first" });
  if (!b) fail({ stage: "pull", why: "detached HEAD", next: "git switch <branch>" });
  if (!fetchBase()) fail({ stage: "pull", why: "fetch failed" });
  if (b === cfg.base) {
    if (!git(["merge", "--ff-only", ref]).ok) fail({ stage: "pull", why: `${b} has local commits`, next: "move them to a branch" });
    pass({ stage: "pull", branch: b, head: git(["rev-parse", "--short", "HEAD"]).out });
  }
  const behind = +git(["rev-list", "--count", `HEAD..${ref}`]).out;
  if (!behind) pass({ stage: "pull", branch: b, behind: 0 });
  // Merge, not rebase: a pushed branch keeps its history, so no force-push is ever needed.
  const files = conflictsWithBase(cfg);
  if (files.length) fail({ stage: "pull", check: "conflict", branch: b, behind, files, next: `node .agentloop/loop.mjs handoff simple "merge ${ref} into ${b} and resolve ${files.length} conflicting file(s), keeping the intent of both sides" ${files.join(" ")}` });
  const r = git(["merge", "--no-edit", "--quiet", ref]);
  if (!r.ok) { git(["merge", "--abort"]); fail({ stage: "pull", why: (r.err || r.out).slice(0, 300) }); }
  pass({ stage: "pull", branch: b, merged: behind });
}

function gh(args) {
  const r = spawnSync("gh", args, { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
function status(cfg) {
  const ref = `origin/${cfg.base}`, s = { branch: branch() || "detached", dirty: dirty() };
  if (hasRef(ref)) {
    const [behind, ahead] = git(["rev-list", "--left-right", "--count", `${ref}...HEAD`]).out.split(/\s+/).map(Number);
    Object.assign(s, { ahead, behind, conflicts: conflictsWithBase(cfg) });
  }
  s.loop = `branch > commit > push > pr. Never --no-verify, never force-push, never push to ${cfg.base}. Hooks print one JSON line; follow its next field.`;
  pass(s);
}
function pr(cfg, args) {
  const b = branch();
  if (!b || b === cfg.base) fail({ stage: "pr", why: "not on a feature branch" });
  const list = gh(["pr", "list", "--author", "@me", "--state", "open", "--limit", "200", "--json", "number,title,headRefName"]);
  if (list === null) fail({ stage: "pr", why: "gh is missing or not signed in" });
  const mine = JSON.parse(list);
  const here = mine.find((p) => p.headRefName === b);
  if (here) pass({ stage: "pr", existing: here.number });
  if (mine.length >= cfg.limits.openPrs) fail({ stage: "pr", check: "open-pr-limit", open: mine.length, limit: cfg.limits.openPrs, finishFirst: mine.slice(-3).map((p) => `#${p.number} ${p.title.slice(0, 70)}`) });
  const n = lines(git(["diff", "--numstat", `origin/${cfg.base}...HEAD`]).out).reduce((a, l) => { const [x, y] = l.split("\t"); return a + (+x || 0) + (+y || 0); }, 0);
  if (n > cfg.limits.changedLines && !args.includes("--big")) fail({ stage: "pr", check: "size", lines: n, limit: cfg.limits.changedLines, next: "split it, or ask the owner to approve --big" });
  const url = gh(["pr", "create", "--base", cfg.base, "--head", b, "--fill"]);
  if (!url) fail({ stage: "pr", why: "GitHub refused the new PR", next: "push the branch first" });
  pass({ stage: "pr", url, lines: n });
}

function handoff(cfg, args) {
  const go = args.includes("--run");
  const [tier, goal, ...files] = args.filter((a) => a !== "--run");
  const agent = cfg.tiers[tier];
  if (!agent || !goal) fail({ stage: "handoff", why: "usage: handoff <tier> \"<goal>\" [files...] [--run]", tiers: Object.keys(cfg.tiers) });
  const missing = files.filter((f) => !existsSync(join(ROOT, f)));
  if (missing.length) fail({ stage: "handoff", check: "files", missing });
  const brief = {
    v: 1, goal, branch: branch(), base: cfg.base, files,
    done_when: "node .agentloop/loop.mjs check prints ok:true",
    rules: ["edit only listed files unless the goal needs more", "commit on this branch; no push, no PR, no --no-verify", "stop and report if blocked"],
    reply: { status: "done|blocked", changed: ["path"], check: "ok|fail", blocker: "string|null" },
  };
  const id = createHash("sha256").update(JSON.stringify(brief)).digest("hex").slice(0, 10);
  const dir = join(stateDir(), "handoff");
  mkdirSync(dir, { recursive: true });
  const done = join(dir, `${id}.done`), lock = join(dir, `${id}.lock`);
  // Finished means finished for this exact state: a revert or a later edit makes it a new job.
  if (existsSync(done) && readFileSync(done, "utf8") === workTree()) pass({ stage: "handoff", id, note: "already completed; not run again" });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(brief, null, 1));
  const cmd = cfg.agents[agent].map((a) => (a === "{prompt}" ? `Do this task. Reply with only the JSON in "reply".\n${JSON.stringify(brief)}` : a));
  if (!go) pass({ stage: "handoff", id, agent, brief: join(dir, `${id}.json`), next: "repeat with --run to send it" });
  if (process.env.CURSOR_AGENT) fail({ stage: "handoff", id, why: "already inside a Cursor agent: do the work here, do not start another agent" });
  try { writeFileSync(lock, String(process.pid), { flag: "wx" }); } catch {
    let alive = true;
    try { process.kill(+readFileSync(lock, "utf8"), 0); } catch (e) { alive = e.code === "EPERM"; }
    if (alive) fail({ stage: "handoff", id, why: "the same job is already running" });
    writeFileSync(lock, String(process.pid));
  }
  process.on("exit", () => rmSync(lock, { force: true }));
  const r = run(cmd, 1800);
  ledger({ op: "handoff", id, agent, sec: r.sec, failed: r.code !== 0 });
  const out = join(dir, `${id}.out`);
  writeFileSync(out, r.out);
  if (r.code !== 0) fail({ stage: "handoff", id, agent, exit: r.code, why: r.missing ? `${cmd[0]} not installed` : undefined, tail: tail(r.out, 5) });
  const said = [...r.out.matchAll(/\\*"status\\*"\s*:\s*\\*"(done|blocked)/g)].at(-1)?.[1];
  if (said !== "done") fail({ stage: "handoff", id, agent, why: said ? "the agent reported it is blocked" : "the agent did not report a result", out });
  // The agent's word is not proof: the same check a push runs decides.
  const check = fullChecks(cfg, "handoff-check", false);
  writeFileSync(done, workTree());
  pass({ stage: "handoff", id, agent, sec: r.sec, check, out });
}

// Splits a shell line into commands of plain words: quotes removed, separators only outside quotes.
function words(line) {
  const cmds = [[]];
  let w = "", open = false, q = "";
  const end = () => { if (open) cmds.at(-1).push(w); w = ""; open = false; };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === q) q = ""; else if (ch === "\\" && q === '"') w += line[++i] ?? ""; else w += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; open = true; } else if (ch === "\\") { if (line[i + 1] !== "\n") { w += line[i + 1] ?? ""; open = true; } i++; } else if (";&|\n()`".includes(ch)) { end(); cmds.push([]); } else if (/\s/.test(ch)) end(); else { w += ch; open = true; }
  }
  end();
  return cmds.filter((c) => c.length);
}
const VALUE = { commit: ["-m", "--message", "-F", "--file", "-C", "-c", "--author", "--date", "-t"], push: ["-o", "--push-option", "--repo", "--receive-pack"], merge: ["-m", "-F", "-s", "-X"] };
function bypass(line, base, depth = 0) {
  for (const cmd of words(line)) {
    if (cmd.some((x) => /^HUSKY=0$/.test(x) || /^(core\.hooksPath)(=|$)/i.test(x) || /^GIT_CONFIG_(KEY|VALUE)_\d+=.*hooksPath/i.test(x))) return "turning hooks off is not allowed";
    const sh = cmd.findIndex((x) => /(^|\/)(ba|z|da)?sh$/.test(x));
    const inner = sh >= 0 ? cmd.findIndex((x, i) => i > sh && /^-\w*c$/.test(x)) : -1;
    if (inner > 0 && cmd[inner + 1] && depth < 3) { const r = bypass(cmd[inner + 1], base, depth + 1); if (r) return r; }
    const g = cmd.findIndex((x) => /(^|[\\/])git(\.exe)?$/.test(x));
    if (g < 0) continue;
    let i = g + 1;
    while (i < cmd.length && cmd[i].startsWith("-")) i += ["-c", "-C", "--git-dir", "--work-tree"].includes(cmd[i]) ? 2 : 1;
    const verb = cmd[i], takes = VALUE[verb];
    if (!takes) continue;
    const args = [];
    for (let k = i + 1; k < cmd.length; k++) { args.push(cmd[k]); if (takes.includes(cmd[k]) || (verb === "commit" && /^-[a-zA-Z]*m$/.test(cmd[k]))) k++; }
    // In "-am", letters before m are flags; anything after m is the message.
    const flag = (x, f) => /^-[a-zA-Z]/.test(x) && x.slice(1).split(/[mFCct]/)[0].includes(f);
    if (args.some((x) => /^--no-v/.test(x))) return "--no-verify skips the checks";
    if (verb === "commit" && args.some((x) => flag(x, "n"))) return "git commit -n skips the checks";
    if (verb === "push") {
      if (args.some((x) => /^--(force|mirror)/.test(x) || /^-[a-zA-Z]*f/.test(x) || /^\+./.test(x))) return "no force-push: use loop.mjs pull, which merges";
      if (args.some((x) => !x.startsWith("-") && [base, `refs/heads/${base}`].includes(x.split(":").at(-1)))) return `no direct push to ${base}`;
    }
  }
  return "";
}

// Pre-tool hook for Claude Code (exit 2 blocks) and Cursor (JSON permission).
function guard(cfg, flavour) {
  let call = {};
  try { call = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { /* unreadable payload: allow */ }
  const c = String(call.tool_input?.command ?? call.command ?? "");
  const why = bypass(c, cfg.base);
  if (flavour === "cursor") {
    console.log(JSON.stringify(why ? { permission: "deny", user_message: why, agent_message: why } : { permission: "allow" }));
    process.exit(0);
  }
  if (why) { console.error(why); process.exit(2); }
  process.exit(0);
}

const hookInput = () => { try { return JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return {}; } };

// Claude Code Stop hook: finished work must pass the suite. Cached per tree, one nudge, no model call.
function stopHook(cfg) {
  if (hookInput().stop_hook_active) process.exit(0);
  const ref = `origin/${cfg.base}`;
  if (!hasRef(ref)) process.exit(0);
  const state = workTree(); // uncommitted work counts: that is how a task usually ends
  if (state === git(["rev-parse", `${git(["merge-base", ref, "HEAD"]).out}^{tree}`]).out) process.exit(0);
  failCode = 2;
  fullChecks(cfg, "stop", true, state);
  process.exit(0);
}
// Claude Code PostToolUse hook: syntax-check the file that was just edited.
function editedHook(cfg) {
  const path = hookInput().tool_input?.file_path;
  if (!path) process.exit(0);
  const f = relative(ROOT, resolve(path)).split("\\").join("/");
  if (f.startsWith("..") || !existsSync(join(ROOT, f))) process.exit(0);
  failCode = 2;
  for (const c of cfg.fast.filter((c) => c.id !== "loop-tests" && new RegExp(c.match).test(f))) {
    const r = run(c.cmd.flatMap((a) => (a === "{file}" || a === "{files}" ? [f] : [a])), 20);
    if (!r.missing && r.code !== 0) fail({ stage: "edited", check: c.id, file: f, tail: tail(r.out, 8) });
  }
  process.exit(0);
}

function stats() {
  const p = join(stateDir(), "ledger.jsonl");
  const by = {};
  for (const l of existsSync(p) ? lines(readFileSync(p, "utf8")) : []) {
    const r = JSON.parse(l), k = (by[r.op] ??= { runs: 0, cached: 0, failed: 0, sec: 0 });
    k.runs++; k.cached += r.cached ? 1 : 0; k.failed += r.failed ? 1 : 0; k.sec = +(k.sec + (r.sec || 0)).toFixed(1);
  }
  pass({ stats: by });
}

function install(args) {
  const husky = existsSync(join(ROOT, ".husky"));
  const dir = husky ? ".husky" : ".githooks";
  const want = { "pre-commit": "pre-commit", "commit-msg": 'commit-msg "$1"', "pre-push": "pre-push" };
  const blocked = Object.keys(want).filter((h) => { const p = join(ROOT, dir, h); return existsSync(p) && !readFileSync(p, "utf8").includes(".agentloop/loop.mjs"); });
  if (blocked.length && !args.includes("--replace")) fail({ stage: "install", why: "hooks already exist", files: blocked.map((h) => `${dir}/${h}`), next: "move their commands into loop.json (fast or full), then rerun with --replace" });
  mkdirSync(join(ROOT, dir), { recursive: true });
  for (const [h, a] of Object.entries(want)) {
    writeFileSync(join(ROOT, dir, h), `#!/bin/sh\nexec node .agentloop/loop.mjs ${a}\n`);
    chmodSync(join(ROOT, dir, h), 0o755);
  }
  // Husky sets its own path (.husky/_) on npm install; until then, point git at the folder directly.
  if (!husky || !git(["config", "core.hooksPath"]).out) git(["config", "core.hooksPath", dir]);
  pass({ stage: "install", dir, hooks: Object.keys(want), replaced: blocked });
}

function commitMsg(file) {
  const m = readFileSync(resolve(ROOT, file), "utf8").split("\n")[0];
  if (!/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([\w./-]+\))?!?: \S|^(Merge|Revert|fixup!|squash!) /.test(m)) fail({ stage: "commit-msg", got: m.slice(0, 80), next: "type(scope): summary, e.g. fix(hooks): run tests once" });
  process.exit(0);
}

const [cmd, ...args] = process.argv.slice(2);
const cfg = config();
switch (cmd) {
  case "status": status(cfg); break;
  case "pull": pull(cfg); break;
  case "pre-commit": preCommit(cfg); break;
  case "commit-msg": commitMsg(args[0]); break;
  case "pre-push": prePush(cfg); break;
  case "check": pass({ stage: "check", ...fullChecks(cfg, "check", true) }); break;
  case "ci": pass({ stage: "ci", ...fullChecks(cfg, "ci", false) }); break;
  case "pr": pr(cfg, args); break;
  case "handoff": handoff(cfg, args); break;
  case "guard": guard(cfg, args[0]); break;
  case "stop": stopHook(cfg); break;
  case "edited": editedHook(cfg); break;
  case "stats": stats(); break;
  case "install": install(args); break;
  default: fail({ why: "commands: status pull check pr handoff stats install (hooks: pre-commit commit-msg pre-push guard ci)" });
}
