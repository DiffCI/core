import type { ImpactResult } from "../repo/impact-types.js";
import type { RepositoryProfile } from "../repo/types.js";
import { planSelectiveTestCommands } from "./test-command.js";
import type { CITaskDefinition, TaskRegistry } from "./task-registry.js";
import type { CIPlanner, CIPlannerInput, CommandSpec, ExecutionPlan, PlanEvidence, TaskDecision, TaskStatus } from "./types.js";

const PLAN_VERSION = "5.0.0";

/** Advisory only. A partial list of labels could be mistaken for the whole affected set. */
function djangoAdvisory(profile: RepositoryProfile, impact: ImpactResult): ExecutionPlan["djangoAdvisory"] {
  const routes = profile.djangoTestLabels;
  const affected = impact.affectedTests.map((test) => test.path);
  if (!routes || !affected.some((path) => Object.hasOwn(routes, path))) return;
  // The Django blocker is expected. Any other cause can leave gaps in the affected files.
  const refusalReason = impact.fallbackReasons.find((reason) => !/^Django project detected in .+ requires full validation$/.test(reason));
  if (refusalReason) return { groups: [], refusalReason };
  // Tests can run a view by URL through Django's test client, and with it middleware, context processors, signal
  // handlers and more that Django loads by name. None has an import to select the test.
  const requestFile = profile.djangoRequestFiles?.find((path) => impact.affectedSourceFiles.includes(path));
  if (requestFile) return { groups: [], refusalReason: `The change reaches ${requestFile}, which Django can run in a test that does not import it` };
  const [executable, ...args] = profile.pythonInterpreter ?? [];
  if (!executable) return { groups: [], refusalReason: "No Python interpreter found for manage.py test" };
  const byProject = new Map<string, { paths: string[]; labels: string[] }>();
  for (const path of [...new Set(affected)].sort()) {
    const route = routes[path];
    if (!route) return { groups: [], refusalReason: `${path} is outside the Django test selection` };
    if ("reason" in route) return { groups: [], refusalReason: `${path}: ${route.reason}` };
    const group = byProject.get(route.cwd) ?? { paths: [], labels: [] };
    group.paths.push(path);
    group.labels.push(route.label);
    byProject.set(route.cwd, group);
  }
  return {
    groups: [...byProject].map(([cwd, { paths, labels }]) => ({
      cwd, paths, executable, args: [...args, "manage.py", "test", ...labels],
    })),
  };
}

function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]*)\}/.exec(pattern);
  if (!match) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice((match.index ?? 0) + match[0].length);
  const alternatives = match[1]!.split(",");
  const result: string[] = [];
  for (const alt of alternatives) {
    result.push(...expandBraces(`${prefix}${alt}${suffix}`));
  }
  return result;
}

/**
 * A task input glob as an anchored regex, with the same reading as the research matcher (#178/#179). `**\/`
 * is any number of leading directories, a trailing `/**` is anything below, and any other `**` (`**.js`, a
 * bare `**`) is any run of characters including `/`, as in GitHub's path filters. `*` and `?` stay within one
 * segment, `[...]`/`[!...]` is a character class, `\` escapes the next character, and every other character
 * is literal, so route directories like `app/(marketing)`, `routes/$id.tsx` and `c++/` match themselves.
 */
function regexFrom(pattern: string): RegExp {
  const literal = (character: string): string => character.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  let source = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!;
    if (pattern.startsWith("**/", index)) { source += "(?:.*/)?"; index += 2; continue; }
    if (pattern.startsWith("/**", index) && index + 3 === pattern.length) { source += "(?:/.*)?"; index += 2; continue; }
    if (pattern.startsWith("**", index)) { source += ".*"; index += 1; continue; }
    if (character === "*") { source += "[^/]*"; continue; }
    if (character === "?") { source += "[^/]"; continue; }
    if (character === "\\" && index + 1 < pattern.length) { source += literal(pattern[++index]!); continue; }
    if (character === "[") {
      const close = pattern.indexOf("]", index + 2);
      if (close > index) {
        let body = pattern.slice(index + 1, close);
        const negated = body.startsWith("!") || body.startsWith("^");
        if (negated) body = body.slice(1);
        source += `[${negated ? "^/" : ""}${body.replace(/[\\\]^[]/g, "\\$&")}]`;
        index = close;
        continue;
      }
    }
    source += literal(character);
  }
  return new RegExp(`^${source}$`);
}

function matches(path: string, pattern: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return expandBraces(pattern).some((p) => {
    let regex: RegExp;
    try {
      regex = regexFrom(p);
    } catch {
      // A pattern that is not a valid filter cannot rule a change out: count it as matching, so the
      // task runs rather than the whole plan throwing.
      return true;
    }
    return regex.test(normalized);
  });
}

function matchesAny(path: string, patterns: string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((p) => matches(path, p));
}

function toPosix(p: string): string { return p.replace(/\\/g, "/"); }

/** Workflow extraction admits only these shell-free package-manager commands (workflow-test-steps.ts).
 * Recheck here because planners may be called with persisted or third-party ImpactResult data. */
function workflowCommandSpec(command: string): CommandSpec | undefined {
  const parts = command.trim().split(/\s+/);
  const executable = parts.shift();
  if (!executable || !["npm", "pnpm", "yarn", "bun"].includes(executable) || parts.length === 0) return undefined;
  if (!parts.every((part) => /^[A-Za-z0-9_./:@=,+%?{}\[\]-]+$/.test(part))) return undefined;
  return { executable, args: parts };
}

export class DefaultCIPlanner implements CIPlanner {
  private readonly taskRegistry: TaskRegistry;
  private readonly alwaysRunIds: Set<string>;

  constructor(taskRegistry: TaskRegistry) {
    this.taskRegistry = taskRegistry;
    this.alwaysRunIds = new Set(taskRegistry.alwaysRunTasks().map((t) => t.id));
  }

  plan(input: CIPlannerInput): ExecutionPlan {
    const { delta, impact, profile } = input;
    const changedPaths = delta.files.map((f) => toPosix(f.path));
    const allTestPaths = this.allTestPaths(profile);

    const fallbackRequired = impact.fallbackRequired;
    const fallbackReasons = impact.fallbackReasons;
    const mode = fallbackRequired ? "FULL" : "SELECTIVE";
    // A repository whose own scripts already select tests keeps that selection. DiffCI does not run a
    // second one on top: it hands the test layer back and keeps the checks, reuse and red-build work.
    const native = input.testSelection === "diffci" ? undefined : profile.nativeTestSelection;
    if (native) {
      const reason = `Test selection is delegated to the repository's own \`${native.tool}\` (${native.evidence}); DiffCI plans checks, reuse and red-build prevention`;
      const baseTasks = this.buildTasks(fallbackRequired, fallbackReasons, changedPaths, impact, allTestPaths, allTestPaths);
      const tasks = baseTasks.map((task): TaskDecision => task.category === "test" && task.status !== "ALWAYS_RUN"
        ? { ...task, status: "RUN", reason }
        : task);
      return {
        version: PLAN_VERSION,
        mode,
        tasks,
        selectedTests: allTestPaths,
        skippedTests: [],
        alwaysRunTasks: tasks.filter((t) => t.status === "ALWAYS_RUN").map((t) => t.id),
        fallbackReasons,
        evidence: this.collectEvidence(impact),
        safety: { graphConfidence: impact.effectiveGraphConfidence, impactStatus: impact.analysisStatus, fallbackRequired },
        commandSpecs: [],
        commandSynthesis: { status: "NOT_APPLICABLE", reason },
        testSelection: { owner: "REPOSITORY", tool: native.tool, evidence: native.evidence, reason },
      };
    }
    const advisory = fallbackRequired && profile.djangoTestLabels ? djangoAdvisory(profile, impact) : undefined;
    const selectedTests = fallbackRequired ? allTestPaths : impact.affectedTests.map((t) => t.path);
    const outsideTests = [...new Set([...(impact.testsOutsideFullSuite ?? []).map((t) => t.path), ...(fallbackRequired ? profile.instrumentedTests ?? [] : [])])].sort();
    const skippedTests = fallbackRequired ? [] : allTestPaths.filter((p) => !selectedTests.includes(p) && !outsideTests.includes(p));
    const tasks = this.buildTasks(fallbackRequired, fallbackReasons, changedPaths, impact, selectedTests, allTestPaths);
    const alwaysRunTasks = tasks.filter((t) => t.status === "ALWAYS_RUN").map((t) => t.id);

    // Phase 01 (2026-08-26): the command is derived from the TARGET repository's own runners and
    // configs (test-command.ts) instead of this repository's `tsx --test` layout.
    //
    // Deliberately kept separate from `mode`. "Which tests does this change require?" and "can DiffCI
    // write a command that runs them here?" are different questions, and a first version of this
    // conflated them - forcing FULL whenever no command could be built, which would have thrown away
    // a correct selection in shadow mode, where nothing is executed at all. The defect being fixed
    // was never that a command was missing; it was that a WRONG one was emitted and looked right. So
    // when the command cannot be constructed, none is emitted and `commandSynthesis` says why. Any
    // caller that intends to EXECUTE a plan must check that field - an empty command list means
    // "DiffCI cannot run this subset here", never "there is nothing to run".
    const workflowCommands = !fallbackRequired ? impact.workflowTestCommands ?? [] : [];
    const workflowSpecs = workflowCommands.map(({ command }) => workflowCommandSpec(command));
    const commandPlan = fallbackRequired || workflowCommands.length > 0
      ? undefined
      : planSelectiveTestCommands(profile, selectedTests);
    const commandSpecs = workflowCommands.length > 0
      ? workflowSpecs.filter((spec): spec is CommandSpec => spec !== undefined)
      : commandPlan?.commands ?? [];
    const commandSynthesis: ExecutionPlan["commandSynthesis"] = fallbackRequired
      ? { status: "NOT_APPLICABLE", reason: "full fallback: the repository's own full test command applies" }
      : workflowCommands.length > 0 && workflowSpecs.some((spec) => spec === undefined)
        ? { status: "UNAVAILABLE", reason: "A changed CI test job did not contain a safe package-manager command" }
        : workflowCommands.length > 0
          ? {
              status: "OK",
              groups: workflowCommands.map(({ workflow, job }, index) => ({
                runnerId: `workflow:${workflow}#${job}:${index}`,
                label: `CI workflow ${workflow} job ${job}`,
                paths: [],
              })),
            }
      : commandPlan?.refusalReason !== undefined
        ? { status: "UNAVAILABLE", reason: commandPlan.refusalReason }
        : { status: "OK", groups: commandPlan?.groups.map((g) => ({ runnerId: g.runnerId, label: g.label, paths: g.paths })) };

    // Nothing selected in a Rust repository is an empty selection, not a refusal: no test target is
    // reached, so a wrapper runs none (the Rust planner is only consulted for selected .rs paths).
    const rustSelection = fallbackRequired || workflowCommands.length > 0 ? undefined
      : selectedTests.length === 0 && profile.adapters?.some((adapter) => adapter.id === "rust")
        ? { packages: [], groups: [], targets: [], nextestFilter: "none()", doctestPackages: [], reached: { packages: [], targets: [], nextestFilter: "none()", doctestPackages: [] } }
        : commandPlan?.rustSelection;
    return {
      version: PLAN_VERSION,
      mode,
      tasks,
      selectedTests,
      skippedTests,
      ...(outsideTests.length ? { testsOutsideFullSuite: outsideTests } : {}),
      alwaysRunTasks,
      fallbackReasons,
      evidence: this.collectEvidence(impact),
      safety: {
        // Stage 1B fix (2026-08-21): this previously checked impact.changedFiles[].reasons for
        // "GRAPH_CONFIDENCE_UNSAFE" - a condition that could never be true, since that reason is only
        // ever pushed to impact.riskSignals (a global list), never into any changedFile's own reasons
        // array (see changedFileReasons() in impact.ts, which only ever returns DIRECT_CHANGE/
        // DELETED_FILE_LEGACY_DEPENDENTS/RENAMED_FILE_LEGACY_IDENTITY). This field had silently always
        // reported "COMPLETE" regardless of actual graph confidence - a real, pre-existing display/
        // observability bug discovered while wiring in per-delta confidence refinement, fixed here as
        // part of the same change since it's the same code path. Did not affect actual safety behavior
        // - fallbackRequired/mode below were always correctly gated by the real confidence value.
        graphConfidence: impact.effectiveGraphConfidence,
        impactStatus: impact.analysisStatus,
        fallbackRequired,
      },
      commandSpecs,
      commandSynthesis,
      ...(advisory ? { djangoAdvisory: advisory } : {}),
      ...(rustSelection ? { rustSelection } : {}),
    };
  }

  private allTestPaths(profile: RepositoryProfile): string[] {
    // Real individual test file paths, not the glob patterns in profile.tests (those are
    // aggregate glob+count summaries, e.g. "**/*.test.ts" - comparing them against real
    // file paths elsewhere, as selectedTests/skippedTests do, would never match).
    const instrumented = new Set(profile.instrumentedTests ?? []);
    return Array.from(new Set(profile.testFilePaths)).filter((path) => !instrumented.has(path)).sort();
  }

  private collectEvidence(impact: ImpactResult): PlanEvidence[] {
    const evidence: PlanEvidence[] = [];
    // A declared input carries the repository's reason for trusting it, including Django setting ownership.
    for (const e of impact.evidence) evidence.push({ reason: e.reason, source: "impact", file: e.affectedFile,
      ...(e.reason === "DECLARED_INPUT" ? { impactEvidence: e } : {}) });
    if (impact.fallbackRequired) {
      for (const reason of impact.fallbackReasons) evidence.push({ reason: "FALLBACK", source: "fallback", file: reason });
    }
    for (const task of this.taskRegistry.alwaysRunTasks()) evidence.push({ reason: "ALWAYS_RUN_POLICY", source: "policy", file: task.id });
    return evidence;
  }

  private buildTasks(fallbackRequired: boolean, fallbackReasons: string[], changedPaths: string[], impact: ImpactResult, selectedTests: string[], allTestPaths: string[]): TaskDecision[] {
    return this.taskRegistry.all().map((task) => {
      const alwaysRun = this.alwaysRunIds.has(task.id);
      let status: TaskStatus;
      let reason: string;
      const triggeredBy: string[] = [];

      if (fallbackRequired) {
        status = alwaysRun ? "ALWAYS_RUN" : "FULL_FALLBACK";
        reason = `Full fallback triggered: ${fallbackReasons.join("; ") || "global risk signal"}`;
      } else if (alwaysRun) {
        status = "ALWAYS_RUN";
        reason = `Always-run policy: ${task.description || task.id}`;
      } else if (this.triggered(task, changedPaths, impact)) {
        status = "RUN";
        reason = `Triggered by changed files matching ${task.id} input patterns`;
        triggeredBy.push(...changedPaths.filter((p) => matchesAny(p, task.inputPatterns)));
      } else if (task.category === "test" && selectedTests.length < allTestPaths.length) {
        status = "SKIP_CANDIDATE";
        reason = "No affected tests matched this task via changed files in current delta";
      } else {
        status = "SKIP_CANDIDATE";
        reason = "No matching changed files and task is not always-run";
      }

      return { id: task.id, command: task.command, category: task.category, status, reason, alwaysRun, triggeredBy, hasTestCommand: task.hasTestCommand };
    });
  }

  private triggered(task: CITaskDefinition, changedPaths: string[], impact: ImpactResult): boolean {
    if (changedPaths.some((p) => matchesAny(p, task.inputPatterns))) return true;
    if (task.globalRiskTriggers) {
      for (const signal of impact.riskSignals) { if (task.globalRiskTriggers.includes(signal.reason)) return true; }
    }
    return false;
  }
}
