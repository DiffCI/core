import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import type { DeployEnvironment } from "./deploy-plan.js";
import { collectEnforcementContext, evaluateEnforcement, ENFORCE_VARIABLE, type EnforcementDecision } from "./enforce-policy.js";
import { inferFullCommand } from "./full-command.js";
import { globalGateRiskSignals, plannedChecks, type PlannedCheck } from "./gate-checks.js";
import { makeGitRunner, observe } from "./observe.js";
import { planPipeline, type BuildStepPlan, type PipelinePlan } from "./pipeline-plan.js";
import type { CiConfigFinding, ObservationReport, SelectionReason } from "./report.js";
import { executableSelection } from "./verify.js";
import { measureCommand, type CommandMeasurement } from "./verify-savings.js";

/**
 * `diffci gate` in observe mode (2026-10-30, docs/design/pipeline-impact.md, phase 2).
 *
 * WHY. Builds that run a script instead of workflow jobs (DentalPresence's Cloudflare Sandbox build runs
 * `npm run check` and its whole test suite on every staging build, about 19 of 44 build-hours) cannot use
 * per-job `if:` conditions. `diffci gate` replaces that script. Before anything is skipped in a build, the
 * miss rate has to be measured on real builds, so this mode changes nothing about what runs.
 *
 * WHAT IT DOES. Runs every leaf of the gate and the full test command, exactly as the build would, and
 * exits with their result. Alongside, it records what DiffCI would have done for the same commit range:
 * each check's RUN/NARROWED/SKIP decision and the test selection. A miss is a step DiffCI would have
 * skipped or narrowed that failed in full while DiffCI's version passed; those are only rerun when the full
 * step failed, so a passing build pays for nothing but the analysis. `--measure-selected` also runs the
 * narrowed checks and selected tests on passing builds, to measure rather than estimate the saving.
 *
 * DiffCI never decides the build's outcome here: an analysis that fails still runs and reports the full gate.
 */

export const GATE_SCHEMA = "diffci.gate.v1" as const;

export type StepStatus = "passed" | "failed" | "timed_out" | "not_run";

export interface StepRun {
  status: StepStatus;
  wall_ms?: number;
  exit_code?: number | null;
}

export interface GateCheckReport {
  id: string;
  kind: PlannedCheck["kind"];
  /** What DiffCI would have done; UNPLANNED when the change could not be analysed. */
  decision: PlannedCheck["decision"] | "UNPLANNED";
  /** Enforce mode only: what actually ran for this check. */
  executed?: "full" | "narrowed" | "skipped";
  reason: string;
  command: string;
  narrowed_command?: string;
  full: StepRun;
  narrowed?: StepRun;
  /** The full step failed and DiffCI would have skipped it, or its narrowed run passed. */
  missed?: boolean;
}

export interface GateTestReport {
  command: string;
  full: StepRun & { failing_tests?: string[] };
  selection: "selected" | "full" | "unavailable";
  reason: string;
  tests_selected: number;
  tests_available: number;
  selected_commands?: string[];
  selected?: StepRun;
  missed?: boolean;
  /** Enforce mode only: what actually ran. */
  executed?: "full" | "selected";
}

/** Enforce mode: whether the plan was applied, and every step it skipped or narrowed, with the reason. */
export interface GateEnforcement {
  applied: boolean;
  /** `applied`: the plan ran. `periodic`: the planned full run, whose misses are reported. `not-opted-in`: the
   * repository's `enforce` policy does not allow it (kill switch, not approved, open miss, untrusted range...).
   * `unknown`: no usable plan or analysis. */
  kind: "applied" | "periodic" | "not-opted-in" | "unknown";
  /** Why the full gate ran instead. */
  reason: string;
  /** The `enforce` policy check that stopped enforcement (see enforce-policy.ts), when `kind` is `not-opted-in`. */
  fired_fallback?: string;
  /** Periodic full run: the steps DiffCI's plan would have skipped or narrowed that failed in full. */
  misses?: string[];
  /** Periodic full run with misses: the entries to add to `enforce.openUnsafeMisses` in diffci.config.json, which
   * then keeps the full gate running until a person clears them. Never written to the file automatically: the
   * policy is read at the range base so a change cannot approve (or clear) itself, and CI has nowhere to commit. */
  open_unsafe_misses?: GateUnsafeMiss[];
  full_run_every?: number;
  skipped: { id: string; reason: string }[];
  narrowed: { id: string; reason: string; command: string }[];
  tests?: { selection: "selected" | "full" | "unavailable"; reason: string; commands?: string[] };
}

/** An `enforce.openUnsafeMisses` entry from the gate's periodic full run. The policy only counts entries, so the
 * shape differs from enforce-misses' test-level entries: here the unit is a gate step. */
export interface GateUnsafeMiss {
  source: "gate-periodic";
  step: string;
  mainSha: string | null;
  detectedAt: string;
  run?: string;
}

export interface GateReport {
  schema: typeof GATE_SCHEMA;
  schema_version: "1";
  produced_at: string;
  diffci_version: string;
  mode: "observe" | "enforce";
  /** Present in enforce mode. */
  enforcement?: GateEnforcement;
  /** Present when the build runs its checks and tests as separate stages (`--only`). */
  only?: "checks" | "tests";
  /** Present when a plan was supplied (`--plan`): whether it was used. Analysis time then belongs to the
   * planning step, not this report. */
  plan?: "supplied" | "unusable";
  range?: { base_sha: string; head_sha: string; source: string };
  analysis: { status: string; reason?: string; mode?: string; fallback_reasons: string[]; duration_ms?: number; ci_config_findings?: CiConfigFinding[]; global_risk_signals?: string[] };
  gate: { status: "passed" | "failed"; wall_ms: number; reason: string };
  checks: GateCheckReport[];
  tests?: GateTestReport;
  summary: {
    /** Every gate step run one after another, as observed. */
    full_ms: number;
    /** Analysis plus the steps DiffCI would have run. */
    diffci_ms: number;
    saved_ms: number;
    /** `measured` when every step DiffCI would have run was timed; `estimated` when narrowed checks count at
     * their full time and selected tests in proportion to the files selected. */
    basis: "measured" | "estimated";
    misses: string[];
  };
}

export interface GateOptions {
  repoPath: string;
  env: Record<string, string | undefined>;
  version: string;
  engineSha?: string;
  baseOverride?: string;
  headOverride?: string;
  /** The build's full test command; defaults to the repository's conventional one (`npm test`). */
  tests?: string;
  /** The build's gate scripts beyond `check`; replaces the scripts CI workflows add. */
  scripts?: readonly string[];
  measureSelected?: boolean;
  /** `enforce` runs the plan instead of observing it; the default observes. */
  mode?: "observe" | "enforce";
  /** Enforce mode: run the full gate on about one commit in this many (chosen from the commit id, so every
   * stage of a build agrees), so misses keep being measured. 0 turns it off. Default 10. */
  fullEvery?: number;
  /** Run one half of the gate, for builds that run checks and tests as separate stages (DentalPresence
   * runs `npm run check` on the host and its tests in a container, because together they exhausted the
   * builder's memory). */
  only?: "checks" | "tests";
  timeoutMs: number;
  tailBytes: number;
  /** A plan from `gate --plan-out`, used instead of analysing here (no git history needed). */
  plan?: unknown;
  /** The commit being gated; a plan for another commit is not used. */
  expectHead?: string;
  /** Injected for tests: the repository's `enforce` policy decision for a plan made here. */
  decideEnforcement?: (observation: ObservationReport) => EnforcementDecision;
  /** Injected for tests. */
  run?: (command: string, options: { cwd: string; timeoutMs: number; tailBytes: number }) => CommandMeasurement;
  analyse?: (options: Parameters<typeof observe>[0]) => Promise<ObservationReport>;
  /** The environment the plan's deploy decisions are for. Default production, where a deploy is never
   * skipped, only reused (#347); `preview` allows `skip` for a target whose build inputs did not change. */
  deployEnvironment?: DeployEnvironment;
}

export const DEFAULT_FULL_EVERY = 10;

/** True for about one commit in `every`; derived from the commit id so a re-run of the build agrees. */
export function periodicFullRun(headSha: string | undefined, every: number): boolean {
  if (!headSha || every <= 0) return false;
  const value = Number.parseInt(headSha.slice(0, 8), 16);
  return Number.isFinite(value) && value % every === 0;
}

function stepRun(measurement: CommandMeasurement): StepRun {
  const status: StepStatus = measurement.timedOut ? "timed_out" : measurement.exitCode === 0 && measurement.signal === null ? "passed" : "failed";
  return { status, wall_ms: measurement.wallMs, exit_code: measurement.exitCode };
}

export const GATE_PLAN_SCHEMA = "diffci.gate-plan.v1" as const;

/**
 * DiffCI's decisions for a range, without running anything. A build whose gate runs where there is no git
 * history (DentalPresence's Sandbox receives a `git archive` of one commit) plans where the checkout is
 * (`gate --plan-out`) and ships the plan to the stage that runs the gate (`gate --plan`).
 */
export interface GatePlan {
  schema: typeof GATE_PLAN_SCHEMA;
  diffci_version: string;
  range?: { base_sha: string; head_sha: string; source: string };
  analysis: GateReport["analysis"];
  checks: PlannedCheck[];
  /** Written when the plan is made for enforce mode (`--mode enforce`): whether the repository's `enforce`
   * policy (read at the range base, see enforce-policy.ts) allows the plan to replace the full gate. A plan
   * without it is never enforced. */
  enforcement?: { allowed: boolean; fired_fallback: string | null; detail: string };
  tests: {
    selection: "selected" | "full" | "unavailable";
    reason: string;
    tests_selected: number;
    tests_available: number;
    selected_commands?: string[];
    /** Why each selected test was selected (ObservationResult.selectionReasons). */
    selection_reasons?: Record<string, SelectionReason>;
    /** Every test file the change affects when the analysis is SELECTIVE: the selected tests plus affected tests
     * the full test command does not run (ObservationResult.testsOutsideFullSuite). `plan --steps` narrows a
     * separate `node --test` / `tsx --test` script to the ones it runs, or skips it (DiffCI/core#349). */
    affected_tests?: string[];
    /** The selected test files when `verify --shard` can split them between jobs (test-shards.ts, planShards). */
    splittable?: string[];
  };
  /** Per build target (Next.js, Vite, Wrangler, Dockerfile): `build` or `reuse`, with the build key and why
   * (DiffCI/core#346). Added within v1: absent when the repository has no build target (and in plans from
   * earlier versions). Anything DiffCI does not understand is `build`. */
  build?: BuildStepPlan[];
  /** Per deploy target, exactly what `diffci deploy-plan` decides (DiffCI/core#347): `deploy`, `reuse` or, on
   * a preview only, `skip`. Added within v1: absent when the repository has no deploy target. */
  deploy?: PipelinePlan["deploy"];
}

export async function planGate(options: Omit<GateOptions, "plan" | "expectHead" | "run" | "timeoutMs" | "tailBytes" | "measureSelected" | "only" | "tests">): Promise<GatePlan> {
  const repoPath = resolve(options.repoPath);
  const temporary = mkdtempSync(join(tmpdir(), "diffci-gate-"));
  let observation: ObservationReport | undefined;
  let analysisError: string | undefined;
  let graph: DependencyGraphResult | undefined;
  try {
    observation = await (options.analyse ?? observe)({
      repoPath, env: options.env, version: options.version, engineSha: options.engineSha,
      baseOverride: options.baseOverride, headOverride: options.headOverride,
      reportPath: join(temporary, "observation.json"), selectTestPhases: true,
      onGraph: (built) => { graph = built; },
    });
  } catch (error) {
    analysisError = error instanceof Error ? error.message : String(error);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
  const range = observation?.commitRange;
  const result = observation?.status === "OBSERVED" ? observation.result : undefined;
  const unanalysed = analysisError ?? observation?.reason ?? "the change could not be analysed";
  const globalRiskSignals = globalGateRiskSignals(result?.riskSignals, { testSelectionDelegated: Boolean(result?.testSelection) });
  const checks = range ? plannedChecks(repoPath, { baseSha: range.baseSha, headSha: range.headSha }, { extraRoots: options.scripts ?? [], globalRiskSignals }) : [];
  const selected = result ? executableSelection(repoPath, result) : undefined;
  const selection = !selected || !selected.command ? "unavailable" : selected.selection;
  const cut = result && selection === "selected"
    ? executableSelection(repoPath, result, undefined, { tests: new Set(result.selectedTests.slice(0, 1)), first: true }) : undefined;
  const splittable = cut !== undefined && !("unshardable" in cut && cut.unshardable);
  let enforcement: GatePlan["enforcement"];
  if (options.mode === "enforce") {
    if (!observation) enforcement = { allowed: false, fired_fallback: "analysis-failure", detail: unanalysed };
    else {
      try {
        const decision = options.decideEnforcement
          ? options.decideEnforcement(observation)
          : evaluateEnforcement(collectEnforcementContext(makeGitRunner(repoPath), options.env, observation), observation);
        enforcement = { allowed: decision.fired_fallback === null, fired_fallback: decision.fired_fallback, detail: decision.detail };
      } catch (error) {
        enforcement = { allowed: false, fired_fallback: "analysis-failure", detail: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  // Never fails: an error here builds and deploys everything.
  const pipeline = await planPipeline({
    repoPath, ...(range ? { range: { baseSha: range.baseSha, headSha: range.headSha } } : {}), ...(graph ? { graph } : {}),
    ...(result ? { result } : {}), ...(analysisError ?? observation?.reason ? { analysisReason: unanalysed } : {}), environment: options.deployEnvironment ?? "production",
  });
  return {
    schema: GATE_PLAN_SCHEMA,
    diffci_version: options.version,
    ...(range ? { range: { base_sha: range.baseSha, head_sha: range.headSha, source: range.source } } : {}),
    analysis: {
      status: analysisError ? "ERROR" : observation?.status ?? "ERROR",
      ...(analysisError ?? observation?.reason ? { reason: unanalysed } : {}),
      ...(result?.mode ? { mode: result.mode } : {}),
      fallback_reasons: result?.fallbackReasons ?? [],
      ...(globalRiskSignals.length ? { global_risk_signals: globalRiskSignals } : {}),
      ...(result?.ciConfigFindings?.length ? { ci_config_findings: result.ciConfigFindings } : {}),
      ...(observation?.timings?.totalMs !== undefined ? { duration_ms: observation.timings.totalMs } : {}),
    },
    checks,
    ...(enforcement ? { enforcement } : {}),
    tests: {
      selection,
      reason: selected?.reason ?? unanalysed,
      tests_selected: selection === "selected" ? result?.selectedTests.length ?? 0 : result?.totalTestCount ?? 0,
      tests_available: result?.totalTestCount ?? 0,
      ...(selection === "selected" ? { selected_commands: selected!.commands } : {}),
      ...(result && splittable ? { splittable: result.selectedTests } : {}),
      ...(selection === "selected" && result?.selectionReasons ? { selection_reasons: result.selectionReasons } : {}),
      ...(result?.mode === "SELECTIVE" ? { affected_tests: [...new Set([...result.selectedTests, ...(result.testsOutsideFullSuite ?? [])])] } : {}),
    },
    ...(pipeline.build.length ? { build: pipeline.build } : {}),
    ...(pipeline.deploy.targets.length ? { deploy: pipeline.deploy } : {}),
  };
}

/** A plan that is not this version's, or not for the commit being gated, is not used. */
function usablePlan(plan: unknown, expectHead: string | undefined): { plan?: GatePlan; reason?: string } {
  const candidate = plan as Partial<GatePlan> | undefined;
  if (!candidate || candidate.schema !== GATE_PLAN_SCHEMA || !Array.isArray(candidate.checks) || !candidate.tests || !candidate.analysis) {
    return { reason: "the gate plan is missing or not a diffci.gate-plan.v1 document" };
  }
  if (expectHead && candidate.range?.head_sha !== expectHead) {
    return { reason: `the gate plan is for ${candidate.range?.head_sha ?? "no commit"}, not ${expectHead}` };
  }
  return { plan: candidate as GatePlan };
}

export async function runGate(options: GateOptions): Promise<GateReport> {
  const repoPath = resolve(options.repoPath);
  const run = options.run ?? measureCommand;
  const started = Date.now();
  // The step budget starts after the analysis: a slow analysis must not leave the full gate unrun.
  let stepsStarted = started;
  // A step that would start with no time left is not run: a 0ms timeout would mean no limit at all.
  const execute = (command: string): CommandMeasurement | undefined => {
    const remaining = options.timeoutMs - (Date.now() - stepsStarted);
    return remaining > 0 ? run(command, { cwd: repoPath, timeoutMs: remaining, tailBytes: options.tailBytes }) : undefined;
  };
  const step = (measurement: CommandMeasurement | undefined): StepRun => measurement ? stepRun(measurement) : { status: "not_run" };

  // 1. What DiffCI would do: a plan made elsewhere, or an analysis here. Never fatal: the full gate runs
  //    whatever happens here.
  const supplied = options.plan !== undefined ? usablePlan(options.plan, options.expectHead) : undefined;
  const plan = supplied ? supplied.plan : await planGate(options);
  stepsStarted = Date.now();
  const analysis: GateReport["analysis"] = plan?.analysis ?? { status: "PLAN_UNUSABLE", reason: supplied?.reason, fallback_reasons: [] };
  const unplanned = analysis.reason ?? "the change could not be analysed";
  const analysisMs = supplied?.plan ? 0 : plan?.analysis.duration_ms ?? 0;

  // Enforce applies the plan only when it can be trusted; anything unknown runs the full gate.
  const enforceMode = options.mode === "enforce";
  const fullEvery = options.fullEvery ?? DEFAULT_FULL_EVERY;
  let notApplied: string | undefined;
  let notAppliedKind: GateEnforcement["kind"] = "unknown";
  let firedFallback: string | undefined;
  if (enforceMode) {
    if (options.env[ENFORCE_VARIABLE] !== "on") {
      notApplied = `${ENFORCE_VARIABLE} is not "on", so the full gate ran`;
      notAppliedKind = "not-opted-in";
      firedFallback = "kill-switch";
    } else if (!plan) notApplied = `the gate plan is not usable (${supplied?.reason ?? unplanned}), so the full gate ran`;
    else if (plan.analysis.status !== "OBSERVED") notApplied = `the change was not analysed (${unplanned}), so the full gate ran`;
    else if (!plan.enforcement) notApplied = "the gate plan was not made for enforce mode (no enforcement decision), so the full gate ran";
    else if (!plan.enforcement.allowed) {
      notApplied = `the repository's enforce policy does not allow it (${plan.enforcement.fired_fallback}: ${plan.enforcement.detail}), so the full gate ran`;
      notAppliedKind = "not-opted-in";
      firedFallback = plan.enforcement.fired_fallback ?? undefined;
    } else if (periodicFullRun(plan.range?.head_sha, fullEvery)) {
      notApplied = `periodic full run (about one commit in ${fullEvery}), so misses keep being measured`;
      notAppliedKind = "periodic";
    }
  }
  const enforcing = enforceMode && notApplied === undefined;

  const runChecks = options.only !== "tests";
  const full = runChecks ? plannedChecks(repoPath, undefined, { extraRoots: options.scripts ?? [] }) : [];
  const decisionOf = new Map((plan?.checks ?? []).map((check) => [check.id, check]));

  // 2. The full gate, every leaf, continuing past failures so each one is attributed.
  const checks: GateCheckReport[] = full.map((check) => {
    const decided = decisionOf.get(check.id);
    if (enforcing && decided?.decision === "SKIP") {
      return { id: check.id, kind: check.kind, decision: "SKIP" as const, executed: "skipped" as const, reason: decided.reason, command: check.command, full: { status: "not_run" as const } };
    }
    if (enforcing && decided?.decision === "NARROWED" && decided.command) {
      const narrowed = step(execute(decided.command));
      return { id: check.id, kind: check.kind, decision: "NARROWED" as const, executed: "narrowed" as const, reason: decided.reason, command: check.command, narrowed_command: decided.command, full: { status: "not_run" as const }, narrowed };
    }
    const measured = step(execute(check.command));
    return {
      ...(enforcing ? { executed: "full" as const } : {}),
      id: check.id, kind: check.kind,
      decision: decided?.decision ?? "UNPLANNED",
      reason: decided?.reason ?? unplanned,
      command: check.command,
      ...(decided?.decision === "NARROWED" ? { narrowed_command: decided.command } : {}),
      full: measured,
    };
  });

  const testCommand = options.only === "checks" ? undefined : options.tests ?? inferFullCommand(repoPath).command;
  let tests: GateTestReport | undefined;
  if (testCommand && enforcing && plan?.tests.selection === "selected" && plan.tests.selected_commands?.length) {
    // Selected tests replace the full suite only when the plan says `selected`, run in order.
    let last: CommandMeasurement | undefined;
    let wall = 0;
    let status: StepStatus = "passed";
    for (const command of plan.tests.selected_commands) {
      last = execute(command);
      const result = step(last);
      wall += result.wall_ms ?? 0;
      if (result.status !== "passed") { status = result.status; break; }
    }
    tests = {
      command: testCommand, executed: "selected", full: { status: "not_run" },
      selection: "selected", reason: plan.tests.reason,
      tests_selected: plan.tests.tests_selected, tests_available: plan.tests.tests_available,
      selected_commands: plan.tests.selected_commands,
      selected: { status, wall_ms: wall, exit_code: last?.exitCode ?? null },
    };
  } else if (testCommand) {
    const measurement = execute(testCommand);
    const fullRun = { ...step(measurement), ...(measurement?.failingTests?.length ? { failing_tests: measurement.failingTests } : {}) };
    tests = {
      command: testCommand, full: fullRun,
      ...(enforcing ? { executed: "full" as const } : {}),
      selection: plan?.tests.selection ?? "unavailable",
      reason: plan?.tests.reason ?? unplanned,
      tests_selected: plan?.tests.tests_selected ?? 0,
      tests_available: plan?.tests.tests_available ?? 0,
      ...(plan?.tests.selected_commands ? { selected_commands: plan.tests.selected_commands } : {}),
    };
  }

  // 3. Misses, and optional timing of DiffCI's own versions of the steps. Reruns happen only on failure
  //    unless --measure-selected asks for timings on a passing build.
  for (const check of checks) {
    if (enforcing) break;
    if (check.full.status === "passed" && !options.measureSelected) continue;
    // A step the time limit left unrun has no result, so it cannot be a miss.
    if (check.full.status === "not_run") continue;
    if (check.decision === "SKIP") { check.missed = check.full.status !== "passed"; continue; }
    if (check.decision !== "NARROWED" || !check.narrowed_command) continue;
    check.narrowed = step(execute(check.narrowed_command));
    if (check.full.status !== "passed") check.missed = check.narrowed.status === "passed";
  }
  if (!enforcing && tests?.selected_commands && (tests.full.status !== "passed" || options.measureSelected)) {
    const runs = tests.selected_commands.map((command) => execute(command));
    const failed = runs.findIndex((measurement) => step(measurement).status !== "passed");
    tests.selected = { ...step(runs[failed >= 0 ? failed : runs.length - 1]), wall_ms: runs.reduce((sum, measurement) => sum + (measurement?.wallMs ?? 0), 0) };
    if (tests.full.status !== "passed") tests.missed = tests.selected.status === "passed";
  }

  // 4. Summary. The build's result is the full gate's, never DiffCI's.
  // What ran decides the outcome; a step the plan skipped did not fail, and a narrowed or selected one is judged
  // by its own run.
  const ranStatus = (check: GateCheckReport): StepStatus => check.executed === "skipped" ? "passed" : check.executed === "narrowed" ? check.narrowed?.status ?? "not_run" : check.full.status;
  const testsStatus = (t: GateTestReport): StepStatus => t.executed === "selected" ? t.selected?.status ?? "not_run" : t.full.status;
  const failedSteps = [...checks.filter((check) => ranStatus(check) !== "passed").map((check) => check.id), ...(tests && testsStatus(tests) !== "passed" ? ["tests"] : [])];
  const ranMs = checks.reduce((sum, check) => sum + (check.narrowed?.wall_ms ?? check.full.wall_ms ?? 0), 0) + (tests?.executed === "selected" ? tests.selected?.wall_ms ?? 0 : tests?.full.wall_ms ?? 0);
  const fullMs = enforcing ? ranMs : checks.reduce((sum, check) => sum + (check.full.wall_ms ?? 0), 0) + (tests?.full.wall_ms ?? 0);
  // A step the time limit left unrun has no time in either total, so the comparison is not fully measured.
  let estimated = !enforcing && (checks.some((check) => check.full.status === "not_run") || tests?.full.status === "not_run");
  let diffciMs = analysisMs;
  for (const check of enforcing ? [] : checks) {
    if (check.decision === "SKIP") continue;
    if (check.decision === "NARROWED" && check.narrowed?.wall_ms !== undefined) diffciMs += check.narrowed.wall_ms;
    else {
      if (check.decision === "NARROWED") estimated = true;
      diffciMs += check.full.wall_ms ?? 0;
    }
  }
  if (enforcing) diffciMs += ranMs;
  else if (tests) {
    if (tests.selection !== "selected") diffciMs += tests.full.wall_ms ?? 0;
    else if (tests.selected?.wall_ms !== undefined) diffciMs += tests.selected.wall_ms;
    else {
      estimated = true;
      diffciMs += Math.round((tests.full.wall_ms ?? 0) * (tests.tests_available ? tests.tests_selected / tests.tests_available : 1));
    }
  }
  const misses = enforcing ? [] : [...checks.filter((check) => check.missed).map((check) => check.id), ...(tests?.missed ? ["tests"] : [])];

  return {
    schema: GATE_SCHEMA, schema_version: "1", produced_at: new Date().toISOString(), diffci_version: options.version, mode: enforceMode ? "enforce" : "observe",
    ...(enforceMode ? { enforcement: {
      applied: enforcing,
      kind: enforcing ? "applied" as const : notAppliedKind,
      reason: enforcing ? "the plan was applied" : notApplied!,
      ...(firedFallback ? { fired_fallback: firedFallback } : {}),
      ...(notAppliedKind === "periodic" ? { misses } : {}),
      ...(notAppliedKind === "periodic" && misses.length ? { open_unsafe_misses: gateUnsafeMisses(misses, plan?.range?.head_sha, options.env) } : {}),
      full_run_every: fullEvery,
      skipped: checks.filter((check) => check.executed === "skipped").map((check) => ({ id: check.id, reason: check.reason })),
      narrowed: checks.filter((check) => check.executed === "narrowed").map((check) => ({ id: check.id, reason: check.reason, command: check.narrowed_command! })),
      ...(tests ? { tests: { selection: tests.selection, reason: tests.reason, ...(tests.executed === "selected" ? { commands: tests.selected_commands } : {}) } } : {}),
    } } : {}),
    ...(options.only ? { only: options.only } : {}),
    ...(plan?.range ? { range: plan.range } : {}),
    ...(supplied ? { plan: supplied.plan ? "supplied" as const : "unusable" as const } : {}),
    analysis,
    gate: {
      status: failedSteps.length ? "failed" : "passed",
      wall_ms: Date.now() - started,
      reason: failedSteps.length ? `failed: ${failedSteps.join(", ")}`
        : options.only === "checks" ? "every gate check passed"
          : options.only === "tests" ? (testCommand ? "the tests passed" : "no test command was found")
            : testCommand ? "every gate step passed" : "every gate check passed; no test command was found",
    },
    checks,
    ...(tests ? { tests } : {}),
    summary: { full_ms: fullMs, diffci_ms: diffciMs, saved_ms: fullMs - diffciMs, basis: estimated ? "estimated" : "measured", misses },
  };
}

function gateUnsafeMisses(misses: readonly string[], headSha: string | undefined, env: Record<string, string | undefined>): GateUnsafeMiss[] {
  const run = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  const detectedAt = new Date().toISOString();
  return misses.map((step) => ({ source: "gate-periodic", step, mainSha: headSha ?? null, detectedAt, ...(run ? { run } : {}) }));
}

export function gateExitCode(report: GateReport): number {
  return report.gate.status === "passed" ? 0 : 1;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
/** A step the time limit left unrun did not fail; it reads as not run, and the gate's reason says it failed. */
const stepLabel = (status: StepStatus): string => status === "passed" ? "ok  " : status === "not_run" ? "--  " : "FAIL";
const notRun = (status: StepStatus): string => status === "not_run" ? " (not run)" : "";

export function formatGateSummary(report: GateReport): string {
  const lines = [
    `DiffCI gate (${report.mode}): ${report.gate.status.toUpperCase()} - ${report.gate.reason}`,
    ...(report.enforcement ? [`  enforcement: ${report.enforcement.applied ? "plan applied" : "full gate"} - ${report.enforcement.reason}`] : []),
    ...(report.range ? [`  range: ${report.range.base_sha.slice(0, 12)}..${report.range.head_sha.slice(0, 12)}`] : []),
    `  analysis: ${report.analysis.status}${report.analysis.mode ? ` (${report.analysis.mode})` : ""}${report.analysis.reason ? ` - ${report.analysis.reason}` : ""}`,
  ];
  for (const finding of report.analysis.ci_config_findings ?? []) {
    lines.push(`  ${finding.message}`);
    if (finding.dispatch_command) lines.push(`    proof run: ${finding.dispatch_command}`);
  }
  for (const check of report.checks) {
    if (check.executed === "skipped") { lines.push(`  skip ${check.id} - ${check.reason}`); continue; }
    if (check.executed === "narrowed" && check.narrowed) { lines.push(`  ${stepLabel(check.narrowed.status)} ${check.id} ${seconds(check.narrowed.wall_ms ?? 0)} (narrowed) - ${check.reason}`); continue; }
    lines.push(`  ${stepLabel(check.full.status)} ${check.id} ${seconds(check.full.wall_ms ?? 0)}${notRun(check.full.status)} - DiffCI: ${check.decision}${check.missed ? " (MISSED)" : ""}`);
  }
  if (report.tests) {
    const t = report.tests;
    if (t.executed === "selected" && t.selected) {
      lines.push(`  ${stepLabel(t.selected.status)} tests ${seconds(t.selected.wall_ms ?? 0)} - ${t.tests_selected}/${t.tests_available} test files (selected) - ${t.reason}`);
    } else {
      const scope = t.selection === "selected" ? `${t.tests_selected}/${t.tests_available} test files` : t.selection;
      lines.push(`  ${stepLabel(t.full.status)} tests ${seconds(t.full.wall_ms ?? 0)}${notRun(t.full.status)} - DiffCI: ${scope}${t.missed ? " (MISSED)" : ""}`);
    }
  }
  const s = report.summary;
  if (report.enforcement?.applied) { lines.push(`  ran ${seconds(s.diffci_ms)}`); return lines.join("\n"); }
  lines.push(`  full gate ${seconds(s.full_ms)}, DiffCI ${seconds(s.diffci_ms)} (${s.basis}), would save ${seconds(s.saved_ms)}`);
  lines.push(s.misses.length ? `  MISSES: ${s.misses.join(", ")}` : "  misses: none");
  const entries = report.enforcement?.open_unsafe_misses;
  if (entries?.length) {
    lines.push("  Enforcement is unsafe until these are recorded. Add to enforce.openUnsafeMisses in diffci.config.json (not done automatically):");
    lines.push(...JSON.stringify(entries, null, 2).split("\n").map((line) => `    ${line}`));
  }
  return lines.join("\n");
}
