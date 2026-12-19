import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import { observe } from "./observe.js";
import { globalGateRiskSignals, plannedChecks } from "./gate-checks.js";
import { canHandOffNox } from "./python-session-files.js";
import { hookCommand } from "./hook.js";
import { detectPackageManager } from "./install.js";
import { createIsolatedWorktree } from "./isolated-worktree.js";
import { requireDiffciPackageIdentity } from "./package-identity.js";
import { planPipeline, type BuildStepPlan } from "./pipeline-plan.js";
import { executableSelection, scopedChanges } from "./verify.js";
import { captureScopedTree, captureWorkingTreeSnapshot, type VerificationTreeScope, type WorkingTreeSnapshot } from "./working-tree.js";

/** A rename is its old path and its new one: whatever imported the old path is affected too. */
function changedPaths(repoPath: string, snapshot: WorkingTreeSnapshot): string[] {
  return execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", snapshot.baseSha, snapshot.commitSha], {
    cwd: repoPath, encoding: "utf8", windowsHide: true,
  }).split("\0").filter(Boolean);
}

/** Cheap change discovery, without building the dependency graph. */
export function agentChangedFiles(repoInput: string) {
  const repoPath = resolve(repoInput);
  const before = captureWorkingTreeSnapshot(repoPath);
  const changedFiles = changedPaths(repoPath, before);
  const after = captureWorkingTreeSnapshot(repoPath);
  const unchanged = before.baseSha === after.baseSha && before.treeSha === after.treeSha;
  return {
    schema: "diffci.agent-changes.v1", scope: "working-tree",
    status: unchanged ? "observed" : "blocked", tests_executed: false,
    snapshot: { base_sha: before.baseSha, tree_sha: before.treeSha, unchanged },
    changed_files: changedFiles,
    reason: unchanged ? "current changes relative to HEAD" : "working tree changed during discovery; retry",
  };
}

export type AgentSelectionPlan = Awaited<ReturnType<typeof agentSelection>>;

/** What `diffci_explain_selection` adds to a plan: why each selected test is in it (2026-12-08). */
export interface AgentSelectionOptions {
  explain?: boolean;
}

/** Analyze the live snapshot using the same engine as verification. Never executes tests. */
export async function agentSelection(repoInput: string, options: AgentSelectionOptions = {}) {
  const repoPath = resolve(repoInput);
  const before = captureWorkingTreeSnapshot(repoPath);
  const changedFiles = changedPaths(repoPath, before);
  let graph: DependencyGraphResult | undefined;
  const observation = before.changed ? await observe({
    repoPath, env: process.env, version: "agent-selection-v1",
    baseOverride: before.baseSha, headOverride: before.commitSha,
    // The returned commands include any test-script phases (executableSelection).
    selectTestPhases: true,
    onGraph: (built) => { graph = built; },
  }) : undefined;
  const result = observation?.result;
  // Whether each build (Next.js, Vite, Wrangler, Dockerfile) must run for this change (#346). Never throws.
  const build: BuildStepPlan[] = observation ? (await planPipeline({
    repoPath, range: { baseSha: before.baseSha, headSha: before.commitSha }, ...(graph ? { graph } : {}),
    ...(observation.status === "OBSERVED" && result ? { result } : {}), ...(observation.reason ? { analysisReason: observation.reason } : {}),
  })).build : [];
  const after = captureWorkingTreeSnapshot(repoPath);
  const unchanged = before.baseSha === after.baseSha && before.treeSha === after.treeSha;
  let command: string | undefined;
  let commands: string[] = [];
  let selection: "none" | "selected" | "full" = "none";
  let reason = "no uncommitted changes; use diffci_verify for a committed range";
  if (before.changed) {
    reason = observation?.reason ?? "analysis did not produce a runnable plan";
    if (observation?.status === "OBSERVED" && result) {
      ({ command, commands, selection, reason } = executableSelection(repoPath, result));
      if (!command) reason = `no executable verification command is available: ${reason}`;
    }
  }
  const ready = unchanged && (!before.changed || Boolean(command));
  const planned = ready && before.changed
    ? plannedChecks(repoPath, { baseSha: before.baseSha, headSha: before.commitSha }, { globalRiskSignals: globalGateRiskSignals(result?.riskSignals, { testSelectionDelegated: Boolean(result?.testSelection) }) })
    : [];
  for (const check of planned) {
    if (check.decision !== "SKIP" && check.command.startsWith("nox -s ") && !canHandOffNox(repoPath)) {
      check.decision = "SKIP";
      check.reason = "a bare Nox invocation could load cached bytecode; diffci verify isolates its Python cache";
    }
  }
  const checks = planned.filter((check) => check.decision !== "SKIP");
  return {
    schema: "diffci.agent-selection.v1", scope: "working-tree",
    status: ready ? "planned" : "blocked", tests_executed: false,
    snapshot: { base_sha: before.baseSha, tree_sha: before.treeSha, unchanged },
    changed_files: changedFiles, selection,
    selected_tests: selection === "selected" ? result?.selectedTests ?? [] : [],
    tests_available: result?.totalTestCount ?? 0,
    tests_selected: selection === "full" ? result?.totalTestCount ?? 0 : selection === "selected" ? result?.selectedTests.length ?? 0 : 0,
    command: ready ? command : undefined,
    // Run these one after another when present: the joined command exceeds the shell's limit.
    ...(ready && commands.length > 1 ? { commands } : {}),
    // The rest of the repository's gate (lint, typecheck, check scripts), to run before the tests.
    checks,
    skipped_checks: planned.filter((check) => check.decision === "SKIP").map(({ id, reason }) => ({ id, reason })),
    // Per build target: build, or reuse the previous artifact, with the build key and why. Absent when the
    // repository has no build target or nothing changed.
    ...(build.length ? { build } : {}),
    reason: unchanged ? reason : "working tree changed during analysis; reanalyze",
    fallback_reasons: result?.fallbackReasons ?? [],
    analysis_status: observation?.status ?? "not_needed",
    analysis_mode: result?.mode,
    graph_confidence: result?.graph.effectiveConfidence ?? result?.graph.confidence,
    risk_signals: result?.riskSignals ?? [],
    // Per selected test, the first changed file that pulled it in and how; per blocked file, the
    // chain of readers that forced the full suite. Only on request: large selections make it long.
    ...(options.explain ? {
      selection_reasons: selection === "selected" ? result?.selectionReasons ?? {} : {},
      ...(result?.fallbackDetails ? { fallback_details: result.fallbackDetails } : {}),
    } : {}),
    required_ci_authoritative: true,
  };
}

/** A repository-relative path as the graph names it, or undefined when it leaves the repository. */
function repositoryPath(path: string): string | undefined {
  const normalized = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) return undefined;
  return normalized;
}

/**
 * What an edit to `paths` would reach, asked before the edit (#408): the tests `diffci verify` would select
 * if only these files changed, with the evidence for each, or the fallback that would run the full suite.
 * Same graph, UNSAFE and fallback rules as verify; it runs nothing. The analysis sees the files on disk
 * now, so it answers for the current checkout, uncommitted edits included. A path that does not exist yet
 * (a file the agent means to create) reaches nothing and is listed in `missing_paths`.
 */
export async function agentImpact(repoInput: string, paths: readonly string[]) {
  const repoPath = resolve(repoInput);
  const named = [...new Set(paths.map(repositoryPath))];
  const outside = paths.filter((path) => repositoryPath(path) === undefined);
  const inside = named.filter((path): path is string => path !== undefined);
  const present = inside.filter((path) => existsSync(join(repoPath, path)));
  const missing = inside.filter((path) => !present.includes(path));
  const base = {
    schema: "diffci.agent-impact.v1", tests_executed: false,
    paths: present, missing_paths: missing, ...(outside.length ? { rejected_paths: outside } : {}),
  };
  const blocked = (reason: string) => ({
    ...base, status: "blocked" as const, reach: "unknown" as const, tests: [] as string[], tests_available: 0, tests_reached: 0,
    reasons: {}, fallback_reasons: [] as string[], risk_signals: [] as unknown[], reason,
  });
  if (outside.length) return blocked(`paths must be repository-relative and stay inside the repository: ${outside.join(", ")}`);
  if (present.length === 0) return blocked(missing.length ? "none of the paths exists yet, so nothing imports them" : "no paths given");
  const before = captureWorkingTreeSnapshot(repoPath);
  const observation = await observe({
    repoPath, env: process.env, version: "agent-impact-v1",
    baseOverride: before.commitSha, headOverride: before.commitSha, impactPaths: present,
    selectTestPhases: true,
  });
  const result = observation.result;
  if (observation.status !== "OBSERVED" || !result) return blocked(observation.reason ?? "analysis did not produce a result");
  const reach = result.testSelection ? "delegated" as const : result.mode === "FULL" ? "full" as const : "selected" as const;
  const tests = reach === "selected" ? result.selectedTests : [];
  const reason = reach === "delegated" ? result.testSelection!.reason
    : reach === "full" ? `an edit to these files runs the full suite: ${result.fallbackReasons.join("; ") || "full validation required"}`
    : tests.length ? `an edit to these files reaches ${tests.length} of ${result.totalTestCount} test file(s)` : "no test file depends on these files";
  return {
    ...base,
    status: "observed" as const,
    reach,
    tests,
    tests_available: result.totalTestCount,
    tests_reached: reach === "full" ? result.totalTestCount : tests.length,
    // Per test: the named file that reaches it, how, and whether the link was read from source or inferred.
    reasons: reach === "selected" ? result.selectionReasons ?? {} : {},
    ...(result.testPhases?.length ? { test_phases: result.testPhases } : {}),
    fallback_reasons: result.fallbackReasons,
    ...(result.fallbackDetails ? { fallback_details: result.fallbackDetails } : {}),
    graph_confidence: result.graph.effectiveConfidence ?? result.graph.confidence,
    risk_signals: result.riskSignals ?? [],
    reason,
  };
}

export type AgentImpact = Awaited<ReturnType<typeof agentImpact>>;

/**
 * Why one test is or is not in the plan (#408): for the current uncommitted change, or for an edit to
 * `paths` when they are given. A thin reading of the same selection `diffci_explain_selection` returns.
 */
export async function agentExplain(repoInput: string, test: string, paths?: readonly string[]) {
  const target = repositoryPath(test) ?? test;
  const impact = paths?.length ? await agentImpact(repoInput, paths) : undefined;
  const plan = impact ? undefined : await agentSelection(repoInput, { explain: true });
  const status = impact?.status ?? (plan!.status === "blocked" ? "blocked" : "observed");
  const selected = impact ? impact.tests : plan!.selected_tests;
  const reasons = (impact ? impact.reasons : plan!.selection_reasons ?? {}) as Record<string, unknown>;
  const fallback = impact ? impact.fallback_reasons : plan!.fallback_reasons;
  const full = impact ? impact.reach === "full" : plan!.selection === "full";
  const delegated = impact ? impact.reach === "delegated" : false;
  const nothing = !impact && plan!.selection === "none";
  const verdict = status === "blocked" ? "UNKNOWN"
    : nothing ? "NOTHING_CHANGED"
    : selected.includes(target) ? "SELECTED"
    : delegated ? "DELEGATED"
    : full ? "FULL_SUITE"
    : "NOT_SELECTED";
  const reason = verdict === "UNKNOWN" ? (impact?.reason ?? plan!.reason)
    : verdict === "NOTHING_CHANGED" ? "there are no uncommitted changes; pass paths to ask what an edit to them would reach"
    : verdict === "SELECTED" ? "a changed file reaches this test; see evidence"
    : verdict === "DELEGATED" ? (impact?.reason ?? "test selection is delegated to the repository's own tool")
    : verdict === "FULL_SUITE" ? `every test runs, this one included: ${fallback.join("; ") || "full validation required"}`
    : "no dependency path from any changed file reaches this test, and no fallback applies";
  return {
    schema: "diffci.agent-explain.v1", tests_executed: false, status, test: target, verdict, reason,
    changed_files: impact ? impact.paths : plan!.changed_files,
    ...(reasons[target] ? { evidence: reasons[target] } : {}),
    fallback_reasons: fallback,
  };
}

/** How this repository runs DiffCI from a shell: its installed binary, or a pinned npx package. */
function diffciInvocation(repoPath: string, version: string): string {
  let declared = false;
  try {
    const manifest = JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    declared = ["dependencies", "devDependencies", "optionalDependencies"].some((field) => Boolean(manifest[field]?.["@diffci.com/diffci"]));
  } catch { /* no package.json: the pinned package below */ }
  if (!declared) return hookCommand(undefined, version);
  try { return hookCommand(detectPackageManager(repoPath), version); }
  catch { return hookCommand("npm", version); }
}

/**
 * A path as one shell word in POSIX shells, cmd.exe and PowerShell, or undefined when no quoting is
 * literal in all three. Inside double quotes `$` and backticks still expand (POSIX, PowerShell), `%` and
 * `!` expand in cmd.exe, and `\` and `"` cannot be escaped the same way in each. The agent runs this
 * command as written, so a repository file named `$(…).ts` must never reach it (CodeQL alert 36).
 */
export function shellPath(path: string): string | undefined {
  if (/^[A-Za-z0-9_./@+-]+$/.test(path)) return path;
  return /[$`"\\%!\0-\x1f\x7f]/.test(path) ? undefined : `"${path}"`;
}

/** The one command that verifies `scope` in isolation, as `diffci_select_tests` returns it, or undefined when a path cannot be quoted safely. */
export function scopedVerifyCommand(repoPath: string, scope: VerificationTreeScope, version = requireDiffciPackageIdentity().version): string | undefined {
  const run = diffciInvocation(repoPath, version);
  if (scope.kind === "staged") return `${run} verify --staged --json`;
  const words = scope.paths.map(shellPath);
  return words.every((word) => word !== undefined) ? `${run} verify --json --paths ${words.join(" ")}` : undefined;
}

const UNQUOTABLE_PATH = "a path contains a character no shell quoting keeps literal ($ ` \" \\ % ! or a control character), so DiffCI returns no command to paste; stage the files and use scope \"staged\", or run `diffci verify --paths` with the path quoted for your shell";

/**
 * The plan for HEAD plus only the staged files, or only the named files (2026-11-17), made in the same
 * temporary worktree `verify --staged` / `--paths` verifies in. Its `command` is that one verify
 * command, which runs the gate checks and the selected tests in isolation: the selected test command
 * itself would run in the shared checkout, where other sessions' files could change its result.
 */
export async function agentScopedSelection(repoInput: string, scope: VerificationTreeScope, options: AgentSelectionOptions = {}) {
  const repoPath = resolve(repoInput);
  const { scoped, verified, excluded } = scopedChanges(repoPath, scope);
  const scopeFields = {
    scope: scope.kind,
    isolation: "temporary-worktree" as const,
    excluded_dirty_files: excluded.length,
    excluded_dirty_paths: excluded.slice(0, 50).map((change) => change.path),
  };
  const command = scopedVerifyCommand(repoPath, scope);
  const unplanned = (status: "planned" | "blocked", reason: string) => ({
    schema: "diffci.agent-selection.v1", ...scopeFields, status, tests_executed: false,
    snapshot: { base_sha: scoped.baseSha, tree_sha: scoped.treeSha, unchanged: true },
    changed_files: verified.map((change) => change.path), selection: "none" as const, selected_tests: [] as string[],
    tests_available: 0, tests_selected: 0, command: undefined, checks: [], skipped_checks: [], reason,
    fallback_reasons: [], analysis_status: "not_needed", risk_signals: [], required_ci_authoritative: true,
  });
  if (!scoped.changed) return unplanned("planned", scope.kind === "staged" ? "nothing is staged: the index matches HEAD" : "the given paths do not differ from HEAD");
  if (command === undefined) return unplanned("blocked", UNQUOTABLE_PATH);
  const worktree = createIsolatedWorktree(repoPath, scoped.baseSha, scoped.treeSha);
  if ("error" in worktree) return unplanned("blocked", worktree.error);
  let plan: AgentSelectionPlan;
  try { plan = await agentSelection(worktree.path, options); }
  finally { worktree.dispose(); }
  const after = captureScopedTree(repoPath, scope);
  const unchanged = plan.snapshot.unchanged && after.baseSha === scoped.baseSha && after.treeSha === scoped.treeSha;
  const ready = unchanged && plan.status === "planned";
  return {
    ...plan,
    ...scopeFields,
    status: ready ? "planned" : "blocked",
    snapshot: { base_sha: scoped.baseSha, tree_sha: scoped.treeSha, unchanged },
    changed_files: verified.map((change) => change.path),
    // What the verify command runs inside the temporary worktree, for reading, not for running here.
    ...(plan.command ? { worktree_command: plan.command } : {}),
    command: ready ? command : undefined,
    commands: undefined,
    reason: unchanged ? plan.reason : `the ${scope.kind === "staged" ? "index" : "given files"} or HEAD changed during analysis; reanalyze`,
  };
}

export type AgentScopedSelectionPlan = Awaited<ReturnType<typeof agentScopedSelection>>;

/**
 * One plain sentence ahead of the JSON, naming the exact command to run (2026-10-28). Agents given only
 * the JSON plan mostly went on to pick their own test files or run the whole suite; the first line is
 * what they act on, so it says what to run and nothing else.
 */
export function selectionInstruction(plan: AgentSelectionPlan | AgentScopedSelectionPlan): string {
  if (plan.status === "blocked") return `DiffCI could not plan this change: ${plan.reason}. Run the repository's normal verification and report this.`;
  if (plan.selection === "none") return `Nothing to verify: ${plan.reason}.`;
  const scope = plan.selection === "selected"
    ? `DiffCI selected ${plan.tests_selected} of ${plan.tests_available} test files`
    : `DiffCI requires the full suite (${plan.reason})`;
  if ("isolation" in plan) {
    // One command: it runs the gate checks and the tests in the temporary worktree, where only the
    // scoped files differ from HEAD.
    const what = plan.scope === "staged" ? "HEAD plus your staged files" : "HEAD plus the given files";
    const excluded = plan.excluded_dirty_files ? ` ${plan.excluded_dirty_files} other changed file(s) in this checkout are excluded and stay at their HEAD version.` : "";
    return `${scope} for ${what}.${excluded} Run exactly:\n${plan.command}\nIt runs the gate checks and those tests in a temporary worktree. Over MCP, diffci_run_affected_tests with the same scope${plan.scope === "paths" ? " and paths" : ""} runs the same verification. Do not run the selected tests in this checkout, substitute your own test files, or run the full suite.`;
  }
  const testCommands = plan.commands && plan.commands.length > 1 ? plan.commands : [plan.command];
  const all = [...plan.checks.map((check) => check.command), ...testCommands];
  const skipped = plan.skipped_checks?.length ? ` ${plan.skipped_checks.length} other gate check(s) are not affected by this change.` : "";
  const gate = plan.checks.length ? ` The repository's gate also runs ${plan.checks.length} check(s) (${plan.checks.map((check) => check.id).join(", ")}); run them first.${skipped}` : skipped;
  const run = all.length > 1
    ? `Run these commands in order, exactly as given:\n${all.join("\n")}`
    : `Run exactly:\n${all[0]}`;
  return `${scope}.${gate} ${run}\nDo not substitute your own test files, checks or the full suite.`;
}
