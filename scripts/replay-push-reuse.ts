// SPDX-License-Identifier: MIT
/**
 * Offline measurement for DiffCI/core#470: how much CI test time would a passing local `verify` of the
 * exact pushed tree have covered, if CI trusted it?
 *
 * Run with:
 *   node --import tsx scripts/replay-push-reuse.ts --repo <checkout> --github <owner/name> \
 *     [--since 2026-11-05] [--window-since <date>] [--workflow ci.yml] [--max-job-calls 200] [--cache <dir>] [--out <report.json>]
 *
 * Reads `<git common dir>/diffci/outcomes.jsonl`, Git objects, and (read-only, paced, cached) the GitHub
 * Actions runs of `--workflow` for push events on main, plus the job/step timings of at most
 * `--max-job-calls` of those runs (every push since `--window-since` is timed on top of that budget). It never runs tests, repository commands or containers, never checks out
 * a tree and never writes under `--repo`.
 *
 * A push is the CI run's head commit; its range starts at the previous run's head. A push is *covered* when
 * an outcome with `verification: "passed"` and the same `tree_sha` as the pushed commit was produced before
 * the run was created. Covered CI test time is approximated per job: a full local run covers the root-suite
 * test step completely; a selective one covers `tests_selected / tests_available` of it; a CLI package job
 * is covered by `outside_suite_tests / CLI test files at that tree`. The "likely" figure counts a root-suite
 * step whole (CI plans the same range with the same planner) but keeps the CLI package share; the upper bound
 * counts the whole test time of every covered push.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const usage = "Usage: node --import tsx scripts/replay-push-reuse.ts --repo <checkout> --github <owner/name> [--since YYYY-MM-DD] [--window-since YYYY-MM-DD] [--workflow ci.yml] [--max-job-calls N] [--cache <dir>] [--out <report.json>]";
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "Cargo.lock", "go.sum", "poetry.lock", "uv.lock"]);
const TEST_STEP = /^(?:Test\b|Run npm (?:run )?test\b)/;
const PACKAGE_JOB = /^CLI package\b/;
const REBASE_WINDOW_MS = 24 * 3600 * 1000;

interface Outcome {
  produced_at: string;
  t: number;
  diffci_version?: string;
  node_version?: string;
  scope?: string;
  base_sha?: string;
  head_sha?: string;
  tree_sha: string;
  verification: string;
  selection: string;
  tests_selected: number;
  tests_available: number;
  outside_suite_tests?: string[];
  fallback_reasons?: string[];
}

interface Run {
  id: number;
  head_sha: string;
  created_at: string;
  conclusion: string | null;
}

interface StepTime {
  job: string;
  step: string;
  ms: number;
  package: boolean;
  os: string;
  node?: number;
}

type Category =
  | "covered"
  | "same tree, only failed/blocked verifies"
  | "rebased after verify (main moved)"
  | "changed after the last passing verify"
  | "merged on GitHub (pull request)"
  | "no verify near the push (no hook run)";

interface PushRow {
  run: number;
  head: string;
  created_at: string;
  commits: number;
  lockfile_change: boolean;
  category: Category;
  source?: { produced_at: string; scope?: string; selection: string; fraction: number; package_fraction: number; diffci_version?: string; published_version?: string; node_major?: number; full_fallback_reasons?: string[] };
  test_ms?: number;
  covered_ms?: number;
  covered_upper_ms?: number;
  covered_node_ms?: number;
  covered_node_os_ms?: number;
  covered_likely_ms?: number;
  covered_likely_node_ms?: number;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function git(repo: string, args: readonly string[], input?: string): string {
  return execFileSync("git", [...args], { cwd: repo, encoding: "utf8", windowsHide: true, stdio: ["pipe", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
}

function tryGit(repo: string, args: readonly string[]): string | undefined {
  try {
    return git(repo, args).trim();
  } catch {
    return undefined;
  }
}

function gh(path: string): unknown {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const body = execFileSync("gh", ["api", path], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
      sleep(400);
      return JSON.parse(body);
    } catch (error) {
      if (attempt >= 3) throw error;
      sleep(5000 * attempt);
    }
  }
}

function cached<T>(cache: string | undefined, name: string, load: () => T): T {
  if (!cache) return load();
  const file = join(cache, name);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as T;
  const value = load();
  writeFileSync(file, JSON.stringify(value), "utf8");
  return value;
}

function loadOutcomes(repo: string): Outcome[] {
  const common = resolve(repo, git(repo, ["rev-parse", "--git-common-dir"]).trim());
  const file = join(common, "diffci", "outcomes.jsonl");
  const rows: Outcome[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as Outcome & { schema?: string };
    if (row.schema !== "diffci.outcome.v1" || typeof row.tree_sha !== "string") continue;
    rows.push({ ...row, t: Date.parse(row.produced_at) });
  }
  return rows.sort((a, b) => a.t - b.t);
}

function loadRuns(github: string, workflow: string, since: string, cache?: string): Run[] {
  return cached(cache, `runs-${github.replace("/", "_")}-${workflow}-${since}.json`, () => {
    const runs: Run[] = [];
    for (let page = 1; ; page += 1) {
      const body = gh(`repos/${github}/actions/workflows/${workflow}/runs?event=push&branch=main&created=>=${since}&per_page=100&page=${page}`) as { workflow_runs: Run[] };
      for (const r of body.workflow_runs) runs.push({ id: r.id, head_sha: r.head_sha, created_at: r.created_at, conclusion: r.conclusion });
      if (body.workflow_runs.length < 100) break;
    }
    return runs;
  });
}

function loadSteps(github: string, run: number, cache?: string): StepTime[] {
  return cached(cache, `jobs-${github.replace("/", "_")}-${run}.json`, () => {
    const body = gh(`repos/${github}/actions/runs/${run}/jobs?per_page=100`) as { jobs: { name: string; labels?: string[]; steps?: { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null }[] }[] };
    const out: StepTime[] = [];
    for (const job of body.jobs) {
      for (const step of job.steps ?? []) {
        if (!TEST_STEP.test(step.name) || step.conclusion === "skipped" || !step.started_at || !step.completed_at) continue;
        const ms = Date.parse(step.completed_at) - Date.parse(step.started_at);
        const node = /,\s*(\d+)\)/.exec(job.name)?.[1];
        out.push({ job: job.name, step: step.name, ms: Math.max(0, ms), package: PACKAGE_JOB.test(job.name), os: /windows/i.test(job.name) ? "windows" : "linux", ...(node ? { node: Number(node) } : {}) });
      }
    }
    return out;
  });
}

function publishedVersions(repo: string): { t: number; version: string }[] {
  const out = tryGit(repo, ["for-each-ref", "--sort=creatordate", "--format=%(refname:short) %(creatordate:iso-strict)", "refs/tags"]) ?? "";
  return out.split("\n").map((l) => /^v(\d+\.\d+\.\d+) (\S+)$/.exec(l.trim())).filter((m): m is RegExpExecArray => m !== null).map((m) => ({ version: m[1]!, t: Date.parse(m[2]!) }));
}

export function replayPushReuse(opts: { repo: string; github: string; since: string; windowSince?: string; workflow: string; maxJobCalls: number; cache?: string }) {
  const { repo, github, since, windowSince, workflow, maxJobCalls, cache } = opts;
  if (cache) mkdirSync(cache, { recursive: true });
  const outcomes = loadOutcomes(repo);
  const passes = outcomes.filter((o) => o.verification === "passed");
  const versions = publishedVersions(repo);
  const runsRaw = loadRuns(github, workflow, since, cache);
  const seen = new Set<string>();
  const runs = runsRaw.slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).filter((r) => (seen.has(r.head_sha) ? false : (seen.add(r.head_sha), true)));

  const treeOf = new Map<string, string | undefined>();
  const tree = (rev: string) => {
    if (!treeOf.has(rev)) treeOf.set(rev, tryGit(repo, ["rev-parse", `${rev}^{tree}`]));
    return treeOf.get(rev);
  };
  const patchIds = new Map<string, string | undefined>();
  const patchId = (a: string, b: string) => {
    const key = `${a}..${b}`;
    if (!patchIds.has(key)) {
      let id: string | undefined;
      try {
        const diff = git(repo, ["diff", "--no-ext-diff", "--no-color", a, b]);
        id = diff ? git(repo, ["patch-id", "--stable"], diff).trim().split(/\s+/)[0] : "empty";
      } catch {
        id = undefined;
      }
      patchIds.set(key, id);
    }
    return patchIds.get(key);
  };
  const pinnedCli = (rev: string): string | undefined => {
    try {
      const pkg = JSON.parse(git(repo, ["show", `${rev}:package.json`])) as Record<string, Record<string, string> | undefined>;
      const pin = pkg.devDependencies?.["@diffci.com/diffci"] ?? pkg.dependencies?.["@diffci.com/diffci"];
      return pin && /^\d+\.\d+\.\d+$/.test(pin) ? pin : undefined;
    } catch {
      return undefined;
    }
  };
  const cliTestCount = (rev: string) => (tryGit(repo, ["ls-tree", "-r", "--name-only", rev, "packages/diffci-cli/tests"]) ?? "").split("\n").filter((p) => p.endsWith(".test.ts")).length;

  const rows: PushRow[] = [];
  let totalCommits = 0;
  let coveredCommits = 0;
  let prev: string | undefined;
  for (const run of runs) {
    const createdAt = Date.parse(run.created_at);
    const head = run.head_sha;
    const headTree = tree(head);
    let base = prev && tryGit(repo, ["merge-base", "--is-ancestor", prev, head]) !== undefined ? prev : `${head}^`;
    if (!tree(base)) base = head;
    prev = head;
    const commits = (tryGit(repo, ["rev-list", `${base}..${head}`]) ?? "").split("\n").filter(Boolean);
    totalCommits += commits.length;
    for (const c of commits) if (passes.some((o) => o.tree_sha === tree(c) && o.t < createdAt)) coveredCommits += 1;
    const names = (tryGit(repo, ["diff", "--name-only", base, head]) ?? "").split("\n").filter(Boolean);
    const lockfileChange = names.some((p) => LOCKFILES.has(p.split("/").pop()!) && !/(?:^|\/)(?:tests?|fixtures?)\//.test(p));
    const row: PushRow = { run: run.id, head, created_at: run.created_at, commits: commits.length, lockfile_change: lockfileChange, category: "no verify near the push (no hook run)" };

    const exact = passes.filter((o) => o.tree_sha === headTree && o.t < createdAt);
    if (exact.length > 0) {
      const frac = (o: Outcome) => (o.selection === "full" ? 1 : o.tests_available > 0 ? o.tests_selected / o.tests_available : 0);
      const best = exact.reduce((a, b) => (frac(b) >= frac(a) ? b : a));
      const cli = cliTestCount(head);
      // The CLI CI would run: the repository's exact pin of @diffci.com/diffci at the pushed commit, else the
      // newest vX.Y.Z tag of this repository created before the push (Core runs its published release).
      const published = pinnedCli(head) ?? versions.filter((v) => v.t <= createdAt).pop()?.version;
      const nodeMajor = best.node_version ? Number(best.node_version.split(".")[0]) : undefined;
      row.category = "covered";
      row.source = {
        produced_at: best.produced_at,
        ...(best.scope ? { scope: best.scope } : {}),
        selection: best.selection,
        fraction: frac(best),
        package_fraction: cli > 0 ? Math.min(1, (best.outside_suite_tests?.length ?? 0) / cli) : 0,
        ...(best.diffci_version ? { diffci_version: best.diffci_version } : {}),
        ...(published ? { published_version: published } : {}),
        ...(nodeMajor ? { node_major: nodeMajor } : {}),
        ...(best.selection === "full" ? { full_fallback_reasons: best.fallback_reasons ?? [] } : {}),
      };
    } else if (outcomes.some((o) => o.tree_sha === headTree && o.t < createdAt)) {
      row.category = "same tree, only failed/blocked verifies";
    } else {
      // GitHub commits a pull request's merge, squash or rebase itself: nobody's local hook ran on that tree.
      const committer = tryGit(repo, ["log", "-1", "--format=%ce", head]) ?? "";
      if (committer === "noreply@github.com") {
        row.category = "merged on GitHub (pull request)";
      } else {
        const recent = passes.filter((o) => o.t < createdAt && createdAt - o.t <= REBASE_WINDOW_MS);
        if (recent.length > 0) {
          const pushed = patchId(base, head);
          const rebased = pushed !== undefined && recent.some((o) => o.base_sha && o.base_sha !== base && patchId(o.base_sha, o.tree_sha) === pushed);
          row.category = rebased ? "rebased after verify (main moved)" : "changed after the last passing verify";
        }
      }
    }
    rows.push(row);
  }

  // Job timings: every covered push and every push in the window, then an evenly spaced sample of the
  // rest, up to maxJobCalls in total outside the window.
  const inWindow = (r: PushRow) => windowSince !== undefined && r.created_at >= windowSince;
  const covered = rows.filter((r) => r.category === "covered");
  const rest = rows.filter((r) => r.category !== "covered" && !inWindow(r));
  const budget = Math.max(0, maxJobCalls - covered.filter((r) => !inWindow(r)).length);
  const sampled = budget === 0 ? [] : rest.filter((_, i) => rest.length <= budget || Math.floor((i * budget) / rest.length) !== Math.floor(((i - 1) * budget) / rest.length));
  for (const row of [...covered, ...rows.filter((r) => r.category !== "covered" && inWindow(r)), ...sampled]) {
    const steps = loadSteps(github, row.run, cache);
    row.test_ms = steps.reduce((s, x) => s + x.ms, 0);
    if (row.category !== "covered" || !row.source) continue;
    const share = (x: StepTime) => (x.package ? row.source!.package_fraction : row.source!.fraction);
    const nodeOk = (x: StepTime) => (x.node === undefined ? row.source!.node_major === 24 : x.node === row.source!.node_major);
    row.covered_ms = steps.reduce((s, x) => s + x.ms * share(x), 0);
    row.covered_upper_ms = row.test_ms;
    row.covered_node_ms = steps.filter(nodeOk).reduce((s, x) => s + x.ms * share(x), 0);
    row.covered_node_os_ms = steps.filter((x) => nodeOk(x) && x.os === "windows").reduce((s, x) => s + x.ms * share(x), 0);
    // Likely: CI plans the same pushed range with the same planner, so its root-suite selection is the
    // local one; a CLI package job always runs that package's whole suite, so only its share counts.
    const likely = (x: StepTime) => (x.package ? row.source!.package_fraction : row.source!.selection === "none" ? 0 : 1);
    row.covered_likely_ms = steps.reduce((s, x) => s + x.ms * likely(x), 0);
    row.covered_likely_node_ms = steps.filter(nodeOk).reduce((s, x) => s + x.ms * likely(x), 0);
  }

  return {
    schema: "diffci.push-reuse-replay.v1",
    github,
    since,
    workflow,
    outcomes: outcomes.length,
    passing_outcomes: passes.length,
    commits: totalCommits,
    commits_with_exact_tree_pass: coveredCommits,
    job_calls: rows.filter((r) => r.test_ms !== undefined).length,
    all: summarize(rows),
    ...(windowSince ? { window_since: windowSince, window: summarize(rows.filter(inWindow)) } : {}),
    rows,
  };
}

/** Totals for a set of pushes. Uncovered pushes without timings are estimated at the mean of the timed ones. */
function summarize(rows: readonly PushRow[]) {
  const covered = rows.filter((r) => r.category === "covered");
  const rest = rows.filter((r) => r.category !== "covered");
  const timedRest = rest.filter((r) => r.test_ms !== undefined);
  const restMean = timedRest.length ? timedRest.reduce((s, r) => s + r.test_ms!, 0) / timedRest.length : 0;
  const coveredTest = covered.reduce((s, r) => s + (r.test_ms ?? 0), 0);
  const estTotal = coveredTest + restMean * rest.length;
  const sum = (key: "covered_ms" | "covered_upper_ms" | "covered_node_ms" | "covered_node_os_ms" | "covered_likely_ms" | "covered_likely_node_ms", filter: (r: PushRow) => boolean = () => true) => covered.filter(filter).reduce((s, r) => s + (r[key] ?? 0), 0);
  const pct = (ms: number) => (estTotal > 0 ? Math.round((ms / estTotal) * 10000) / 100 : 0);
  const notFull = (r: PushRow) => r.source?.selection !== "full";
  const noLock = (r: PushRow) => !r.lockfile_change;
  const sameVersion = (r: PushRow) => !!r.source?.diffci_version && r.source.diffci_version === r.source.published_version;
  const categories: Record<string, number> = {};
  for (const r of rows) categories[r.category] = (categories[r.category] ?? 0) + 1;
  return {
    pushes: rows.length,
    commits: rows.reduce((s, r) => s + r.commits, 0),
    pushes_covered: covered.length,
    pushes_covered_same_published_version: covered.filter(sameVersion).length,
    pushes_covered_full: covered.filter((r) => !notFull(r)).length,
    pushes_covered_lockfile_change: covered.filter((r) => r.lockfile_change).length,
    categories,
    timed_uncovered_runs: timedRest.length,
    uncovered_mean_test_ms: Math.round(restMean),
    covered_mean_test_ms: covered.length ? Math.round(coveredTest / covered.length) : 0,
    est_total_ci_test_ms: Math.round(estTotal),
    covered_ms: Math.round(sum("covered_ms")),
    covered_pct: pct(sum("covered_ms")),
    covered_upper_pct: pct(sum("covered_upper_ms")),
    covered_same_node_pct: pct(sum("covered_node_ms")),
    covered_same_node_and_os_pct: pct(sum("covered_node_os_ms")),
    covered_excluding_full_fallback_pct: pct(sum("covered_ms", notFull)),
    covered_excluding_lockfile_change_pct: pct(sum("covered_ms", noLock)),
    covered_same_published_version_pct: pct(sum("covered_ms", sameVersion)),
    covered_strict_pct: pct(sum("covered_node_ms", (r) => notFull(r) && noLock(r) && sameVersion(r))),
    covered_likely_pct: pct(sum("covered_likely_ms")),
    covered_likely_same_node_pct: pct(sum("covered_likely_node_ms")),
    covered_likely_strict_pct: pct(sum("covered_likely_node_ms", (r) => noLock(r) && sameVersion(r))),
  };
}

function main(args: readonly string[]): void {
  const opts: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${usage}\n`);
      return;
    }
    const m = /^--(repo|github|since|window-since|workflow|max-job-calls|cache|out)$/.exec(arg);
    const value = args[i + 1];
    if (!m || opts[m[1]!] !== undefined || !value || value.startsWith("--")) throw new Error(`Unsupported, repeated or empty argument: ${arg}\n${usage}`);
    opts[m[1]!] = value;
    i += 1;
  }
  if (!opts.repo || !opts.github || !/^[\w.-]+\/[\w.-]+$/.test(opts.github)) throw new Error(usage);
  const report = replayPushReuse({
    repo: resolve(opts.repo),
    github: opts.github,
    since: opts.since ?? "2026-11-05",
    ...(opts["window-since"] ? { windowSince: opts["window-since"] } : {}),
    workflow: opts.workflow ?? "ci.yml",
    maxJobCalls: Number(opts["max-job-calls"] ?? 200),
    ...(opts.cache ? { cache: resolve(opts.cache) } : {}),
  });
  const body = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.out) writeFileSync(resolve(opts.out), body, "utf8");
  else process.stdout.write(body);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
