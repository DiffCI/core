import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { commandSpecToString, nodeTestGlobForPath } from "@diffci.com/core/planner/test-command";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";

import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import { appendToCommand, batchCommand, measureCommands, orderCommand, splitCommand, subsetCommand } from "./command-batches.js";
import { collectCompanionFindings, formatCompanionFinding, type CompanionFinding } from "./companion-findings.js";
import { coverageAdditions, readCoverageMap } from "./coverage-map.js";
import { baselineCapReason, baselineRerunLimitMs, checkAtBaseline, compareWithBaseline, type CheckBaseline, type FailureBaseline } from "./failure-baseline.js";
import type { CheckOutput } from "./check-output.js";
import type { SignedReceiptOutcome } from "./signed-receipt.js";
import { collectEnforcementContext, evaluateEnforcement, isDocumentationPath, type EnforcementDecision } from "./enforce-policy.js";
import { inferFullCommand, inferPlannedCommands, inferSelectedCommand, inferSelectedCommands } from "./full-command.js";
import { canRunPythonSession, globalGateRiskSignals, plannedChecks, runChecks, type CheckResult, type PlannedCheck } from "./gate-checks.js";
import { makeGitRunner, observe, separateProjectReason } from "./observe.js";
import { delegationReason, redactPath, type ObservationCommitRange, type ObservationReport, type SelectionReason } from "./report.js";
import { createIsolatedWorktree } from "./isolated-worktree.js";
import { selectedNodeTests, traceNodeTestFiles, unmatchedNodeTests, unstartedNodeTests } from "./selected-coverage.js";
import { outcomeLogPath, readOutcomes, treeCover, type TreeCover } from "./outcome-log.js";
import { likelyFailures, rankTests, testHistory } from "./test-ranking.js";
import { estimateRunCost, formatRunCost, fullRunCost, type RunCost, type VerifyTime } from "./run-cost.js";
import { formatAvoidedCompute, withAvoidedCompute } from "./avoided-compute.js";
import { unknownFileHint } from "./fallback-hint.js";
import { coveredRangeNote, coveringCandidate, coversNeed, testsOnlyBefore, type CoveredRange, type RangeCommit } from "./covered-range.js";
import type { VerifyQueueOutcome } from "./verify-queue.js";
import { assignShards, type ShardSpec, type TimingsFile } from "./test-shards.js";
import { mergeTestFileResults } from "./test-results.js";
import type { CommandMeasurement } from "./verify-savings.js";
import { captureScopedTree, captureWorkingTreeSnapshot, snapshotChanges, type SnapshotChange, type VerificationTreeScope, type WorkingTreeSnapshot } from "./working-tree.js";

export const VERIFICATION_SCHEMA = "diffci.verification.v1" as const;

export type VerificationStatus = "passed" | "failed" | "blocked";
/** `staged` and `paths` (2026-11-17) verify HEAD plus only the index, or only the named files, in a temporary worktree. */
export type VerificationScope = "working-tree" | "commit-range" | "staged" | "paths";
/** The part of verification that exhausted the one `--timeout-ms` deadline. */
export type VerificationTimeoutStage = "queue" | "analysis" | "gate-check" | "check-baseline" | "tests" | "test-baseline";

export interface VerificationTimeout {
  stage: VerificationTimeoutStage;
  /** The active check or test command when one was running. */
  command?: string;
}

/** What a `staged` or `paths` receipt covered, and what in the checkout it left out (verifyScoped). */
export interface ScopedVerification {
  kind: "staged" | "paths";
  /** Always a temporary worktree of HEAD plus the verified files. */
  isolation: "temporary-worktree";
  /** Files that differ from HEAD in the verified tree (digests under --redact-paths). */
  verified_files: string[];
  /** Files in the checkout that differ from the verified tree: other work left out, verified at HEAD. */
  excluded_dirty_files: number;
  /** The first 50 of them. */
  excluded_dirty_paths: string[];
  /** Verified files that import an excluded dirty file, which was verified at its HEAD version. */
  head_version_imports?: Array<{ file: string; imports: string[] }>;
  /** Set when the temporary worktree could not be removed; `git worktree prune` after deleting it. */
  cleanup_failed?: string;
}

export interface VerificationReport {
  schema: typeof VERIFICATION_SCHEMA;
  schema_version: "1";
  produced_at: string;
  /** The DiffCI package that produced the receipt, so cohorts can be split by selector version. */
  diffci_version?: string;
  scope: VerificationScope;
  verification: VerificationStatus;
  safe_to_continue: boolean;
  reason: string;
  changed_files: number;
  tests_available: number;
  tests_selected: number;
  /** Affected tests the full test command does not run; executed after the selection (2026-10-21). */
  tests_outside_full_suite?: number;
  selection: "none" | "selected" | "full";
  /** The test files the selected command ran, when `selection` is "selected". The miss detector reads it. */
  selected_tests?: string[];
  /** Why each selected test was selected (ObservationResult.selectionReasons), when `selection` is "selected". */
  selection_reasons?: Record<string, SelectionReason>;
  command?: string;
  /** The parts `command` was run as, when one invocation would exceed the shell's command-line limit. */
  commands?: string[];
  execution?: CommandMeasurement;
  /** Present when the whole verification deadline expired, including during a base rerun. */
  timeout?: VerificationTimeout;
  /** A failed gate check's measurement, kept separately while selected tests continue when time allows. */
  failed_gate_check?: { id: string; origin?: PlannedCheck["origin"]; execution: CommandMeasurement };
  /** The rest of the repository's gate (lint, typecheck, check scripts), run before the tests. */
  checks?: CheckResult[];
  commit_range?: {
    base_sha: string;
    head_sha: string;
    source: ObservationCommitRange["source"];
    merge_base_sha?: string;
  };
  snapshot: {
    base_sha: string;
    before_tree_sha: string;
    after_base_sha?: string;
    after_tree_sha?: string;
    /** The verified files were not changed. New files the run wrote (`written_during_verification`) don't count. */
    unchanged: boolean;
    /** New, non-ignored files that appeared during the checks and tests, at most 20. */
    written_during_verification?: string[];
    /** Files that existed before the run and changed during it, at most 20. Their presence blocks the verdict. */
    changed_during_verification?: SnapshotChange[];
    /** Checked-out files left out of the snapshot because they differ from HEAD only by CRLF line endings, at most 20. */
    line_ending_only_changes?: string[];
  };
  analysis: {
    status: "not_needed" | ObservationReport["status"];
    stage?: ObservationReport["stage"];
    mode?: ObservationReport["result"] extends infer T ? (T extends { mode: infer M } ? M : never) : never;
    fallback_reasons: string[];
    error?: string;
    /** Wall time of the analysis that chose the verification command. */
    duration_ms?: number;
    /** The graph's own confidence and the confidence after narrowing to this change. */
    graph_confidence?: string;
    effective_graph_confidence?: string;
    /** Why graph_confidence is below COMPLETE, in counts only. */
    graph_confidence_reasons?: string[];
    /** CI jobs whose changed configuration does not run for this pull request (#361). */
    ci_config_findings?: NonNullable<ObservationReport["result"]>["ciConfigFindings"];
  };
  required_actions: string[];
  /** Present when a failed verification was rerun at the base commit (`--baseline-on-failure`). */
  failure_baseline?: FailureBaseline;
  /** Present only under `--policy enforce`. `applied` is true when the selected tests replaced the full suite. */
  enforcement?: EnforcementDecision & { applied: boolean };
  /** Present when nothing ran because an earlier pass of this exact tree covered it (outcome-log.ts, reusablePass). */
  reused_from?: { produced_at: string; selection: "selected" | "full"; command?: string };
  /** Present when only the affected tests outside the full suite that no pass of this exact tree ran were run:
   * the pass that covers the rest (outcome-log.ts, treeCover). */
  tree_covered_by?: { produced_at: string; selection: "selected" | "full"; command?: string; outside_tests_run: number };
  /** Present under `--shard i/N`: this job's share of the selection (test-shards.ts). */
  shard?: { index: number; total: number; timings: "file" | "equal" };
  /** A full run that first ran the tests the dependency graph found affected (firstPassParts). */
  first_pass?: { tests: number; commands: string[]; stopped_full_suite: boolean };
  /** Tests the coverage map added to the selection (coverage-map.ts), when it added any. */
  coverage_added?: string[];
  /** Affected tests outside the full suite that this run ran after the selection (executableSelection). */
  outside_suite_tests?: string[];
  /** A selected run's cost next to the full suite's, from the outcome log (run-cost.ts). */
  cost?: RunCost;
  /** Present when this run waited for another verify in the same repository (verify-queue.ts). */
  queue?: VerifyQueueOutcome;
  /** Present for `--staged` and `--paths`: the verified files and the excluded dirty ones. */
  scoped?: ScopedVerification;
  /** A change that lacks the file it normally needs: a dependency change without its lockfile, a Rails migration
   * without its schema dump (companion-findings.ts, issue #393). Advisory: `safe_to_continue` ignores it. */
  companion_findings?: CompanionFinding[];
  /** A commit range whose earlier part passed on one of its own commits: only the rest's tests ran (covered-range.ts). */
  covered_range?: CoveredRange;
  /** EXPERIMENTAL (#471): present under `verify --sign-key`, what was signed and where it went (signed-receipt.ts). */
  signed_receipt?: SignedReceiptOutcome;
}

interface VerifyOptions {
  repoPath: string;
  env: Record<string, string | undefined>;
  version: string;
  engineSha?: string;
  timeoutMs: number;
  tailBytes: number;
  redactPaths?: boolean;
  /** Rerun a failed verification at the base commit to tell new failures from existing ones. */
  baselineOnFailure?: boolean;
  /** Run only the tests, not the gate's other checks (`--no-checks`). */
  skipChecks?: boolean;
  /** False runs everything even when an earlier pass of the same tree covers it (`--no-reuse`). */
  reuse?: boolean;
  /** False keeps the selection's own order instead of likeliest failures first (`--no-rank`). */
  rank?: boolean;
  /** Run the likeliest failures first and stop there if one fails (`--fail-fast`). */
  failFast?: boolean;
  /** Run only this job's share of the selection (`--shard i/N`), balanced by `timings` when given. */
  shard?: ShardSpec;
  timings?: TimingsFile;
  /** False ignores the coverage map (`--no-coverage`). */
  coverage?: boolean;
  /** Receives the dependency graph the analysis built (verifyScoped reads its edges). */
  onGraph?: (result: DependencyGraphResult) => void;
  /** Called after selection, before any check or test runs; a returned reason blocks without running. */
  beforeRun?: () => string | undefined;
  /** Waits for this repository's verify queue (verify-queue.ts), bounded by the verification deadline.
   * Called once there is something to verify, so a run that finds nothing changed never queues; idempotent,
   * as nested runs call it again. */
  waitForTurn?: (remainingMs: number) => Promise<void>;
  /** The full test command's usual time, for avoided compute where no outcome log has it (`--full-test-ms`). */
  fullTestMs?: number;
  /** Internal: tests come from this narrower analysis (covered-range.ts); checks still cover the whole range. */
  coveredTail?: NonNullable<ObservationReport["result"]>;
}

export interface VerifyChangedOptions extends VerifyOptions {}

export interface VerifyScopedOptions extends VerifyOptions {
  scope: VerificationTreeScope;
}

export interface VerifyRangeOptions extends VerifyOptions {
  baseOverride?: string;
  headOverride?: string;
  /** Opt-in enforce mode (docs/enforce-mode-01-plan.md). Absent means today's behaviour, unchanged. */
  policy?: "enforce";
  /** Internal: this run is already inside the temporary worktree of a dirty checkout. */
  isolated?: boolean;
}

function receiptRange(range: ObservationCommitRange | undefined): VerificationReport["commit_range"] {
  if (!range) return undefined;
  return {
    base_sha: range.baseSha,
    head_sha: range.headSha,
    source: range.source,
    merge_base_sha: range.mergeBaseSha,
  };
}

function baseReport(
  snapshot: WorkingTreeSnapshot,
  scope: VerificationScope,
  range?: ObservationCommitRange,
): Pick<VerificationReport, "schema" | "schema_version" | "produced_at" | "scope" | "commit_range" | "snapshot"> {
  return {
    schema: VERIFICATION_SCHEMA,
    schema_version: "1",
    produced_at: new Date().toISOString(),
    scope,
    commit_range: receiptRange(range),
    snapshot: {
      base_sha: snapshot.baseSha,
      before_tree_sha: snapshot.treeSha,
      unchanged: false,
      ...(snapshot.lineEndingOnly ? { line_ending_only_changes: snapshot.lineEndingOnly.slice(0, 20) } : {}),
    },
  };
}

function blocked(
  snapshot: WorkingTreeSnapshot,
  scope: VerificationScope,
  reason: string,
  analysis: VerificationReport["analysis"],
  counts: { changedFiles?: number; testsAvailable?: number; testsSelected?: number } = {},
  range?: ObservationCommitRange,
): VerificationReport {
  return {
    ...baseReport(snapshot, scope, range),
    verification: "blocked",
    safe_to_continue: false,
    reason,
    changed_files: counts.changedFiles ?? 0,
    tests_available: counts.testsAvailable ?? 0,
    tests_selected: counts.testsSelected ?? 0,
    selection: "none",
    analysis,
    required_actions: [reason],
  };
}

/** One wall-clock budget shared by analysis, checks, tests and both optional base reruns. */
class VerifyDeadline {
  private current: VerificationTimeout = { stage: "analysis" };

  constructor(readonly timeoutMs: number, private readonly startedAt = Date.now()) {}

  remainingMs(): number {
    return Math.max(0, this.timeoutMs - (Date.now() - this.startedAt));
  }

  expired(): boolean {
    return this.remainingMs() <= 0;
  }

  mark(stage: VerificationTimeoutStage, command?: string): void {
    this.current = { stage, ...(command ? { command } : {}) };
  }

  timeout(): VerificationTimeout {
    return this.current;
  }
}

function timeoutReason(deadline: VerifyDeadline): string {
  const timeout = deadline.timeout();
  const label: Record<VerificationTimeoutStage, string> = {
    queue: "the verify queue",
    analysis: "analysis",
    "gate-check": "a gate check",
    "check-baseline": "the base rerun for a gate check",
    tests: "tests",
    "test-baseline": "the base rerun for failing tests",
  };
  return `verification timed out after ${deadline.timeoutMs}ms during ${label[timeout.stage]}${timeout.command ? ` (${timeout.command})` : ""}`;
}

function timedOut(
  snapshot: WorkingTreeSnapshot,
  scope: VerificationScope,
  deadline: VerifyDeadline,
  analysis: VerificationReport["analysis"],
  counts: { changedFiles?: number; testsAvailable?: number; testsSelected?: number } = {},
  range?: ObservationCommitRange,
): VerificationReport {
  return { ...blocked(snapshot, scope, timeoutReason(deadline), analysis, counts, range), timeout: deadline.timeout() };
}

function observationCounts(result: ObservationReport["result"]): { changedFiles: number; testsAvailable: number; testsSelected: number } {
  return {
    changedFiles: result?.changedFileCount ?? 0,
    testsAvailable: result?.totalTestCount ?? 0,
    testsSelected: result?.selectedTests.length ?? 0,
  };
}

function observationAnalysis(observation: ObservationReport): VerificationReport["analysis"] {
  const result = observation.result;
  return {
    status: observation.status,
    stage: observation.stage,
    mode: result?.mode,
    fallback_reasons: result?.fallbackReasons ?? [],
    error: observation.reason,
    ...(observation.timings?.totalMs !== undefined ? { duration_ms: observation.timings.totalMs } : {}),
    ...(result?.graph ? { graph_confidence: result.graph.confidence, effective_graph_confidence: result.graph.effectiveConfidence, ...(result.graph.confidenceReasons?.length ? { graph_confidence_reasons: result.graph.confidenceReasons } : {}) } : {}),
    ...(result?.ciConfigFindings?.length ? { ci_config_findings: result.ciConfigFindings } : {}),
  };
}

function unknownSnapshot(): WorkingTreeSnapshot {
  return { baseSha: "unknown", treeSha: "unknown", commitSha: "unknown", changed: true };
}

async function executeObservation(
  options: VerifyOptions & { policy?: "enforce" },
  scope: VerificationScope,
  before: WorkingTreeSnapshot,
  observation: ObservationReport,
  deadline: VerifyDeadline,
): Promise<VerificationReport> {
  if (deadline.expired() || observation.timedOut) {
    const report = timedOut(before, scope, deadline, observationAnalysis(observation), observationCounts(observation.result), scope === "commit-range" ? observation.commitRange : undefined);
    return options.redactPaths ? redactReceipt(report, observation.result, options.repoPath) : report;
  }
  // The analysis sees real paths, but under --redact-paths enforce keeps treating the paths as redacted.
  const context = options.policy === "enforce" ? collectEnforcementContext(makeGitRunner(options.repoPath), options.env, observation) : undefined;
  const enforcement = context
    ? evaluateEnforcement(options.redactPaths ? { ...context, pathsRedacted: true } : context, observation)
    : undefined;
  const executed = await executeWithPolicy(options, scope, before, observation, enforcement, deadline);
  const report = options.redactPaths ? redactReceipt(executed, observation.result, options.repoPath) : executed;
  if (!enforcement) return report;
  return { ...report, enforcement: { ...enforcement, applied: enforcement.fired_fallback === null && report.selection === "selected" } };
}

async function executeWithPolicy(
  options: VerifyOptions,
  scope: VerificationScope,
  before: WorkingTreeSnapshot,
  observation: ObservationReport,
  enforcement: EnforcementDecision | undefined,
  deadline: VerifyDeadline,
): Promise<VerificationReport> {
  // Under enforce, a fired fallback runs the full suite even where plain verify would block: an
  // unusable analysis is a reason to run everything, never a reason to pass with nothing run.
  const enforcedFull = enforcement !== undefined && enforcement.fired_fallback !== null;
  // Under --shard, narrowed to this job's share once the commands are built.
  let result = observation.result;
  const range = observation.commitRange;
  const boundRange = scope === "commit-range" ? range : undefined;
  const counts = observationCounts(result);
  const analysis = observationAnalysis(observation);

  if (deadline.expired()) return timedOut(before, scope, deadline, analysis, counts, boundRange);

  if ((observation.status !== "OBSERVED" || !result) && !enforcedFull) {
    return blocked(before, scope, observation.reason ?? "DiffCI analysis did not produce a verification plan", analysis, counts, boundRange);
  }
  if (scope === "commit-range") {
    if (!range && !enforcedFull) return blocked(before, scope, "DiffCI did not resolve a commit range", analysis, counts);
    if (range && range.headSha !== before.baseSha) {
      return blocked(
        before,
        scope,
        `the analyzed head ${range.headSha} is not the checked-out HEAD ${before.baseSha}`,
        analysis,
        counts,
        range,
      );
    }
  }

  let afterAnalysis: WorkingTreeSnapshot;
  try {
    afterAnalysis = captureWorkingTreeSnapshot(options.repoPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return blocked(before, scope, `could not confirm the post-analysis snapshot: ${message}`, analysis, counts, boundRange);
  }
  if (!observation.nonInterference.worktreeUnchanged || before.baseSha !== afterAnalysis.baseSha || before.treeSha !== afterAnalysis.treeSha) {
    const report = blocked(before, scope, "the working tree changed during DiffCI analysis", analysis, counts, boundRange);
    report.snapshot.after_base_sha = afterAnalysis.baseSha;
    report.snapshot.after_tree_sha = afterAnalysis.treeSha;
    return report;
  }

  // An earlier pass on a commit of this range covers the tests only its first part reaches (covered-range.ts):
  // the tests come from the narrower analysis, while companions and gate checks still see the whole range.
  const rangeResult = result;
  if (options.coveredTail && scope === "commit-range" && !enforcement && result) {
    result = options.coveredTail;
    counts.testsSelected = result.selectedTests.length;
    analysis.fallback_reasons = result.fallbackReasons;
  }

  // Coverage edges, phase A (coverage-map.ts, 2026-11-06): tests the coverage map connects to a changed
  // file and the graph did not select are added. Only ever adds; a selected command that cannot take them
  // runs the full suite instead. Never under enforce or path redaction.
  const coverageAdded: string[] = [];
  if (result && result.mode === "SELECTIVE" && !enforcement && !options.redactPaths && options.coverage !== false) {
    const map = readCoverageMap(options.repoPath);
    const additions = map ? coverageAdditions(map, result.changedFiles, result.selectedTests) : [];
    if (additions.length) {
      const tests = additions.map((addition) => addition.test);
      const extended = result.proposedCommands.length === 1 ? appendToCommand(result.proposedCommands[0]!, result.selectedTests, tests) : undefined;
      coverageAdded.push(...tests);
      result = extended
        ? {
            ...result,
            selectedTests: [...result.selectedTests, ...tests],
            proposedCommands: [extended],
            selectionReasons: { ...result.selectionReasons, ...Object.fromEntries(additions.map((addition) => [addition.test, { reason: "COVERAGE", changed_file: addition.changed_file, source: "inferred" as const }])) },
          }
        : { ...result, mode: "FULL", fallbackReasons: [...result.fallbackReasons, `the coverage map adds ${tests.length} test file(s) the selected command cannot include, such as ${tests[0]}`] };
      counts.testsSelected = result.selectedTests.length;
      analysis.fallback_reasons = result.fallbackReasons;
    }
  }

  // --shard i/N (test-shards.ts): this job's share of the selection, split the same way in every job.
  const shard = options.shard;
  const shardTests = shard && result && !enforcedFull && result.mode === "SELECTIVE"
    ? assignShards(result.selectedTests, shard.total, options.timings)[shard.index - 1]!
    : undefined;
  const executable = enforcedFull || !result
    ? fullSelection(options.repoPath, `enforce fallback (${enforcement?.fired_fallback}): ${enforcement?.detail}`)
    : executableSelection(options.repoPath, result, rankedOrdering(options, result), shard && shardTests ? { tests: new Set(shardTests), first: shard.index === 1 } : undefined);
  let { selection, command, commands, outsideSuite, outsideTests } = executable;
  // A full run first runs the tests the graph did find, and stops if one fails (2026-11-06 LobeHub catch
  // study: both test-only failures were lost when the full suite reached the time limit first).
  let firstPass = selection === "full" && !enforcedFull && !shard && !options.redactPaths && result ? firstPassParts(options.repoPath, result) : undefined;
  let runCommands = firstPass ? [...firstPass.parts, ...commands] : commands;
  let reason = coverageAdded.length && selection === "selected"
    ? `${executable.reason}; the coverage map added ${coverageAdded.length} test file(s) the dependency graph did not select (${coverageAdded.slice(0, 3).join(", ")})`
    : executable.reason;
  const coverageField = coverageAdded.length && selection === "selected" ? { coverage_added: coverageAdded } : {};
  const unshardable = "unshardable" in executable && executable.unshardable;
  const shardField = shard ? { shard: { index: shard.index, total: shard.total, timings: options.timings ? "file" as const : "equal" as const } } : {};
  if (shard) {
    const label = `${shard.index}/${shard.total}`;
    const elsewhere = selection === "full" ? `the full suite runs in shard 1/${shard.total}`
      : unshardable ? `the selected command cannot be split, so the whole selection runs in shard 1/${shard.total}`
      : undefined;
    if ((elsewhere && shard.index !== 1) || commands.length === 0) {
      const why = elsewhere && shard.index !== 1 ? elsewhere : `shard ${label} has no selected test files`;
      return {
        ...baseReport(before, scope, boundRange),
        verification: "passed",
        safe_to_continue: true,
        reason: `nothing to run in shard ${label}: ${why}`,
        changed_files: counts.changedFiles,
        tests_available: counts.testsAvailable,
        tests_selected: 0,
        selection: "none",
        snapshot: { ...baseReport(before, scope, boundRange).snapshot, after_base_sha: before.baseSha, after_tree_sha: before.treeSha, unchanged: true },
        analysis,
        required_actions: [],
        ...shardField,
      };
    }
    if (selection === "selected" && !unshardable && shardTests && result) {
      const reasons = result.selectionReasons;
      result = { ...result, selectedTests: shardTests, ...(reasons ? { selectionReasons: Object.fromEntries(shardTests.flatMap((test) => reasons[test] ? [[test, reasons[test]!]] : [])) } : {}) };
      counts.testsSelected = shardTests.length;
    }
  }

  if (!command) {
    const inferred = inferFullCommand(options.repoPath);
    return blocked(before, scope, `no executable verification command is available: ${inferred.reason}`, analysis, counts, boundRange);
  }

  if (deadline.expired()) return timedOut(before, scope, deadline, analysis, counts, boundRange);

  // The gate's other checks run first and stop at the first failure, as `npm run check && npm test` would:
  // these are the failures agents met only after push (docs/design/pipeline-impact.md).
  const checkBase = scope === "commit-range" ? range?.baseSha : before.baseSha;
  const checkHead = scope === "commit-range" ? range?.headSha : before.commitSha;
  const companionBase = scope === "commit-range" ? range?.baseSha : before.baseSha;
  const companions = rangeResult && companionBase && !enforcedFull
    ? await collectCompanionFindings({ repoPath: options.repoPath, baseSha: companionBase, head: scope === "commit-range" && range ? { commit: range.headSha } : "worktree", changedPaths: rangeResult.changedFiles })
    : [];
  const companionField = companions.length ? { companion_findings: companions } : {};
  const planned = options.skipChecks ? [] : plannedChecks(
    options.repoPath,
    checkBase && checkHead ? { baseSha: checkBase, headSha: checkHead } : undefined,
    { globalRiskSignals: globalGateRiskSignals(rangeResult?.riskSignals, { testSelectionDelegated: Boolean(rangeResult?.testSelection) }) },
  );
  // A change made only of files no test run can depend on (nothingToTestKind), that the graph selected no
  // tests for, with no gate check to run, has nothing to verify. It used to fall through to the full suite
  // (2026-12-11: Core's pre-push hook ran 677 s of npm test for a README edit; a .gitignore, .env.example or
  // deploy workflow edit did the same until 2026-12-31). Any other empty selection still runs the full suite.
  const cleared = result && !enforcedFull && result.mode === "SELECTIVE" && checkBase && checkHead
    ? await contentClearedPaths(options.repoPath, checkBase, checkHead, result.changedFiles)
    : undefined;
  if (result && !enforcedFull && nothingToTest(result, cleared) && planned.every((check) => check.decision === "SKIP")) {
    return {
      ...baseReport(before, scope, boundRange),
      verification: "passed",
      safe_to_continue: true,
      reason: `nothing to run: only ${nothingToTestKinds(result.changedFiles, cleared)} changed (${result.changedFiles.length} file(s)) and no test reads it`,
      changed_files: counts.changedFiles,
      tests_available: counts.testsAvailable,
      tests_selected: 0,
      selection: "none",
      snapshot: { ...baseReport(before, scope, boundRange).snapshot, after_base_sha: before.baseSha, after_tree_sha: before.treeSha, unchanged: true },
      analysis,
      required_actions: [],
      ...shardField,
      ...companionField,
    };
  }
  // An earlier pass of this exact tree that covers these tests and checks ends the run here (2026-11-06).
  // Never under enforce, whose receipt must show the decision it applied. Tests outside the full suite are
  // covered only by a pass that ran them too (2026-11-26: refusing reuse for any of them made the pre-push
  // hook rerun a whole selection the agent had just passed on the same tree).
  const cover = options.reuse !== false && !enforcement
    ? findTreeCover(options, before.treeSha, selection, result?.selectedTests ?? [], commands.join(" && "), planned, outsideTests)
    : undefined;
  const reusable = cover && cover.uncoveredOutside.length === 0 && cover.uncoveredChecks.length === 0 ? cover.main : undefined;
  // Planning gate checks and looking up an old receipt are still analysis work. Do not turn an expired
  // deadline into a passing reuse receipt just because no child process had started yet.
  if (deadline.expired()) return timedOut(before, scope, deadline, analysis, counts, boundRange);
  if (reusable) {
    const reused_from = { produced_at: reusable.produced_at, selection: reusable.selection as "selected" | "full", ...(reusable.command ? { command: reusable.command } : {}) };
    return {
      ...baseReport(before, scope, boundRange),
      verification: "passed",
      safe_to_continue: true,
      reason: `reused the passing ${reused_from.selection} run of this exact tree from ${reused_from.produced_at}; nothing was run again (--no-reuse runs it)`,
      changed_files: counts.changedFiles,
      tests_available: counts.testsAvailable,
      tests_selected: selection === "full" ? counts.testsAvailable : counts.testsSelected,
      selection,
      ...(selection === "selected" && result ? { selected_tests: result.selectedTests } : {}),
      ...(selection === "selected" && result?.selectionReasons ? { selection_reasons: result.selectionReasons } : {}),
      command,
      ...(commands.length > 1 ? { commands } : {}),
      snapshot: { ...baseReport(before, scope, boundRange).snapshot, after_base_sha: before.baseSha, after_tree_sha: before.treeSha, unchanged: true },
      analysis,
      required_actions: [],
      ...(outsideTests.length ? { outside_suite_tests: outsideTests } : {}),
      reused_from,
      ...shardField,
      ...coverageField,
      ...companionField,
    };
  }
  // Passes of this exact tree cover its tests but not every affected test outside the full suite: run only
  // those, after the gate checks as usual (2026-12-12, outcome-log.ts treeCover). Not under --shard, whose
  // jobs split one selection, and only when a single command can run the remaining files.
  let treeCoveredBy: VerificationReport["tree_covered_by"];
  const remainingOutside = cover && !reusable && !shard && result && outsideTests.length ? cover.uncoveredOutside : [];
  const remainingCommand = remainingOutside.length && result?.outsideSuiteCommands?.length === 1
    ? inferSelectedCommand(options.repoPath, result.outsideSuiteCommands[0]!, remainingOutside).command : undefined;
  if (cover && remainingCommand && result) {
    const main = cover.main;
    treeCoveredBy = { produced_at: main.produced_at, selection: main.selection as "selected" | "full", ...(main.command ? { command: main.command } : {}), outside_tests_run: remainingOutside.length };
    reason = `the passing ${main.selection} run of this exact tree from ${main.produced_at} covers its tests; ran only the ${remainingOutside.length} affected test file(s) outside the full test command that no pass of this tree ran (--no-reuse runs everything)`;
    result = { ...result, selectedTests: [], selectionReasons: {}, testsOutsideFullSuite: remainingOutside };
    counts.testsSelected = 0;
    selection = "selected";
    commands = batchCommand(remainingCommand, remainingOutside);
    command = commands.join(" && ");
    runCommands = commands;
    firstPass = undefined;
    outsideSuite = remainingOutside.length;
    outsideTests = remainingOutside;
  }
  const checkBaseline = options.baselineOnFailure && checkBase && checkHead
    // With no time left the base rerun would get a 0ms limit, which means none: report it as unknown instead.
    // The rerun is capped relative to the head run (#406); verify's own deadline still applies on top.
    ? (check: PlannedCheck, remainingMs: number, headWallMs: number, headOutput: CheckOutput): CheckBaseline => {
      const limitMs = baselineRerunLimitMs(headWallMs);
      const timeoutMs = Math.min(remainingMs, deadline.remainingMs(), limitMs);
      if (timeoutMs <= 0) return { status: "unknown", base_sha: checkBase, reason: "the time limit ran out before the base run" };
      const started = Date.now();
      const baseline = checkAtBaseline({ repoPath: options.repoPath, baseSha: checkBase, headSha: checkHead, command: check.command,
        recursiveMake: check.recursiveMake,
        timeoutMs, canRunSession: canRunPythonSession, headOutput, remainingMs: () => Math.min(deadline.remainingMs(), limitMs - (Date.now() - started)) });
      const capped = limitMs < Math.min(remainingMs, deadline.remainingMs() + (Date.now() - started));
      return baseline.base_execution?.timed_out && capped ? { ...baseline, reason: baselineCapReason(limitMs) } : baseline;
    }
    : undefined;
  deadline.mark(options.skipChecks ? "tests" : "gate-check", options.skipChecks ? runCommands.join(" && ") : undefined);
  const checkRun = options.skipChecks ? undefined : runChecks(planned, {
    cwd: options.repoPath,
    timeoutMs: deadline.remainingMs(),
    tailBytes: options.tailBytes,
    remainingMs: () => deadline.remainingMs(),
    baseline: checkBaseline,
    onCheckStart: (check) => deadline.mark("gate-check", check.command),
    onBaselineStart: (check) => deadline.mark("check-baseline", check.command),
  });
  const checks = checkRun?.results.length ? checkRun.results : undefined;
  const gateFailure = checkRun?.failure;
  const failedCheck = gateFailure?.check;
  const timedOutCheck = failedCheck?.status === "timed_out";
  // Checks the time limit left no room for were never run, so the tests must not run (with no limit) either.
  const unrunChecks = checkRun?.outOfTime ? checkRun.results.filter((check) => check.status === "not_run") : [];
  // Analysis, gate checks and their base reruns all spend this one deadline. A 0ms test timeout would
  // mean no limit to the runner, so it must never be started.
  const testBudgetMs = deadline.remainingMs();
  const budgetUsedByChecks = Boolean(checkRun && !unrunChecks.length && testBudgetMs <= 0
    && checkRun.results.some((check) => check.status !== "skipped" && check.status !== "not_run"));
  const testsOutOfTime = unrunChecks.length > 0 || budgetUsedByChecks || testBudgetMs <= 0;
  // Checks that also fail at the base: still a failed verdict (required CI fails either way), but they
  // no longer stop the run before the change's own failures.
  const preexistingChecks = checkRun?.preexisting ?? [];
  const checksNote = preexistingChecks.length
    ? `; gate check(s) ${preexistingChecks.map((check) => check.id).join(", ")} also fail at the base commit (already broken before this change)`
    : "";
  // Every test run goes under a probe that records which `node --test` files started (selected ones must)
  // and each one's duration and result for the outcome log (2026-11-06). Outside node:test it does nothing.
  const expectedNodeTests = selection === "selected" && result ? selectedNodeTests(command, result.selectedTests) : [];
  // A check failure must not hide an independent test failure. A timed-out check or exhausted budget still
  // cannot start tests with a zero timeout, which the runner treats as unlimited.
  const canRunTests = !timedOutCheck && !testsOutOfTime;
  const trace = canRunTests ? traceNodeTestFiles(options.repoPath) : undefined;
  let startedNodeTests: string[] | undefined;
  let execution: CommandMeasurement;
  try {
    if (!canRunTests) {
      execution = checksOutOfTime(command, checkRun?.wallMs ?? 0);
    } else {
      deadline.mark("tests", runCommands.join(" && "));
      const remaining = deadline.remainingMs();
      execution = remaining <= 0
        ? checksOutOfTime(command, checkRun?.wallMs ?? 0)
        : measureCommands(runCommands, { cwd: options.repoPath, timeoutMs: remaining, tailBytes: options.tailBytes, env: trace?.env, stopOnFailure: options.failFast, stopOnFailureWithin: firstPass?.parts.length });
    }
    startedNodeTests = trace?.read();
    const nodeResults = trace?.results() ?? [];
    if (nodeResults.length) execution = { ...execution, testResults: mergeTestFileResults(execution.testResults, nodeResults) };
  } finally {
    trace?.dispose();
  }
  const stoppedInFirstPass = firstPass && execution.partsNotRun !== undefined && runCommands.length - execution.partsNotRun <= firstPass.parts.length;
  const failFastNote = stoppedInFirstPass
    ? `; ${firstPass!.tests} test file(s) the dependency graph found affected ran before the full suite and failed, so the full suite was not run`
    : execution.partsNotRun
    ? `; --fail-fast stopped at the first failing part, so ${execution.partsNotRun} later part(s) of the selection did not run`
    : "";
  const preexistingNote = checksNote + failFastNote;
  let after: WorkingTreeSnapshot;
  try {
    after = captureWorkingTreeSnapshot(options.repoPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...blocked(before, scope, `could not confirm the post-verification snapshot: ${message}`, analysis, counts, boundRange),
      selection,
      command,
      ...(commands.length > 1 ? { commands } : {}),
      execution,
      ...(gateFailure ? { failed_gate_check: { id: gateFailure.check.id, ...(gateFailure.check.origin ? { origin: gateFailure.check.origin } : {}), execution: gateFailure.measurement } } : {}),
      ...(checks ? { checks } : {}),
    };
  }

  // Tests often write fixtures, caches or generated files that .gitignore misses (2026-10-30: a quarter
  // of DentalPresence replays were blocked by them). A new file doesn't change what was verified, so
  // only a changed commit or a change to a file that existed before the run blocks the verdict.
  let changes: SnapshotChange[] = [];
  if (before.baseSha === after.baseSha) {
    try { changes = snapshotChanges(options.repoPath, before.treeSha, after.treeSha); }
    catch { changes = [{ path: "(snapshots could not be compared)", status: "modified" }]; }
  }
  const written = changes.filter((change) => change.status === "added").map((change) => change.path);
  const altered = changes.filter((change) => change.status !== "added");
  const unchanged = before.baseSha === after.baseSha && altered.length === 0;
  const testsPassed = execution.exitCode === 0 && !execution.timedOut;
  const succeeded = !failedCheck && testsPassed && preexistingChecks.length === 0;
  // Every selected file contributes at least one test (node:test) or test file (vitest, jest) to the
  // runner's summary; a smaller count means some selected tests never ran, which is not a pass.
  const selectedCount = selection === "selected" && result ? result.selectedTests.length : 0;
  // A count of 120 cannot show one missing file (2026-11-02); the probe's record of started files can.
  const unstarted = succeeded ? unstartedNodeTests(expectedNodeTests, startedNodeTests) : [];
  const undercounted = succeeded && execution.runnerTestCount !== undefined && execution.runnerTestCount < selectedCount;
  const unexecuted = unstarted.length > 0 || undercounted;
  // Running out of time is no verdict (2026-11-30): a full Core run passed in 1503/1503 tests yet stopped at
  // the 30-minute limit on a loaded machine and blocked the push as "FAILED". With no failure seen (no
  // failing test, no failed check), a timeout, or checks that left the tests no time, is "blocked": could
  // not verify. The pre-push hook lets that push through (DIFFCI_HOOK_STRICT=1 blocks it) and required CI
  // still runs. A failure seen before the time ran out stays "failed".
  const failureSeen = (failedCheck !== undefined && !timedOutCheck) || preexistingChecks.length > 0 || (execution.failingTests?.length ?? 0) > 0;
  const outOfTime = !failureSeen && (execution.timedOut || testsOutOfTime || timedOutCheck || deadline.expired());
  const verification: VerificationStatus = !unchanged || unexecuted || outOfTime ? "blocked" : succeeded ? "passed" : "failed";
  const baselineSha = scope === "commit-range" ? range?.baseSha : before.baseSha;
  // A selection can cost more than the full suite (DiffCI/core#355); the count alone reads as a saving.
  // Every receipt that ran anything carries verify's own time, FULL, failed and blocked runs included (#403).
  const testsRan = canRunTests && execution.wallMs > 0;
  const verifyTime = { analysisMs: analysis.duration_ms, checksMs: checkRun?.wallMs, testsMs: testsRan ? execution.wallMs : 0 };
  const fullCompleted = selection === "full" && testsRan && !firstPass && !execution.timedOut && !execution.partsNotRun && execution.exitCode !== null;
  // Selected tests that never ran (a failed or timed-out check) have no selection cost to compare: the
  // receipt then reports verify's own time against the median full run only, as for a stopped FULL run.
  const measuredCost = selection === "selected" && result && testsRan
    ? selectionCost(options.repoPath, result.selectedTests, outsideTests, execution.wallMs, counts.testsAvailable, verifyTime)
    : selection === "full" || selection === "selected"
      ? fullSelectionCost(options.repoPath, counts.testsAvailable, verifyTime, fullCompleted ? execution.wallMs : undefined)
      : undefined;
  const cost = measuredCost ? withAvoidedCompute(measuredCost, options.env, options.fullTestMs) : undefined;
  let failureBaseline: FailureBaseline | undefined;
  if (verification === "failed" && !failedCheck && !testsOutOfTime && !execution.timedOut && options.baselineOnFailure && baselineSha) {
    const baselineCommands = stoppedInFirstPass ? firstPass!.parts : commands;
    deadline.mark("test-baseline", baselineCommands.join(" && "));
    const limitMs = baselineRerunLimitMs(execution.wallMs);
    const timeoutMs = Math.min(deadline.remainingMs(), limitMs);
    const started = Date.now();
    failureBaseline = timeoutMs <= 0
      ? { status: "unknown", base_sha: baselineSha, reason: "the time limit ran out before the base run", failing_at_head: (execution.failingTests ?? []).length, preexisting: [], introduced: [] }
      // The base reruns only the parts that ran here: a first-pass failure is compared without the full suite.
      : compareWithBaseline({ repoPath: options.repoPath, baseSha: baselineSha, headSha: scope === "commit-range" ? before.baseSha : before.commitSha, commands: baselineCommands, headFailures: execution.failingTests ?? [], timeoutMs, remainingMs: () => Math.min(deadline.remainingMs(), limitMs - (Date.now() - started)) });
    if (failureBaseline.base_execution?.timed_out && limitMs < deadline.remainingMs() + (Date.now() - started)) failureBaseline = { ...failureBaseline, reason: baselineCapReason(limitMs) };
  }
  const timeout = deadline.expired() || execution.timedOut || timedOutCheck || testsOutOfTime ? deadline.timeout() : undefined;
  const timedOutReason = timeout ? timeoutReason(deadline) : undefined;
  const failedCheckOrigin = failedCheck?.origin === "workflow-only"
    ? "; it was added from a CI workflow rather than the package check/validate gate"
    : "";
  const testResultAfterFailedCheck = !failedCheck ? ""
    : timedOutCheck
      ? "; selected tests were not run after the gate check timed out"
      : testsOutOfTime
        ? `; selected tests were not run because gate checks used the ${options.timeoutMs}ms time limit`
        : execution.timedOut
          ? `; selected tests did not complete within the remaining ${Math.max(0, testBudgetMs)}ms`
          : testsPassed
            ? "; selected tests passed"
            : `; selected tests also failed with exit code ${String(execution.exitCode)}`;
  const finalReason = !unchanged
    ? before.baseSha !== after.baseSha
      ? "HEAD moved while verification was running; rerun DiffCI for the new snapshot"
      : `the working tree changed while verification was running (${altered.slice(0, 5).map((change) => `${change.status} ${change.path}`).join(", ")}${altered.length > 5 ? `, ${altered.length - 5} more` : ""}); rerun DiffCI for the new snapshot`
    : timedOutReason
      ? failedCheck
        ? `gate check ${failedCheck.id} ${failedCheck.status === "timed_out" ? "timed out" : `failed with exit code ${String(failedCheck.exit_code)}`}${failedCheckOrigin}${testResultAfterFailedCheck} (${failedCheck.command}); ${timedOutReason}`
        // `checksOutOfTime` intentionally has no process result. Reporting its null exit code would
        // imply a test command failed when no test command was allowed to start.
        : !testsPassed && !testsOutOfTime && !execution.timedOut
          ? `verification command failed with exit code ${String(execution.exitCode)}${preexistingNote}; ${timedOutReason}`
          : `${timedOutReason}${preexistingNote}`
    : unstarted.length
      ? `node --test never started ${unstarted.length} selected test file(s), such as ${unstarted[0]}, so the selection did not run as written; run the full test command instead`
    : unexecuted
      ? `the runner reported ${String(execution.runnerTestCount)} test(s) for ${selectedCount} selected test file(s), so some selected tests did not run; run the full test command instead`
    : succeeded
      ? checks ? `${reason}; ${checkSummary(checks)}` : reason
      : unrunChecks.length
        ? `gate check(s) ${unrunChecks.map((check) => check.id).join(", ")} did not run within the ${options.timeoutMs}ms time limit; tests were not run`
      : failedCheck
        ? `gate check ${failedCheck.id} ${failedCheck.status === "timed_out" ? "timed out" : `failed with exit code ${String(failedCheck.exit_code)}`}${failedCheckOrigin}${testResultAfterFailedCheck} (${failedCheck.command})`
      : budgetUsedByChecks
        ? `gate checks used the whole ${options.timeoutMs}ms time limit (${String(checkRun?.wallMs ?? 0)}ms); tests were not run`
      : execution.timedOut
        ? `verification timed out after ${options.timeoutMs}ms${preexistingNote}`
        : testsPassed
          ? `${preexistingChecks.length} gate check(s) failed that also fail at the base commit; nothing this change introduced failed (${preexistingChecks.map((check) => check.id).join(", ")})`
          : `verification command failed with exit code ${String(execution.exitCode)}${preexistingNote}`;
  const baselineNote = failureBaseline && failureBaseline.status !== "unknown"
    ? `; ${failureBaseline.reason} (${failureBaseline.base_sha.slice(0, 12)})`
    : "";

  return {
    ...baseReport(before, scope, boundRange),
    verification,
    safe_to_continue: verification === "passed",
    reason: finalReason,
    changed_files: counts.changedFiles,
    tests_available: counts.testsAvailable,
    tests_selected: selection === "full" ? counts.testsAvailable : counts.testsSelected,
    ...(outsideSuite ? { tests_outside_full_suite: outsideSuite } : {}),
    ...(outsideTests.length ? { outside_suite_tests: outsideTests } : {}),
    selection,
    ...(selection === "selected" && result ? { selected_tests: result.selectedTests } : {}),
    ...(selection === "selected" && result?.selectionReasons ? { selection_reasons: result.selectionReasons } : {}),
    command: firstPass ? runCommands.join(" && ") : command,
    ...(runCommands.length > 1 ? { commands: runCommands } : {}),
    ...(firstPass ? { first_pass: { tests: firstPass.tests, commands: firstPass.parts, stopped_full_suite: Boolean(stoppedInFirstPass) } } : {}),
    ...(treeCoveredBy ? { tree_covered_by: treeCoveredBy } : {}),
    execution,
    ...(timeout ? { timeout } : {}),
    ...(gateFailure ? { failed_gate_check: { id: gateFailure.check.id, ...(gateFailure.check.origin ? { origin: gateFailure.check.origin } : {}), execution: gateFailure.measurement } } : {}),
    ...(checks ? { checks } : {}),
    snapshot: {
      ...baseReport(before, scope, boundRange).snapshot,
      after_base_sha: after.baseSha,
      after_tree_sha: after.treeSha,
      unchanged,
      ...(written.length ? { written_during_verification: written.slice(0, 20) } : {}),
      ...(altered.length ? { changed_during_verification: altered.slice(0, 20) } : {}),
    },
    analysis,
    required_actions: verification === "passed" ? [] : [finalReason + baselineNote],
    ...(failureBaseline ? { failure_baseline: failureBaseline } : {}),
    ...(cost ? { cost } : {}),
    ...shardField,
    ...coverageField,
    ...companionField,
  };
}

function fullSelectionCost(repoPath: string, suiteSize: number | undefined, verifyTime: VerifyTime, completedFullMs: number | undefined): RunCost {
  const path = outcomeLogPath(repoPath);
  return fullRunCost(path ? readOutcomes(path) : [], suiteSize, verifyTime, completedFullMs);
}

function selectionCost(repoPath: string, selected: readonly string[], outside: readonly string[], wallMs: number, suiteSize: number | undefined, verifyTime: VerifyTime): RunCost | undefined {
  const path = outcomeLogPath(repoPath);
  return path ? estimateRunCost(readOutcomes(path), selected, outside, wallMs, suiteSize, verifyTime) : undefined;
}

function stamped(report: VerificationReport, version: string, redactPaths: boolean | undefined): VerificationReport {
  const { schema, schema_version, produced_at, ...rest } = report;
  return { schema, schema_version, produced_at, diffci_version: version, ...rest, ...(redactPaths ? { snapshot: redactSnapshot(report.snapshot) } : {}) };
}

/** Verify exactly the staged, unstaged, and non-ignored untracked content currently on disk. */
export async function verifyChanged(options: VerifyChangedOptions): Promise<VerificationReport> {
  return stamped(await verifyChangedSnapshot(options, new VerifyDeadline(options.timeoutMs)), options.version, options.redactPaths);
}

async function verifyChangedSnapshot(options: VerifyChangedOptions, deadline: VerifyDeadline): Promise<VerificationReport> {
  const repoPath = resolve(options.repoPath);
  let before: WorkingTreeSnapshot;
  try {
    before = captureWorkingTreeSnapshot(repoPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return blocked(unknownSnapshot(), "working-tree", message, { status: "ERROR", stage: "context", fallback_reasons: [], error: message });
  }

  if (!before.changed) {
    return {
      ...baseReport(before, "working-tree"),
      verification: "passed",
      safe_to_continue: true,
      reason: "no staged, unstaged, or non-ignored untracked changes",
      changed_files: 0,
      tests_available: 0,
      tests_selected: 0,
      selection: "none",
      snapshot: {
        ...baseReport(before, "working-tree").snapshot,
        after_base_sha: before.baseSha,
        after_tree_sha: before.treeSha,
        unchanged: true,
      },
      analysis: { status: "not_needed", fallback_reasons: [] },
      required_actions: [],
    };
  }

  if (options.waitForTurn) {
    deadline.mark("queue");
    if (deadline.expired()) return timedOut(before, "working-tree", deadline, { status: "not_needed", fallback_reasons: [] });
    await options.waitForTurn(deadline.remainingMs());
    if (deadline.expired()) return timedOut(before, "working-tree", deadline, { status: "not_needed", fallback_reasons: [] });
  }
  deadline.mark("analysis");
  const temporaryDirectory = mkdtempSync(join(tmpdir(), "diffci-verify-"));
  try {
    if (deadline.expired()) return timedOut(before, "working-tree", deadline, { status: "not_needed", fallback_reasons: [] });
    const observation = await observe({
      repoPath,
      env: options.env,
      version: options.version,
      engineSha: options.engineSha,
      baseOverride: before.baseSha,
      headOverride: before.commitSha,
      // Planned with real paths so the selected tests can run; only the receipt is redacted (redactReceipt).
      reportPath: join(temporaryDirectory, "observation.json"),
      selectTestPhases: true,
      analysisTimeoutMs: Math.max(1, deadline.remainingMs()),
      ...(options.onGraph ? { onGraph: options.onGraph } : {}),
    });
    const stop = options.beforeRun?.();
    // A caller's pre-run policy hook is still part of verification. It must not turn a just-expired
    // analysis deadline into an unrelated policy block.
    if (deadline.expired()) return timedOut(before, "working-tree", deadline, observationAnalysis(observation), observationCounts(observation.result));
    if (stop) {
      return blocked(before, "working-tree", stop, { status: "not_needed", fallback_reasons: [] }, {
        changedFiles: observation.result?.changedFileCount ?? 0,
      });
    }
    return await executeObservation({ ...options, repoPath }, "working-tree", before, observation, deadline);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

/**
 * Verify HEAD plus only the staged content (`--staged`) or only the named files (`--paths`), 2026-11-17.
 *
 * The scoped tree is checked out in a temporary worktree of HEAD (isolated-worktree.ts) and verified
 * there exactly as `--changed` verifies a checkout, so every other uncommitted file in this checkout is
 * at its HEAD version for analysis and for the tests: it can neither fail nor rescue the result. The
 * receipt names the verified files and the excluded dirty ones. Its tree is the tree a commit of the
 * staged files has, so the pre-push hook reuses a pass of it (outcome-log.ts, reusablePass).
 */
/** The scoped tree, the files it changes from HEAD, and the checkout's other changed files (excluded). */
export function scopedChanges(repoPath: string, scope: VerificationTreeScope): { scoped: WorkingTreeSnapshot; verified: SnapshotChange[]; excluded: SnapshotChange[] } {
  const scoped = captureScopedTree(repoPath, scope);
  const checkout = captureWorkingTreeSnapshot(repoPath);
  return {
    scoped,
    verified: snapshotChanges(repoPath, `${scoped.baseSha}^{tree}`, scoped.treeSha),
    excluded: snapshotChanges(repoPath, scoped.treeSha, checkout.treeSha),
  };
}

export function resurrectedDeletionReason(paths: readonly string[]): string {
  const listed = paths.slice(0, 5).join(", ") + (paths.length > 5 ? ` and ${paths.length - 5} more` : "");
  return `${paths.length} file(s) deleted in this checkout are not in --paths and import a verified file, so they would run at their HEAD version (${listed}); add the deleted paths to --paths, or restore them if the commit keeps them`;
}

export async function verifyScoped(options: VerifyScopedOptions): Promise<VerificationReport> {
  return stamped(await verifyScopedTree(options, new VerifyDeadline(options.timeoutMs)), options.version, options.redactPaths);
}

async function verifyScopedTree(options: VerifyScopedOptions, deadline: VerifyDeadline): Promise<VerificationReport> {
  const repoPath = resolve(options.repoPath);
  const kind = options.scope.kind;
  const shown = (path: string) => options.redactPaths ? redactPath(path, (input) => createHash("sha256").update(input).digest("hex")) : path;
  let scoped: WorkingTreeSnapshot;
  let verified: SnapshotChange[];
  let excluded: SnapshotChange[];
  try {
    ({ scoped, verified, excluded } = scopedChanges(repoPath, options.scope));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return blocked(unknownSnapshot(), kind, message, { status: "ERROR", stage: "context", fallback_reasons: [], error: message });
  }
  const scopedField: ScopedVerification = {
    kind,
    isolation: "temporary-worktree",
    verified_files: verified.map((change) => shown(change.path)),
    excluded_dirty_files: excluded.length,
    excluded_dirty_paths: excluded.slice(0, 50).map((change) => shown(change.path)),
  };

  if (!scoped.changed) {
    return {
      ...baseReport(scoped, kind),
      verification: "passed",
      safe_to_continue: true,
      reason: kind === "staged" ? "nothing is staged: the index matches HEAD" : "the given paths do not differ from HEAD",
      changed_files: 0,
      tests_available: 0,
      tests_selected: 0,
      selection: "none",
      snapshot: { ...baseReport(scoped, kind).snapshot, after_base_sha: scoped.baseSha, after_tree_sha: scoped.treeSha, unchanged: true },
      analysis: { status: "not_needed", fallback_reasons: [] },
      required_actions: [],
      scoped: scopedField,
    };
  }

  if (options.waitForTurn) {
    deadline.mark("queue");
    if (deadline.expired()) return { ...timedOut(scoped, kind, deadline, { status: "not_needed", fallback_reasons: [] }, { changedFiles: verified.length }), scoped: scopedField };
    await options.waitForTurn(deadline.remainingMs());
    if (deadline.expired()) return { ...timedOut(scoped, kind, deadline, { status: "not_needed", fallback_reasons: [] }, { changedFiles: verified.length }), scoped: scopedField };
  }
  deadline.mark("analysis");
  const worktree = createIsolatedWorktree(repoPath, scoped.baseSha, scoped.treeSha, { remainingMs: () => deadline.remainingMs() });
  if ("error" in worktree) {
    if (worktree.timedOut || deadline.expired()) {
      return { ...timedOut(scoped, kind, deadline, { status: "not_needed", fallback_reasons: [] }, { changedFiles: verified.length }), scoped: scopedField };
    }
    return { ...blocked(scoped, kind, worktree.error, { status: "not_needed", fallback_reasons: [] }, { changedFiles: verified.length }), scoped: scopedField };
  }
  if (deadline.expired()) {
    const report = timedOut(scoped, kind, deadline, { status: "not_needed", fallback_reasons: [] }, { changedFiles: verified.length });
    worktree.dispose();
    return { ...report, scoped: scopedField };
  }
  let forward: Record<string, string[]> | undefined;
  let inner: VerificationReport;
  let cleaned: boolean;
  // `--paths` leaves out a file this checkout deleted: the worktree holds it at its HEAD version. When it
  // imports a verified file it would be checked and tested against the change, a tree no commit of the
  // change has (2026-11-29: a run failed only on such resurrected tests). Stop before anything runs.
  const verifiedPaths = new Set(verified.map((change) => change.path));
  const omittedDeletions = kind === "paths" ? excluded.filter((change) => change.status === "deleted").map((change) => change.path) : [];
  const beforeRun = omittedDeletions.length === 0 ? undefined : () => {
    if (!forward) return undefined;
    const resurrected = omittedDeletions.filter((path) => (forward![path] ?? []).some((target) => verifiedPaths.has(target)));
    return resurrected.length === 0 ? undefined : resurrectedDeletionReason(resurrected.map(shown));
  };
  try {
    inner = await verifyChangedSnapshot({
      ...options,
      repoPath: worktree.path,
      onGraph: (graph) => { forward = graph.graph.forward; },
      ...(beforeRun ? { beforeRun } : {}),
    }, deadline);
  } finally {
    cleaned = worktree.dispose();
  }
  if (!cleaned) scopedField.cleanup_failed = worktree.path;

  // Excluded dirty files a verified file imports were verified at their HEAD version: say which.
  const excludedPaths = new Set(excluded.map((change) => change.path));
  const imports = forward
    ? verified.flatMap((change) => {
        const targets = (forward![change.path] ?? []).filter((target) => excludedPaths.has(target));
        return targets.length ? [{ file: shown(change.path), imports: [...new Set(targets)].sort().map(shown) }] : [];
      })
    : [];
  if (imports.length) scopedField.head_version_imports = imports;

  // The verdict is for the tree captured at the start: HEAD and the scoped files must still be it.
  let after: WorkingTreeSnapshot | undefined;
  try { after = captureScopedTree(repoPath, options.scope); } catch { after = undefined; }
  const moved = !after ? "could not re-read the verified files after the run"
    : after.baseSha !== scoped.baseSha ? "HEAD moved while verification was running"
    : after.treeSha !== scoped.treeSha ? (kind === "staged" ? "the index changed while verification was running (another session may have staged files)" : "the given files changed while verification was running")
    : inner.snapshot.before_tree_sha !== scoped.treeSha ? "the temporary worktree did not reproduce the verified files"
    : undefined;
  const importNote = imports.length
    ? `; ${imports.length} verified file(s) import files changed outside the scope, verified at their HEAD version (${imports.slice(0, 3).map((entry) => `${entry.file} -> ${entry.imports.join(", ")}`).join("; ")})`
    : "";
  const report: VerificationReport = { ...inner, scope: kind, reason: `${inner.reason}${importNote}`, scoped: scopedField };
  if (moved) {
    const reason = `${moved}; rerun DiffCI for the new ${kind === "staged" ? "index" : "files"}`;
    return { ...report, verification: "blocked", safe_to_continue: false, reason, required_actions: [reason] };
  }
  return report;
}

/** Verify a real commit range and bind the receipt to the clean commit that was actually executed. */
export async function verifyRange(options: VerifyRangeOptions): Promise<VerificationReport> {
  return stamped(await verifyCommitRange(options, new VerifyDeadline(options.timeoutMs)), options.version, options.redactPaths);
}

async function verifyCommitRange(options: VerifyRangeOptions, deadline: VerifyDeadline): Promise<VerificationReport> {
  const repoPath = resolve(options.repoPath);
  let before: WorkingTreeSnapshot;
  try {
    before = captureWorkingTreeSnapshot(repoPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return blocked(unknownSnapshot(), "commit-range", message, { status: "ERROR", stage: "context", fallback_reasons: [], error: message });
  }
  // A checkout that differs from HEAD only by CRLF line endings is clean: the snapshot leaves those files out.
  if (options.waitForTurn) {
    deadline.mark("queue");
    if (deadline.expired()) return timedOut(before, "commit-range", deadline, { status: "not_needed", fallback_reasons: [] });
    await options.waitForTurn(deadline.remainingMs());
    if (deadline.expired()) return timedOut(before, "commit-range", deadline, { status: "not_needed", fallback_reasons: [] });
  }
  deadline.mark("analysis");
  if (before.changed && !options.isolated) return verifyRangeIsolated(options, repoPath, before, deadline);
  if (before.changed) {
    return blocked(
      before,
      "commit-range",
      "commit-range verification requires a clean checkout; use verify --changed for uncommitted changes",
      { status: "not_needed", fallback_reasons: [] },
    );
  }

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "diffci-verify-"));
  try {
    if (deadline.expired()) return timedOut(before, "commit-range", deadline, { status: "not_needed", fallback_reasons: [] });
    const observation = await observe({
      repoPath,
      env: options.env,
      version: options.version,
      engineSha: options.engineSha,
      baseOverride: options.baseOverride,
      headOverride: options.headOverride,
      // Planned with real paths so the selected tests can run; only the receipt is redacted (redactReceipt).
      reportPath: join(temporaryDirectory, "observation.json"),
      selectTestPhases: true,
      analysisTimeoutMs: Math.max(1, deadline.remainingMs()),
    });
    const covering = options.reuse !== false && !options.policy && !options.shard
      ? await coveringTail(options, repoPath, observation, temporaryDirectory, deadline)
      : undefined;
    if (!covering) return await executeObservation({ ...options, repoPath }, "commit-range", before, observation, deadline);
    const report = await executeObservation({ ...options, repoPath, coveredTail: covering.tail }, "commit-range", before, observation, deadline);
    return { ...report, covered_range: covering.covered, reason: `${report.reason}; ${coveredRangeNote(covering.covered)}` };
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

/** The narrower analysis and the earlier pass that covers the rest of the range, when there is one (covered-range.ts). */
async function coveringTail(options: VerifyRangeOptions, repoPath: string, observation: ObservationReport, directory: string, deadline: VerifyDeadline): Promise<{ tail: NonNullable<ObservationReport["result"]>; covered: CoveredRange } | undefined> {
  const range = observation.commitRange;
  const full = observation.result;
  if (observation.status !== "OBSERVED" || !full || !range || range.baseSha === range.headSha) return undefined;
  const path = outcomeLogPath(repoPath);
  if (!path) return undefined;
  let commits: RangeCommit[];
  try {
    commits = execFileSync("git", ["log", "--format=%H %T", "-n", "200", `${range.baseSha}..${range.headSha}`], { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").filter(Boolean).map((line) => { const [sha, tree] = line.split(" "); return { sha: sha!, tree: tree! }; })
      .filter((commit) => commit.sha !== range.headSha);
  } catch {
    return undefined;
  }
  const candidate = coveringCandidate(readOutcomes(path), commits, process.versions.node);
  if (!candidate || deadline.expired()) return undefined;
  const tailObservation = await observe({
    repoPath, env: options.env, version: options.version, engineSha: options.engineSha,
    baseOverride: candidate.commit.sha, headOverride: range.headSha,
    reportPath: join(directory, "observation-tail.json"), selectTestPhases: true,
    analysisTimeoutMs: Math.max(1, deadline.remainingMs()),
  });
  const tail = tailObservation.result;
  if (tailObservation.status !== "OBSERVED" || !tail || tail.mode !== "SELECTIVE" || tailObservation.timedOut) return undefined;
  const need = full.mode === "SELECTIVE" ? testsOnlyBefore(full.selectedTests, tail.selectedTests) : "all" as const;
  const fullCommand = fullSelection(repoPath, "").command;
  const run = candidate.runs.find((pass) => coversNeed(pass, need, fullCommand));
  if (!run) return undefined;
  const testsCovered = need === "all" ? Math.max(0, (full.totalTestCount ?? 0) - tail.selectedTests.length) : need.length;
  return {
    tail,
    covered: {
      base_sha: range.baseSha, covered_to: candidate.commit.sha, by: run.produced_at,
      ...(run.diffci_version ? { diffci_version: run.diffci_version } : {}), tests_covered: testsCovered,
    },
  };
}

/**
 * Commit-range verification in a dirty checkout (2026-11-23).
 *
 * WHY. A range verifies commits, so uncommitted files cannot be part of it, yet they blocked it outright:
 * agent sessions sharing one DentalPresence checkout leave untracked and edited files behind, and the
 * pre-push hook's own clean check races them (a file written between its `git status` and DiffCI's
 * snapshot), so pushes went out unverified.
 *
 * WHAT. The head commit is checked out in a temporary worktree (isolated-worktree.ts, as --staged and
 * --paths do) and the range is verified there, where the checkout is clean by construction. Installed
 * dependencies are linked in only when the head's lockfiles match this checkout's; otherwise the run says
 * it cannot verify, as before. The uncommitted files are neither verified nor touched.
 */
async function verifyRangeIsolated(options: VerifyRangeOptions, repoPath: string, before: WorkingTreeSnapshot, deadline: VerifyDeadline): Promise<VerificationReport> {
  if (deadline.expired()) return timedOut(before, "commit-range", deadline, { status: "not_needed", fallback_reasons: [] });
  deadline.mark("analysis");
  const git = makeGitRunner(repoPath);
  const resolved = git(["rev-parse", "--verify", `${options.headOverride ?? before.baseSha}^{commit}`]);
  const treeResult = resolved.ok ? git(["rev-parse", "--verify", `${resolved.stdout.trim()}^{tree}`]) : resolved;
  if (!resolved.ok || !treeResult.ok) {
    const message = !treeResult.ok ? treeResult.error : "could not resolve the head commit";
    return blocked(before, "commit-range", `could not resolve the head commit to verify it apart from this checkout's uncommitted changes: ${message}`, { status: "ERROR", stage: "context", fallback_reasons: [], error: message });
  }
  const head = resolved.stdout.trim();
  const tree = treeResult.stdout.trim();
  const worktree = createIsolatedWorktree(repoPath, head, tree, { remainingMs: () => deadline.remainingMs() });
  if ("error" in worktree) {
    if (worktree.timedOut || deadline.expired()) return timedOut(before, "commit-range", deadline, { status: "not_needed", fallback_reasons: [] });
    return blocked(before, "commit-range", `this checkout has uncommitted changes, and verifying ${head.slice(0, 12)} apart from them failed: ${worktree.error}`, { status: "not_needed", fallback_reasons: [] });
  }
  if (deadline.expired()) {
    worktree.dispose();
    return timedOut(before, "commit-range", deadline, { status: "not_needed", fallback_reasons: [] });
  }
  let inner: VerificationReport;
  try {
    // The worktree's HEAD is the head commit, so the range resolves there exactly as it would have here.
    inner = await verifyCommitRange({ ...options, repoPath: worktree.path, isolated: true }, deadline);
  } finally {
    worktree.dispose();
  }
  const note = `verified in a clean temporary worktree of ${head.slice(0, 12)}; this checkout's uncommitted changes were not part of it`;
  return { ...inner, reason: inner.reason ? `${inner.reason}; ${note}` : note };
}

/**
 * Under --redact-paths the analysis plans with real paths, so the selected tests can run, and the receipt
 * carries digests instead (the same sha256-12 as the observation report): the selected tests and their
 * reasons, and those paths wherever the command and reason text name them. The text also names the files
 * the snapshot lists (a file the run changed); `stamped` digests the lists themselves (redactSnapshot).
 */
function redactReceipt(report: VerificationReport, result: ObservationReport["result"], repoPath: string): VerificationReport {
  const digest = (path: string) => redactPath(path, (input) => createHash("sha256").update(input).digest("hex"));
  const snapshot = report.snapshot;
  const known = [...new Set([
    ...(result?.selectedTests ?? []), ...(result?.testsOutsideFullSuite ?? []), ...(result?.changedFiles ?? []),
    ...(result?.ciConfigFindings ?? []).map((finding) => finding.workflow),
    ...(snapshot.written_during_verification ?? []), ...(snapshot.changed_during_verification ?? []).map((change) => change.path),
    ...(snapshot.line_ending_only_changes ?? []),
  ])].filter((path) => path.length > 0);
  // A command names a path as written, or as the `node --test` glob that matches only it, either one
  // shell-escaped when it holds glob characters: `d[1].test.js` runs as "d@([[])1@([]]).test.js".
  const shellForm = (text: string) => commandSpecToString({ executable: "", args: [text] }).slice(1);
  const forms = known.flatMap((path) => {
    const glob = nodeTestGlobForPath(path);
    return [...new Set([path, shellForm(path), ...(glob ? [glob, shellForm(glob)] : [])])].map((form) => [form, digest(path)] as const);
  });
  // The outside-suite reason names the separate project's directory, which is no file the run knows.
  const outside = result?.testsOutsideFullSuite ?? [];
  const projectReason = outside.length ? separateProjectReason(repoPath, outside) : undefined;
  if (projectReason) forms.push([projectReason, separateProjectReason(repoPath, outside, digest)!]);
  forms.sort((left, right) => right[0].length - left[0].length);
  const scrub = (text: string) => forms.reduce((current, [form, hidden]) => current.split(form).join(hidden), text);
  return {
    ...report,
    reason: scrub(report.reason),
    required_actions: report.required_actions.map(scrub),
    ...(report.selected_tests ? { selected_tests: report.selected_tests.map(digest) } : {}),
    ...(report.outside_suite_tests ? { outside_suite_tests: report.outside_suite_tests.map(digest) } : {}),
    ...(report.selection_reasons ? {
      selection_reasons: Object.fromEntries(Object.entries(report.selection_reasons).map(([test, why]) => [digest(test), { ...why, changed_file: digest(why.changed_file) }])),
    } : {}),
    ...(report.command !== undefined ? { command: scrub(report.command) } : {}),
    ...(report.commands ? { commands: report.commands.map(scrub) } : {}),
    ...(report.first_pass ? { first_pass: { ...report.first_pass, commands: report.first_pass.commands.map(scrub) } } : {}),
    ...(report.execution ? { execution: redactMeasurement(report.execution, scrub) } : {}),
    ...(report.timeout ? { timeout: { ...report.timeout, ...(report.timeout.command ? { command: scrub(report.timeout.command) } : {}) } } : {}),
    ...(report.failed_gate_check ? { failed_gate_check: { ...report.failed_gate_check, execution: redactMeasurement(report.failed_gate_check.execution, scrub) } } : {}),
    // Gate checks name the changed files in their reasons, and a NARROWED check's command lists them.
    ...(report.checks ? { checks: report.checks.map((check) => ({ ...check, command: scrub(check.command), reason: scrub(check.reason),
      ...(check.baseline?.head_tail !== undefined ? { baseline: { ...check.baseline, head_tail: scrub(check.baseline.head_tail) } } : {}) })) } : {}),
    ...(report.companion_findings ? { companion_findings: report.companion_findings.map((finding) => ({ ...finding, files: finding.files.map(digest), message: scrub(finding.message), fix: scrub(finding.fix) })) } : {}),
    ...(report.failure_baseline ? {
      failure_baseline: {
        ...report.failure_baseline,
        reason: scrub(report.failure_baseline.reason),
        preexisting: report.failure_baseline.preexisting.map(scrub),
        introduced: report.failure_baseline.introduced.map(scrub),
      },
    } : {}),
    ...(report.analysis.ci_config_findings ? {
      analysis: {
        ...report.analysis,
        ci_config_findings: report.analysis.ci_config_findings.map((finding) => {
          const basename = finding.workflow.slice(finding.workflow.lastIndexOf("/") + 1);
          const hidden = digest(finding.workflow);
          const redactFinding = (text: string) => scrub(text).split(finding.workflow).join(hidden).split(basename).join(hidden);
          return {
            ...finding,
            workflow: hidden,
            message: redactFinding(finding.message),
            ...(finding.dispatch_command ? { dispatch_command: redactFinding(finding.dispatch_command) } : {}),
          };
        }),
      },
    } : {}),
  };
}

/**
 * The snapshot's file lists under --redact-paths: the files the run wrote or changed, and the files that
 * differ only by line endings. Applied to every receipt, including the ones that return before the run.
 */
function redactSnapshot(snapshot: VerificationReport["snapshot"]): VerificationReport["snapshot"] {
  const digest = (path: string) => redactPath(path, (input) => createHash("sha256").update(input).digest("hex"));
  return {
    ...snapshot,
    ...(snapshot.written_during_verification ? { written_during_verification: snapshot.written_during_verification.map(digest) } : {}),
    ...(snapshot.changed_during_verification ? { changed_during_verification: snapshot.changed_during_verification.map((change) => ({ ...change, path: digest(change.path) })) } : {}),
    ...(snapshot.line_ending_only_changes ? { line_ending_only_changes: snapshot.line_ending_only_changes.map(digest) } : {}),
  };
}

/** The run's command, output tails, failing test names and per-file results, with the known paths as digests. */
function redactMeasurement(execution: CommandMeasurement, scrub: (text: string) => string): CommandMeasurement {
  return {
    ...execution,
    command: scrub(execution.command),
    stdoutTail: scrub(execution.stdoutTail),
    stderrTail: scrub(execution.stderrTail),
    ...(execution.failingTests ? { failingTests: execution.failingTests.map(scrub) } : {}),
    ...(execution.testResults ? { testResults: execution.testResults.map((result) => ({ ...result, file: scrub(result.file) })) } : {}),
  };
}

function checkSummary(checks: readonly CheckResult[]): string {
  const ran = checks.filter((check) => check.status === "passed").length;
  const narrowed = checks.filter((check) => check.status === "passed" && check.decision === "NARROWED").length;
  const skipped = checks.length - ran;
  return `ran ${ran} gate check(s) first${narrowed ? ` (${narrowed} narrowed to changed files)` : ""}${skipped ? `, skipped ${skipped} the change does not affect` : ""}`;
}

/** The measurement recorded when the time limit ran out during the gate checks, before the tests started. */
function checksOutOfTime(command: string, wallMs: number): CommandMeasurement {
  const now = new Date().toISOString();
  return { command, exitCode: null, signal: null, timedOut: true, startedAt: now, finishedAt: now, wallMs: 0, stdoutTail: "", stderrTail: `gate checks used the time limit (${wallMs}ms); tests were not run` };
}

export function verificationExitCode(report: VerificationReport): number {
  if (report.verification === "passed") return 0;
  if (report.verification === "failed") return 1;
  return 2;
}

export function formatVerificationSummary(report: VerificationReport): string {
  const lines = [
    `DiffCI verification: ${report.verification.toUpperCase()}`,
    `  scope: ${report.scope}`,
    `  changed files: ${report.changed_files}`,
    `  verification: ${report.selection} (${report.tests_selected}/${report.tests_available} test files)`,
    `  reason: ${report.reason}`,
    `  snapshot: ${report.snapshot.before_tree_sha.slice(0, 12)} (${report.snapshot.unchanged ? "unchanged" : "not confirmed"})`,
  ];
  const hint = report.selection === "full" ? unknownFileHint(report.analysis.fallback_reasons) : undefined;
  if (hint) lines.push(hint);
  if (report.commit_range) lines.splice(2, 0, `  range: ${report.commit_range.base_sha.slice(0, 12)}..${report.commit_range.head_sha.slice(0, 12)}`);
  const scoped = report.scoped;
  if (scoped) {
    const list = (paths: readonly string[], total: number) => `${paths.slice(0, 5).join(", ")}${total > 5 ? `, ${total - 5} more` : ""}`;
    lines.splice(2, 0, `  verified files (HEAD + ${scoped.kind === "staged" ? "index" : "given paths"}, temporary worktree): ${scoped.verified_files.length}${scoped.verified_files.length ? ` (${list(scoped.verified_files, scoped.verified_files.length)})` : ""}`);
    if (scoped.excluded_dirty_files) lines.splice(3, 0, `  excluded: ${scoped.excluded_dirty_files} other changed file(s) in this checkout, verified at HEAD (${list(scoped.excluded_dirty_paths, scoped.excluded_dirty_files)})`);
    if (scoped.cleanup_failed) lines.push(`  warning: could not remove the temporary worktree ${scoped.cleanup_failed}; delete it and run git worktree prune`);
  }
  const lineEndings = report.snapshot.line_ending_only_changes;
  if (lineEndings?.length) {
    lines.push(`  line endings only: ${lineEndings.length}${lineEndings.length === 20 ? "+" : ""} checked-out file(s) differ from HEAD only by CRLF (${lineEndings.slice(0, 3).join(", ")}${lineEndings.length > 3 ? ", ..." : ""}); verified as checked out`);
  }
  const written = report.snapshot.written_during_verification;
  if (written?.length) lines.push(`  written by the run (not in .gitignore): ${written.slice(0, 5).join(", ")}${written.length > 5 ? ", ..." : ""}`);
  if (report.checks) lines.push(`  checks: ${report.checks.map((check) => `${check.id} ${check.status}${check.baseline?.status === "preexisting" ? " (also fails at base)" : ""}${check.cached_tasks ? ` (${check.cached_tasks.tool === "nx" ? "Nx" : "Turborepo"} cache: ${check.cached_tasks.cached}/${check.cached_tasks.total} tasks)` : ""}`).join(", ")}`);
  if (report.timeout) lines.push(`  timeout: ${report.timeout.stage}${report.timeout.command ? ` (${report.timeout.command})` : ""}`);
  for (const finding of report.analysis.ci_config_findings ?? []) {
    lines.push(`  ${finding.message}`);
    if (finding.dispatch_command) lines.push(`  proof run: ${finding.dispatch_command}`);
  }
  const cost = report.cost ? formatRunCost(report.cost, report.outside_suite_tests?.length ?? 0) : undefined;
  if (cost) lines.push(cost);
  const avoided = report.cost ? formatAvoidedCompute(report.cost) : undefined;
  if (avoided) lines.push(avoided);
  for (const finding of report.companion_findings ?? []) lines.push(formatCompanionFinding(finding));
  if (report.queue) {
    const holder = report.queue.waited_for;
    lines.push(`  queued: ${(report.queue.queued_ms / 1000).toFixed(1)}s behind ${holder ? `pid ${holder.pid} (${holder.scope})` : "another verify"}${report.queue.timed_out ? ", then ran in parallel after the queue timeout" : ""}`);
  }
  if (report.command) lines.push(`  command: ${report.command}`);
  // A blocked push has to say what broke, not only that something did (2026-10-30 demo rehearsal: the
  // summary said "exit code 1" and nothing else).
  if (report.verification === "failed" && report.execution) {
    if (report.failed_gate_check) {
      const gateOutput = outputLines(report.failed_gate_check.execution.stdoutTail, report.failed_gate_check.execution.stderrTail);
      if (gateOutput.length) lines.push(`  gate check ${report.failed_gate_check.id} output (last lines):`, ...gateOutput.slice(-6).map((line) => `    ${line.slice(0, 200)}`));
    }
    const failing = report.execution.failingTests ?? [];
    if (failing.length) lines.push(`  failing tests: ${failing.slice(0, 5).join(", ")}${failing.length > 5 ? `, ${failing.length - 5} more` : ""}`);
    const output = outputLines(report.execution.stdoutTail, report.execution.stderrTail);
    if (output.length) lines.push("  output (last lines):", ...output.slice(-6).map((line) => `    ${line.slice(0, 200)}`));
  }
  if (report.enforcement) {
    const fired = report.enforcement.fired_fallback;
    lines.push(`  enforce: ${report.enforcement.applied ? "applied" : fired ? `fell back to full (${fired}: ${report.enforcement.detail})` : "not applied"}`);
  }
  return lines.join("\n");
}

function outputLines(stdout: string | undefined, stderr: string | undefined): string[] {
  return ((stderr?.trim() ? stderr : stdout) ?? "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd())
    .filter((line) => line.trim() && !/^\s+at /.test(line) && !/^Node\.js v/.test(line) && !/^ℹ /.test(line));
}



function fullSelection(repoPath: string, reason: string) {
  const command = inferFullCommand(repoPath).command;
  return { selection: "full" as const, command, commands: command ? [command] : [], reason, outsideSuite: 0, outsideTests: [] as string[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** This deliberately accepts a smaller language than Core's classifier. A report cannot smuggle a
 * shell program into verify; a command the guard cannot re-prove simply broadens to full validation. */
function simpleWorkflowTestCommand(command: string): string | undefined {
  const trimmed = command.trim();
  if (!/^[A-Za-z0-9_./:@=,+%?{}\[\]-]+(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)) return undefined;
  const match = /^(npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?([A-Za-z][\w:.-]*)(?:\s+--(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*)?$/.exec(trimmed);
  if (!match) return undefined;
  const script = match[2]!;
  return script === "test" || script === "t" || script.startsWith("test:") ? trimmed : undefined;
}

function workflowRunSegments(run: string): string[] | undefined {
  if (/[|`$<>()\\]/.test(run) || run.replace(/&&/g, "").includes("&")) return undefined;
  const segments = run.split(/&&|;|\r?\n/).map((segment) => segment.replace(/\s+#.*$/, "").trim()).filter(Boolean);
  return segments.length > 0 ? segments : undefined;
}

function declaredWorkflowTestCommands(workflowText: string, job: string): string[] | undefined {
  let document: unknown;
  try { document = parse(workflowText); } catch { return undefined; }
  if (!isRecord(document) || !isRecord(document.jobs) || !Object.hasOwn(document.jobs, job)) return undefined;
  const value = document.jobs[job];
  if (!isRecord(value) || !Array.isArray(value.steps)) return undefined;
  const commands: string[] = [];
  for (const step of value.steps) {
    if (!isRecord(step) || typeof step.run !== "string") continue;
    const segments = workflowRunSegments(step.run);
    if (!segments) continue;
    for (const segment of segments) {
      const command = simpleWorkflowTestCommand(segment);
      if (command) commands.push(command);
    }
  }
  return [...new Set(commands)];
}

/** Reports are untrusted input. Re-read the current workflow before executing its job-scoped command. */
function verifiedWorkflowCommands(repoPath: string, result: NonNullable<ObservationReport["result"]>): { commands?: string[]; reason: string } | undefined {
  const planned = result.workflowTestCommands;
  if (!planned?.length) return undefined;
  const commands: string[] = [];
  for (const entry of planned) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(entry.workflow) || !entry.job) {
      return { reason: "the report's CI workflow test command has an invalid workflow or job" };
    }
    const file = join(repoPath, entry.workflow);
    if (!existsSync(file)) return { reason: `the report's CI workflow no longer exists: ${entry.workflow}` };
    let declared: string[] | undefined;
    try { declared = declaredWorkflowTestCommands(readFileSync(file, "utf8"), entry.job); } catch { /* handled below */ }
    if (!declared?.includes(entry.command)) {
      return { reason: `the report's command is not the current test command of ${entry.workflow} job ${entry.job}` };
    }
    commands.push(entry.command);
  }
  return { commands: [...new Set(commands)], reason: `CI workflow test job(s): ${planned.map((entry) => `${entry.workflow}#${entry.job}`).join(", ")}` };
}

/**
 * The commands that run a FULL observation's affected tests on their own, before the full suite: the
 * tests the dependency graph did find, which a fallback elsewhere in the change does not make less
 * likely to fail. Only when they are under half the suite, so the extra pass stays small, and only when
 * the planner can run every one of them (paths are not redacted).
 */
export function firstPassParts(repoPath: string, result: NonNullable<ObservationReport["result"]>): { parts: string[]; tests: number } | undefined {
  const tests = result.selectedTests;
  if (result.mode !== "FULL" || tests.length === 0 || !(tests.length * 2 < result.totalTestCount)) return undefined;
  const planned = inferPlannedCommands(repoPath, tests);
  if (!planned) return undefined;
  if ("commands" in planned) return { parts: planned.commands, tests: tests.length };
  // A selected file the runner's glob would not match never runs (as executableSelection checks).
  if (unmatchedNodeTests(planned.single, tests).length) return undefined;
  return { parts: batchCommand(planned.single, tests), tests: tests.length };
}

/** The order to run selected tests in, and under --fail-fast the ones to run first (test-ranking.ts). */
export interface SelectedOrdering {
  order: readonly string[];
  first?: readonly string[];
}

/** Ranks the selected tests by the outcome log's history, or undefined when nothing in it says any is
 * likelier to fail than another, so a repository without history runs its selection exactly as before. */
function rankedOrdering(options: VerifyOptions, result: NonNullable<ObservationReport["result"]>): SelectedOrdering | undefined {
  if (options.rank === false || result.mode !== "SELECTIVE") return undefined;
  const path = outcomeLogPath(options.repoPath);
  const history = testHistory(path ? readOutcomes(path) : []);
  const reasons = result.selectionReasons ?? {};
  const likely = likelyFailures(result.selectedTests, history, reasons);
  if (likely.length === 0) return undefined;
  const order = rankTests(result.selectedTests, history, reasons);
  return { order, ...(options.failFast ? { first: order.filter((test) => likely.includes(test)) } : {}) };
}

/** What the earlier passes of this exact tree in the outcome log cover of this run, if any (treeCover). */
function findTreeCover(options: VerifyOptions, treeSha: string, selection: "selected" | "full", selectedTests: readonly string[], command: string, planned: readonly PlannedCheck[], outsideTests: readonly string[]): TreeCover | undefined {
  const path = outcomeLogPath(options.repoPath);
  if (!path) return undefined;
  // A full run's own command ends with its outside-suite tests, whose list can differ on one tree (a build
  // output the first run leaves behind changes it), so the suite is compared by its own command and those
  // tests by outside_tests. Comparing the whole command reran Core's full suite on an unchanged tree (2026-12-23).
  const fullCommand = fullSelection(options.repoPath, "").command;
  return treeCover(readOutcomes(path), {
    tree_sha: treeSha,
    diffci_version: options.version,
    node_version: process.versions.node,
    selection,
    selected_tests: selectedTests,
    command: selection === "full" ? fullCommand ?? command : command,
    full_command: fullCommand,
    checks: planned.filter((check) => check.decision !== "SKIP").map(({ id, command: checkCommand }) => ({ id, command: checkCommand })),
    outside_tests: outsideTests,
  });
}

const WORKFLOW_FILE = /^\.github\/workflows\/[^/]+\.ya?ml$/;
/** Same rule as ENV_TEMPLATE in Core's file-references.ts, which falls back when a dependency loads the template. */
const ENV_TEMPLATE_FILE = /(?:^|\/)(?:\.env(?:\.[^./]+)*\.(?:example|sample|template|dist)|env\.(?:example|sample|template))$/i;

/**
 * Changed files whose content, on both sides of the range, shows no test run can depend on them:
 *   - a workflow that runs no tests before or after the change (a deploy or triage workflow);
 *   - a package.json edit limited to descriptive fields such as `description`;
 *   - a deno.json edit of only `version` (the plan already ran everything if an import depends on it).
 * Checked here rather than taken from the plan, whose empty selection covers other files too: a comment in
 * the test workflow or a source file no test imports also selects nothing. Anything unreadable is not cleared.
 */
export async function contentClearedPaths(repoPath: string, base: string, head: string, paths: readonly string[]): Promise<Map<string, "workflow" | "manifest">> {
  const cleared = new Map<string, "workflow" | "manifest">();
  const workflows = paths.filter((path) => WORKFLOW_FILE.test(path));
  const manifests = paths.filter((path) => /(?:^|\/)(?:package\.json|deno\.jsonc?)$/.test(path));
  if (!workflows.length && !manifests.length) return cleared;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  try {
    // --no-renames: a renamed workflow is compared as the deletion and addition it is.
    const fields = git("diff", "--no-renames", "--name-status", "-z", base, head).split("\0");
    const status = new Map<string, string>();
    for (let index = 0; index + 1 < fields.length; index += 2) status.set(fields[index + 1]!, fields[index]!);
    const read = (sha: string, path: string) => git("show", `${sha}:${path}`);
    if (workflows.length) {
      // nestedPackageScripts is newer than some bundled Cores, which judge every step by the root scripts.
      type Packages = () => readonly { dir: string }[];
      const { workflowMayRunTests, nestedPackageScripts } = await import("@diffci.com/core/repo/workflow-test-steps") as unknown as {
        workflowMayRunTests: (text: string, scripts: Record<string, string>, packages?: Packages) => boolean;
        nestedPackageScripts?: (files: () => readonly string[], read: (paths: readonly string[]) => readonly string[]) => Packages;
      };
      const packagesAt = (sha: string) => nestedPackageScripts?.(
        () => git("ls-tree", "-r", "--full-tree", "--name-only", "-z", sha).split("\0"), (files) => files.map((path) => read(sha, path)));
      const [basePackages, headPackages] = [packagesAt(base), packagesAt(head)];
      const scriptsAt = (sha: string): Record<string, string> => {
        if (!git("ls-tree", "--name-only", sha, "--", "package.json").trim()) return {};
        const scripts = (JSON.parse(read(sha, "package.json")) as { scripts?: unknown }).scripts;
        return scripts && typeof scripts === "object"
          ? Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
      };
      const before = scriptsAt(base);
      const after = scriptsAt(head);
      // A workflow renamed from one that runs tests removed a test job, whatever its new content says.
      const changed = [...status].filter(([path]) => WORKFLOW_FILE.test(path));
      const runsTests = changed.some(([path, change]) =>
        (change !== "A" && workflowMayRunTests(read(base, path), before, basePackages)) || (change !== "D" && workflowMayRunTests(read(head, path), after, headPackages)));
      if (!runsTests) for (const path of workflows) if (status.has(path)) cleared.set(path, "workflow");
    }
    if (manifests.length) {
      // denoConfigVersionOnly is newer than some bundled Cores, which run everything for the file anyway.
      const { packageJsonChangeKind, denoConfigVersionOnly } = await import("@diffci.com/core/git/git-diff") as typeof import("@diffci.com/core/git/git-diff") & {
        denoConfigVersionOnly?: (path: string, before: string, after: string) => boolean;
      };
      for (const path of manifests) {
        if (status.get(path) !== "M") continue;
        const [before, after] = [read(base, path), read(head, path)];
        if (path.endsWith("package.json") ? packageJsonChangeKind(before, after) === "metadata" : denoConfigVersionOnly?.(path, before, after)) cleared.set(path, "manifest");
      }
    }
  } catch { return new Map(); }
  return cleared;
}

/** What a file nothingToTest accepts is, for the receipt; undefined for any other file. */
function nothingToTestKind(path: string, cleared: ReadonlyMap<string, "workflow" | "manifest"> | undefined): string | undefined {
  if (isDocumentationPath(path)) return "documentation";
  if (/(?:^|\/)\.gitignore$/.test(path)) return ".gitignore";
  if (ENV_TEMPLATE_FILE.test(path)) return "environment templates";
  const kind = cleared?.get(path);
  return kind === "workflow" ? "workflows that run no tests" : kind === "manifest" ? (/deno\.jsonc?$/.test(path) ? "the deno.json version" : "package.json descriptive fields") : undefined;
}

function nothingToTestKinds(paths: readonly string[], cleared: ReadonlyMap<string, "workflow" | "manifest"> | undefined): string {
  const kinds = [...new Set(paths.flatMap((path) => nothingToTestKind(path, cleared) ?? []))];
  return kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds.at(-1)}` : kinds.join("");
}

/** Every changed file is of a kind no test run depends on (nothingToTestKind), and the graph found no test, test-script phase, workflow test job or fallback for it. */
export function nothingToTest(result: NonNullable<ObservationReport["result"]>, cleared?: ReadonlyMap<string, "workflow" | "manifest">): boolean {
  return result.mode === "SELECTIVE"
    && result.selectedTests.length === 0
    && result.fallbackReasons.length === 0
    && !result.testSelection
    && !(result.testPhases?.length)
    && !(result.workflowTestCommands?.length)
    && result.changedFiles.length > 0
    && result.changedFiles.every((path) => nothingToTestKind(path, cleared) !== undefined);
}

/** Shared executable plan for read-only agent selection and verification. */
export function executableSelection(repoPath: string, result: NonNullable<ObservationReport["result"]>, ordering?: SelectedOrdering, shard?: { tests: ReadonlySet<string>; first: boolean }) {
  if (result.testSelection) {
    return fullSelection(repoPath, delegationReason(result.testSelection.tool, result.testSelection.evidence));
  }
  const workflow = result.mode === "SELECTIVE" ? verifiedWorkflowCommands(repoPath, result) : undefined;
  if (workflow) {
    if (!workflow.commands?.length) {
      return fullSelection(repoPath, `selected workflow verification was not executable (${workflow.reason}); broadened to full verification`);
    }
    // A mixed source-and-workflow change needs both independently-derived selections. The workflow
    // command has no file-level coverage proof for those source changes, so do not silently omit them.
    if (result.selectedTests.length > 0) {
      return fullSelection(repoPath, `CI workflow test job changed alongside selected source tests (${workflow.reason}); broadened to full verification`);
    }
    return {
      selection: "selected" as const,
      command: workflow.commands.join(" && "),
      commands: workflow.commands,
      reason: workflow.reason,
      outsideSuite: 0,
      outsideTests: [] as string[],
      // Matrix/job commands are whole invocations, never paths DiffCI can cut across shards.
      unshardable: true,
    };
  }
  let selection: "selected" | "full";
  let command: string | undefined;
  let reason: string;
  let primaryPhases: string[] = [];
  let selectedParts: string[] | undefined;
  const multiple = result.mode === "SELECTIVE" && !result.commandRefusalReason && result.proposedCommands.length > 1
    ? inferSelectedCommands(repoPath, result.proposedCommands, result.selectedTests) : undefined;
  if (multiple?.commands) {
    selection = "selected";
    selectedParts = multiple.commands;
    command = multiple.commands.join(" && ");
    primaryPhases = (result.testPhases ?? []).map(phaseCommand);
    reason = `dependency impact (${multiple.reason})${primaryPhases.length ? `; also ran ${primaryPhases.length} test-script phase(s) that read changed files: ${result.testPhases!.join("; ")}` : ""}`;
  } else if (multiple) {
    selection = "full";
    command = inferFullCommand(repoPath).command;
    reason = `selected verification was not executable (${multiple.reason}); broadened to full verification`;
  } else if (result.mode === "SELECTIVE" && !result.commandRefusalReason && result.proposedCommands.length === 1) {
    const inferred = inferSelectedCommand(repoPath, result.proposedCommands[0]!, result.selectedTests);
    // A selected file the runner's glob would not match never runs, and the rest still pass (2026-11-01).
    const unmatched = inferred.command ? unmatchedNodeTests(inferred.command, result.selectedTests) : [];
    const selected = unmatched.length
      ? { reason: `node --test would not match ${unmatched.length} selected test file(s), such as ${unmatched[0]}` }
      : inferred;
    const phases = result.testPhases ?? [];
    if (selected.command && phases.length) {
      // The selection covers some changed files only through these test-script phases, so they run
      // after the selected files, as the test script would run them (2026-10-28).
      selection = "selected";
      primaryPhases = phases.map(phaseCommand);
      command = selected.command;
      reason = `dependency impact; also ran ${phases.length} test-script phase(s) that read changed files: ${phases.join("; ")}`;
    } else if (selected.command) {
      selection = "selected";
      command = selected.command;
      reason = "dependency impact";
    } else {
      selection = "full";
      const full = inferFullCommand(repoPath);
      command = full.command;
      reason = `selected verification was not executable (${selected.reason}); broadened to full verification`;
    }
  } else {
    selection = "full";
    const full = inferFullCommand(repoPath);
    command = full.command;
    const fallback = result.fallbackReasons[0] ?? result.commandRefusalReason;
    reason = fallback ? `full verification required: ${fallback}` : "full verification required";
  }

  // Affected tests the full command never runs are still affected: run them after the selection
  // rather than counting them in it (2026-10-21).
  const outside = result.testsOutsideFullSuite ?? [];
  let outsideSuite = 0;
  let primary: string | undefined;
  let auxiliaryCommand: string | undefined;
  if (command && outside.length) {
    const auxiliary = result.outsideSuiteCommands?.length === 1 ? inferSelectedCommand(repoPath, result.outsideSuiteCommands[0]!, outside) : undefined;
    if (auxiliary?.command) {
      primary = command;
      auxiliaryCommand = auxiliary.command;
      command = `${command} && ${auxiliary.command}`;
      outsideSuite = outside.length;
      reason = `${reason}; also ran ${outside.length} affected test file(s) the full test command does not run`;
    } else {
      reason = `${reason}; ${outside.length} affected test file(s) outside the full test command were not run (${auxiliary?.reason ?? result.outsideSuiteRefusalReason ?? "no single command covers them"})`;
    }
  }

  // Under --shard each selected command keeps only the shard's files, and the test-script phases and the
  // outside-suite command run in shard 1 (test-shards.ts, 2026-11-06). A command that cannot be cut
  // safely leaves the whole selection to shard 1.
  let shardParts: string[] | undefined;
  let unshardable = false;
  if (shard && selection === "selected" && command) {
    const cut = (selectedParts ?? [primary ?? command]).map((part) => subsetCommand(part, result.selectedTests, shard.tests));
    if (cut.some((part) => part === undefined)) unshardable = true;
    else shardParts = cut.filter((part): part is string => typeof part === "string");
  }
  // A single selected command runs its files likeliest failures first, and under --fail-fast as two
  // invocations, the likely ones and then the rest (test-ranking.ts, 2026-11-06).
  const singleSource = shardParts ? (shardParts.length === 1 ? shardParts[0] : undefined) : primary ?? command;
  const single = selection === "selected" && !selectedParts && ordering ? singleSource : undefined;
  const ordered = single ? orderCommand(single, ordering!.order) : undefined;
  const primaryParts = ordered
    ? (ordering!.first?.length ? splitCommand(ordered, result.selectedTests, ordering!.first) : [ordered]).flatMap((part) => batchCommand(part, result.selectedTests))
    : undefined;
  const extras = !shard || shard.first || unshardable ? [...primaryPhases, ...(auxiliaryCommand ? batchCommand(auxiliaryCommand, outside) : [])] : [];
  // Each part stays within the shell's command-line limit (cmd.exe stops at 8,191 characters).
  const commands = command ? [
    ...(primaryParts ?? shardParts?.flatMap((part) => batchCommand(part, result.selectedTests)) ?? selectedParts ?? batchCommand(primary ?? command, selection === "selected" ? result.selectedTests : [])),
    ...extras,
  ] : [];
  // The outside-suite tests this run executes: in shard 1 only, like the rest of the extras.
  const outsideTests = auxiliaryCommand && extras.length ? outside : [];
  return { selection, command: commands.length ? commands.join(" && ") : shard ? undefined : command, commands, reason, outsideSuite, outsideTests, unshardable };
}

/** A test-script phase as a standalone command. `npm test` puts `node_modules/.bin` on PATH; outside
 * it a repository-local runner such as tsx is reached the way selected TypeScript tests are. */
export function phaseCommand(phase: string): string {
  return /^node\s/.test(phase) ? phase : `npx --no-install ${phase}`;
}
