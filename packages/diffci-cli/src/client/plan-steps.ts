import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { matchesGlob } from "@diffci.com/core/repo/test-discovery";
import { parse } from "yaml";

import { onPath, type PlannedCheck } from "./gate-checks.js";
import type { GatePlan } from "./gate.js";
import { formatPipelinePlan } from "./pipeline-plan.js";
import { MAX_PLANNED_SHARDS, shardMatrix, type ShardPlan, shardsNeeded } from "./test-shards.js";

/**
 * `diffci plan --steps` (2026-11-28, DiffCI/core#349, docs/design/pipeline-impact.md phase 2).
 *
 * WHY. DiffCI narrows the tests inside a job, but every job still starts, installs and runs its setup. On
 * DentalPresence a three-file dependency bump ran the full suite, CodeQL, the D1 route suites and the evidence
 * jobs, and the repository ran out of GitHub minutes on 2026-11-08. Skipping or narrowing whole jobs saves
 * far more than narrowing tests inside them.
 *
 * WHAT. Reads each GitHub Actions job and matches every step to a decision DiffCI already makes: a gate check
 * (`npm run lint`: RUN, NARROWED or SKIP, gate-checks.ts) or the test command (selected or full). A job is
 * `skip` when every step that does work is a check or test DiffCI would skip, `narrowed` when none runs in
 * full and at least one is narrowed, and `run` otherwise.
 *
 * DECLARED AND NODE TEST SCRIPTS (2026-12-06, DentalPresence `dpj1`: 0 of 80 jobs skippable). A script the
 * repository declares in `diffci.json` `testScripts` runs its test command through a wrapper (`npm run
 * ci:evidence`): it is planned like `npm test`, arguments after `--` included. A script that is a single
 * `node --test` / `tsx --test` call over test-file globs (`test:d1`) is skipped when no affected test matches
 * its globs and narrowed to the affected ones otherwise. Anything it cannot read runs, as before.
 *
 * STEPS IN A SUBFOLDER (2027-01-01, Core's own CI: 0 of 8 jobs skippable). A step's `working-directory` used to be
 * ignored, so `npm run typecheck` in packages/diffci-cli was decided by the root package's typecheck, which could
 * also skip it wrongly. A step that runs anywhere but the repository root now always runs, unless its folder is a
 * package `diffci.json` declares in `standalonePackages`: then its package scripts are skipped when the change
 * touches neither the folder nor the files the declaration says it reads (standalonePackages below).
 *
 * JOB COUNTS (2027-01-02, DentalPresence's D1 suites: always 3 jobs). A job whose matrix splits its tests is told how
 * many of its shards the narrowed step needs, from that step's own files: `plan --shards` and the Action's `max-shards`
 * measure the package's test command, which leaves such suites out (1 job for 126 of 215 D1 files). See jobShards.
 *
 * GROUND RULES (#349). A step DiffCI does not recognise makes its job run. Security jobs always run. A job
 * another running job needs always runs, because GitHub skips the jobs that need a skipped job. When the
 * change cannot be analysed, every job runs. The default mode is observe: the outputs say what DiffCI would
 * do, and `should_run` stays true for every job until a repository opts into enforce.
 */

export const STEP_PLAN_SCHEMA = "diffci.step-plan.v1" as const;

export type StepDecision = "run" | "narrowed" | "skip";

export interface PlannedStep {
  /** 1-based position in the job, and the step's name or id when it has one. */
  index: number;
  name?: string;
  decision: StepDecision | "setup" | "unrecognised";
  reason: string;
  /** What the step should run instead, when DiffCI narrowed it (absent when it runs as written). */
  narrowed_command?: string;
  /** The test files the narrowed command runs, of those the step runs as written, when DiffCI counted them. */
  test_files?: TestFileCount;
}

export interface TestFileCount { selected: number; available: number }

export interface PlannedJob {
  workflow: string;
  job: string;
  /** The job id as a GitHub output name: letters, digits and underscores. */
  key: string;
  decision: StepDecision;
  reason: string;
  /** Observe mode: always true. Enforce: false only when the decision is skip. */
  should_run: boolean;
  steps: PlannedStep[];
  /** How many of the job's test shards this change needs, for the jobs `--shards` names. */
  shards?: ShardPlan;
}

export interface StepPlan {
  schema: typeof STEP_PLAN_SCHEMA;
  mode: "observe" | "enforce";
  range?: GatePlan["range"];
  analysis: GatePlan["analysis"];
  jobs: PlannedJob[];
  /** The change plan's build and deploy decisions (#346, #347), when the repository has such targets. */
  build?: GatePlan["build"];
  deploy?: GatePlan["deploy"];
}

export interface StepPlanOptions {
  repoPath: string;
  plan: GatePlan;
  mode: "observe" | "enforce";
  /** Only this workflow (`.github/workflows/ci.yml`, or its file name). */
  workflow?: string;
  /** plannedChecks for the range: with `extraRoots`, the package's gate plus those scripts; without, the
   * package's gate plus the check scripts and Python checks CI workflows run. */
  checksFor: (extraRoots?: readonly string[]) => PlannedCheck[];
  /** Every path the range changes, a rename as both its paths. Without it no standalone package is skipped. */
  changedPaths?: readonly string[];
  /** The most shards each job's matrix uses, by job id (`--shards d1-tests=3`). */
  shards?: ReadonlyMap<string, number>;
}

/** Steps that prepare a job and decide nothing about whether its work is needed. */
const SETUP_ACTION = /^(?:actions\/(?:checkout|setup-node|setup-python|cache|upload-artifact)|pnpm\/action-setup|oven-sh\/setup-bun|astral-sh\/setup-uv)@/;
const SETUP_LINE = /^(?:set\s+-[euxo]+(?:\s+pipefail)?|(?:(?:npm|pnpm|bun)\s+(?:ci|install|i)|yarn\s+install)(?:\s+--?\w[\w-]*(?:=\S+)?)*|yarn|corepack\s+enable(?:\s+\w+)?|(?:cargo|rustc|node|npm|pnpm|yarn|bun|deno|python3?|uv)\s+(?:--version|-[vV])|go\s+version|echo\s.*|uv\s+sync(?:\s+--?\w[\w-]*(?:=\S+)?)*)$/;
/** The step a wired workflow adds to run DiffCI's narrowed command (examples/github-actions-step-plan.yml). */
const NARROWED_STEP = /^\$\{\{\s*needs\.[\w-]+\.outputs\.\w+_step_\d+\s*\}\}$/;
const SCRIPT_LINE = /^(?:npm\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+([\w:.@/-]+)$/;
/** `npm run <script> -- <arguments>`: only a declared test script may carry arguments. */
const SCRIPT_ARGS_LINE = /^(?:npm\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+([\w:.@/-]+)\s+--(?:\s+\S.*)?$/;
/** A test-file path or glob, as node's test runner takes them. */
const NODE_TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
/** Runner flags whose value is the next word; any other flag must be boolean or written `--flag=value`. */
const VALUE_FLAGS = new Set(["--import", "--require", "-r", "--conditions", "-C", "--loader", "--experimental-loader", "--env-file",
  "--test-reporter", "--test-reporter-destination", "--test-concurrency", "--test-timeout", "--test-name-pattern", "--test-skip-pattern"]);
const TEST_LINE = /^(?:npm\s+(?:test|t|run\s+test)|pnpm(?:\s+run)?\s+test|yarn(?:\s+run)?\s+test|bun\s+run\s+test)$/;
/** A package script whose work is its effect, not a check of the code: an unchanged folder does not make it needless. */
const EFFECT_SCRIPT = /deploy|publish|release|upload|push|migrate|seed/i;
/** Jobs that always run, whatever changed (#349 ground rule). */
const SECURITY_ACTION = /^(?:github\/codeql-action|ossf\/scorecard-action|actions\/dependency-review-action|aquasecurity\/trivy-action|snyk\/actions|step-security\/harden-runner)\//;
const SECURITY_NAME = /codeql|security|scorecard|dependency-review|audit|secret|trivy|snyk|sast/i;

/** A job that always runs because of what it is (its id or name says security), whatever changed. */
export function isSecurityJob(id: string, name?: unknown): boolean {
  return SECURITY_NAME.test(id) || (typeof name === "string" && SECURITY_NAME.test(name));
}

const rank: Record<StepDecision, number> = { skip: 0, narrowed: 1, run: 2 };

export function outputKey(job: string): string {
  return job.replace(/[^A-Za-z0-9_]/g, "_");
}

function workflowFiles(repoPath: string, only?: string): Array<{ path: string; text: string }> {
  const dir = join(repoPath, ".github", "workflows");
  if (!existsSync(dir)) return [];
  const wanted = only?.replace(/\\/g, "/").replace(/^\.\//, "");
  return readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort()
    .filter((name) => !wanted || wanted === name || wanted === `.github/workflows/${name}`)
    .flatMap((name) => {
      try { return [{ path: `.github/workflows/${name}`, text: readFileSync(join(dir, name), "utf8") }]; } catch { return []; }
    });
}

/** The lines a `run:` step executes, or undefined when it needs a shell DiffCI does not model. */
function runLines(run: string): string[] | undefined {
  const lines = run.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  // Continuations, heredocs, expressions and control flow change what a line means on its own.
  if (lines.some((line) => /\\$|<<|\$\{\{|^(?:if|for|while|case|then|else|fi|do|done)\b/.test(line))) return undefined;
  return lines;
}

interface LineDecision { decision: StepDecision; reason: string; command?: string; testFiles?: TestFileCount }

export function planSteps(options: StepPlanOptions): StepPlan {
  const { plan } = options;
  const analysed = plan.analysis.status === "OBSERVED";
  const globalRiskSignals = plan.analysis.global_risk_signals ?? [];
  // Every check DiffCI plans, for steps that run one as written; and the package's own gate alone, so the
  // leaves a workflow-run script adds can be told apart from the gate's.
  const all = analysed ? options.checksFor() : [];
  const base = analysed ? options.checksFor([]) : [];
  const leafCache = new Map<string, PlannedCheck[] | undefined>();

  /** The planned leaves `npm run <script>` runs, or undefined when DiffCI does not plan that script. */
  const leavesOf = (script: string): PlannedCheck[] | undefined => {
    if (leafCache.has(script)) return leafCache.get(script);
    const own = (checks: PlannedCheck[]) => checks.filter((check) => check.id === script || check.id.startsWith(`${script}[`));
    // The package's gate root (`check`) runs the whole gate; a leaf of it runs itself.
    let leaves = isGateRoot(options.repoPath, script) ? base : own(all);
    if (leaves.length === 0) {
      const known = new Set(base.map((check) => check.id));
      leaves = options.checksFor([script]).filter((check) => !known.has(check.id));
    }
    const result = leaves.length ? leaves : undefined;
    leafCache.set(script, result);
    return result;
  };

  const checkLine = (checks: PlannedCheck[], label: string): LineDecision => {
    if (checks.every((check) => check.decision === "SKIP")) return { decision: "skip", reason: `${label}: ${checks[0]!.reason}` };
    if (checks.every((check) => check.decision !== "RUN")) {
      const kept = checks.filter((check) => check.decision === "NARROWED");
      return { decision: "narrowed", reason: `${label}: ${kept.map((check) => check.reason).join("; ")}`, command: kept.map((check) => check.command).join(" && ") };
    }
    const running = checks.find((check) => check.decision === "RUN")!;
    return { decision: "run", reason: `${label}: ${running.id} runs as written (${running.reason})` };
  };

  const testLine = (line: string, label = line): LineDecision => {
    const tests = plan.tests;
    if (tests.selection === "selected" && tests.tests_selected === 0) return { decision: "skip", reason: `${label}: no test is affected by this change` };
    if (tests.selection === "selected" && tests.selected_commands?.length) {
      return { decision: "narrowed", reason: `${label}: ${tests.tests_selected}/${tests.tests_available} test files selected`, command: tests.selected_commands.join(" && "), testFiles: { selected: tests.tests_selected, available: tests.tests_available } };
    }
    return { decision: "run", reason: `${label}: ${tests.reason}` };
  };

  const declared = declaredTestScripts(options.repoPath);
  const scripts = packageScripts(options.repoPath);

  /** A single `node --test` / `tsx --test` script: run only the affected tests its globs match (#349). */
  const nodeTestLine = (line: string, script: string): LineDecision | undefined => {
    const affected = plan.analysis.mode === "SELECTIVE" ? plan.tests.affected_tests : undefined;
    const runner = affected ? nodeTestRunner(scripts[script]) : undefined;
    if (!affected || !runner) return undefined;
    const matched = [...new Set(runner.patterns.flatMap((pattern) => filesMatching(options.repoPath, pattern)))].sort();
    if (matched.length === 0) return undefined;
    const wanted = new Set(affected);
    const chosen = matched.filter((path) => wanted.has(path));
    const globs = runner.patterns.join(" ");
    if (chosen.length === 0) return { decision: "skip", reason: `${line}: none of the ${matched.length} test files ${globs} matches is affected by this change` };
    if (chosen.length === matched.length) return { decision: "run", reason: `${line}: all ${matched.length} test files ${globs} matches are affected` };
    return {
      decision: "narrowed",
      reason: `${line}: ${chosen.length}/${matched.length} test files ${globs} matches are affected`,
      command: [runner.program === "node" ? "node" : "npx --no-install tsx", ...[...runner.options, ...chosen].map(shellWord)].join(" "),
      testFiles: { selected: chosen.length, available: matched.length },
    };
  };

  const classify = (line: string, plainMake: boolean): LineDecision | "setup" | undefined => {
    if (SETUP_LINE.test(line)) return "setup";
    if (!analysed) return undefined;
    if (TEST_LINE.test(line)) return testLine(line);
    const withArguments = SCRIPT_ARGS_LINE.exec(line)?.[1];
    if (withArguments) return declared.has(withArguments) ? testLine(line, `${line} (declared test command: ${declared.get(withArguments)})`) : undefined;
    const exact = all.filter((check) => check.command === line);
    // Exact matches are shared across jobs. A root Make decision cannot stand in for
    // another checkout or working directory, nor can a missing local make skip CI.
    if (exact.some((check) => check.recursiveMake) && (!plainMake || !onPath("make"))) return undefined;
    if (exact.length) return checkLine(exact, line);
    const script = SCRIPT_LINE.exec(line)?.[1];
    if (script === "test") return testLine(line);
    if (script && declared.has(script)) return testLine(line, `${line} (declared test command: ${declared.get(script)})`);
    const nodeTests = script ? nodeTestLine(line, script) : undefined;
    if (nodeTests) return nodeTests;
    const leaves = script ? leavesOf(script) : undefined;
    return leaves ? checkLine(leaves, line) : undefined;
  };

  const standalone = standalonePackages(options.repoPath);

  /** A step line that runs in `directory` (undefined: DiffCI cannot tell where), which is not the repository root. */
  const classifyElsewhere = (line: string, directory: string | undefined, workflowPath: string): LineDecision | "setup" | undefined => {
    if (SETUP_LINE.test(line)) return "setup";
    const script = TEST_LINE.test(line) ? "test" : SCRIPT_LINE.exec(line)?.[1];
    const declaration = directory === undefined ? undefined : standalone.get(directory);
    if (!analysed || !declaration || !script || EFFECT_SCRIPT.test(script) || !options.changedPaths) return undefined;
    const label = `${line} in ${directory}`;
    const touched = options.changedPaths.find((path) => path === workflowPath || path === "diffci.json" || path.startsWith(`${directory}/`) || declaration.reads.some((glob) => matchesGlob(path, glob)));
    return touched === undefined
      ? { decision: "skip", reason: `${label}: the change touches nothing this standalone package reads (${declaration.because})` }
      : { decision: "run", reason: `${label}: runs as written (${touched} changed)` };
  };

  const jobs: PlannedJob[] = [];
  for (const file of workflowFiles(options.repoPath, options.workflow)) {
    let parsed: { jobs?: Record<string, unknown> } | null;
    try { parsed = parse(file.text) as typeof parsed; } catch { continue; }
    const declared = parsed?.jobs && typeof parsed.jobs === "object" ? parsed.jobs : {};
    const fileJobs: PlannedJob[] = [];
    const needs = new Map<string, string[]>();
    for (const [id, value] of Object.entries(declared)) {
      const job = (value && typeof value === "object" ? value : {}) as { name?: unknown; uses?: unknown; steps?: unknown; needs?: unknown; if?: unknown };
      const own = typeof job.needs === "string" ? [job.needs] : Array.isArray(job.needs) ? job.needs.filter((n): n is string => typeof n === "string") : [];
      // A job whose if: holds always() or !cancelled() still runs when a job it needs is skipped, unless the
      // condition itself reads that job's result (a wired job checks needs.<job>.result == 'success').
      const condition = typeof job.if === "string" ? job.if : "";
      const runsAnyway = /\balways\(\)|!\s*cancelled\(\)/.test(condition);
      needs.set(id, own.filter((need) => !runsAnyway || condition.includes(`needs.${need}.result`)));
      const steps: PlannedStep[] = [];
      let decision: StepDecision = "skip";
      let reason = "";
      const force = (why: string) => { decision = "run"; reason ||= why; };
      if (globalRiskSignals.length) force(`global risk signal${globalRiskSignals.length === 1 ? "" : "s"} ${globalRiskSignals.join(", ")} requires every job to run`);
      if (!analysed) force(`the change could not be analysed (${plan.analysis.reason ?? plan.analysis.status}), so every job runs`);
      if (typeof job.uses === "string") force(`calls the reusable workflow ${job.uses}, which DiffCI does not read`);
      const rawSteps = Array.isArray(job.steps) ? job.steps : [];
      if (rawSteps.length === 0 && typeof job.uses !== "string") force("declares no steps DiffCI can read");
      const security = isSecurityJob(id, job.name);
      let work = 0;
      rawSteps.forEach((raw, i) => {
        const step = (raw && typeof raw === "object" ? raw : {}) as { name?: unknown; id?: unknown; uses?: unknown; run?: unknown };
        const name = typeof step.name === "string" ? step.name : typeof step.id === "string" ? step.id : undefined;
        const planned = (entry: Omit<PlannedStep, "index" | "name">): void => { steps.push({ index: i + 1, ...(name ? { name } : {}), ...entry }); };
        if (typeof step.uses === "string") {
          if (SECURITY_ACTION.test(step.uses)) { planned({ decision: "run", reason: `security action ${step.uses} always runs` }); force(`runs the security action ${step.uses}, and security jobs always run`); return; }
          if (SETUP_ACTION.test(step.uses)) { planned({ decision: "setup", reason: `${step.uses} prepares the job` }); return; }
          planned({ decision: "unrecognised", reason: `DiffCI does not know what ${step.uses} does` });
          force(`step ${i + 1} uses ${step.uses}, which DiffCI does not recognise`);
          return;
        }
        if (typeof step.run !== "string") { planned({ decision: "unrecognised", reason: "neither uses nor run" }); force(`step ${i + 1} has neither uses nor run`); return; }
        if (NARROWED_STEP.test(step.run.trim())) { planned({ decision: "setup", reason: "runs DiffCI's narrowed command for an earlier step" }); return; }
        const lines = runLines(step.run);
        if (!lines) { planned({ decision: "unrecognised", reason: "the script needs a shell DiffCI does not model (continuations, expressions or control flow)" }); force(`step ${i + 1} runs a script DiffCI does not model`); return; }
        const decided: LineDecision[] = [];
        const replaced: string[] = [];
        const plainMake = lines.length === 1 && lines[0]!.startsWith("make ") && ![parsed!, job, step].some((level) =>
          "env" in level || "defaults" in level || "working-directory" in level || "shell" in level || "container" in level)
          && rawSteps.slice(0, i).every((prior) => prior && typeof prior === "object" && typeof prior.uses === "string"
            && /^actions\/checkout@(?:v\d+|[a-f0-9]{40})$/.test(prior.uses)
            && Object.keys(prior).every((key) => ["uses", "name", "id"].includes(key)));
        const directory = stepFolder(raw, job, parsed);
        const where = directory === "." ? "" : ` in ${directory ?? "a folder the workflow does not name plainly"}`;
        for (const line of lines) {
          const verdict = directory === "." ? classify(line, plainMake) : classifyElsewhere(line, directory, file.path);
          if (verdict === undefined) {
            planned({ decision: "unrecognised", reason: `DiffCI does not plan \`${line}\`${where}` });
            force(`step ${i + 1} runs \`${line}\`${where}, which DiffCI does not plan`);
            return;
          }
          if (verdict === "setup") { replaced.push(line); continue; }
          decided.push(verdict);
          if (verdict.decision === "narrowed") replaced.push(verdict.command!);
          else if (verdict.decision === "run") replaced.push(line);
        }
        if (decided.length === 0) { planned({ decision: "setup", reason: "installs or prints only" }); return; }
        work += 1;
        const stepDecision = decided.reduce<StepDecision>((worst, line) => (rank[line.decision] > rank[worst] ? line.decision : worst), "skip");
        const working = decided.filter((line) => line.decision !== "skip");
        planned({
          decision: stepDecision,
          reason: decided.map((line) => line.reason).join("; "),
          ...(stepDecision === "narrowed" ? { narrowed_command: replaced.join("\n") } : {}),
          ...(stepDecision === "narrowed" && working.length === 1 && working[0]!.testFiles ? { test_files: working[0]!.testFiles } : {}),
        });
        if (rank[stepDecision] > rank[decision]) decision = stepDecision;
        if (stepDecision !== "skip" && !reason) reason = decided.find((line) => line.decision === stepDecision)!.reason;
      });
      if (security) force("security jobs always run");
      if (work === 0 && (decision as StepDecision) !== "run") force("no step does work DiffCI plans");
      if (!reason) reason = "every check and test step is skipped for this change";
      // A global risk runs everything in full: a narrowed step command would let enforce narrow it anyway.
      if (globalRiskSignals.length) {
        for (const step of steps) {
          if (step.narrowed_command === undefined) continue;
          delete step.narrowed_command;
          delete step.test_files;
          step.decision = "run";
          step.reason = `global risk signal ${globalRiskSignals.join(", ")} requires the full step (${step.reason})`;
        }
      }
      fileJobs.push({ workflow: file.path, job: id, key: outputKey(id), decision, reason, should_run: true, steps });
    }
    // GitHub skips every job that needs a skipped job, so a job a running job needs must run (to a fixpoint).
    for (let changed = true; changed;) {
      changed = false;
      for (const job of fileJobs) {
        if (job.decision === "run") continue;
        const dependent = fileJobs.find((other) => other.decision !== "skip" && needs.get(other.job)?.includes(job.job));
        if (dependent && job.decision === "skip") {
          job.decision = "run";
          job.reason = `${dependent.job} needs it, and GitHub skips the jobs that need a skipped job`;
          changed = true;
        }
      }
    }
    jobs.push(...fileJobs);
  }
  for (const job of jobs) {
    job.should_run = options.mode === "observe" || job.decision !== "skip";
    const max = options.shards?.get(job.job);
    if (max !== undefined) job.shards = jobShards(job, max, options.mode);
  }
  return {
    schema: STEP_PLAN_SCHEMA, mode: options.mode, ...(plan.range ? { range: plan.range } : {}), analysis: plan.analysis, jobs,
    ...(plan.build?.length ? { build: plan.build } : {}), ...(plan.deploy?.targets.length ? { deploy: plan.deploy } : {}),
  };
}

/**
 * How many of at most `max` shards a job needs: the largest need of its steps, so none gets more files than in a full
 * run split `max` ways. Every shard is kept unless DiffCI counted the files of everything the job will run, and in
 * observe mode, where the job runs in full. The count never chooses a test: the job's runner splits what it is given.
 */
function jobShards(job: PlannedJob, max: number, mode: StepPlan["mode"]): ShardPlan {
  const every = (reason: string): ShardPlan => ({ shards: max, max, reason });
  if (mode === "observe") return every("observe mode runs the job in full");
  if (job.decision !== "narrowed") return every(job.decision === "skip" ? "the job is skipped" : "the job runs in full");
  const working = job.steps.filter((step) => step.decision !== "setup" && step.decision !== "skip");
  const counts = working.flatMap((step) => step.test_files ?? []);
  if (counts.length === 0 || counts.length < working.length) return every("a narrowed step is not a test run DiffCI can count");
  const shards = Math.max(...counts.map(({ selected, available }) => shardsNeeded(max, selected, selected / Math.max(available, selected, 1))));
  return { shards, max, reason: counts.map(({ selected, available }) => `${selected} of ${available} test files`).join(", ") };
}

/** `--shards d1-tests=3,unit=6` as job id to most shards, or undefined when it is written any other way. */
export function parseJobShards(value: string): Map<string, number> | undefined {
  const result = new Map<string, number>();
  for (const entry of value.split(",")) {
    const match = /^\s*([A-Za-z_][\w-]*)=(\d+)\s*$/.exec(entry);
    const max = Number(match?.[2]);
    if (!match || max < 1 || max > MAX_PLANNED_SHARDS || result.has(match[1]!)) return undefined;
    result.set(match[1]!, max);
  }
  return result;
}

function packageScripts(repoPath: string): Record<string, string> {
  try {
    const scripts = (JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch { return {}; }
}

/**
 * `diffci.json` `testScripts`: [{ "script": "ci:evidence", "because": "…" }]. The repository states that the
 * script runs its test command (and only work that may be dropped when tests are skipped or narrowed), so a
 * step running it is planned like `npm test`. An entry without a script name or a reason is ignored: its step runs.
 */
export function declaredTestScripts(repoPath: string): Map<string, string> {
  const result = new Map<string, string>();
  try {
    const config = JSON.parse(readFileSync(join(repoPath, "diffci.json"), "utf8")) as { testScripts?: unknown };
    for (const entry of Array.isArray(config.testScripts) ? config.testScripts : []) {
      const { script, because } = (entry ?? {}) as { script?: unknown; because?: unknown };
      if (typeof script === "string" && /^[\w:.@/-]+$/.test(script) && typeof because === "string" && because.trim()) result.set(script, because.trim());
    }
  } catch { /* no file or not JSON: nothing declared */ }
  return result;
}

/** The folder a `run:` step runs in, relative to the repository, or undefined when the workflow does not say plainly. */
function stepFolder(step: unknown, job: unknown, workflow: unknown): string | undefined {
  const byDefault = (level: unknown): unknown => (level as { defaults?: { run?: { "working-directory"?: unknown } | null } | null } | null)?.defaults?.run?.["working-directory"];
  const value = (step as { "working-directory"?: unknown } | null)?.["working-directory"] ?? byDefault(job) ?? byDefault(workflow) ?? ".";
  return typeof value === "string" ? repositoryFolder(value) : undefined;
}

/** `./packages/app/` as `packages/app`, the root as `.`; undefined for an absolute path, `..`, an expression or a glob. */
function repositoryFolder(value: string): string | undefined {
  if (value.startsWith("/") || /^[A-Za-z]:|[$*?[\]{}\\~]/.test(value)) return undefined;
  const parts = value.split("/").filter((part) => part && part !== ".");
  return parts.includes("..") ? undefined : parts.join("/") || ".";
}

export interface StandalonePackage { reads: string[]; because: string }

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
/** A dependency taken from the disk instead of a registry or Git. */
const LOCAL_DEPENDENCY = /^(?:file|link|workspace|portal):|^(?:\.{1,2}|~)?\//;

/**
 * `diffci.json` `standalonePackages`: [{ "folder": "packages/cli", "reads": ["docs/schemas/**"], "because": "…" }].
 * The repository states that the package's scripts read nothing outside the folder but `reads`, as when it installs
 * a pinned release of the root package instead of its source. DiffCI cannot prove that itself, so it takes the
 * statement only where the files agree: the folder has its own package.json and lockfile, no dependency is a local
 * path, and the repository declares no workspaces. An entry that fails any of this, or has no reason, is ignored:
 * its steps run.
 */
export function standalonePackages(repoPath: string): Map<string, StandalonePackage> {
  const result = new Map<string, StandalonePackage>();
  const json = (path: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(readFileSync(join(repoPath, path), "utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const entries = json("diffci.json")?.standalonePackages;
  // Workspace globs are not interpreted: a repository that has any may link one package into another.
  if (!Array.isArray(entries) || json("package.json")?.workspaces !== undefined || existsSync(join(repoPath, "pnpm-workspace.yaml"))) return result;
  for (const entry of entries) {
    const { folder: written, reads = [], because } = (entry ?? {}) as { folder?: unknown; reads?: unknown; because?: unknown };
    const folder = typeof written === "string" ? repositoryFolder(written) : undefined;
    if (!folder || folder === "." || typeof because !== "string" || !because.trim()) continue;
    if (!Array.isArray(reads) || !reads.every((glob): glob is string => typeof glob === "string" && glob.trim() !== "")) continue;
    const manifest = json(`${folder}/package.json`);
    if (!manifest || !LOCKFILES.some((name) => existsSync(join(repoPath, folder, name)))) continue;
    const local = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
      .some((field) => Object.values((manifest[field] ?? {}) as Record<string, unknown>).some((spec) => typeof spec !== "string" || LOCAL_DEPENDENCY.test(spec)));
    if (!local) result.set(folder, { reads: reads.map((glob) => glob.replace(/^\.\//, "")), because: because.trim() });
  }
  return result;
}

/**
 * Reads `node --test …` or `tsx … --test …` over test-file globs with no shell syntax. Undefined for anything
 * else, including a word it cannot place (an unknown flag's value would otherwise be dropped or taken for a file).
 */
export function nodeTestRunner(body: string | undefined): { program: "node" | "tsx"; options: string[]; patterns: string[] } | undefined {
  if (!body || /[;&|<>`$\\]/.test(body)) return undefined;
  const words: string[] = [];
  for (const match of body.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) words.push(match[1] ?? match[2] ?? match[3]!);
  const program = words[0];
  if ((program !== "node" && program !== "tsx") || !words.includes("--test")) return undefined;
  const options: string[] = [];
  const patterns: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i]!;
    if (word.startsWith("-")) {
      options.push(word);
      if (!word.includes("=") && VALUE_FLAGS.has(word)) {
        if (i + 1 >= words.length) return undefined;
        options.push(words[++i]!);
      }
      continue;
    }
    if (!NODE_TEST_FILE.test(word)) return undefined;
    patterns.push(word.replace(/^\.\//, ""));
  }
  return patterns.length ? { program, options, patterns } : undefined;
}

/** Repository files a glob matches, searched under its literal leading directories (node_modules left out). */
function filesMatching(repoPath: string, pattern: string): string[] {
  const parts = pattern.split("/");
  const firstGlob = parts.slice(0, -1).findIndex((part) => /[*?[{]/.test(part));
  const start = (firstGlob === -1 ? parts.slice(0, -1) : parts.slice(0, firstGlob)).join("/");
  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try { entries = readdirSync(join(repoPath, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || found.length > 50_000) continue;
      const path = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path);
      else if (matchesGlob(path, pattern)) found.push(path);
    }
  };
  walk(start);
  return found;
}

/** A word as a POSIX shell reads it back: bare when safe, single-quoted otherwise. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}

function isGateRoot(repoPath: string, script: string): boolean {
  try {
    const scripts = (JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return script === (scripts["check"] !== undefined ? "check" : scripts["validate"] !== undefined ? "validate" : undefined);
  } catch { return false; }
}

/**
 * The GitHub Actions output lines (`name=value`, multi-line values in heredoc form). Per job: `<key>` is the
 * decision and `<key>_should_run` the condition to use in `if:`; per narrowed step, `<key>_step_<n>` holds the
 * command to run. In observe mode a narrowed step's output is left out, so `run:` falls back to the original.
 * A job `--shards` names also gets `<key>_shards`, a JSON array for its matrix, and `<key>_shard_total`.
 */
export function githubOutput(plan: StepPlan): string {
  const lines: string[] = [`diffci_mode=${plan.mode}`, `diffci_analysis=${plan.analysis.status}`];
  const seen = new Set<string>();
  for (const job of plan.jobs) {
    if (seen.has(job.key)) continue; // The first workflow's job wins; pass --workflow to choose.
    seen.add(job.key);
    lines.push(`${job.key}=${job.decision}`, `${job.key}_should_run=${job.should_run}`);
    if (job.shards) lines.push(`${job.key}_shards=${shardMatrix(job.shards.shards)}`, `${job.key}_shard_total=${job.shards.shards}`);
    if (plan.mode !== "enforce" || job.decision === "skip") continue;
    for (const step of job.steps) {
      if (!step.narrowed_command) continue;
      const delimiter = `DIFFCI_EOF_${job.key}_${step.index}`;
      lines.push(`${job.key}_step_${step.index}<<${delimiter}`, step.narrowed_command, delimiter);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** One line per job, for a person reading the plan step's log. */
export function formatStepPlan(plan: StepPlan): string {
  const lines = [`DiffCI step plan (${plan.mode}${plan.mode === "observe" ? ": every job still runs" : ""}):`];
  for (const job of plan.jobs) {
    lines.push(`  ${job.workflow}#${job.job}: ${job.decision} - ${job.reason}`);
    if (job.shards) lines.push(`    ${job.shards.shards} of ${job.shards.max} shards: ${job.shards.reason}`);
  }
  for (const finding of plan.analysis.ci_config_findings ?? []) {
    lines.push(`  ${finding.message}`);
    if (finding.dispatch_command) lines.push(`    proof run: ${finding.dispatch_command}`);
  }
  if (plan.jobs.length === 0) lines.push("  no GitHub Actions jobs found");
  lines.push(...formatPipelinePlan(plan));
  return lines.join("\n");
}

export const STEP_REPORT_SCHEMA = "diffci.step-report.v1" as const;

export type StepOutcome = "miss" | "possible_miss" | "would_have_saved" | "skipped" | "ran" | "unplanned";

export interface StepReport {
  schema: typeof STEP_REPORT_SCHEMA;
  mode: string;
  jobs: Array<{ job: string; decision?: string; result: string; outcome: StepOutcome; note: string }>;
  misses: number;
  possible_misses: number;
}

/**
 * The observe report (#349): how each job DiffCI planned ended, from a final `if: always()` job's
 * `toJSON(needs)`. The plan job exposes the plan's `<key>` output as `<key>_decision`, and `diffci_mode`;
 * every other job in `needs` gives its result. In observe mode every job ran, so a job planned `skip` that failed is a miss, and
 * a job planned `narrowed` that failed in full is a possible miss (the narrowed command may not have caught it).
 */
export function stepReport(needs: Record<string, { result?: unknown; outputs?: Record<string, unknown> }>, planJob = "diffci"): StepReport {
  const outputs = needs[planJob]?.outputs ?? {};
  const mode = typeof outputs.diffci_mode === "string" && outputs.diffci_mode ? outputs.diffci_mode : "unknown";
  const jobs: StepReport["jobs"] = [];
  for (const [job, entry] of Object.entries(needs)) {
    if (job === planJob) continue;
    const result = typeof entry?.result === "string" ? entry.result : "unknown";
    const raw = outputs[`${outputKey(job)}_decision`];
    const decision = typeof raw === "string" && raw ? raw : undefined;
    const add = (outcome: StepOutcome, note: string) => jobs.push({ job, ...(decision ? { decision } : {}), result, outcome, note });
    if (!decision) add("unplanned", "the plan gave no decision for this job (a failed plan runs every job)");
    else if (decision === "skip" && result === "failure") add("miss", "DiffCI would have skipped this job, and it failed");
    else if (decision === "narrowed" && result === "failure" && mode !== "enforce") add("possible_miss", "DiffCI would have narrowed this job, and it failed in full; check whether the narrowed command fails too");
    else if (decision === "skip" && result === "success") add("would_have_saved", "DiffCI would have skipped this job, and it passed");
    else if (result === "skipped") add("skipped", decision === "skip" ? "skipped by the plan" : "skipped by GitHub (its own condition or a needed job)");
    else add("ran", decision === "narrowed" && mode === "enforce" ? "ran the narrowed command" : `planned ${decision}`);
  }
  return {
    schema: STEP_REPORT_SCHEMA, mode, jobs,
    misses: jobs.filter((job) => job.outcome === "miss").length,
    possible_misses: jobs.filter((job) => job.outcome === "possible_miss").length,
  };
}

/** Markdown for the job summary. */
export function formatStepReport(report: StepReport): string {
  const lines = [
    `### DiffCI step plan (${report.mode}): ${report.misses} miss${report.misses === 1 ? "" : "es"}, ${report.possible_misses} possible`,
    "",
    "| Job | Plan | Result | Outcome |",
    "| --- | --- | --- | --- |",
    ...report.jobs.map((job) => `| ${job.job} | ${job.decision ?? "-"} | ${job.result} | ${job.outcome.replace(/_/g, " ")}: ${job.note} |`),
  ];
  if (report.jobs.length === 0) lines.push("| - | - | - | no planned jobs in needs |");
  return `${lines.join("\n")}\n`;
}
