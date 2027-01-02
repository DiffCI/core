// SPDX-License-Identifier: MIT
// Fails when DiffCI narrows a real commit less than it used to, or stops selecting a test it used to select.
//
// LobeHub went from 38 of 40 commits narrowed (CLI 0.3.31) to 19, 11 and then 0 (0.3.109) while every test here
// passed: each release was correct on its own fixtures, and nobody replayed the repository in between. This script
// plans the pinned public commits in scripts/selection-baseline.json with the engine in this checkout and compares
// every plan with the recorded one. It clones, reads and plans. It runs no code from a target; `prepare` only downloads Go or Cargo modules.
//
// A plan is worse when it was SELECTIVE and now runs everything, selects clearly more tests, or fails. It is narrower
// when it leaves out any test it used to select, which is either an improvement or a missed test: the run prints the
// names and fails until someone has checked them. Both are recorded with `accept`, which needs a reason.
//
// A commit with an `edit` is a known bug: the edit is applied to `base`, and the tests in `mustRun` failed on it in a
// full run. A plan that leaves one of them out is a miss. No reason makes that acceptable.
//
// Usage:
//   node scripts/selection-regression.mjs matrix                          shards for the workflow, as JSON
//   node scripts/selection-regression.mjs run --cli <cli.js> --repo <owner/name> [--shard i/n] --out <file>
//   node scripts/selection-regression.mjs accept --results <dir> [--because "<why plans changed>"]
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BASELINE = join(dirname(fileURLToPath(import.meta.url)), "selection-baseline.json");
/** LobeHub takes about three minutes a commit; small shards keep the whole check near 15 minutes. */
const COMMITS_PER_SHARD = 4;
/** A plan may grow by this much before it counts: an engine fix often adds a few tests it used to miss. */
const allowedTests = (selected) => selected + Math.max(5, Math.ceil(selected * 0.1));

/** @param {{ repositories: Array<{ repo: string, commits: unknown[] }> }} baseline */
export function shardMatrix(baseline) {
  return baseline.repositories.flatMap(({ repo, commits }) => {
    const shards = Math.ceil(commits.length / COMMITS_PER_SHARD);
    return Array.from({ length: shards }, (_, index) => ({ repo, shard: `${index + 1}/${shards}` }));
  });
}

/** One pinned plan. Several known bugs can share a commit. */
const keyOf = (repo, { sha, edit }) => `${repo} ${sha}${edit ? ` ${edit.path}:${edit.start}` : ""}`;
const nameOf = ({ sha, edit }) => `${sha.slice(0, 12)}${edit ? ` with a bug in ${edit.path}` : ""}`;

/** Recorded tests are 8 hex digits a path, in one string: 25,000 paths would be megabytes. */
const HASH = 8;
export const hashOf = (path) => createHash("sha256").update(path).digest("hex").slice(0, HASH);
export const packTests = (tests) => tests.map(hashOf).sort().join("");

/** What the gate compares, from one `diffci observe --json` report. A plan that runs everything selects every test. */
export function planOf(report) {
  const result = report?.status === "OBSERVED" ? report.result : undefined;
  if (!result) return { mode: "FAILED", selected: 0, total: 0, tests: [], reasons: [report?.reason ?? "no observation report"] };
  const total = result.totalTestCount;
  return { mode: result.mode, selected: result.mode === "FULL" ? total : result.selectedTests.length, total, tests: result.mode === "FULL" ? [] : [...result.selectedTests].sort(), reasons: result.mode === "FULL" ? result.fallbackReasons.slice(0, 3) : [] };
}

/** How many recorded tests the plan leaves out. */
export function droppedTests(recorded, plan) {
  if (plan.mode !== "SELECTIVE") return 0;
  if (recorded.mode === "FULL") return Math.max(0, plan.total - plan.selected);
  // Counts are all there is until `accept` has recorded the names.
  if (recorded.tests === undefined) return Math.max(0, recorded.selected - plan.selected);
  const now = new Set(plan.tests.map(hashOf));
  return (recorded.tests.match(new RegExp(`.{${HASH}}`, "g")) ?? []).filter((hash) => !now.has(hash)).length;
}

/** How a plan differs from the recorded one: missed, worse, narrower, or the same. Only the same passes. */
export function comparePlan(recorded, plan) {
  if (plan.mode === "FAILED") return { verdict: "worse", why: "the observation failed" };
  if (plan.mode === "SELECTIVE" && recorded.mustRun) {
    const missed = recorded.mustRun.filter((test) => !plan.tests.includes(test));
    if (missed.length) return { verdict: "missed", why: `leaves out ${missed.length} tests this bug breaks: ${missed.slice(0, 5).join(", ")}` };
  }
  if (recorded.mode === "SELECTIVE" && plan.mode === "FULL") return { verdict: "worse", why: "was narrowed, now runs everything" };
  const dropped = droppedTests(recorded, plan);
  if (recorded.mode === "FULL" && plan.mode === "SELECTIVE") return { verdict: "narrower", why: `ran everything, now leaves out ${dropped} tests` };
  if (recorded.mode === "FULL") return { verdict: "same", why: "" };
  if (plan.selected > allowedTests(recorded.selected)) return { verdict: "worse", why: `selects ${plan.selected} tests, was ${recorded.selected}` };
  if (dropped) return { verdict: "narrower", why: `leaves out ${dropped} tests it used to select (${plan.selected} selected, was ${recorded.selected})` };
  return { verdict: "same", why: "" };
}

/** The baseline after `results`. Throws on a missed test, and when a plan changed and no reason was given. */
export function acceptResults(baseline, results, because) {
  const byCommit = new Map(results.map((result) => [keyOf(result.repo, result), result]));
  const unexplained = [];
  const repositories = baseline.repositories.map((target) => ({
    ...target,
    commits: target.commits.map((commit) => {
      const result = byCommit.get(keyOf(target.repo, commit));
      if (!result) return commit;
      if (result.plan.mode === "FAILED") throw new Error(`${target.repo} ${nameOf(commit)}: a failed observation cannot be a baseline.`);
      const { verdict, why } = comparePlan(commit, result.plan);
      if (verdict === "missed") throw new Error(`${target.repo} ${nameOf(commit)}: ${why}. A missed test cannot be a baseline; fix the engine.`);
      if (verdict !== "same" && !because) unexplained.push(`${target.repo} ${nameOf(commit)}: ${why}`);
      const reason = verdict !== "same" ? because : result.plan.mode === commit.mode ? commit.because : undefined;
      const { sha, base, edit, mustRun } = commit, { mode, selected, total, tests } = result.plan;
      return { sha, base, ...(edit ? { edit, mustRun } : {}), mode, selected, total, ...(reason ? { because: reason } : {}), ...(mode === "SELECTIVE" ? { tests: packTests(tests) } : {}) };
    }),
  }));
  if (unexplained.length) throw new Error(`These plans changed. Fix the engine, or pass --because with the reason they are right:\n${unexplained.join("\n")}`);
  return { ...baseline, repositories };
}

const readBaseline = () => JSON.parse(readFileSync(BASELINE, "utf8"));
const option = (name) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : undefined; };
const required = (name) => option(name) ?? (() => { throw new Error(`--${name} is required`); })();

/** The packages an install links into the root node_modules: each root `workspace:` dependency and its folder. */
export function workspaceLinks(rootManifest, manifests) {
  const requests = { ...rootManifest.dependencies, ...rootManifest.devDependencies, ...rootManifest.optionalDependencies };
  const folders = new Map(manifests.filter(({ name, folder }) => name && folder).map(({ name, folder }) => [name, folder]));
  return Object.entries(requests).filter(([name, request]) => String(request).startsWith("workspace:") && folders.has(name)).map(([name]) => ({ name, folder: folders.get(name) }));
}

/**
 * Links those packages without installing anything. LobeHub's apps/cli sits outside the pnpm workspace and finds
 * @lobechat/local-file-shell/shell only through the root node_modules: without the link every commit that reaches it
 * runs everything, which hid a regression of CLI 0.3.113.
 */
function linkWorkspacePackages(checkout) {
  rmSync(join(checkout, "node_modules"), { recursive: true, force: true });
  const read = (file) => { try { return JSON.parse(readFileSync(join(checkout, file), "utf8")); } catch { return {}; } };
  const files = execFileSync("git", ["-C", checkout, "ls-files", "package.json", "*/package.json"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const manifests = files.map((file) => ({ name: read(file).name, folder: dirname(file) === "." ? "" : dirname(file) }));
  for (const { name, folder } of workspaceLinks(read("package.json"), manifests)) {
    const link = join(checkout, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(checkout, folder), link, "dir");
  }
}

/** Commits a known bug on top of `commit.sha` and returns that commit. Only the file named by the edit changes. */
function applyEdit(checkout, { path, start, before, after }) {
  const file = join(checkout, path), text = readFileSync(file, "utf8");
  if (text.slice(start, start + before.length) !== before) throw new Error(`${path} does not hold ${JSON.stringify(before)} at ${start}`);
  writeFileSync(file, text.slice(0, start) + after + text.slice(start + before.length));
  const git = (...args) => execFileSync("git", ["-C", checkout, "-c", "user.name=diffci", "-c", "user.email=diffci@localhost", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  git("commit", "-q", "-m", "known bug", "--", path);
  return git("rev-parse", "HEAD").trim();
}

function run() {
  const cli = resolve(required("cli")), repo = required("repo"), out = required("out");
  const [index, count] = (option("shard") ?? "1/1").split("/").map(Number);
  const target = readBaseline().repositories.find((entry) => entry.repo === repo);
  if (!target) throw new Error(`${repo} is not in scripts/selection-baseline.json`);
  const commits = target.commits.filter((_, position) => position % count === index - 1);
  const checkout = join(mkdtempSync(join(tmpdir(), "diffci-selection-")), "target");
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { stdio: ["ignore", "ignore", "inherit"] });
  execFileSync("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", "--single-branch", "--branch", target.branch, `https://github.com/${repo}.git`, checkout], { stdio: "inherit" });

  const results = [];
  for (const commit of commits) {
    git("fetch", "-q", "--filter=blob:none", "origin", commit.sha, commit.base);
    git("checkout", "-q", "--force", "--detach", commit.sha);
    const head = commit.edit ? applyEdit(checkout, commit.edit) : commit.sha;
    linkWorkspacePackages(checkout);
    // Go and Cargo metadata resolve offline, so their modules must be present. Downloading them runs no target code.
    if (target.prepare) execFileSync(target.prepare[0], target.prepare.slice(1), { cwd: checkout, stdio: ["ignore", "ignore", "inherit"] });
    const started = Date.now();
    const observed = spawnSync(process.execPath, [cli, "observe", "--no-send", "--repo", checkout, "--base", commit.base, "--head", head, "--json"],
      { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, DO_NOT_TRACK: "1" } });
    let report;
    try { report = JSON.parse(observed.stdout); } catch { report = undefined; }
    const plan = planOf(report);
    const result = { repo, sha: commit.sha, ...(commit.edit ? { edit: commit.edit } : {}), seconds: Math.round((Date.now() - started) / 1000), plan, ...comparePlan(commit, plan) };
    results.push(result);
    console.log(`${result.verdict.padEnd(8)} ${repo} ${nameOf(commit)} ${plan.mode} ${plan.selected}/${plan.total} in ${result.seconds}s${result.why ? ` (${result.why})` : ""}`);
    for (const reason of plan.reasons) console.log(`         ${reason}`);
    if (result.verdict === "narrower" && commit.tests) {
      // The baseline holds hashes, so the names come from the checkout.
      const recorded = new Set(commit.tests.match(new RegExp(`.{${HASH}}`, "g"))), now = new Set(plan.tests);
      const names = execFileSync("git", ["-C", checkout, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 }).split("\0").filter((path) => path && recorded.has(hashOf(path)) && !now.has(path));
      result.dropped = names;
      for (const name of names.slice(0, 50)) console.log(`         no longer selected: ${name}`);
      if (names.length > 50) console.log(`         and ${names.length - 50} more, in the uploaded results`);
    }
  }
  writeFileSync(out, `${JSON.stringify(results, null, 1)}\n`);

  const cell = (text) => text.replaceAll("|", "\\|").replaceAll("\n", " ").slice(0, 300);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [`### ${repo}`, "", "| Commit | Plan | Tests | Against the baseline | Why it runs everything |", "|---|---|---|---|---|",
      ...results.map(({ sha, edit, plan, verdict, why }) => `| ${nameOf({ sha, edit })} | ${plan.mode} | ${plan.selected} of ${plan.total} | ${verdict}${why ? `: ${why}` : ""} | ${cell(plan.reasons.join("; "))} |`), "", ""].join("\n"));
  }
  const having = (verdict) => results.filter((result) => result.verdict === verdict).length;
  if (having("missed")) console.error(`::error::DiffCI misses tests that fail on ${having("missed")} known bugs in ${repo}. This is a wrong selection: fix the engine.`);
  if (having("worse")) console.error(`::error::DiffCI narrows ${having("worse")} of ${results.length} ${repo} commits less than before. Fix the engine, or record an intended change with selection-regression.mjs accept --because.`);
  if (having("narrower")) console.error(`::error::DiffCI leaves out tests it used to select on ${having("narrower")} of ${results.length} ${repo} commits. Check that none of them can be affected, then record it with selection-regression.mjs accept --because.`);
  if (results.some(({ verdict }) => verdict !== "same")) process.exitCode = 1;
}

function accept() {
  const directory = required("results");
  const results = readdirSync(directory, { recursive: true }).map(String).filter((file) => file.endsWith(".json"))
    .flatMap((file) => JSON.parse(readFileSync(join(directory, file), "utf8")));
  writeFileSync(BASELINE, `${JSON.stringify(acceptResults(readBaseline(), results, option("because")), null, 1)}\n`);
  console.log(`Recorded ${results.length} plans in scripts/selection-baseline.json`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === "matrix") console.log(JSON.stringify(shardMatrix(readBaseline())));
  else if (command === "run") run();
  else if (command === "accept") accept();
  else throw new Error("Usage: node scripts/selection-regression.mjs matrix | run | accept (see the top of this file)");
}
