// Run: node --test .agentloop/merge.test.mjs   (pure logic, offline)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { askComment, decide, normalise, plan } from "./merge.mjs";

const cfg = { ...JSON.parse(readFileSync(new URL("./loop.json", import.meta.url), "utf8")).merge, ladder: ["copilot", "cursor", "claude"] };
const NOW = Date.parse("2026-12-27T08:00:00Z"), H = 3600e3, ALL = ["copilot", "cursor", "claude"];
const green = { validate: "pass", hygiene: "pass", gitleaks: "pass" };
const red = { ...green, validate: "fail" };
const mk = (o = {}) => ({ number: 1, draft: false, fork: false, mergeable: "MERGEABLE", state: "CLEAN", sha: "aaa", labels: ["automerge"], ownerLabelled: true, files: ["scripts/x.sh"], filesTruncated: false, unresolved: 0, checks: green, notes: [], ...o });
const go = (o, agents = ALL) => decide(mk(o), cfg, NOW, agents);
const rerun = { kind: "rerun", agent: "none", sha: "aaa", at: NOW - H };
const tried = (agent, sha = "aaa", h = 1) => ({ kind: "attempt", agent, sha, at: NOW - h * H });

test("nothing happens without the owner's label, docs included", () => {
  assert.equal(go({ labels: [] }).action, "skip");
  assert.equal(go({ labels: [], checks: red }).action, "skip");
  assert.equal(go({ labels: [], files: ["docs/a.md"] }).action, "skip");
  assert.equal(go({ labels: [], files: [] }).action, "skip");
});
test("a label added by anyone but the owner is not an approval", () => {
  assert.equal(go({ ownerLabelled: false }).action, "skip");
});
test("a skipped required check is not a pass", () => {
  assert.equal(go({ checks: { ...green, validate: "skipped" } }).action, "ask");
});
test("lists that were cut short go to the owner, never to a merge", () => {
  assert.equal(go({ truncated: true }).action, "ask");
});
test("a running security check holds the merge even when required checks are green", () => {
  assert.equal(go({ checks: { ...green, CodeQL: "pending" } }).action, "wait");
});
test("open review threads never use the Claude run, which cannot read them", () => {
  assert.equal(go({ unresolved: 2 }, ["claude"]).action, "ask");
  assert.equal(go({ unresolved: 2 }).agent, "copilot");
});
test("forks, drafts and stop labels are never touched", () => {
  for (const o of [{ draft: true }, { fork: true }, { labels: ["automerge", "needs-dt"] }, { labels: ["automerge", "blocked"] }, { labels: ["automerge", "blocked:auth"] }, { labels: ["automerge", "no-auto-fix"] }]) assert.equal(go(o).action, "skip");
});
test("workflow, hook and gate changes always go to the owner", () => {
  for (const f of [".github/workflows/ci.yml", ".husky/pre-push", ".agentloop/loop.json", ".claude/settings.json", ".cursor/hooks.json", "scripts/check-hygiene.sh", "scripts/validate.sh", "package.json"]) assert.equal(go({ files: ["a.sh", f] }).action, "ask", f);
  assert.equal(go({ filesTruncated: true }).action, "ask");
});
test("merges only when every required check reported success", () => {
  assert.equal(go().action, "merge");
  assert.equal(go({ checks: {} }).action, "wait");
  assert.equal(go({ checks: { validate: "pass", hygiene: "pass" } }).action, "wait");
  assert.equal(go({ checks: { ...green, validate: "pending" } }).action, "wait");
  assert.equal(go({ mergeable: "UNKNOWN" }).action, "wait");
  assert.equal(go({ state: "BEHIND" }).action, "update");
  assert.equal(go({ state: "UNSTABLE" }).action, "wait");
  assert.equal(go({ state: "BLOCKED" }).action, "ask");
  assert.notEqual(go({ unresolved: 1 }).action, "merge");
  assert.notEqual(go({ checks: { ...green, CodeQL: "fail" } }).action, "merge");
});
test("free re-run comes before any agent, once per commit", () => {
  assert.equal(go({ checks: red }).action, "rerun");
  assert.equal(go({ checks: red, notes: [rerun] }).agent, "copilot");
  assert.equal(go({ checks: red, sha: "bbb", notes: [rerun] }).action, "rerun");
});
test("ladder: copilot, cursor, claude, then the owner; one try each", () => {
  const f = (...notes) => go({ checks: red, notes: [rerun, ...notes] });
  assert.equal(f(tried("copilot")).action, "wait");
  assert.equal(f(tried("copilot", "aaa", 7)).agent, "cursor");
  assert.equal(f(tried("copilot", "aaa", 20), tried("cursor", "aaa", 7)).agent, "claude");
  assert.equal(f(tried("copilot", "aaa", 30), tried("cursor", "aaa", 20), tried("claude", "aaa", 7)).action, "ask");
  assert.equal(f(tried("copilot", "old", 1)).agent, "cursor");
  assert.equal(go({ checks: red, notes: [rerun, tried("copilot", "aaa", 7), tried("cursor", "aaa", 7)] }, ["copilot", "cursor"]).action, "ask");
});
test("conflicts skip the re-run and say so in the request", () => {
  const d = go({ mergeable: "CONFLICTING", state: "DIRTY", checks: {} });
  assert.equal(d.agent, "copilot");
  assert.match(askComment("copilot", d, "main"), /^@copilot Merge `main` into this branch/);
});
test("checks that never ran on an agent commit are surfaced, not merged", () => {
  assert.equal(go({ sha: "bbb", checks: {}, notes: [tried("copilot", "aaa", 7)] }).action, "ask");
  assert.equal(go({ sha: "bbb", checks: {}, notes: [tried("copilot", "aaa", 1)] }).action, "wait");
});
test("a pass merges one PR and starts at most one agent", () => {
  const p = (n, o) => mk({ number: n, ...o });
  const bad = { checks: red, notes: [rerun] };
  const a = plan([p(1), p(2), p(3, { state: "BEHIND" }), p(4, bad), p(5, bad)], cfg, NOW, ALL).acts;
  assert.deepEqual(a.map((x) => [x.pr.number, x.action]), [[1, "merge"], [4, "fix"]]);
  const b = plan([p(4, { checks: red, notes: [rerun, tried("copilot")] }), p(5, bad)], cfg, NOW, ALL).acts;
  assert.deepEqual(b, []);
});
test("only the token owner's markers count; the newest run of a check wins", () => {
  const body = "<!-- agentloop:attempt agent=copilot sha=aaa -->";
  const n = {
    number: 1, isDraft: false, isCrossRepository: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "aaa", headRefName: "x", changedFiles: 1,
    labels: { nodes: [] }, files: { nodes: [{ path: "a" }] }, reviewThreads: { nodes: [{ isResolved: false }] },
    comments: { nodes: [{ author: { login: "stranger" }, body, createdAt: "2026-12-27T00:00:00Z" }, { author: { login: "me" }, body, createdAt: "2026-12-27T00:00:00Z" }, { author: null, body, createdAt: "2026-12-27T00:00:00Z" }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
      { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-27T02:00:00Z", detailsUrl: "https://github.com/o/r/actions/runs/22/job/1" },
      { __typename: "CheckRun", name: "validate", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-27T01:00:00Z", detailsUrl: "https://github.com/o/r/actions/runs/11/job/1" },
      { __typename: "CheckRun", name: "gitleaks", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-27T01:00:00Z" },
      { __typename: "CheckRun", name: "state", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-27T01:00:00Z" },
      { __typename: "CheckRun", name: "hygiene", status: "IN_PROGRESS", conclusion: null, startedAt: "2026-12-27T01:00:00Z" },
    ] } } } }] },
  };
  const p = normalise(n, ["me"], cfg);
  assert.equal(p.ownerLabelled, false);
  assert.equal(p.notes.length, 1);
  assert.deepEqual(p.checks, { validate: "pass", gitleaks: "fail", state: "pass", hygiene: "pending" });
  assert.equal(p.runs.validate, "22");
  assert.equal(p.unresolved, 1);
  assert.equal(p.truncated, false);
  const ctx = n.commits.nodes[0].commit.statusCheckRollup.contexts;
  ctx.nodes.push({ __typename: "CheckRun", name: "validate", status: "QUEUED", conclusion: null, startedAt: null });
  ctx.pageInfo = { hasNextPage: true };
  ctx.nodes.push({ __typename: "CheckRun", name: "hygiene", status: "COMPLETED", conclusion: "SKIPPED", startedAt: "2026-12-27T05:00:00Z" });
  const ev = (who) => ({ actor: { login: who }, label: { name: "automerge" } });
  n.timelineItems = { nodes: [ev("me"), ev("bot")] };
  assert.equal(normalise(n, ["me"], cfg).ownerLabelled, false);
  n.timelineItems.nodes.push(ev("me"));
  const q = normalise(n, ["me"], cfg);
  assert.equal(q.ownerLabelled, true);
  assert.equal(q.checks.hygiene, "skipped");
  assert.equal(q.checks.validate, "pending");
  assert.equal(q.truncated, true);
});
