import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { detectAgentFromEnvironment } from "./agent-identity.js";
import type { SelectionReason } from "./report.js";
import type { TestFileResult } from "./test-results.js";
import type { VerificationReport } from "./verify.js";

/**
 * The local outcome log (2026-11-05).
 *
 * WHY. Every verify run decides what to run and then learns what happened. Kept, those pairs are the
 * training data for ranking tests and the only way to measure misses over time; they cannot be
 * reconstructed afterwards. Receipts were written only when asked for (`--out`) and dropped otherwise.
 *
 * WHAT. One JSON line per `diffci verify`, appended to `<git common dir>/diffci/outcomes.jsonl`: inside
 * `.git`, so it is never committed, never an untracked file that changes the next snapshot, and shared
 * by every worktree of the repository. It holds the plan (selection, reasons, checks), the result, the
 * durations and the failing tests. Nothing is sent anywhere. `--no-log` or DIFFCI_OUTCOME_LOG=0 skip it.
 */

export const OUTCOME_SCHEMA = "diffci.outcome.v1" as const;

export interface OutcomeRecord {
  schema: typeof OUTCOME_SCHEMA;
  produced_at: string;
  diffci_version?: string;
  agent?: string;
  scope: VerificationReport["scope"];
  base_sha: string;
  head_sha?: string;
  /** The verified tree; runs on the same tree verified the same content. */
  tree_sha: string;
  verification: VerificationReport["verification"];
  /** Why a blocked run could not vouch for its result (2026-11-23): blocked runs were otherwise undiagnosable. */
  reason?: string;
  selection: VerificationReport["selection"];
  tests_selected: number;
  tests_available: number;
  selected_tests?: string[];
  /** Affected tests outside the full suite that the run also ran (2026-11-26), so reuse can tell it covered them. */
  outside_suite_tests?: string[];
  selection_reasons?: Record<string, SelectionReason>;
  fallback_reasons: string[];
  analysis_ms?: number;
  tests_ms?: number;
  exit_code?: number | null;
  failing_tests?: string[];
  checks?: Array<{ id: string; decision: string; status: string; wall_ms?: number; command?: string }>;
  /** The test command as run, and the Node version it ran under (2026-11-06). */
  command?: string;
  node_version?: string;
  /** Each test file's result and duration, where the runner showed them (test-results.ts, 2026-11-06). */
  test_results?: TestFileResult[];
  /** A selected run's cost next to the full suite's (run-cost.ts, 2026-11-28). */
  cost?: VerificationReport["cost"];
  /** Time spent waiting for another verify in this repository (verify-queue.ts), kept out of tests_ms. */
  queued_ms?: number;
  /** When this run ran nothing and reused an earlier pass: that run's `produced_at` (reusablePass). */
  reused_from?: string;
}

export function outcomeRecord(report: VerificationReport, env: Record<string, string | undefined> = {}): OutcomeRecord {
  const agent = detectAgentFromEnvironment(env);
  return {
    schema: OUTCOME_SCHEMA,
    produced_at: report.produced_at,
    ...(report.diffci_version ? { diffci_version: report.diffci_version } : {}),
    ...(agent ? { agent } : {}),
    scope: report.scope,
    base_sha: report.commit_range?.base_sha ?? report.snapshot.base_sha,
    ...(report.commit_range ? { head_sha: report.commit_range.head_sha } : {}),
    tree_sha: report.snapshot.before_tree_sha,
    verification: report.verification,
    ...(report.verification === "blocked" && report.reason ? { reason: report.reason.slice(0, 500) } : {}),
    selection: report.selection,
    tests_selected: report.tests_selected,
    tests_available: report.tests_available,
    ...(report.selected_tests ? { selected_tests: report.selected_tests } : {}),
    ...(report.outside_suite_tests?.length ? { outside_suite_tests: report.outside_suite_tests } : {}),
    ...(report.selection_reasons ? { selection_reasons: report.selection_reasons } : {}),
    fallback_reasons: report.analysis.fallback_reasons,
    ...(report.analysis.duration_ms !== undefined ? { analysis_ms: report.analysis.duration_ms } : {}),
    ...(report.execution ? { tests_ms: report.execution.wallMs, exit_code: report.execution.exitCode } : {}),
    ...(report.execution?.failingTests?.length ? { failing_tests: report.execution.failingTests } : {}),
    ...(report.checks ? { checks: report.checks.map((check) => ({ id: check.id, decision: check.decision, status: check.status, ...(check.wall_ms !== undefined ? { wall_ms: check.wall_ms } : {}), command: check.command })) } : {}),
    ...(report.command ? { command: report.commands?.join(" && ") ?? report.command } : {}),
    node_version: process.versions.node,
    ...(report.execution?.testResults?.length ? { test_results: report.execution.testResults } : {}),
    ...(report.reused_from ? { reused_from: report.reused_from.produced_at } : {}),
    ...(report.cost ? { cost: report.cost } : {}),
    ...(report.queue ? { queued_ms: report.queue.queued_ms } : {}),
  };
}

/** What a verify run is about to execute, for reusablePass. */
export interface ReuseQuery {
  tree_sha: string;
  diffci_version: string;
  node_version: string;
  selection: "selected" | "full";
  selected_tests: readonly string[];
  /** The command this run would execute, and the repository's full test command. */
  command: string;
  full_command?: string;
  /** The gate checks this run would execute (decision RUN or NARROWED), with their exact commands. */
  checks: ReadonlyArray<{ id: string; command: string }>;
  /** Affected tests outside the full suite this run would also run; only a pass that ran each covers it. */
  outside_tests?: readonly string[];
}

/**
 * Result reuse by tree (2026-11-06), the idea of Turborepo's and Bazel's caches applied to a verify run.
 *
 * WHY. Agents re-run verify on a tree that has not changed since the last pass: after a commit, after a
 * rebase that changed nothing, from a second worktree. Running the same tests on the same bytes again
 * learns nothing.
 *
 * WHAT. The newest earlier run that passed on the same tree, under the same Node version (any DiffCI version
 * since 2026-12-11: what must run is this run's own decision), and
 * that covers what this run would execute: a full run of the same full command, or a selected run whose
 * tests include every test selected now. Every gate check this run would execute must have passed in it
 * with the identical command, so a check narrowed to other files does not count. Affected tests outside the
 * full suite must each have run in it too (no full command runs them). Only passes are reused;
 * a reused run is never itself a source. The tree covers the lockfile but not node_modules, so a changed
 * install with an unchanged lockfile is the one thing reuse cannot see; `--no-reuse` runs everything.
 */
export function reusablePass(records: readonly OutcomeRecord[], query: ReuseQuery): OutcomeRecord | undefined {
  const cover = treeCover(records, query);
  return cover && cover.uncoveredOutside.length === 0 && cover.uncoveredChecks.length === 0 ? cover.main : undefined;
}

/** What the passes of one exact tree cover of a run (treeCover). */
export interface TreeCover {
  /** The newest pass that ran this run's tests: its full command, or every test it selects. */
  main: OutcomeRecord;
  /** Outside-suite tests and gate checks that no pass of the tree ran. */
  uncoveredOutside: string[];
  uncoveredChecks: Array<{ id: string; command: string }>;
}

/**
 * The passes of `query`'s exact tree taken together (2026-12-12). Each pass is evidence of what passed on these
 * bytes, so a test or check any of them passed is covered, not only one the run that covers the suite passed.
 * Requiring a single run to cover everything made Core's v0 push rerun all 142 test files after a full pass of
 * the same tree, for want of four CLI tests outside the full command. verify runs only what is left.
 */
export function treeCover(records: readonly OutcomeRecord[], query: ReuseQuery): TreeCover | undefined {
  // Any DiffCI version (2026-12-11): this run's own analysis decides what must run, and the earlier run is
  // evidence of what passed on these exact bytes. Requiring the same version reran a release's whole suite
  // when @latest moved between pushing the release commit and pushing its tags. Node still has to match.
  const passes = records.filter((run) => !run.reused_from && run.verification === "passed" && run.tree_sha === query.tree_sha
    && run.node_version === query.node_version);
  let main: OutcomeRecord | undefined;
  for (let index = passes.length - 1; index >= 0 && !main; index -= 1) {
    const run = passes[index]!;
    const tests = run.selection === "full"
      ? run.command !== undefined && ranCommand(run.command, query.selection === "full" ? query.command : query.full_command)
      : run.selection === "selected" && query.selection === "selected" && run.selected_tests !== undefined
        && query.selected_tests.every((test) => run.selected_tests!.includes(test));
    if (tests) main = run;
  }
  if (!main) return undefined;
  const ranOutside = new Set(passes.flatMap((run) => run.outside_suite_tests ?? []));
  const passedChecks = new Set(passes.flatMap((run) => (run.checks ?? []).filter((check) => check.status === "passed" && check.command)
    .map((check) => `${check.id}\n${check.command}`)));
  return {
    main,
    uncoveredOutside: (query.outside_tests ?? []).filter((test) => !ranOutside.has(test)),
    uncoveredChecks: query.checks.filter((check) => !passedChecks.has(`${check.id}\n${check.command}`)).map((check) => ({ ...check })),
  };
}

/**
 * Whether a passing run whose `&&`-chained command was `recorded` ran `command` in full. A full run records
 * its first pass too (the tests the graph found, run before the suite: `<first pass> && npm test`) while
 * the next run asks about `npm test` alone, so an exact match never reused a full pass (2026-11-27). A
 * passing chain ran every part, so the command as a contiguous run of its parts is enough.
 */
function ranCommand(recorded: string, command: string | undefined): boolean {
  return command !== undefined && command !== "" && ` && ${recorded} && `.includes(` && ${command} && `);
}

/** `<git common dir>/diffci/outcomes.jsonl`, or undefined outside a Git repository. */
export function outcomeLogPath(repoPath: string): string | undefined {
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return join(resolve(repoPath, common), "diffci", "outcomes.jsonl");
  } catch {
    return undefined;
  }
}

/** Appends the run to the log. Best effort: a log that cannot be written never fails verification. */
export function appendOutcome(repoPath: string, report: VerificationReport, env: Record<string, string | undefined>): string | undefined {
  if (env.DIFFCI_OUTCOME_LOG === "0") return undefined;
  const path = outcomeLogPath(repoPath);
  if (!path) return undefined;
  try {
    mkdirSync(join(path, ".."), { recursive: true });
    appendFileSync(path, `${JSON.stringify(outcomeRecord(report, env))}\n`, "utf8");
    return path;
  } catch {
    return undefined;
  }
}

/** Every well-formed record in the log, oldest first; malformed lines are skipped. */
export function readOutcomes(path: string): OutcomeRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      const record = JSON.parse(line) as OutcomeRecord;
      return record.schema === OUTCOME_SCHEMA ? [record] : [];
    } catch {
      return [];
    }
  });
}

/**
 * Failures caught before push (2026-11-23).
 *
 * WHY. A verify that fails and a later one that passes on the same base is a broken change fixed before it
 * left the machine: the red build it would have caused never ran. Daily usage counts cannot show that, since
 * three retries of one change look like three failures.
 *
 * WHAT. The failed runs on the same base since its last pass, newest first, within a day of this run; blocked
 * runs neither count nor end the streak. Computed from the local log only, so usage counting sends just the
 * count and the seconds from the first failure, never the base or the change.
 */
export interface VerifyStreak {
  /** Failed runs on this base since its last pass. */
  failedBefore: number;
  /** Seconds from the first of those failures to this run. */
  sinceFirstFailureSeconds?: number;
}

export const STREAK_WINDOW_MS = 24 * 60 * 60 * 1000;

export function verifyStreak(records: readonly OutcomeRecord[], current: { base_sha: string; produced_at: string }): VerifyStreak {
  const now = Date.parse(current.produced_at);
  let failedBefore = 0;
  let first: number | undefined;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const run = records[index]!;
    const at = Date.parse(run.produced_at);
    if (!Number.isFinite(at) || !(now - at <= STREAK_WINDOW_MS)) break;
    if (run.base_sha !== current.base_sha) continue;
    if (run.verification === "passed") break;
    if (run.verification === "failed") { failedBefore += 1; first = at; }
  }
  return { failedBefore,
    ...(first !== undefined && now >= first ? { sinceFirstFailureSeconds: Math.round((now - first) / 1000) } : {}) };
}

/**
 * A selected run that passed and a later full run of the same tree that failed: the selection left out
 * something that fails. Possible, not proven - a flaky test fails the same way - so it is reported as
 * a lead. Misses on CI full runs are classified by `diffci enforce-misses`.
 */
export interface PossibleMiss {
  tree_sha: string;
  selected_at: string;
  full_at: string;
  failing_tests: string[];
}

export interface OutcomeSummary {
  runs: number;
  passed: number;
  failed: number;
  blocked: number;
  selected: number;
  full: number;
  /** Median wall time of the test command, by selection. */
  median_selected_ms?: number;
  median_full_ms?: number;
  top_fallback_reasons: Array<{ reason: string; runs: number }>;
  agents: Record<string, number>;
  possible_misses: PossibleMiss[];
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

export function summarizeOutcomes(records: readonly OutcomeRecord[]): OutcomeSummary {
  const fallback = new Map<string, number>();
  for (const record of records) {
    if (record.selection !== "full") continue;
    for (const reason of new Set(record.fallback_reasons)) fallback.set(reason, (fallback.get(reason) ?? 0) + 1);
  }
  const agents: Record<string, number> = {};
  for (const record of records) agents[record.agent ?? "none"] = (agents[record.agent ?? "none"] ?? 0) + 1;
  const possible_misses: PossibleMiss[] = [];
  records.forEach((full, index) => {
    if (full.selection !== "full" || full.verification !== "failed") return;
    const earlier = records.slice(0, index).reverse().find((run) => run.tree_sha === full.tree_sha && run.selection === "selected" && run.verification === "passed");
    if (earlier) possible_misses.push({ tree_sha: full.tree_sha, selected_at: earlier.produced_at, full_at: full.produced_at, failing_tests: full.failing_tests ?? [] });
  });
  const ms = (selection: OutcomeRecord["selection"]) => records.filter((r) => r.selection === selection && r.tests_ms !== undefined).map((r) => r.tests_ms!);
  const medianSelected = median(ms("selected"));
  const medianFull = median(ms("full"));
  return {
    runs: records.length,
    passed: records.filter((r) => r.verification === "passed").length,
    failed: records.filter((r) => r.verification === "failed").length,
    blocked: records.filter((r) => r.verification === "blocked").length,
    selected: records.filter((r) => r.selection === "selected").length,
    full: records.filter((r) => r.selection === "full").length,
    ...(medianSelected !== undefined ? { median_selected_ms: medianSelected } : {}),
    ...(medianFull !== undefined ? { median_full_ms: medianFull } : {}),
    top_fallback_reasons: [...fallback].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([reason, runs]) => ({ reason, runs })),
    agents,
    possible_misses,
  };
}

export function formatOutcomeSummary(summary: OutcomeSummary, path: string): string {
  const seconds = (value: number | undefined) => value === undefined ? "-" : `${(value / 1000).toFixed(1)}s`;
  const lines = [
    `DiffCI outcomes: ${summary.runs} verify run(s) in ${path}`,
    `  results: ${summary.passed} passed, ${summary.failed} failed, ${summary.blocked} blocked`,
    `  selection: ${summary.selected} selected (median tests ${seconds(summary.median_selected_ms)}), ${summary.full} full (median ${seconds(summary.median_full_ms)})`,
    `  agents: ${Object.entries(summary.agents).map(([agent, runs]) => `${agent} ${runs}`).join(", ") || "-"}`,
  ];
  if (summary.top_fallback_reasons.length) {
    lines.push("  top full-run reasons:");
    for (const { reason, runs } of summary.top_fallback_reasons) lines.push(`    ${runs}x ${reason}`);
  }
  lines.push(`  possible misses: ${summary.possible_misses.length}`);
  for (const miss of summary.possible_misses) {
    lines.push(`    tree ${miss.tree_sha.slice(0, 12)}: selected run passed ${miss.selected_at}, full run failed ${miss.full_at}${miss.failing_tests.length ? ` (${miss.failing_tests.slice(0, 3).join(", ")})` : ""}`);
  }
  return lines.join("\n");
}
