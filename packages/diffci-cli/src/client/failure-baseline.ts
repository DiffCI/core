import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";

import { CHECK_OUTPUT_COMPARE_BYTES, checkOutputTail, compareCheckOutput, type CheckOutput, type CheckOutputComparison } from "./check-output.js";
import { measureCommands } from "./command-batches.js";
import { checkWorkingDirectory, isPreCommitCheck, isPythonSession, plainDirectory, readPreCommitConfig, readPythonSessionFile, withSessionEnvironment } from "./python-session-files.js";

/**
 * Did this change introduce the failures, or were they already there? (2026-10-21.)
 *
 * WHY. 44 of DentalPresence's 124 verification receipts failed, and about 31 of those were one
 * route-list assertion failing on commit after commit. Each receipt told the agent "verification
 * failed" with nothing to separate a regression it caused from a suite that was already red.
 *
 * WHAT. On request, the failing command is rerun against the base commit, exported with `git archive`
 * into a temporary directory (the repository, its index and its .git are never written), and the
 * failing test names on both sides are compared. The verdict never changes: a red suite stays
 * `failed` and `safe_to_continue` stays false, because required CI fails either way. Only the
 * explanation changes.
 *
 * WHEN IT DECLINES. No identifiable failing test names, a dependency manifest or lockfile that differs
 * between base and head (the base would run against the wrong installed dependencies), no installed
 * node_modules to share, or an export or run that fails to start: the status is `unknown`, with why.
 */
export interface FailureBaseline {
  status: "preexisting" | "introduced" | "mixed" | "unknown";
  base_sha: string;
  reason: string;
  failing_at_head: number;
  failing_at_base?: number;
  /** Failing test names found on both sides, at most 20. */
  preexisting: string[];
  /** Failing test names found only at head, at most 20. */
  introduced: string[];
  base_execution?: { exit_code: number | null; wall_ms: number; timed_out: boolean };
}

/** The shortest limit a base rerun gets, however fast the head run was. */
export const BASELINE_RERUN_FLOOR_MS = 3 * 60_000;

/**
 * The time a rerun at the base commit may take: twice the head run, and never less than three minutes.
 * The base runs the same command on nearly the same tree, so a much slower base run says nothing
 * more about where a failure came from, and an uncapped one made verify slower than the repository's
 * full suite (Sanity: a 224 s oxlint failure took 2,646 s at the base, #406).
 */
export function baselineRerunLimitMs(headWallMs: number | undefined): number {
  return Math.max(BASELINE_RERUN_FLOOR_MS, 2 * Math.max(0, headWallMs ?? 0));
}

/** The reason for a base rerun stopped by baselineRerunLimitMs rather than by verify's own deadline. */
export function baselineCapReason(limitMs: number): string {
  return `the base run was stopped after ${Math.round(limitMs / 1000)} s, twice the head run (at least ${BASELINE_RERUN_FLOOR_MS / 60_000} min)`;
}

const DEPENDENCY_FILES = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];

/** Test names a runner reported as failing: node:test spec and TAP, Vitest and Jest. */
export function failingTestNames(output: string): string[] {
  const names = new Set<string>();
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "");
    const spec = /^\s*✖\s+(.+?)\s+\(\d+(?:\.\d+)?m?s\)\s*$/.exec(line);
    const tap = /^\s*not ok \d+ - (.+?)\s*(?:#.*)?$/.exec(line);
    const vitest = /^\s*(?:FAIL|×)\s+(.+?)(?:\s+\d+(?:\.\d+)?m?s)?\s*$/.exec(line);
    const jest = /^\s*●\s+(.+›.+?)\s*$/.exec(line);
    // pytest's short summary: `FAILED tests/test_a.py::test_x - AssertionError` (2026-11-06).
    const pytest = /^(?:FAILED|ERROR)\s+(\S+\.py::\S+)/.exec(line);
    const name = (spec ?? tap ?? vitest ?? jest ?? pytest)?.[1]?.trim();
    if (name && !/^failing tests:?$/i.test(name)) names.add(name);
  }
  return [...names].sort();
}

function declaresDependencies(repoPath: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")) as Record<string, unknown>;
    return ["dependencies", "devDependencies", "optionalDependencies"].some((field) => Object.keys((pkg[field] as object | undefined) ?? {}).length > 0);
  } catch {
    return existsSync(join(repoPath, "package.json"));
  }
}

function git(repoPath: string, args: string[], timeoutMs?: number) {
  return spawnSync("git", args, {
    cwd: repoPath,
    encoding: "buffer",
    maxBuffer: 1024 * 1024 * 1024,
    ...(timeoutMs === undefined ? {} : { timeout: Math.max(1, Math.ceil(timeoutMs)) }),
  });
}

function childTimedOut(result: { error?: Error | undefined }): boolean {
  return (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

/**
 * A base run that a signal ended (SIGKILL from the out-of-memory killer, exit 137 through a shell) says
 * nothing about the base commit (2026-11-04, LobeHub: `type-check` was killed at the base while verify
 * still held its heap, and the type error the change introduced read as already broken).
 */
function killedReason(execution: { exitCode: number | null; signal?: string | null }): string | undefined {
  if (execution.signal) return `the base run was killed by ${execution.signal}`;
  if (execution.exitCode !== null && execution.exitCode > 128) return `the base run was killed (exit code ${execution.exitCode}, signal ${execution.exitCode - 128}); out of memory is the usual cause`;
  return undefined;
}

export function compareWithBaseline(input: {
  repoPath: string;
  baseSha: string;
  /** The commit (or snapshot commit) that was verified. */
  headSha: string;
  commands: readonly string[];
  headFailures: readonly string[];
  timeoutMs: number;
  /** Remaining time from verify's one deadline, re-read after exporting the base tree. */
  remainingMs?: () => number;
}): FailureBaseline {
  const report = (status: FailureBaseline["status"], reason: string, extra: Partial<FailureBaseline> = {}): FailureBaseline => ({
    status, base_sha: input.baseSha, reason, failing_at_head: input.headFailures.length, preexisting: [], introduced: [], ...extra,
  });
  if (input.headFailures.length === 0) return report("unknown", "no failing test names could be identified in the verification output");
  const remaining = () => input.remainingMs?.() ?? input.timeoutMs;
  if (remaining() <= 0) return report("unknown", "the time limit ran out before the base run");
  const run = withBaseTree(input, (directory): FailureBaseline => {
    const timeoutMs = remaining();
    if (timeoutMs <= 0) return report("unknown", "the time limit ran out before the base run");
    const execution = measureCommands(input.commands, { cwd: directory, timeoutMs, tailBytes: 0 });
    const baseExecution = { exit_code: execution.exitCode, wall_ms: execution.wallMs, timed_out: execution.timedOut };
    if (execution.timedOut) return report("unknown", "the base run timed out", { base_execution: baseExecution });
    const killed = killedReason(execution);
    if (killed) return report("unknown", killed, { base_execution: baseExecution });
    const atBase = new Set(execution.failingTests ?? []);
    if (execution.exitCode === 0) {
      return report("introduced", "the same command passes at the base commit", { failing_at_base: 0, introduced: input.headFailures.slice(0, 20), base_execution: baseExecution });
    }
    const preexisting = input.headFailures.filter((name) => atBase.has(name));
    const introduced = input.headFailures.filter((name) => !atBase.has(name));
    const status = introduced.length === 0 ? "preexisting" : preexisting.length === 0 ? "introduced" : "mixed";
    const reason = status === "preexisting"
      ? `all ${preexisting.length} failing test(s) also fail at the base commit`
      : status === "introduced"
        ? `none of the ${introduced.length} failing test(s) fail at the base commit`
        : `${introduced.length} failing test(s) are new; ${preexisting.length} also fail at the base commit`;
    return report(status, reason, { failing_at_base: atBase.size, preexisting: preexisting.slice(0, 20), introduced: introduced.slice(0, 20), base_execution: baseExecution });
  });
  return run.ok ? run.value : report("unknown", run.reason);
}

/**
 * A gate check that failed at head, rerun at the base (2026-10-31). The CI replay found 5 introduced
 * breakages hidden behind a check that was already red at the base (DentalPresence `validate:aws`):
 * verify stopped at that check and never reached the change's own failure. A check is all or nothing,
 * so the comparison is its exit status, not test names.
 */
export interface CheckBaseline {
  status: "preexisting" | "introduced" | "unknown";
  base_sha: string;
  reason: string;
  base_execution?: { exit_code: number | null; wall_ms: number; timed_out: boolean };
  /** How the two runs' output compares, when both failed and the head output was given (#407). */
  output?: CheckOutputComparison;
  /** The last lines of the head run's output, for a check recorded as already failing (#407). */
  head_tail?: string;
}

export function checkAtBaseline(input: {
  repoPath: string; baseSha: string; headSha: string; command: string; timeoutMs: number;
  recursiveMake?: true;
  canRunSession?: (directory: string, command: string, recursiveMake?: boolean) => boolean;
  /** Remaining time from verify's one deadline, re-read after exporting the base tree. */
  remainingMs?: () => number;
  /** The failed head run's output, held up to CHECK_OUTPUT_COMPARE_BYTES per stream (#407). */
  headOutput?: CheckOutput;
}): CheckBaseline {
  const report = (status: CheckBaseline["status"], reason: string, extra: Partial<CheckBaseline> = {}): CheckBaseline => ({ status, base_sha: input.baseSha, reason, ...extra });
  const remaining = () => input.remainingMs?.() ?? input.timeoutMs;
  if (remaining() <= 0) return report("unknown", "the time limit ran out before the base run");
  const run = withBaseTree(input, (directory): CheckBaseline => {
    if (input.recursiveMake && !input.canRunSession?.(directory, input.command, true)) {
      return report("unknown", "the recursive Make target could not be confirmed at the base commit");
    }
    // A missing directory fails `cd`, which must not read as the same failure at the base.
    const located = checkWorkingDirectory(input.command);
    if (located && !plainDirectory(directory, located.directory)) {
      return report("unknown", `the check's working directory \`${located.directory}\` is not a plain directory at the base commit`);
    }
    // A different configuration can select a different hook, or none, under the same id.
    if (isPreCommitCheck(input.command)) {
      const baseConfig = readPreCommitConfig(directory);
      if (!baseConfig || readPreCommitConfig(input.repoPath) !== baseConfig) {
        return report("unknown", "the pre-commit configuration differs between the base and head");
      }
    }
    if (isPythonSession(input.command)) {
      if (!input.canRunSession?.(directory, input.command)) return report("unknown", "the workflow session could not be confirmed at the base commit");
      const file = input.command.startsWith("tox ") ? "tox.ini" : "noxfile.py";
      const baseFile = readPythonSessionFile(directory, file);
      if (!baseFile || readPythonSessionFile(input.repoPath, file) !== baseFile) {
        return report("unknown", "the workflow session configuration differs between the base and head");
      }
    }
    const timeoutMs = remaining();
    if (timeoutMs <= 0) return report("unknown", "the time limit ran out before the base run");
    const tailBytes = input.headOutput ? CHECK_OUTPUT_COMPARE_BYTES : 0;
    const execution = withSessionEnvironment(input.command, (env) => measureCommands([input.command], { cwd: directory, timeoutMs, tailBytes, env }));
    if (!execution) return report("unknown", "a private Python bytecode cache could not be prepared for the base run");
    const baseExecution = { exit_code: execution.exitCode, wall_ms: execution.wallMs, timed_out: execution.timedOut };
    if (execution.timedOut) return report("unknown", "the base run timed out", { base_execution: baseExecution });
    const killed = killedReason(execution);
    if (killed) return report("unknown", killed, { base_execution: baseExecution });
    if (execution.exitCode === 0) return report("introduced", "the same check passes at the base commit", { base_execution: baseExecution });
    if (!input.headOutput) return report("preexisting", "the same check also fails at the base commit", { base_execution: baseExecution });
    // Same exit status is not the same failure (#407): lint errors the change added print new lines.
    const output = compareCheckOutput(input.headOutput, input.repoPath, execution, directory);
    const evidence = { base_execution: baseExecution, output };
    if (output.compared && output.new_at_head > 0) {
      return report("unknown", `the same check also fails at the base commit, but ${output.new_at_head} line(s) of its output here do not appear in the base run, so this change may have added to the failure`, evidence);
    }
    const how = !output.compared
      ? "; its output was too long to compare"
      : output.head_fingerprint === output.base_fingerprint ? ", with the same output" : ", and every line of its output here also appears in the base run";
    return report("preexisting", `the same check also fails at the base commit${how}`, { ...evidence, head_tail: checkOutputTail(input.headOutput) });
  });
  return run.ok ? run.value : report("unknown", run.reason);
}

type BaseTree<T> = { ok: true; value: T } | { ok: false; reason: string };
type BaseTreeInput = { repoPath: string; baseSha: string; headSha: string; remainingMs?: () => number };

const BASE_PREPARATION_TIMEOUT = "the time limit ran out while preparing the base run";

function remainingPreparationMs(input: BaseTreeInput): number | undefined {
  const remaining = input.remainingMs?.();
  return remaining === undefined ? undefined : Math.max(0, Math.ceil(remaining));
}

function preparationExpired(input: BaseTreeInput): boolean {
  const remaining = remainingPreparationMs(input);
  return remaining !== undefined && remaining <= 0;
}

function preparationTimeout<T>(): BaseTree<T> {
  return { ok: false, reason: BASE_PREPARATION_TIMEOUT };
}

/** Directories holding a tracked package.json and an installed node_modules: the root, then every
 * workspace package. pnpm and Yarn workspaces install each package's own dependencies there, so a base
 * tree with only the root's linked cannot resolve them, and a type check fails at the base for that
 * alone (2026-11-03, LobeHub replay: a type error the change introduced read as already broken). */
function installedModuleDirs(repoPath: string, timeoutMs: number | undefined, withinBudget: () => boolean): { dirs: string[]; timedOut: boolean } {
  const listed = git(repoPath, ["ls-files", "-z", "--", "package.json", "*/package.json"], timeoutMs);
  if (childTimedOut(listed) || !withinBudget()) return { dirs: [], timedOut: true };
  const dirs = listed.status === 0 ? listed.stdout.toString("utf8").split("\0").filter(Boolean).map((file) => posix.dirname(file)) : ["."];
  const installed: string[] = [];
  for (const dir of [...new Set(dirs)].sort()) {
    if (!withinBudget()) return { dirs: [], timedOut: true };
    if (!dir.split("/").includes("node_modules") && existsSync(join(repoPath, dir, "node_modules"))) installed.push(dir);
  }
  return { dirs: installed, timedOut: false };
}

/**
 * Fills `target` with links to the entries of an installed `source` node_modules (2026-11-05). Linking
 * the whole directory kept the links package managers make to the workspace's own packages
 * (`node_modules/w -> packages/w`) pointing at head, so the base run loaded head's version of every
 * workspace package: an error the change introduced in one also failed at the base and read as already
 * broken. Such an entry now links to the same package in the base tree; every other entry, scoped
 * packages included, links to the installed one. Plain files (`.modules.yaml`) are copied.
 */
function linkModules(source: string, target: string, tree: { repoReal: string; baseTree: string }, links: string[], withinBudget: () => boolean): boolean {
  if (!withinBudget()) return false;
  mkdirSync(target);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!withinBudget()) return false;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    // pnpm may rewrite these shims when it runs a script. They must not lead back into the
    // checkout, or a base run can leave its node_modules/.bin pointing at this temporary tree.
    if (entry.name === ".bin" && entry.isDirectory()) {
      cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      continue;
    }
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      if (!linkModules(from, to, tree, links, withinBudget)) return false;
      continue;
    }
    if (entry.isFile() || (entry.isSymbolicLink() && statSync(from, { throwIfNoEntry: false })?.isFile())) {
      copyFileSync(from, to);
      continue;
    }
    let linkTo = from;
    if (entry.isSymbolicLink()) {
      let real: string | undefined;
      try { real = realpathSync(from); } catch { real = undefined; }
      const inside = real === undefined ? undefined : relative(tree.repoReal, real);
      if (inside !== undefined && inside !== "" && !inside.startsWith("..") && !isAbsolute(inside) && !inside.split(sep).includes("node_modules")) {
        const atBase = join(tree.baseTree, inside);
        // A workspace package the base does not have: the manifests would differ, so this is rare;
        // without it the base resolves nothing there rather than resolving head.
        if (!existsSync(atBase)) continue;
        linkTo = atBase;
      }
    }
    symlinkSync(linkTo, to, process.platform === "win32" ? "junction" : "dir");
    links.push(to);
  }
  return withinBudget();
}

/**
 * Runs `use` in the base commit, exported with `git archive` into a temporary directory with the
 * repository's installed node_modules linked in, the root's and each workspace package's that the base
 * also has. The same declines apply to tests and checks: the dependency manifests differ, or nothing is
 * installed. The working tree is never written.
 *
 * Memory (2026-11-05, LobeHub replay: a base `type-check` was killed with exit 137 and an introduced type
 * error read as unknown). The archive used to be read into this process, up to 1 GB, and stayed alive
 * while the base command ran; it now goes through a file that is deleted before anything runs. The tree
 * goes under `<git common dir>/diffci/`, beside the outcome log, rather than a temporary directory that a
 * container may keep in memory.
 */
/** `<git common dir>/diffci`, created if needed, or the system temporary directory when that fails. */
function baselineRoot(repoPath: string, timeoutMs?: number): { path: string; timedOut: boolean } {
  const common = git(repoPath, ["rev-parse", "--git-common-dir"], timeoutMs);
  if (childTimedOut(common)) return { path: tmpdir(), timedOut: true };
  if (common.status !== 0) return { path: tmpdir(), timedOut: false };
  const root = join(resolve(repoPath, common.stdout.toString("utf8").trim()), "diffci");
  try { mkdirSync(root, { recursive: true }); return { path: root, timedOut: false }; } catch { return { path: tmpdir(), timedOut: false }; }
}

function withBaseTree<T>(input: BaseTreeInput, use: (directory: string) => T): BaseTree<T> {
  const withinBudget = () => !preparationExpired(input);
  const dependencyBudget = remainingPreparationMs(input);
  if (dependencyBudget !== undefined && dependencyBudget <= 0) return preparationTimeout();
  const changedDependencies = git(input.repoPath, ["diff", "--quiet", input.baseSha, input.headSha, "--", ...DEPENDENCY_FILES, ...DEPENDENCY_FILES.map((file) => `*/${file}`)], dependencyBudget);
  if (childTimedOut(changedDependencies) || !withinBudget()) return preparationTimeout();
  if (changedDependencies.status !== 0) return { ok: false, reason: "dependency manifests or lockfiles differ between base and head" };
  const modules = join(input.repoPath, "node_modules");
  if (declaresDependencies(input.repoPath) && !existsSync(modules)) {
    return { ok: false, reason: "no installed node_modules to run the base commit with" };
  }
  if (!withinBudget()) return preparationTimeout();

  const rootBudget = remainingPreparationMs(input);
  if (rootBudget !== undefined && rootBudget <= 0) return preparationTimeout();
  const root = baselineRoot(input.repoPath, rootBudget);
  if (root.timedOut || !withinBudget()) return preparationTimeout();
  let directory: string;
  try {
    directory = mkdtempSync(join(root.path, "diffci-baseline-"));
  } catch (error) {
    return { ok: false, reason: `the base run could not be prepared: ${error instanceof Error ? error.message : String(error)}` };
  }
  const links: string[] = [];
  let tarball: string | undefined;
  let preserveTree = false;
  try {
    if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
    const archivePath = `${directory}.tar`;
    tarball = archivePath;
    const archiveBudget = remainingPreparationMs(input);
    if (archiveBudget !== undefined && archiveBudget <= 0) { preserveTree = true; return preparationTimeout(); }
    const archive = git(input.repoPath, ["archive", "--format=tar", `--output=${archivePath}`, input.baseSha], archiveBudget);
    if (childTimedOut(archive) || !withinBudget()) { preserveTree = true; return preparationTimeout(); }
    if (archive.status !== 0) return { ok: false, reason: "the base commit could not be exported" };
    // By a relative name: GNU tar reads `C:\...` as a remote host.
    const extractBudget = remainingPreparationMs(input);
    if (extractBudget !== undefined && extractBudget <= 0) { preserveTree = true; return preparationTimeout(); }
    const extract = spawnSync("tar", ["-x", "-f", basename(archivePath), "-C", directory], {
      cwd: dirname(archivePath),
      maxBuffer: 64 * 1024 * 1024,
      ...(extractBudget === undefined ? {} : { timeout: Math.max(1, extractBudget) }),
    });
    if (childTimedOut(extract) || !withinBudget()) { preserveTree = true; return preparationTimeout(); }
    if (extract.status !== 0) return { ok: false, reason: "the base commit could not be extracted" };
    // Keep the archive's disk footprint out of the base run, but never begin cleanup after expiry.
    if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
    rmSync(archivePath, { force: true });
    tarball = undefined;
    if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
    const modulesBudget = remainingPreparationMs(input);
    if (modulesBudget !== undefined && modulesBudget <= 0) { preserveTree = true; return preparationTimeout(); }
    const moduleDirs = installedModuleDirs(input.repoPath, modulesBudget, withinBudget);
    if (moduleDirs.timedOut) { preserveTree = true; return preparationTimeout(); }
    const repoReal = realpathSync(input.repoPath);
    if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
    for (const dir of moduleDirs.dirs) {
      if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
      const target = join(directory, dir, "node_modules");
      const hasBaseDirectory = existsSync(join(directory, dir));
      const hasTarget = lstatSync(target, { throwIfNoEntry: false });
      if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
      if (!hasBaseDirectory || hasTarget) continue;
      if (!linkModules(join(input.repoPath, dir, "node_modules"), target, { repoReal, baseTree: directory }, links, withinBudget)) {
        preserveTree = true;
        return preparationTimeout();
      }
    }
    if (!withinBudget()) { preserveTree = true; return preparationTimeout(); }
    return { ok: true, value: use(directory) };
  } catch (error) {
    return { ok: false, reason: `the base run could not be prepared: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    // A deadline is a receipt deadline too. Leave a partial tree for later cleanup rather than spend
    // unbounded synchronous filesystem work after it has expired.
    if (!preserveTree && withinBudget()) {
      if (tarball) rmSync(tarball, { force: true });
      // Remove the dependency links themselves first, so cleanup can never descend into a real node_modules.
      let linked = false;
      for (const link of links) {
        if (!withinBudget()) { linked = true; break; }
        try {
          if (lstatSync(link, { throwIfNoEntry: false })) {
            try { unlinkSync(link); } catch { rmdirSync(link); }
          }
        } catch { linked = true; }
      }
      // If a link could not be removed, leave the temporary directory rather than risk the real one.
      if (!linked && withinBudget()) rmSync(directory, { recursive: true, force: true });
    }
  }
}
