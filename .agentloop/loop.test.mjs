// Run: node --test .agentloop/loop.test.mjs   (offline; uses temp repos and stub agents)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(fileURLToPath(import.meta.url));
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(ENV, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });

const sh = (cwd, cmd, args, o = {}) => {
  const r = spawnSync(cmd, args, { cwd, env: { ...ENV, ...o.env }, encoding: "utf8", input: o.input ?? "" });
  return { code: r.status, all: `${r.stdout}${r.stderr}` };
};
// A bare "GitHub", a working clone with the loop installed, and a counter in the test command.
function repo() {
  const top = mkdtempSync(join(tmpdir(), "loop-"));
  const hub = join(top, "hub.git"), w = join(top, "w");
  sh(top, "git", ["init", "-q", "--bare", "-b", "main", hub]);
  sh(top, "git", ["init", "-q", "-b", "main", w]);
  mkdirSync(join(w, ".agentloop"));
  cpSync(join(SRC, "loop.mjs"), join(w, ".agentloop", "loop.mjs"));
  const count = join(top, "count");
  writeFileSync(join(top, "suite.mjs"), `import fs from "node:fs";fs.appendFileSync(${JSON.stringify(count)},"x");if(fs.existsSync("BROKEN")){console.log("boom");process.exit(3)}`);
  const cfg = JSON.parse(readFileSync(join(SRC, "loop.json"), "utf8"));
  cfg.base = "main";
  cfg.full = [{ id: "test", cmd: ["node", join(top, "suite.mjs")], timeoutSec: 30 }];
  cfg.agents["claude-haiku"] = ["node", join(top, "agent.mjs"), "{prompt}"];
  writeFileSync(join(w, ".agentloop", "loop.json"), JSON.stringify(cfg));
  writeFileSync(join(w, "a.txt"), "one\n");
  const g = (...a) => sh(w, "git", a);
  g("add", "-A"); g("commit", "-qm", "chore: init");
  g("remote", "add", "origin", hub); g("push", "-q", "-u", "origin", "main");
  assert.equal(sh(w, "node", [".agentloop/loop.mjs", "install"]).code, 0);
  g("add", "-A"); g("switch", "-qc", "feat/x"); g("commit", "-qm", "chore: hooks");
  const runs = () => { try { return readFileSync(count, "utf8").length; } catch { return 0; } };
  return { top, hub, w, g, runs, loop: (a, o) => sh(w, "node", [".agentloop/loop.mjs", ...a], o), put: (f, s) => writeFileSync(join(w, f), s) };
}

test("commit is fast: no full suite; push runs it once, then the cache answers", () => {
  const r = repo();
  r.put("a.txt", "two\n"); r.g("add", "-A");
  assert.equal(r.g("commit", "-m", "feat: two").code, 0);
  assert.equal(r.runs(), 0);
  assert.equal(r.g("push", "-q", "origin", "feat/x").code, 0);
  assert.equal(r.runs(), 1);
  assert.match(r.loop(["check"]).all, /"cached":true/);
  assert.equal(r.runs(), 1);
});

test("a new commit invalidates the cache; ci never uses it", () => {
  const r = repo();
  r.loop(["check"]); assert.equal(r.runs(), 1);
  r.loop(["ci"]); assert.equal(r.runs(), 2);
  r.put("a.txt", "three\n"); r.g("commit", "-qam", "feat: three");
  r.loop(["check"]); assert.equal(r.runs(), 3);
});

test("an optional tool that is missing is reported, a required one fails", () => {
  const r = repo();
  const f = join(r.w, ".agentloop", "loop.json"), cfg = JSON.parse(readFileSync(f, "utf8"));
  cfg.full = [{ id: "scan", cmd: ["no-such-tool"], optional: true }];
  writeFileSync(f, JSON.stringify(cfg));
  assert.match(r.loop(["check"]).all, /"skipped":\["scan"\]/);
  delete cfg.full[0].optional; writeFileSync(f, JSON.stringify(cfg));
  const required = r.loop(["check"]);
  assert.notEqual(required.code, 0); assert.match(required.all, /not installed/);
});

test("uncommitted files are never cached as a pass", () => {
  const r = repo();
  r.put("loose.txt", "x");
  assert.match(r.loop(["check"]).all, /not cached/);
  r.loop(["check"]);
  assert.equal(r.runs(), 2);
});

test("a push with uncommitted files is refused: they would be tested but not sent", () => {
  const r = repo();
  r.put("a.txt", "fix not committed\n");
  const p = r.g("push", "origin", "feat/x");
  assert.notEqual(p.code, 0); assert.match(p.all, /clean-tree/);
  assert.equal(r.runs(), 0);
});
test("a half-staged file is checked as staged, not as it looks on disk", () => {
  const r = repo();
  r.put("x.mjs", "const = ;\n"); r.g("add", "x.mjs"); r.put("x.mjs", "export const x = 1;\n");
  const c = r.g("commit", "-m", "feat: x");
  assert.notEqual(c.code, 0); assert.match(c.all, /node-syntax/);
});

test("same files, new commit: the suite runs again, because history is checked too", () => {
  const r = repo();
  r.loop(["check"]);
  r.g("commit", "-q", "--allow-empty", "-m", "chore: empty");
  r.loop(["check"]);
  assert.equal(r.runs(), 2);
});
test("a pass that skipped a tool is dropped once the tool is installed", { skip: process.platform === "win32" }, () => {
  const r = repo();
  const f = join(r.w, ".agentloop", "loop.json"), cfg = JSON.parse(readFileSync(f, "utf8"));
  cfg.full.push({ id: "scan", cmd: ["loop-scan"], optional: true });
  writeFileSync(f, JSON.stringify(cfg)); r.g("commit", "-q", "--no-verify", "-am", "chore: scan");
  r.loop(["check"]);
  assert.match(r.loop(["check"]).all, /"cached":true,"sec":0,"skipped":\["scan"\]/);
  const bin = join(r.top, "bin"); mkdirSync(bin);
  writeFileSync(join(bin, "loop-scan"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "loop-scan"), 0o755);
  assert.match(r.loop(["check"], { env: { PATH: `${bin}${delimiter}${process.env.PATH}` } }).all, /"cached":false/);
});
test("a tag cannot publish commits that were never pushed or tested", () => {
  const r = repo();
  r.g("tag", "ok", "origin/main");
  assert.equal(r.g("push", "origin", "ok").code, 0);
  assert.equal(r.runs(), 0);
  r.g("tag", "v1"); assert.equal(r.g("push", "origin", "v1").code, 0);
  assert.equal(r.runs(), 1);
  r.g("switch", "-qc", "feat/y"); r.g("commit", "-q", "--allow-empty", "-m", "chore: y"); r.g("tag", "v2"); r.g("switch", "-q", "feat/x");
  const p = r.g("push", "origin", "v2");
  assert.notEqual(p.code, 0); assert.match(p.all, /"check":"tag"/);
});
test("repo content rules block a line unless it is on the allow list", () => {
  const r = repo();
  const f = join(r.w, ".agentloop", "loop.json"), cfg = JSON.parse(readFileSync(f, "utf8"));
  cfg.content = [{ id: "email", match: "[\\w.]+@[\\w.]+", allow: "@example\\.com$" }];
  writeFileSync(f, JSON.stringify(cfg));
  r.put("a.txt", "hi me@example.com\n"); r.g("add", "a.txt");
  assert.equal(r.g("commit", "-m", "feat: ok").code, 0);
  r.put("a.txt", "hi me@example.com and a@" + "b.org\n"); r.g("add", "a.txt");
  const c = r.g("commit", "-m", "feat: no");
  assert.notEqual(c.code, 0); assert.match(c.all, /a\.txt:1 \[email\]/);
});

test("a failing suite blocks the push and reports compact JSON", () => {
  const r = repo();
  r.put("BROKEN", ""); r.g("add", "-A"); r.g("commit", "-qm", "feat: broken");
  const p = r.g("push", "origin", "feat/x");
  assert.notEqual(p.code, 0);
  assert.match(p.all, /"check":"test","exit":3.*boom/);
  assert.equal(sh(r.w, "git", ["ls-remote", "origin", "feat/x"]).all, "");
});

test("secrets are blocked by rule name and never printed", () => {
  const r = repo();
  const fake = "ghp_" + "a1B2".repeat(9);
  r.put("k.txt", `ok\nt=${fake}\n`); r.g("add", "-A");
  const c = r.g("commit", "-m", "feat: k");
  assert.notEqual(c.code, 0);
  assert.match(c.all, /k\.txt:2 \[github-token\]/);
  assert.ok(!c.all.includes(fake));
});

test(".env, merge markers, main commits and loose messages are blocked", () => {
  const r = repo();
  r.put(".env", "A=1"); r.g("add", "-f", ".env");
  assert.match(r.g("commit", "-m", "feat: e").all, /env-file/);
  r.g("rm", "-q", "--cached", "-f", ".env");
  r.put("a.txt", "<<<<<<< HEAD\n"); r.g("add", "a.txt");
  assert.match(r.g("commit", "-m", "feat: m").all, /merge-marker/);
  r.put("a.txt", "fine\n"); r.g("add", "a.txt");
  assert.match(r.g("commit", "-m", "stuff").all, /commit-msg/);
  r.g("stash", "-q"); r.g("switch", "-q", "main"); r.put("a.txt", "z\n"); r.g("add", "a.txt");
  const head = r.g("rev-parse", "HEAD").all;
  assert.ok(r.g("rev-parse", "--abbrev-ref", "HEAD").all.startsWith("main"));
  const c = r.loop(["pre-commit"]);
  assert.notEqual(c.code, 0); assert.match(c.all, /no commits on main/);
  assert.equal(r.g("rev-parse", "HEAD").all, head);
});

test("direct push to main is blocked", () => {
  const r = repo();
  const main = () => r.g("ls-remote", "origin", "main").all;
  const before = main(), p = r.g("push", "origin", "feat/x:main");
  assert.notEqual(p.code, 0); assert.match(p.all, /no direct pushes to main/);
  assert.equal(main(), before);
});

function moveMain(r, text) {
  const o = join(r.top, "other");
  sh(r.top, "git", ["clone", "-q", r.hub, o]);
  writeFileSync(join(o, "a.txt"), text);
  sh(o, "git", ["commit", "-qam", "feat: other"]); sh(o, "git", ["push", "-q", "origin", "main"]);
}
test("a conflict is caught before the suite runs, with the file named", () => {
  const r = repo();
  r.put("a.txt", "mine\n"); r.g("commit", "-qam", "feat: mine");
  moveMain(r, "theirs\n");
  const p = r.g("push", "origin", "feat/x");
  assert.match(p.all, /"check":"conflict","files":\["a.txt"\]/);
  assert.equal(r.runs(), 0);
  const head = r.g("rev-parse", "HEAD").all;
  assert.match(r.loop(["pull"]).all, /handoff simple/);
  assert.equal(r.g("rev-parse", "HEAD").all, head);
});
test("pull merges a clean base without rewriting history", () => {
  const r = repo();
  r.put("b.txt", "b\n"); r.g("add", "-A"); r.g("commit", "-qm", "feat: b");
  const before = r.g("rev-parse", "HEAD").all.trim();
  moveMain(r, "moved\n");
  assert.match(r.loop(["pull"]).all, /"merged":1/);
  assert.equal(r.g("merge-base", "--is-ancestor", before, "HEAD").code, 0);
});

test("guard blocks bypasses and leaves ordinary commands alone", () => {
  const r = repo();
  const claude = (c) => r.loop(["guard"], { input: JSON.stringify({ tool_input: { command: c } }) }).code;
  for (const c of ["git commit --no-verify -m x", "git commit -nm x", "git push -f origin feat/x", "git push --force-with-lease", "git push origin main", "git push origin HEAD:main", "git push origin +feat/x", "HUSKY=0 git commit -m x", 'HUSKY="0" git commit -m x', 'git commit "--no-verify" -m x', 'git push "--force" origin feat/x', "git push -uf origin feat/x", "git push -fu origin feat/x", "git commit -anm x", "git push --mirror", 'bash -c "git push -f"', "echo hi && (git push origin main)", "git \\\n push origin main", "git push origin 'HEAD:refs/heads/main'", "git -c core.hooksPath=/dev/null commit -m x", "cd a && git push origin main"]) assert.equal(claude(c), 2, c);
  for (const c of ["git commit -m 'fix: drop --no-verify and push main'", "git push -u origin feat/main-menu", "git push", "git log -n 5", "git commit -am 'x'", "git commit -m n -m '--no-verify'", 'git commit -m "say \\"git push -f\\""', "git commit -F notes.txt", "git push -o ci.skip origin feat/x", "echo 'git push -f'", "git commit -m --no-verify", "git fetch origin main", "npm run main"]) assert.equal(claude(c), 0, c);
  assert.match(r.loop(["guard", "cursor"], { input: JSON.stringify({ command: "git push -f" }) }).all, /"permission":"deny"/);
  assert.match(r.loop(["guard", "cursor"], { input: "not json" }).all, /"permission":"allow"/);
});

test("stop hook: failing work goes back to Claude once; passing work is cached", () => {
  const r = repo();
  const stop = (o = {}) => r.loop(["stop"], { input: JSON.stringify(o) });
  assert.equal(stop().code, 0); assert.equal(stop().code, 0);
  assert.equal(r.runs(), 1);
  r.put("BROKEN", "");
  const s = stop();
  assert.equal(s.code, 2); assert.match(s.all, /boom/);
  assert.equal(stop({ stop_hook_active: true }).code, 0);
});
test("edited hook: a syntax error is reported at once, other files are ignored", () => {
  const r = repo();
  const ed = (f) => r.loop(["edited"], { input: JSON.stringify({ tool_input: { file_path: f } }) });
  r.put("ok.mjs", "export const a = 1;\n"); r.put("bad.mjs", "const = ;\n");
  assert.equal(ed(join(r.w, "ok.mjs")).code, 0);
  assert.equal(ed(join(r.w, "bad.mjs")).code, 2);
  assert.equal(ed(join(r.top, "suite.mjs")).code, 0);
  assert.equal(ed("").code, 0);
});

test("handoff: preview by default, verified by the suite, not repeated", () => {
  const r = repo();
  const seen = join(r.top, "seen");
  writeFileSync(join(r.top, "agent.mjs"), `import fs from "node:fs";fs.appendFileSync(${JSON.stringify(seen)},process.argv[2]+"\\n==\\n");console.log(JSON.stringify({result:'{"status":"done"}'}))`);
  assert.match(r.loop(["handoff", "simple", "fix a", "a.txt"]).all, /repeat with --run/);
  assert.throws(() => readFileSync(seen));
  assert.match(r.loop(["handoff", "simple", "fix a", "a.txt", "--run"]).all, /"ok":true/);
  assert.match(readFileSync(seen, "utf8"), /"goal":"fix a"/);
  assert.match(r.loop(["handoff", "simple", "fix a", "a.txt", "--run"]).all, /already completed/);
  assert.equal(readFileSync(seen, "utf8").split("==").length, 2);
  r.put("a.txt", "changed again\n");
  assert.match(r.loop(["handoff", "simple", "fix a", "a.txt"]).all, /repeat with --run/);
  assert.match(r.loop(["handoff", "simple", "x", "nope.txt"]).all, /"missing":\["nope.txt"\]/);
});
test("handoff: agent says done but the suite fails, so it is not done", () => {
  const r = repo();
  writeFileSync(join(r.top, "agent.mjs"), `import fs from "node:fs";fs.writeFileSync("BROKEN","");console.log('{"status":"done"}')`);
  assert.notEqual(r.loop(["handoff", "simple", "break it", "--run"]).code, 0);
  assert.ok(!/already completed/.test(r.loop(["handoff", "simple", "break it"]).all));
});

test("handoff: blocked, silent, nested or duplicate runs are not successes", () => {
  const r = repo();
  const agent = (code) => writeFileSync(join(r.top, "agent.mjs"), code);
  const go = (env) => r.loop(["handoff", "simple", "job", "a.txt", "--run"], { env });
  agent(`console.log('{"status":"blocked"}')`);
  assert.match(go().all, /reported it is blocked/); assert.notEqual(go().code, 0);
  agent(`console.log("hello")`);
  assert.match(go().all, /did not report a result/);
  assert.match(go({ CURSOR_AGENT: "1" }).all, /already inside a Cursor agent/);
  const id = JSON.parse(r.loop(["handoff", "simple", "job", "a.txt"]).all).id;
  const lock = join(r.w, ".git", "agentloop", "handoff", `${id}.lock`);
  writeFileSync(lock, String(process.pid));
  assert.match(go().all, /already running/);
  writeFileSync(lock, "999999999"); agent(`console.log('{"status":"done"}')`);
  assert.equal(go().code, 0);
});

test("pr refuses above the open limit and reuses an existing PR", { skip: process.platform === "win32" }, () => {
  const r = repo();
  const bin = join(r.top, "bin"); mkdirSync(bin);
  const stub = (json) => { writeFileSync(join(bin, "gh"), `#!/bin/sh\n[ "$2" = list ] && echo '${json}' && exit 0\necho https://example.com/pr/9\n`); chmodSync(join(bin, "gh"), 0o755); };
  const env = { PATH: `${bin}${delimiter}${process.env.PATH}` };
  const p = (n, h) => ({ number: n, title: `t${n}`, headRefName: h });
  stub(JSON.stringify([p(1, "a"), p(2, "b"), p(3, "c")]));
  assert.match(r.loop(["pr"], { env }).all, /open-pr-limit/);
  stub(JSON.stringify([p(1, "a"), p(2, "b"), p(3, "feat/x")]));
  assert.match(r.loop(["pr"], { env }).all, /"existing":3/);
  stub("[]");
  assert.match(r.loop(["pr"], { env }).all, /pr\/9/);
});

test("install refuses to overwrite someone else's hooks", () => {
  const r = repo();
  r.put(".githooks/pre-push", "#!/bin/sh\necho mine\n");
  assert.match(r.loop(["install"]).all, /hooks already exist/);
  assert.match(r.loop(["install", "--replace"]).all, /"replaced":\["pre-push"\]/);
});
