#!/usr/bin/env node
// Merge queue for one repo: free fixes first, one agent at a time, merge when green.
// decide() is pure and tested. Nothing here calls a model.
// Env: GH_TOKEN (user token), GITHUB_REPOSITORY, HAS_CLAUDE=true|false, DRY_RUN=true|false
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOUR = 3600e3;
const MARK = /<!-- agentloop:(rerun|attempt) agent=(\S+) sha=([0-9a-f]+) -->/;

// pr: {number, draft, fork, mergeable, state, sha, labels[], files[], filesTruncated, unresolved,
//      checks: {name: "pass"|"fail"|"pending"}, notes: [{kind, agent, sha, at}], autoMerge}
export function decide(pr, cfg, now, agents) {
  const has = (l) => pr.labels.includes(l);
  const no = (why) => ({ action: "skip", why });
  if (pr.draft || pr.fork) return no("draft or fork");
  const stop = pr.labels.find((l) => cfg.stopLabels.some((s) => l === s || l.startsWith(`${s}:`)));
  if (stop) return no(`label ${stop}`);
  if (!has(cfg.label)) return no(`no ${cfg.label} label`);
  if (!pr.ownerLabelled) return no(`${cfg.label} was not added by the owner`);
  const locked = pr.files.find((f) => cfg.protected.some((r) => new RegExp(r).test(f)));
  if (locked || pr.filesTruncated) return { action: "ask", why: `touches ${locked ?? "more than 100 files"}: owner merges this one` };

  if (pr.truncated) return { action: "ask", why: "too many checks or review threads to read in full" };

  const req = cfg.required.map((n) => pr.checks[n] ?? "missing");
  const failing = Object.entries(pr.checks).filter(([, s]) => s === "fail").map(([n]) => n);
  const tries = pr.notes.filter((n) => n.kind === "attempt");
  const last = tries.at(-1);
  const waited = last ? now - last.at : Infinity;
  const conflict = pr.mergeable === "CONFLICTING";

  if (!conflict && req.includes("skipped")) return { action: "ask", why: "a required check was skipped, so nothing proves it ran" };
  if (pr.mergeable === "UNKNOWN") return { action: "wait", why: "GitHub is still working out mergeability" };
  if (!conflict && req.includes("pending")) return { action: "wait", why: "checks running" };
  if (!conflict && !failing.length && req.includes("missing")) {
    if (last && waited > cfg.waitHours * HOUR) return { action: "ask", why: "checks never ran on the agent's commit: approve the waiting workflow runs" };
    return { action: "wait", why: "required checks have not reported" };
  }
  if (!conflict && !failing.length && !pr.unresolved) {
    if (Object.values(pr.checks).includes("pending")) return { action: "wait", why: "other checks still running" };
    if (pr.state === "BEHIND") return { action: "update", why: "green but behind the base branch" };
    if (["CLEAN", "HAS_HOOKS"].includes(pr.state)) return { action: "merge", why: "green, up to date, no open threads" };
    if (pr.state === "UNSTABLE") return { action: "wait", why: "other checks still running" };
    return { action: "ask", why: `checks are green but GitHub reports ${pr.state}` };
  }

  // Something needs fixing. Free options first.
  if (failing.length && !conflict && !pr.notes.some((n) => n.kind === "rerun" && n.sha === pr.sha)) return { action: "rerun", why: `re-run once: ${failing.join(", ")}` };
  if (last && last.sha === pr.sha && waited < cfg.waitHours * HOUR) return { action: "wait", why: `${last.agent} is working on it` };
  // The Claude job repairs conflicts and tests; it does not read review comments.
  const threadsOnly = !conflict && !failing.length;
  const next = cfg.ladder.filter((a) => agents.includes(a) && !(threadsOnly && a === "claude")).find((a) => !tries.some((t) => t.agent === a));
  if (!next) return { action: "ask", why: tries.length ? `tried ${tries.map((t) => t.agent).join(", ")}` : "no agent is set up" };
  const problem = conflict ? "merge conflicts with the base branch" : failing.length ? `failing checks: ${failing.join(", ")}` : `${pr.unresolved} unresolved review thread(s)`;
  return { action: "fix", agent: next, conflict, problem, why: problem };
}

// One change per pass: a merge makes every other branch out of date, so more would be wasted runs.
export function plan(prs, cfg, now, agents) {
  const all = prs.map((pr) => ({ pr, ...decide(pr, cfg, now, agents) }));
  const busy = prs.some((pr) => pr.notes.some((n) => n.kind === "attempt" && n.sha === pr.sha && now - n.at < cfg.waitHours * HOUR));
  const acts = all.filter((d) => d.action === "ask" || d.action === "rerun");
  const lead = all.find((d) => d.action === "merge") ?? all.find((d) => d.action === "update");
  if (lead) acts.push(lead);
  const fix = !busy && all.find((d) => d.action === "fix");
  if (fix) acts.push(fix);
  return { all, acts };
}

export function askComment(agent, d, base) {
  const job = d.conflict ? `Merge \`${base}\` into this branch and resolve the conflicts, keeping the intent of both sides.` : `Fix this and nothing else: ${d.problem}.`;
  return `@${agent} ${job} Keep the diff small. Do not edit workflows, hooks or tests to make a check pass. Done means \`node .agentloop/loop.mjs check\` prints \`"ok":true\`. Push to this branch; do not open a new pull request.`;
}

/* ---- GitHub side ---- */
function gh(args, input) {
  const r = spawnSync("gh", args, { encoding: "utf8", input, maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${r.stderr.trim().slice(0, 300)}`);
  return r.stdout;
}
const QUERY = `query($o:String!,$r:String!){repository(owner:$o,name:$r){pullRequests(states:OPEN,first:50,orderBy:{field:CREATED_AT,direction:ASC}){nodes{
 number isDraft isCrossRepository mergeable mergeStateStatus headRefOid headRefName changedFiles autoMergeRequest{enabledAt}
 labels(first:50){nodes{name}} files(first:100){nodes{path}} reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}
 timelineItems(itemTypes:LABELED_EVENT,last:100){nodes{... on LabeledEvent{actor{login} label{name}}}}
 comments(last:100){nodes{author{login} body createdAt}}
 commits(last:1){nodes{commit{statusCheckRollup{contexts(first:100){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{name status conclusion startedAt detailsUrl} ... on StatusContext{context state createdAt}}}}}}}}}}}`;

export function normalise(n, trusted, { required, label }) {
  const checks = {}, runs = {}, seen = {};
  for (const c of n.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []) {
    const name = c.name ?? c.context, at = Date.parse(c.startedAt ?? c.createdAt) || Infinity; // queued runs have no start time yet: newest
    if (seen[name] > at) continue;
    seen[name] = at;
    const done = c.__typename === "CheckRun" ? (c.status === "COMPLETED" ? c.conclusion : "PENDING") : c.state;
    // A cancelled run never finishes by itself: re-run it if it is required, ignore it otherwise.
    const cancelled = done === "CANCELLED" ? (required.includes(name) ? "fail" : "pass") : null;
    const unproven = required.includes(name) && ["NEUTRAL", "SKIPPED"].includes(done) ? "skipped" : null;
    checks[name] = cancelled ?? unproven ?? (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(done) ? "pass" : ["PENDING", "EXPECTED", null].includes(done) ? "pending" : "fail");
    runs[name] = /actions\/runs\/(\d+)/.exec(c.detailsUrl ?? "")?.[1];
  }
  return {
    number: n.number, draft: n.isDraft, fork: n.isCrossRepository, mergeable: n.mergeable, state: n.mergeStateStatus,
    sha: n.headRefOid, ref: n.headRefName, labels: n.labels.nodes.map((l) => l.name), files: n.files.nodes.map((f) => f.path),
    filesTruncated: n.changedFiles > n.files.nodes.length, unresolved: n.reviewThreads.nodes.filter((t) => !t.isResolved).length,
    ownerLabelled: trusted.includes((n.timelineItems?.nodes ?? []).filter((e) => e.label?.name === label).at(-1)?.actor?.login),
    truncated: !!(n.reviewThreads.pageInfo?.hasNextPage || n.commits.nodes[0]?.commit.statusCheckRollup?.contexts.pageInfo?.hasNextPage),
    checks, runs, autoMerge: !!n.autoMergeRequest,
    notes: n.comments.nodes.filter((c) => trusted.includes(c.author?.login)).flatMap((c) => {
      const m = MARK.exec(c.body);
      return m ? [{ kind: m[1], agent: m[2], sha: m[3], at: Date.parse(c.createdAt) }] : [];
    }),
  };
}

// `merge.mjs protected < file-list` prints protected paths and exits 1 if there are any.
function protectedPaths() {
  const cfg = JSON.parse(readFileSync(new URL("./loop.json", import.meta.url), "utf8")).merge;
  const hit = readFileSync(0, "utf8").split("\n").filter((f) => f && cfg.protected.some((r) => new RegExp(r).test(f)));
  if (hit.length) console.log(hit.join("\n"));
  process.exitCode = hit.length ? 1 : 0;
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const loop = JSON.parse(readFileSync(join(here, "loop.json"), "utf8"));
  const cfg = loop.merge, repo = process.env.GITHUB_REPOSITORY, dry = process.env.DRY_RUN === "true";
  const [o, r] = repo.split("/");
  const me = JSON.parse(gh(["api", "user"])).login;
  const agents = cfg.ladder.filter((a) => a !== "claude" || process.env.HAS_CLAUDE === "true");
  const data = JSON.parse(gh(["api", "graphql", "-f", `query=${QUERY}`, "-f", `o=${o}`, "-f", `r=${r}`]));
  const prs = data.data.repository.pullRequests.nodes.map((n) => normalise(n, [me], cfg));
  const { all, acts } = plan(prs, cfg, Date.now(), agents);
  const R = ["--repo", repo];
  const comment = (n, body) => gh(["pr", "comment", String(n), ...R, "--body-file", "-"], body);
  const mark = (kind, agent, sha) => `\n\n<!-- agentloop:${kind} agent=${agent} sha=${sha} -->`;
  const log = [];
  for (const a of acts) {
    const n = String(a.pr.number);
    log.push({ pr: a.pr.number, action: a.action, agent: a.agent, why: a.why });
    if (dry) continue;
    try {
      if (a.action === "merge") gh(["pr", "merge", n, ...R, "--squash", "--match-head-commit", a.pr.sha]);
      if (a.action === "update") gh(["pr", "update-branch", n, ...R]);
      if (a.action === "ask") gh(["pr", "edit", n, ...R, "--add-label", "needs-dt"]), comment(n, `Automation stopped here: ${a.why}.`);
      if (a.action === "rerun") {
        const ids = new Set(Object.entries(a.pr.checks).filter(([, s]) => s === "fail").map(([k]) => a.pr.runs[k]).filter(Boolean));
        // Marked only after GitHub accepts it, so a failed request can be tried again.
        for (const id of ids) gh(["run", "rerun", id, ...R, "--failed"]);
        comment(n, `Re-running the failed checks once before asking an agent.${mark("rerun", "none", a.pr.sha)}`);
      }
      if (a.action === "fix") {
        if (a.agent === "claude") gh(["workflow", "run", "agentloop-repair.yml", ...R, "-f", `ref=${a.pr.ref}`, "-f", `sha=${a.pr.sha}`]);
        const text = a.agent === "claude" ? `Trying a small Claude run for this: ${a.problem}.` : askComment(a.agent, a, loop.base);
        comment(n, text + mark("attempt", a.agent, a.pr.sha));
      }
    } catch (e) { log.at(-1).error = e.message; process.exitCode = 1; }
  }
  console.log(JSON.stringify({ dry, open: prs.length, acted: log }));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, ["| PR | Decision | Why |", "|---|---|---|", ...all.map((d) => `| #${d.pr.number} | ${d.action}${d.agent ? ` (${d.agent})` : ""} | ${d.why} |`)].join("\n") + "\n");
}
if (process.argv[1] === fileURLToPath(import.meta.url)) process.argv[2] === "protected" ? protectedPaths() : main();
