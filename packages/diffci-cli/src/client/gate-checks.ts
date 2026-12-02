import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { narrowGateChecks, type ChangedPath } from "@diffci.com/core/planner/check-narrowing";
import { discoverGateChecks, workflowGateScripts, type GateCheckKind } from "@diffci.com/core/planner/pipeline-steps";
import { discoverPythonChecks, narrowPythonChecks, type WorkflowFile } from "@diffci.com/core/planner/python-checks";
import type { CheckBaseline } from "./failure-baseline.js";
import { isPythonSession, pythonSetupInputReader, readPythonSessionFile, withSessionEnvironment } from "./python-session-files.js";
import { measureCommand } from "./verify-savings.js";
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
  origin?: "package-gate" | "workflow-only" | "ci-config";
  /** A non-shell CI reference resolver check (#361). */
  ciUses?: ChangedUsesReference[];
}

export interface CheckResult extends PlannedCheck {
  status: "passed" | "failed" | "timed_out" | "not_run" | "skipped";
  exit_code?: number | null;
  wall_ms?: number;
  /** Present when a failed check was rerun at the base commit (`--baseline-on-failure`). */
  baseline?: CheckBaseline;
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
 * (check-narrowing.ts); if the change cannot be read, every check runs. No package.json, or one that
 * cannot be read, has no package checks. Python checks that CI workflows run follow them (pythonChecks).
 * `extraRoots` replaces the scripts CI workflows add to the gate, for a caller
 * that knows exactly which scripts its build runs (`diffci gate --script`); it also leaves Python checks out.
 */
export function plannedChecks(repoPath: string, change?: CheckChange, options: { extraRoots?: readonly string[] } = {}): PlannedCheck[] {
  const checks = packageChecks(repoPath, change, options);
  const ciChecks = ciConfigChecks(repoPath, change);
  // `extraRoots` names exactly the scripts the caller's build runs; workflow-read Python checks would add others.
  return options.extraRoots ? [...checks, ...ciChecks] : [...checks, ...ciChecks, ...pythonChecks(repoPath, change)];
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

function packageChecks(repoPath: string, change: CheckChange | undefined, options: { extraRoots?: readonly string[] }): PlannedCheck[] {
  const path = join(repoPath, "package.json");
  if (!existsSync(path)) return [];
  let pkg: { scripts?: unknown; packageManager?: unknown };
  try { pkg = JSON.parse(readFileSync(path, "utf8")); }
  catch { return []; }
  if (!pkg.scripts || typeof pkg.scripts !== "object") return [];
  const scripts = Object.fromEntries(Object.entries(pkg.scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const manager = packageManager(repoPath, pkg.packageManager);
  const lifecycleHooks = manager !== "pnpm";
  const workflowScripts = options.extraRoots ?? workflowGateScripts(workflowTexts(repoPath), scripts);
  // Keep the source separately from the combined discovery: a check reached by the package gate stays a
  // package-gate check even when a workflow happens to run it too.
  const packageGate = discoverGateChecks(scripts, { lifecycleHooks });
  const packageGateIds = new Set(packageGate.checks.map((check) => check.id));
  let { checks } = workflowScripts.length ? discoverGateChecks(scripts, { lifecycleHooks, workflowScripts }) : packageGate;
  if (change) {
    try {
      const changes = changedPaths(repoPath, change);
      const files = git(repoPath, ["ls-files", "-z"]).split("\0").filter(Boolean);
      checks = narrowGateChecks(checks, { scripts, changes, files, lifecycleHooks, read: (file) => readRepositoryFile(repoPath, file) });
    } catch { /* The change could not be read: every check runs as discovered. */ }
  }
  checks = checks.map((check) => ({ ...check, kind: executionKind(check) }));
  return ciLikeCheckOrder(checks).map((check) => ({
    id: check.id,
    kind: check.kind,
    decision: check.decision,
    command: check.runsScript
      ? `${manager} run ${check.script}`
      : /^(?:npm|pnpm|yarn|bun|npx|node)\s/.test(check.command) ? check.command : `npx --no-install ${check.command}`,
    reason: check.reason,
    origin: packageGateIds.has(check.id) ? "package-gate" : "workflow-only",
  }));
}

/**
 * Python checks CI workflows run (`make type-check-core`, `uv run mypy src`; Core python-checks.ts). With a
 * change, Python-only checks are skipped when no Python file or configuration changed. A check whose
 * program is not installed here is skipped with that reason rather than failed: CI still runs it.
 */
function pythonChecks(repoPath: string, change: CheckChange | undefined): PlannedCheck[] {
  const read = (file: string) => readRepositoryFile(repoPath, file);
  // The released Core pin ignores the extra setup reader and retains its own session rules.
  const discover: (files: WorkflowFile[], readFile: typeof read, readSession: typeof read,
    readSetup: (file: string) => string | null | undefined) => ReturnType<typeof discoverPythonChecks> = discoverPythonChecks;
  // Exclude linked session declarations before Core keeps the first occurrence of each command.
  const files = workflowFiles(repoPath).map((file) => ({ ...file, canDeclareSessions: regularWorkflow(repoPath, file.path) }));
  let checks = discover(files, read, (file) => readPythonSessionFile(repoPath, file), pythonSetupInputReader(repoPath));
  if (checks.length === 0) return [];
  if (change) {
    // Older Core releases accept only the first two arguments and discover no sessions.
    const narrow: (found: typeof checks, changes: ChangedPath[], regular: () => boolean) => typeof checks = narrowPythonChecks;
    let regular: boolean | undefined;
    try { checks = narrow(checks, changedPaths(repoPath, change), () => regular ??= treesHaveNoLinks(repoPath, change)); }
    catch { /* The change could not be read: every check runs as discovered. */ }
  }
  return checks.map((check) => {
    const program = check.command.split(" ")[0]!;
    const missing = check.decision !== "SKIP" && !onPath(program);
    return {
      id: check.id,
      kind: check.kind,
      decision: missing ? "SKIP" : check.decision,
      command: check.command,
      reason: missing ? `${check.reason}; \`${program}\` is not installed here, so CI runs it` : check.reason,
      origin: "workflow-only" as const,
    };
  });
}

/** An earlier gate check, or a different commit in a baseline export, can
 * change what a session name runs. Read its actual workflow and config again. */
export function canRunPythonSession(repoPath: string, command: string): boolean {
  if (!isPythonSession(command)) return true;
  try { return pythonChecks(repoPath, undefined).some((check) => check.command === command && check.decision === "RUN"); }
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
    baseline?: (check: PlannedCheck, remainingMs: number) => CheckBaseline;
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
    if (!check.ciUses && !canRunPythonSession(options.cwd, check.command)) {
      results.push({ ...check, decision: "SKIP", status: "skipped", reason: "the workflow session could not be confirmed before execution; CI runs it" });
      continue;
    }
    const launchRemaining = remainingMs();
    if (launchRemaining <= 0) {
      results.push({ ...check, status: "not_run" });
      continue;
    }
    options.onCheckStart?.(check);
    const measurement = check.ciUses
      ? usesMeasurement(options.cwd, check.command, check.ciUses, launchRemaining)
      : withSessionEnvironment(check.command, (env) => measureCommand(check.command, { ...options, env, timeoutMs: launchRemaining }));
    if (!measurement) {
      results.push({ ...check, decision: "SKIP", status: "skipped", reason: "a private Python bytecode cache could not be prepared; CI runs this session" });
      continue;
    }
    const status = measurement.timedOut ? "timed_out" : measurement.exitCode === 0 && measurement.signal === null ? "passed" : "failed";
    const result: CheckResult = { ...check, status, exit_code: measurement.exitCode, wall_ms: measurement.wallMs };
    results.push(result);
    if (status === "passed") continue;
    // Only a check run as written is comparable at the base: a NARROWED one names files the base may not have.
    if (status === "failed" && check.decision === "RUN" && !check.ciUses && options.baseline) {
      const remaining = remainingMs();
      if (remaining > 0) options.onBaselineStart?.(check);
      result.baseline = options.baseline(check, remaining);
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
