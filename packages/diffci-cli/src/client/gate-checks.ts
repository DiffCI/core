import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { narrowGateChecks, type ChangedPath } from "@diffci.com/core/planner/check-narrowing";
import { discoverGateChecks, workflowGateScripts, type GateCheckKind } from "@diffci.com/core/planner/pipeline-steps";
import { discoverPythonChecks, narrowPythonChecks, type WorkflowFile } from "@diffci.com/core/planner/python-checks";
import { CHECK_OUTPUT_COMPARE_BYTES, type CheckOutput } from "./check-output.js";
import type { CheckBaseline } from "./failure-baseline.js";
import { checkWorkingDirectory, isPreCommitCheck, isPythonSession, plainDirectory, pythonSetupInputReader, readPythonSessionFile, withSessionEnvironment } from "./python-session-files.js";
import { nxAffectedBlocker, nxCacheHits, plainNxRunMany } from "./nx-checks.js";
import { plainTurboRun, turboCacheHits, turboFilterBlocker } from "./turbo-checks.js";
import { measureCommand, tail } from "./verify-savings.js";
import { discoverCiConfigChecks, validateChangedUses, type ChangedUsesReference } from "./ci-config-checks.js";

/** One leaf of the repository's gate (`npm run check`), as an agent or verify runs it. */
export interface PlannedCheck {
  id: string;
  kind: GateCheckKind;
  /** RUN as written, NARROWED to the changed files, or SKIP for this change (never run). */
  decision: "RUN" | "NARROWED" | "SKIP";
  command: string;
  reason: string;
  /** Whether the package's own check/validate gate reaches this check, or only a CI workflow does. */
  origin?: "package-gate" | "workspace-gate" | "workflow-only" | "ci-config";
  /** A non-shell CI reference resolver check (#361). */
  ciUses?: ChangedUsesReference[];
  /** Recheck the whole chain before running the outer Make command. */
  recursiveMake?: true;
}

export interface CheckResult extends PlannedCheck {
  status: "passed" | "failed" | "timed_out" | "not_run" | "skipped";
  exit_code?: number | null;
  wall_ms?: number;
  /** Turborepo's (#115) or Nx's (#111) own count of the tasks its cache answered, for a check that ran through it. */
  cached_tasks?: { tool: "turbo" | "nx"; cached: number; total: number };
  /** Present when a failed check was rerun at the base commit (`--baseline-on-failure`). */
  baseline?: CheckBaseline;
}

/** Options that affect how a known commit range's gate leaves are planned. */
export interface PlannedChecksOptions {
  /** Scripts the caller's workflow adds to the repository gate. */
  extraRoots?: readonly string[];
  /** Risk reasons the caller has classified as global to the gate. These make every discovered gate
   * leaf run as written instead of being narrowed or skipped. */
  globalRiskSignals?: readonly string[];
}

/** Analyzer reasons whose scope includes every gate check and workflow job. A narrowed dependency update
 * is selective for tests, but remains global for checks and jobs. */
const GLOBAL_GATE_RISK_REASONS = new Set([
  "CONFIG_GLOBAL",
  "WORKFLOW_GLOBAL",
  "DEPENDENCY_MANIFEST",
  "LOCKFILE_GLOBAL",
  "INFRASTRUCTURE_GLOBAL",
  "DATABASE_GLOBAL",
]);

/** Critical signals about DiffCI's own test graph: whether it can prove which tests a change reaches.
 * They say nothing about a lint, format or type check's inputs. */
const TEST_GRAPH_RISK_REASONS = new Set([
  "GRAPH_CONFIDENCE_UNSAFE",
  "SCOPED_ADAPTER_BLOCKER",
  "TEST_UNIVERSE_EMPTY",
  "WORKSPACE_TEST_UNIVERSE_EMPTY",
  "TEST_SELECTION_INVARIANT",
]);

/** Carries global analyzer signals across the CLI boundary. Critical signals already require full
 * validation, and must not leave a narrowed check or job behind either.
 *
 * Except where the repository's own tool (Nx, Turborepo, ...) selects the tests (`testSelection`): DiffCI's
 * test graph is then not used, and its confidence signals only stopped every check from being skipped
 * (#486: 40/40 plans in sentry-javascript and supabase/cli ran every check for an invalid e2e tsconfig or
 * an unmodeled language elsewhere). Decided 2026-12-18: in a delegated repository those test-graph signals
 * no longer reach the check plan. Configuration, workflow, dependency, lockfile, infrastructure and
 * database signals, and every other critical signal, still run every check. */
export function globalGateRiskSignals(signals: readonly { reason: string; level?: string }[] | undefined, options: { testSelectionDelegated?: boolean } = {}): string[] {
  return [...new Set((signals ?? [])
    .filter((signal) => GLOBAL_GATE_RISK_REASONS.has(signal.reason) || signal.level === "critical")
    .filter((signal) => !(options.testSelectionDelegated && TEST_GRAPH_RISK_REASONS.has(signal.reason)))
    .map((signal) => signal.reason))];
}

/** The commits a change runs between; without one every check runs as written. */
export interface CheckChange {
  baseSha: string;
  headSha: string;
}

/** Older bundled Core releases leave delegated conventional scripts as `script`/`unknown`. */
function executionKind(check: { id: string; script: string; command: string; kind: GateCheckKind }): GateCheckKind {
  const invokedScript = /^(?:npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?([\w:.-]+)$/.exec(check.command.trim())?.[1] ?? "";
  const name = `${check.id} ${check.script} ${invokedScript}`;
  if (/(?:^|\s)(?:format:check|prettier:check|fmt:check)(?:\s|$)/i.test(name)
    || /(?:^|[\s/])(?:prettier|oxfmt)\b.*--(?:check|list-different)\b/i.test(check.command)) return "format";
  if (/(?:^|\s)lint(?::[\w.-]+)?(?:\s|$)/i.test(name)) return "lint";
  if (/(?:^|\s)(?:typecheck|type-check|types|tsc)(?::[\w.-]+)?(?:\s|$)/i.test(name)) return "typecheck";
  return check.kind;
}

/**
 * CI generally gives formatter/linter jobs a clean checkout of their own. Run equivalent read-only
 * checks first locally, before type/build-style checks that can leave ignored artifacts behind. This
 * preserves order within a class while preventing an earlier check from turning a later formatter
 * failure into a false introduced regression (#379).
 */
function ciLikeCheckOrder<T extends { kind: GateCheckKind }>(checks: readonly T[]): T[] {
  const priority: Record<GateCheckKind, number> = { format: 0, lint: 1, typecheck: 2, script: 3, unknown: 3 };
  return checks.map((check, index) => ({ check, index })).sort((a, b) => priority[a.check.kind] - priority[b.check.kind] || a.index - b.index).map(({ check }) => check);
}

function workflowFiles(repoPath: string): WorkflowFile[] {
  const dir = join(repoPath, ".github", "workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort().flatMap((name) => {
    try { return [{ path: `.github/workflows/${name}`, text: readFileSync(join(dir, name), "utf8") }]; } catch { return []; }
  });
}

function workflowTexts(repoPath: string): string[] {
  return workflowFiles(repoPath).map((file) => file.text);
}

/** True when `command` names a program on PATH (with PATHEXT on Windows). */
export function onPath(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (/[\\/]/.test(command)) return false;
  const windows = platform === "win32";
  const extensions = windows ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(windows ? ";" : ":").filter(Boolean)) {
    for (const extension of windows && !/\.\w+$/.test(command) ? ["", ...extensions] : [""]) {
      try { if (statSync(join(dir, command + extension)).isFile()) return true; } catch { /* not here */ }
    }
  }
  return false;
}

function packageManager(repoPath: string, declared: unknown): string {
  const name = typeof declared === "string" ? declared.split("@")[0] : undefined;
  if (name === "pnpm" || name === "yarn" || name === "bun") return name;
  if (existsSync(join(repoPath, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoPath, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoPath, "bun.lock")) || existsSync(join(repoPath, "bun.lockb"))) return "bun";
  return "npm";
}

const SAFE_WORKSPACE_PATH = /^[\w./@+-]+$/;

function workspaceCommand(manager: string, directory: string, script: string): string {
  if (manager === "pnpm") return `pnpm --dir ${directory} run ${script}`;
  if (manager === "yarn") return `yarn --cwd ${directory} run ${script}`;
  if (manager === "bun") return `bun --cwd ${directory} run ${script}`;
  return `npm --prefix ${directory} run ${script}`;
}

/** A dependency update in a lockfile-free workspace can be safely selective for tests while still changing
 * the package-local lint plugin. Root gate discovery only reads root scripts, so carry that package's
 * non-mutating conventional lint script into the gate when its manifest changed under a global signal. */
function workspaceLintChecks(
  repoPath: string,
  changes: readonly ChangedPath[],
  manager: string,
  globalRiskSignals: readonly string[],
): PlannedCheck[] {
  const reason = `global risk signal${globalRiskSignals.length === 1 ? "" : "s"} ${globalRiskSignals.join(", ")}: runs the whole workspace lint check`;
  const directories = [...new Set(changes
    .filter(({ path, status }) => status !== "deleted" && path.endsWith("/package.json") && !path.split("/").includes("node_modules"))
    .map(({ path }) => path.slice(0, -"/package.json".length)))]
    .filter((directory) => SAFE_WORKSPACE_PATH.test(directory));
  return directories.flatMap((directory) => {
    let pkg: { scripts?: unknown };
    try { pkg = JSON.parse(readRepositoryFile(repoPath, `${directory}/package.json`) ?? ""); }
    catch { return []; }
    if (!pkg.scripts || typeof pkg.scripts !== "object") return [];
    const scripts = Object.fromEntries(Object.entries(pkg.scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    // Reuse Core's mutating-script guard. Requiring a whole `lint` leaf avoids reconstructing a compound
    // workspace command whose relative paths would need a package-specific working directory.
    const lint = discoverGateChecks(scripts).checks.find((check) => check.id === "lint" && check.runsScript && check.kind === "lint");
    return lint ? [{
      id: `${directory}:lint`, kind: "lint" as const, decision: "RUN" as const,
      command: workspaceCommand(manager, directory, "lint"), reason, origin: "workspace-gate" as const,
    }] : [];
  });
}

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoPath, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
}

/** Renames count as a deletion plus an addition: a deleted path can break an import elsewhere. */
function changedPaths(repoPath: string, change: CheckChange): ChangedPath[] {
  const fields = git(repoPath, ["diff", "--name-status", "--no-renames", "-z", change.baseSha, change.headSha]).split("\0").filter(Boolean);
  const changes: ChangedPath[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i]!;
    changes.push({ path: fields[i + 1]!, status: status === "A" ? "added" : status === "D" ? "deleted" : "modified" });
  }
  return changes;
}

function readRepositoryFile(repoPath: string, path: string): string | undefined {
  try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; }
}

/** Only an absent file lets Make try the next name. Treat unreadable and linked
 * entries as an empty definition, including links in a script's parent path. */
function readMakeInput(repoPath: string, file: string): string | undefined {
  let path = repoPath;
  try {
    const parts = file.split("/");
    for (const [index, part] of parts.entries()) {
      if (part === "..") return "";
      path = join(path, part);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return undefined;
      if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) return "";
    }
    return readFileSync(path, "utf8");
  } catch { return ""; }
}

function regularWorkflow(repoPath: string, path: string): boolean {
  try {
    return lstatSync(join(repoPath, ".github")).isDirectory()
      && lstatSync(join(repoPath, ".github/workflows")).isDirectory()
      && lstatSync(join(repoPath, path)).isFile();
  } catch { return false; }
}

function treesHaveNoLinks(repoPath: string, change: CheckChange): boolean {
  // Symlinks can redirect an input and gitlinks hide the submodule's files.
  try {
    return [change.baseSha, change.headSha].every((ref) => !/(?:^|\0)(?:120000|160000) /.test(git(repoPath, ["ls-tree", "-r", "-z", ref])));
  } catch { return false; }
}

/**
 * The checks the repository's gate runs besides its tests (2026-10-29, docs/design/pipeline-impact.md).
 * Agents ran the tests DiffCI selected and then failed `npm run check` after push; these are the rest of
 * the gate. With a change, per-file lint and format checks are narrowed to its files or skipped
 * (check-narrowing.ts); if the change cannot be read, every check runs. No root package.json, or one that
 * cannot be read, has no package checks; a changed workspace manifest can add its own safe lint check under
 * a global risk signal. Python checks that CI workflows run follow them (pythonChecks).
 * `extraRoots` replaces the scripts CI workflows add to the gate, for a caller
 * that knows exactly which scripts its build runs (`diffci gate --script`); it also leaves Python checks out.
 */
export function plannedChecks(repoPath: string, change?: CheckChange, options: PlannedChecksOptions = {}): PlannedCheck[] {
  const checks = packageChecks(repoPath, change, options);
  const ciChecks = ciConfigChecks(repoPath, change);
  // `extraRoots` names exactly the scripts the caller's build runs; workflow-read Python checks would add others.
  return options.extraRoots ? [...checks, ...ciChecks] : [...checks, ...ciChecks, ...pythonChecks(repoPath, change, options.globalRiskSignals)];
}

/** Static CI checks are gated on an actual range and optional local tool availability. */
function ciConfigChecks(repoPath: string, change: CheckChange | undefined): PlannedCheck[] {
  return discoverCiConfigChecks(repoPath, change, onPath).map((check) => ({
    id: check.id,
    kind: check.kind,
    decision: "RUN" as const,
    command: check.command,
    reason: check.reason,
    origin: "ci-config" as const,
    ...(check.uses ? { ciUses: check.uses } : {}),
  }));
}

function packageChecks(repoPath: string, change: CheckChange | undefined, options: PlannedChecksOptions): PlannedCheck[] {
  const path = join(repoPath, "package.json");
  if (!existsSync(path)) return [];
  let pkg: { scripts?: unknown; packageManager?: unknown; workspaces?: unknown };
  try { pkg = JSON.parse(readFileSync(path, "utf8")); }
  catch { return []; }
  const scripts = pkg.scripts && typeof pkg.scripts === "object"
    ? Object.fromEntries(Object.entries(pkg.scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : {};
  const manager = packageManager(repoPath, pkg.packageManager);
  const lifecycleHooks = manager !== "pnpm";
  const workflowScripts = options.extraRoots ?? workflowGateScripts(workflowTexts(repoPath), scripts);
  // Keep the source separately from the combined discovery: a check reached by the package gate stays a
  // package-gate check even when a workflow happens to run it too.
  const packageGate = discoverGateChecks(scripts, { lifecycleHooks });
  const packageGateIds = new Set(packageGate.checks.map((check) => check.id));
  let { checks } = workflowScripts.length ? discoverGateChecks(scripts, { lifecycleHooks, workflowScripts }) : packageGate;
  const globalRiskSignals = [...new Set(options.globalRiskSignals ?? [])];
  let changes: ChangedPath[] | undefined;
  if (change) {
    try {
      changes = changedPaths(repoPath, change);
      const files = git(repoPath, ["ls-files", "-z"]).split("\0").filter(Boolean);
      // The published CLI can run against an older bundled Core. Let new Core receive the signal, then
      // enforce it below as well so an older narrowGateChecks implementation cannot drop it.
      const narrow: (found: typeof checks, input: Parameters<typeof narrowGateChecks>[1] & { globalRiskSignals?: readonly string[] }) => typeof checks = narrowGateChecks;
      checks = narrow(checks, {
        scripts, changes, files, lifecycleHooks, read: (file) => readRepositoryFile(repoPath, file),
        ...(globalRiskSignals.length ? { globalRiskSignals } : {}),
      });
    } catch { /* The change could not be read: every check runs as discovered. */ }
  }
  if (globalRiskSignals.length) {
    const reason = `global risk signal${globalRiskSignals.length === 1 ? "" : "s"} ${globalRiskSignals.join(", ")}: runs the whole check`;
    checks = checks.map((check) => ({ ...check, decision: "RUN", reason }));
  }
  checks = checks.map((check) => ({ ...check, kind: executionKind(check) }));
  if (change && changes && !globalRiskSignals.length) checks = affectedPackageChecks(checks, { repoPath, change, changes, scripts, lifecycleHooks, workspaces: pkg.workspaces });
  const rootChecks: PlannedCheck[] = checks.map((check) => ({
    id: check.id,
    kind: check.kind,
    decision: check.decision,
    command: check.runsScript
      ? `${manager} run ${check.script}`
      : /^(?:npm|pnpm|yarn|bun|npx|node)\s/.test(check.command) ? check.command : `npx --no-install ${check.command}`,
    reason: check.reason,
    origin: packageGateIds.has(check.id) ? "package-gate" : "workflow-only",
  }));
  const workspaceChecks = changes && globalRiskSignals.length && (pkg.workspaces !== undefined || existsSync(join(repoPath, "pnpm-workspace.yaml")))
    ? workspaceLintChecks(repoPath, changes, manager, globalRiskSignals)
    : [];
  return ciLikeCheckOrder([...rootChecks, ...workspaceChecks]);
}

/** A tool that runs a check per package, and its own way to run it for the affected ones only. */
const ORCHESTRATED_CHECKS = [
  {
    name: "Turborepo", program: "turbo", words: plainTurboRun, blocker: turboFilterBlocker,
    command: (words: readonly string[], baseSha: string) => `turbo run ${words.join(" ")} "--filter=...[${baseSha}]"`,
  },
  {
    name: "Nx", program: "nx", words: plainNxRunMany, blocker: nxAffectedBlocker,
    command: (words: readonly string[], baseSha: string) => `nx affected ${words.join(" ")} --base=${baseSha}`,
  },
];

/** Limits a check that only runs `turbo run` or `nx run-many` to the packages the change reaches. */
function affectedPackageChecks<T extends { script: string; runsScript: boolean; command: string; decision: PlannedCheck["decision"]; reason: string }>(
  checks: T[],
  input: { repoPath: string; change: CheckChange; changes: readonly ChangedPath[]; scripts: Readonly<Record<string, string>>; lifecycleHooks: boolean; workspaces: unknown },
): T[] {
  const { repoPath, change, changes, scripts, lifecycleHooks, workspaces } = input;
  const blockers = new Map<string, string | undefined>();
  const blockerOf = (tool: (typeof ORCHESTRATED_CHECKS)[number]): string | undefined => {
    if (blockers.has(tool.name)) return blockers.get(tool.name);
    let blocker: string | undefined;
    try {
      // Only the repository's own copy runs the limited command; without one, the script runs as written.
      blocker = ["", ".cmd", ".exe"].some((suffix) => existsSync(join(repoPath, "node_modules", ".bin", tool.program + suffix)))
        ? tool.blocker(changes.map(({ path }) => path), { files: git(repoPath, ["ls-files", "-z"]).split("\0").filter(Boolean), read: (file) => readRepositoryFile(repoPath, file), workspaces })
        : `${tool.name} is not installed here`;
    } catch { blocker = "the repository's files could not be listed"; }
    blockers.set(tool.name, blocker);
    return blocker;
  };
  return checks.map((check) => {
    if (check.decision !== "RUN") return check;
    if (check.runsScript && lifecycleHooks && (scripts[`pre${check.script}`] !== undefined || scripts[`post${check.script}`] !== undefined)) return check;
    const body = check.runsScript ? scripts[check.script] ?? "" : check.command;
    const tool = ORCHESTRATED_CHECKS.find((candidate) => candidate.words(body) !== undefined);
    if (!tool) return check;
    const blocker = blockerOf(tool);
    if (blocker !== undefined) return { ...check, reason: `${check.reason}; not limited to the affected packages: ${blocker}` };
    return {
      ...check, runsScript: false, decision: "NARROWED", command: tool.command(tool.words(body)!, change.baseSha),
      reason: `${tool.name} runs it for the packages the change reaches and their dependents`,
    };
  });
}

/** The cache count in a run summary of either tool. */
function cachedTasks(output: string): CheckResult["cached_tasks"] {
  const turbo = turboCacheHits(output);
  if (turbo) return { tool: "turbo", ...turbo };
  const nx = nxCacheHits(output);
  return nx ? { tool: "nx", ...nx } : undefined;
}

/**
 * Python checks CI workflows run (`make type-check-core`, `uv run mypy src`; Core python-checks.ts). With a
 * change, Python-only checks are skipped when no Python file or configuration changed. A check whose
 * program is not installed here is skipped with that reason rather than failed: CI still runs it.
 */
function pythonChecks(repoPath: string, change: CheckChange | undefined, globalRiskSignals?: readonly string[]): PlannedCheck[] {
  const read = (file: string) => readMakeInput(repoPath, file);
  // The released Core pin ignores the extra setup reader and retains its own session rules.
  const discover: (files: WorkflowFile[], readFile: typeof read, readSession: typeof read,
    readSetup: (file: string) => string | null | undefined) => ReturnType<typeof discoverPythonChecks> = discoverPythonChecks;
  // Exclude linked session declarations before Core keeps the first occurrence of each command.
  const files = workflowFiles(repoPath).map((file) => ({ ...file, canDeclareSessions: regularWorkflow(repoPath, file.path) }));
  let checks = discover(files, read, (file) => readPythonSessionFile(repoPath, file), pythonSetupInputReader(repoPath));
  // Older Core pins have no recursive checks. Make's environment can load extra
  // files or override the command even when the workflow itself is literal.
  const recursive = (check: typeof checks[number]) => "recursiveMake" in check && check.recursiveMake === true;
  if (["MAKEFLAGS", "MAKEFILES", "GNUMAKEFLAGS", "MAKE", "RUFF_OUTPUT_FILE", "RUFF_CACHE_DIR", "MYPY_CACHE_DIR", "MYPYPATH"]
    .some((key) => process.env[key] !== undefined)) {
    checks = checks.filter((check) => !recursive(check));
  }
  // pre-commit skips every hook SKIP names, so a hook could pass here without running.
  if (process.env.SKIP !== undefined) checks = checks.filter((check) => !isPreCommitCheck(check.command));
  if (checks.length === 0) return [];
  if (change && !globalRiskSignals?.length) {
    // Older Core releases accept only the first two arguments and discover no sessions.
    const narrow: (found: typeof checks, changes: ChangedPath[], regular: () => boolean) => typeof checks = narrowPythonChecks;
    let regular: boolean | undefined;
    try { checks = narrow(checks, changedPaths(repoPath, change), () => regular ??= treesHaveNoLinks(repoPath, change)); }
    catch { /* The change could not be read: every check runs as discovered. */ }
  }
  return checks.map((check) => {
    // A check in a step's working directory runs as `cd <dir> && <call>`: the program is the call's.
    const located = checkWorkingDirectory(check.command);
    const program = (located?.call ?? check.command).split(" ")[0]!;
    const elsewhere = check.decision !== "SKIP" && located !== undefined && !plainDirectory(repoPath, located.directory);
    const missing = check.decision !== "SKIP" && !elsewhere && !onPath(program);
    const reason = elsewhere ? `${check.reason}; working directory \`${located!.directory}\` is not a plain directory here, so CI runs it`
      : missing ? `${check.reason}; \`${program}\` is not installed here, so CI runs it` : check.reason;
    return {
      id: check.id,
      kind: check.kind,
      decision: elsewhere || missing ? "SKIP" : check.decision,
      command: check.command,
      reason,
      ...(recursive(check) ? { recursiveMake: true as const } : {}),
      origin: "workflow-only" as const,
    };
  });
}

/** An earlier gate check, or a different commit in a baseline export, can
 * change what a session or Make target runs. Read the workflow and config again. */
export function canRunPythonSession(repoPath: string, command: string, recursiveMake = false): boolean {
  if (!recursiveMake && !isPythonSession(command)) return true;
  try { return pythonChecks(repoPath, undefined).some((check) => check.command === command && check.decision === "RUN"
    && (!recursiveMake || check.recursiveMake)); }
  catch { return false; }
}

/** Runs checks in order and stops at the first failure, as the gate's `&&` chain would. SKIP checks
 * are recorded as skipped and not run. `baseline` reruns a failed check at the base commit; one that
 * fails there too is recorded in `preexisting` and the run goes on, so a check that was already red
 * cannot hide what the change itself broke. */
export function runChecks(
  checks: readonly PlannedCheck[],
  options: {
    cwd: string;
    timeoutMs: number;
    tailBytes: number;
    /** `headWallMs` is how long the failed check took here, which caps its base rerun (#406). */
    baseline?: (check: PlannedCheck, remainingMs: number, headWallMs: number, headOutput: CheckOutput) => CheckBaseline;
    /** Remaining time from verify's one deadline, re-read immediately before each child launch. */
    remainingMs?: () => number;
    /** Lets verify record the exact deadline stage and command without changing check ordering. */
    onCheckStart?: (check: PlannedCheck) => void;
    onBaselineStart?: (check: PlannedCheck) => void;
  },
) {
  const started = Date.now();
  const remainingMs = () => options.remainingMs?.() ?? options.timeoutMs - (Date.now() - started);
  const results: CheckResult[] = [];
  const preexisting: CheckResult[] = [];
  let failure: { check: CheckResult; measurement: ReturnType<typeof measureCommand> } | undefined;
  for (const check of checks) {
    if (check.decision === "SKIP") {
      results.push({ ...check, status: "skipped" });
      continue;
    }
    const remaining = remainingMs();
    if (failure || remaining <= 0) {
      results.push({ ...check, status: "not_run" });
      continue;
    }
    if (!check.ciUses && !canRunPythonSession(options.cwd, check.command, check.recursiveMake)) {
      const subject = check.recursiveMake ? "Make target" : "workflow session";
      results.push({ ...check, decision: "SKIP", status: "skipped", reason: `the ${subject} could not be confirmed before execution; CI runs it` });
      continue;
    }
    const launchRemaining = remainingMs();
    if (launchRemaining <= 0) {
      results.push({ ...check, status: "not_run" });
      continue;
    }
    options.onCheckStart?.(check);
    // A failed check's output is compared with its base rerun (#407), so hold more of it than a receipt keeps.
    const comparable = check.decision === "RUN" && !check.ciUses && options.baseline !== undefined;
    const tailBytes = comparable ? Math.max(options.tailBytes, CHECK_OUTPUT_COMPARE_BYTES) : options.tailBytes;
    const measured = check.ciUses
      ? usesMeasurement(options.cwd, check.command, check.ciUses, launchRemaining)
      : withSessionEnvironment(check.command, (env) => measureCommand(check.command, { ...options, tailBytes, env, timeoutMs: launchRemaining }));
    if (!measured) {
      results.push({ ...check, decision: "SKIP", status: "skipped", reason: "a private Python bytecode cache could not be prepared; CI runs this session" });
      continue;
    }
    const measurement = tailBytes === options.tailBytes ? measured
      : { ...measured, stdoutTail: tail(measured.stdoutTail, options.tailBytes), stderrTail: tail(measured.stderrTail, options.tailBytes) };
    const status = measurement.timedOut ? "timed_out" : measurement.exitCode === 0 && measurement.signal === null ? "passed" : "failed";
    const result: CheckResult = { ...check, status, exit_code: measurement.exitCode, wall_ms: measurement.wallMs };
    const cached = cachedTasks(measured.stdoutTail) ?? cachedTasks(measured.stderrTail);
    if (cached) result.cached_tasks = cached;
    results.push(result);
    if (status === "passed") continue;
    // Only a check run as written is comparable at the base: a NARROWED one names files the base may not have.
    if (status === "failed" && comparable && options.baseline) {
      const remaining = remainingMs();
      if (remaining > 0) options.onBaselineStart?.(check);
      result.baseline = options.baseline(check, remaining, measurement.wallMs, { stdoutTail: measured.stdoutTail, stderrTail: measured.stderrTail });
      if (result.baseline.status === "preexisting") {
        preexisting.push(result);
        continue;
      }
    }
    failure = { check: result, measurement };
  }
  const outOfTime = !failure && results.some((result) => result.status === "not_run");
  return { results, failure, preexisting, outOfTime, wallMs: Date.now() - started };
}

/** A deterministic gate measurement for `uses:` resolution. No reference ever enters a shell command. */
function usesMeasurement(cwd: string, command: string, references: readonly ChangedUsesReference[], timeoutMs: number): ReturnType<typeof measureCommand> {
  const started = Date.now();
  const resolution = validateChangedUses(cwd, references, undefined, timeoutMs);
  const finished = new Date().toISOString();
  return {
    command,
    exitCode: resolution.ok ? 0 : resolution.timedOut ? null : 1,
    signal: null,
    timedOut: resolution.timedOut === true,
    startedAt: new Date(started).toISOString(),
    finishedAt: finished,
    wallMs: Date.now() - started,
    stdoutTail: resolution.ok ? resolution.message : "",
    stderrTail: resolution.ok ? "" : resolution.message,
  };
}
