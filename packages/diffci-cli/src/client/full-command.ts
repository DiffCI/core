import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRepositoryConfig } from "@diffci.com/core/repo/repo-config";
import { analyzeRepository } from "@diffci.com/core/repo/analyzer";
import { commandSpecToString, planSelectiveTestCommands } from "@diffci.com/core/planner/test-command";
import { matchesGlob } from "@diffci.com/core/repo/test-discovery";
import { parse } from "yaml";
import { batchCommand } from "./command-batches.js";

/**
 * A selection the planner splits across several commands - a workspace package and the root suite, or
 * several Vitest projects - rebuilt from the repository so only the planner's own commands run, each
 * split to fit the shell. Before 2026-11-04 verify ran the full suite for any plan of more than one
 * command (LobeHub: every narrowed commit, 27 minutes then a timeout).
 */
export function inferSelectedCommands(repoPath: string, proposed: readonly string[], selectedTests: readonly string[]): { commands?: string[]; reason: string } {
  const plan = planSelectiveTestCommands(analyzeRepository({ repoPath }), selectedTests);
  if (plan.refusalReason || !plan.commands.length) return { reason: plan.refusalReason ?? "the plan has no commands" };
  if (JSON.stringify(plan.commands.map(commandSpecToString)) !== JSON.stringify(proposed)) return { reason: "report commands differ from the verified plan" };
  const commands = plan.groups.flatMap((group) => {
    // The trailing arguments that name selected files, as the shell string spells them.
    const paths = group.commandSpec.args
      .filter((arg) => group.paths.some((path) => path === arg || arg === `--include=${path}` || path.endsWith(`/${arg}`)))
      .map((arg) => commandSpecToString({ executable: "", args: [arg] }).slice(1));
    return batchCommand(commandSpecToString(group.commandSpec), paths);
  });
  return { commands, reason: `${plan.commands.length} commands from the verified plan` };
}

/** The planner's commands for `tests` on their own, rebuilt from the repository (a FULL observation
 * reports none): several already split to fit the shell, or one whole command for the caller to check
 * and split. Undefined when the planner refuses them. */
export function inferPlannedCommands(repoPath: string, tests: readonly string[]): { commands: string[] } | { single: string } | undefined {
  const plan = planSelectiveTestCommands(analyzeRepository({ repoPath }), tests);
  if (plan.refusalReason || plan.commands.length === 0) return undefined;
  const proposed = plan.commands.map(commandSpecToString);
  if (proposed.length > 1) {
    const commands = inferSelectedCommands(repoPath, proposed, tests).commands;
    return commands ? { commands } : undefined;
  }
  const single = inferSelectedCommand(repoPath, proposed[0]!, tests).command;
  return single ? { single } : undefined;
}

/** Rebuild the complete plan locally; never join arbitrary report commands. */
export function inferWorkspaceComparison(repoPath: string, proposed: readonly string[], selectedTests: readonly string[]): { full?: string; selected?: string; reason: string } {
  const profile = analyzeRepository({ repoPath });
  if (!profile.workspaceTestPackages?.length) return { reason: "No declared workspace test suites" };
  const scripts = profile.packageJson.scripts;
  if (scripts.pretest || scripts.posttest) return { reason: "Root lifecycle hooks cannot be omitted" };
  const npm = profile.packageManager === "npm" && !scripts.test;
  const pnpm = profile.packageManager === "pnpm" && scripts.test === "pnpm -r run test";
  if (!npm && !pnpm) return { reason: "Workspace full validation scope is not recognized" };
  // `npm test -- --run` reaches only the last command of a script that calls others, and the rest could watch.
  const direct = (script = "") => !script.includes("&&") && /^(?:npx |bunx |pnpm (?:exec )?|yarn )?vitest(?:\s|$)/.test(script.trim());
  if (npm && !profile.workspaceTestPackages.every(suite => direct(suite.profile.packageJson.scripts.test))) return { reason: "A workspace test script runs other scripts, which npm cannot pass --run to" };
  const plan = planSelectiveTestCommands(profile, selectedTests);
  if (plan.refusalReason || !plan.commands.length) return { reason: plan.refusalReason ?? "No workspace commands" };
  const expected = plan.commands.map(commandSpecToString);
  if (JSON.stringify(expected) !== JSON.stringify(proposed)) return { reason: "Report commands differ from the verified workspace plan" };
  // This deliberately limited shell vocabulary works on both cmd.exe and sh.
  // Unusual names require structured execution rather than guessed escaping.
  if (plan.commands.some(command => command.env || !/^[\w-]+$/.test(command.executable) || command.args.some(arg => !/^[\w./:@=-]+$/.test(arg)))) return { reason: "Workspace command contains unsupported shell arguments" };
  const full = npm ? profile.workspaceTestPackages.map(suite => `npm test --workspace=${suite.packageRoot} -- --run`).join(" && ") : "pnpm test";
  const selected = plan.commands.map(command => [command.executable, ...command.args].join(" ")).join(" && ");
  if (full.length > 6000 || selected.length > 6000) return { reason: "Complete workspace chain exceeds the safe shell command length" };
  return { full, selected, reason: "Verified workspace plan with full auxiliary validation retained" };
}

export interface FullCommandDecision {
  command?: string;
  reason: string;
}

type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/** Root scripts that run the whole unit suite through an orchestrator when there is no `test` script. */
const ORCHESTRATED_TEST_SCRIPTS = ["test:unit", "test:ci", "test:all"] as const;
const ORCHESTRATOR_CALL = /(?:^|[\s&|;(])(?:turbo|nx|lerna)\s/;

/** A workflow command must be an unscoped root test alias, never a compound shell program or subset. */
const PACKAGE_SCRIPT_COMMAND = /^(npm|pnpm|yarn|bun)\s+(?:(run|run-script)\s+)?(test|unit)\s*$/;

function packageManager(repoPath: string, declared: unknown): PackageManager | undefined {
  const manager = typeof declared === "string" ? declared.split("@")[0] : undefined;
  if (manager === "npm" || manager === "pnpm" || manager === "yarn" || manager === "bun") return manager;
  if (manager) return undefined;
  if (existsSync(join(repoPath, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoPath, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoPath, "bun.lock")) || existsSync(join(repoPath, "bun.lockb"))) return "bun";
  return "npm";
}

/** The package-manager form that always means “run this package script.” */
function runScriptCommand(manager: PackageManager, script: string): string {
  return manager === "npm" || manager === "bun" ? `${manager} run ${script}` : `${manager} ${script}`;
}

function disabled(condition: unknown): boolean {
  return condition === false || (typeof condition === "string" && /^\s*(?:\$\{\{\s*)?false(?:\s*\}\})?\s*$/.test(condition));
}

/**
 * A CI workflow is evidence for an existing root test alias, not permission to run an arbitrary shell
 * program. Returning only a simple package-script invocation means a checked-in workflow cannot turn
 * automatic verification into an unrelated install, deployment or command chain.
 */
function workflowTestCommand(repoPath: string, scripts: Readonly<Record<string, string>>): string | undefined {
  const directory = join(repoPath, ".github", "workflows");
  let names: string[];
  try { names = readdirSync(directory).filter((name) => /\.ya?ml$/i.test(name)).sort(); }
  catch { return undefined; }
  for (const name of names) {
    let document: unknown;
    try { document = parse(readFileSync(join(directory, name), "utf8")); }
    catch { continue; }
    const jobs = document && typeof document === "object" ? (document as { jobs?: unknown }).jobs : undefined;
    if (!jobs || typeof jobs !== "object") continue;
    for (const job of Object.values(jobs as Record<string, unknown>)) {
      if (!job || typeof job !== "object" || disabled((job as { if?: unknown }).if)) continue;
      const steps = (job as { steps?: unknown }).steps;
      if (!Array.isArray(steps)) continue;
      for (const step of steps) {
        if (!step || typeof step !== "object" || disabled((step as { if?: unknown }).if)) continue;
        const run = (step as { run?: unknown }).run;
        if (typeof run !== "string") continue;
        for (const line of run.split(/\r?\n/)) {
          const match = PACKAGE_SCRIPT_COMMAND.exec(line.trim());
          if (!match) continue;
          const [, manager, runner, script] = match;
          // npm only has a bare `npm test` alias; `npm unit` is not a package-script command.
          if (manager === "npm" && script === "unit" && runner === undefined) continue;
          if (scripts[script] !== undefined) return line.trim();
        }
      }
    }
  }
  return undefined;
}

/** Automatic timing must retain the non-selected phases of the declared test script. */
export function inferComparableSelectedCommand(repoPath: string, proposed: string, selectedTests: readonly string[]): FullCommandDecision {
  const selected = inferSelectedCommand(repoPath, proposed, selectedTests);
  if (!selected.command) return selected;
  const packagePath = join(repoPath, "package.json");
  if (!existsSync(packagePath)) return selected;
  let scripts: Record<string, unknown>;
  try { scripts = JSON.parse(readFileSync(packagePath, "utf8")).scripts ?? {}; }
  catch { return { reason: "package.json could not be read" }; }
  const script = scripts.test;
  const refusal = { reason: "Cannot prove equal validation scope for automatic timing; use explicit matched commands with verify-savings" };
  if (typeof script !== "string" || scripts.pretest || scripts.posttest) return refusal;
  if (!/\bvitest run(?:\s|$)/.test(selected.command)) {
    // Existing direct runner support remains available; compound scripts need a phase adapter.
    return /[&|;\r\n]/.test(script) ? refusal : selected;
  }
  const phases = script.split(/\s*&&\s*/);
  const runtime = phases.map((phase, index) => ({ index, match: /^vitest(?: run)?( --typecheck)?$/.exec(phase.trim()) }))
    .filter(phase => phase.match);
  if (runtime.length !== 1) return refusal;
  const target = runtime[0]!;
  // Only simple package-script invocations are retained. Shell programs, pipelines,
  // environment assignments, runner flags and multiple suites need an explicit adapter.
  if (phases.some((phase, index) => index !== target.index && !/^(?:npm|pnpm|yarn|bun) (?:run )?[\w:-]+$/.test(phase.trim()))) return refusal;
  phases[target.index] = selected.command + (target.match![1] ?? "");
  return { command: phases.join(" && "), reason: "Selected Vitest files with all declared test phases preserved" };
}

/** Flags that can safely precede the file operands of a direct node:test command. A script outside this
 * small grammar stays out of automatic command reconstruction: its shell semantics may be significant. */
const NODE_TEST_VALUE_FLAGS = new Set([
  "--conditions", "--import", "--loader", "--require", "--test-concurrency", "--test-isolation",
  "--test-name-pattern", "--test-reporter", "--test-reporter-destination", "--test-timeout",
]);
const NODE_TEST_BOOLEAN_FLAGS = new Set(["--enable-source-maps", "--experimental-test-coverage", "--test-only"]);
const SAFE_DECLARED_PREFIX_TOKEN = /^[\w./:@=,+%-]+$/;

interface DeclaredNodeTestRunner {
  script: string;
  /** `npx --no-install` plus the runner and every declared flag, before its test path operands. */
  prefix: string;
  patterns: string[];
}

/** Split only simple quoted words. Shell operators, escaping and expansion are refused before this runs. */
function commandWords(command: string): string[] | undefined {
  if (/[;&|`$<>()\\]/.test(command)) return undefined;
  const words: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let end = 0;
  for (const match of command.matchAll(pattern)) {
    if (!/^\s*$/.test(command.slice(end, match.index))) return undefined;
    const token = match[1] ?? match[2] ?? match[3];
    if (token === undefined || (match[3] !== undefined && /["']/.test(match[3]))) return undefined;
    words.push(token);
    end = (match.index ?? 0) + match[0].length;
  }
  return words.length > 0 && /^\s*$/.test(command.slice(end)) ? words : undefined;
}

/** The direct runner in one simple package script, or undefined when the script carries shell semantics
 * or options we cannot safely distinguish from test-path operands. */
function declaredNodeTestRunner(script: string, command: string): DeclaredNodeTestRunner | undefined {
  const words = commandWords(command);
  if (!words) return undefined;
  let index = 0;
  if (words[index] === "npx") {
    if (words[index + 1] !== "--no-install") return undefined;
    index += 2;
  }
  const runner = words[index];
  if (runner !== "node" && runner !== "tsx") return undefined;
  const prefix = [runner];
  index += 1;
  let test = false;
  const patterns: string[] = [];
  for (; index < words.length; index += 1) {
    const word = words[index]!;
    if (word.startsWith("-") && patterns.length === 0) {
      const equals = word.indexOf("=");
      const flag = equals === -1 ? word : word.slice(0, equals);
      if (flag === "--test") {
        if (word !== "--test" || test) return undefined;
        test = true;
        prefix.push(word);
        continue;
      }
      if (NODE_TEST_BOOLEAN_FLAGS.has(flag)) {
        if (equals !== -1 || !SAFE_DECLARED_PREFIX_TOKEN.test(word)) return undefined;
        prefix.push(word);
        continue;
      }
      if (!NODE_TEST_VALUE_FLAGS.has(flag) || !SAFE_DECLARED_PREFIX_TOKEN.test(word)) return undefined;
      prefix.push(word);
      if (equals === -1) {
        const value = words[++index];
        if (value === undefined || value.startsWith("-") || !SAFE_DECLARED_PREFIX_TOKEN.test(value)) return undefined;
        prefix.push(value);
      }
      continue;
    }
    // Paths may be globs but must come after --test. They are never copied into the rebuilt command.
    if (!test || /[;&|`$<>()\\]/.test(word)) return undefined;
    patterns.push(word);
  }
  if (!test || patterns.length === 0) return undefined;
  // `tsx` needs the repository-local bin that npm scripts put on PATH; a declared `node` runner is
  // already an executable and must not be transformed into `npx node`.
  const executable = runner === "tsx" ? `npx --no-install ${prefix.join(" ")}` : prefix.join(" ");
  return { script, prefix: executable, patterns };
}

/**
 * A repository can split a specialized native/integration cohort into `test:*`. If that script is one
 * understood node:test invocation and its globs cover every selected file, it is stronger evidence than
 * the general `test` script: retain its loader, preload and concurrency settings. Ambiguous declarations
 * deliberately fall back to the existing general-loader inference.
 */
function matchingDeclaredNodeTestRunner(scripts: Readonly<Record<string, unknown>>, selectedTests: readonly string[]): DeclaredNodeTestRunner | undefined {
  const matches = Object.entries(scripts).flatMap(([name, value]) => {
    if (typeof value !== "string" || (name !== "test" && !name.startsWith("test:"))) return [];
    const runner = declaredNodeTestRunner(name, value);
    return runner && selectedTests.every((path) => runner.patterns.some((pattern) => matchesGlob(path, pattern))) ? [runner] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/** Preserve the repository's TypeScript test loader for selected node:test files. */
export function inferSelectedCommand(repoPath: string, proposed: string, selectedTests: readonly string[]): FullCommandDecision {
  if (!/^node --test(?:\s|$)/.test(proposed) || !selectedTests.some(path => /\.(?:ts|tsx|mts|cts)$/.test(path))) {
    return { command: proposed, reason: "DiffCI proposed command" };
  }
  const packagePath = join(repoPath, "package.json");
  if (!existsSync(packagePath)) return { reason: "TypeScript tests require a declared test loader" };
  let scripts: Record<string, unknown>;
  try { scripts = JSON.parse(readFileSync(packagePath, "utf8")).scripts ?? {}; }
  catch { return { reason: "package.json could not be read" }; }
  const matching = matchingDeclaredNodeTestRunner(scripts, selectedTests);
  if (matching) {
    return {
      command: `${matching.prefix} ${selectedTests.join(" ")}`,
      reason: `TypeScript node:test runner from matching package.json ${matching.script} script`,
    };
  }
  const script = scripts.test;
  if (typeof script !== "string") return { reason: "TypeScript tests require a declared test script" };
  const runners = [...script.matchAll(/\btsx(?:\s+--conditions\s+[\w,-]+)?\s+--test\b/g)];
  if (runners.length !== 1) return { reason: "Cannot identify one TypeScript node:test runner in the test script" };
  return {
    command: proposed.replace(/^node --test/, `npx --no-install ${runners[0][0]}`),
    reason: "TypeScript node:test runner from package.json test script",
  };
}

/**
 * The full command where Bazel runs the tests (#116): `go test` or `mvn test` beside a `MODULE.bazel` is not
 * what CI runs. Undefined when Bazel does not, or a real `test` script runs it. `fullCommand` is newer than some
 * bundled Cores, which never report Bazel either.
 */
export function bazelFullCommand(native: { tool: string; evidence: string; fullCommand?: string } | undefined, testScript: unknown): FullCommandDecision | undefined {
  if (native?.tool !== "bazel" || (typeof testScript === "string" && testScript.trim() && !/no test specified/.test(testScript))) return undefined;
  return native.fullCommand ? { command: native.fullCommand, reason: `Bazel test command from CI (${native.evidence})` }
    : { reason: `Bazel runs the tests (${native.evidence}), and no single CI command for them is known to work outside CI; add a package.json test script that runs it` };
}

function bazelCommand(repoPath: string): FullCommandDecision | undefined {
  if (!["MODULE.bazel", "WORKSPACE.bazel", "WORKSPACE"].some((name) => existsSync(join(repoPath, name)))) return undefined;
  const profile = analyzeRepository({ repoPath });
  return bazelFullCommand((profile as { nativeTestSelection?: { tool: string; evidence: string; fullCommand?: string } }).nativeTestSelection, profile.packageJson.scripts.test);
}

/**
 * The full command of a Deno project (#589): its own `test` task, which carries the permissions the tests need.
 * `denoProject` is newer than some bundled Cores, which report no Deno project.
 */
export function denoFullCommand(project: { config: string; testTask: boolean } | undefined): FullCommandDecision | undefined {
  if (!project) return undefined;
  return project.testTask ? { command: "deno task test", reason: `test task in ${project.config}` }
    : { reason: `${project.config} has no test task; supply the repository's full test command` };
}

function denoCommand(repoPath: string): FullCommandDecision | undefined {
  if (existsSync(join(repoPath, "package.json")) || !["deno.json", "deno.jsonc"].some((name) => existsSync(join(repoPath, name)))) return undefined;
  return denoFullCommand((analyzeRepository({ repoPath }) as { denoProject?: { config: string; testTask: boolean } }).denoProject);
}

/**
 * The full command of a repository that has a `pom.xml` too, when its workflows run the tests with Gradle:
 * `mvn test` would be the other build. `jvmBuild` is newer than some bundled Cores, which never report it.
 */
export function gradleFullCommand(jvmBuild: string | undefined, wrapper: boolean): FullCommandDecision | undefined {
  if (jvmBuild !== "gradle") return undefined;
  return wrapper ? { command: "./gradlew test", reason: "Gradle runs the tests in the CI workflows; confirm this matches CI" }
    : { reason: "Gradle runs the tests in the CI workflows, but there is no Gradle wrapper (gradlew); supply the full test command" };
}

function gradleCommand(repoPath: string): FullCommandDecision | undefined {
  if (!existsSync(join(repoPath, "pom.xml")) || !["settings.gradle", "settings.gradle.kts"].some((name) => existsSync(join(repoPath, name)))) return undefined;
  return gradleFullCommand((analyzeRepository({ repoPath }) as { jvmBuild?: string }).jvmBuild, existsSync(join(repoPath, "gradlew")));
}

/**
 * `npm test` with Karma told to stop after one run (#591). The Karma builder watches unless told not to, even
 * under `CI=1`, so a full run would only end at the time limit. Only for a script that is one plain `ng test`.
 */
function withoutKarmaWatch(repoPath: string, decision: FullCommandDecision): FullCommandDecision {
  if (!/^(?:npm|pnpm|yarn|bun run) test$/.test(decision.command ?? "")) return decision;
  try {
    const script: unknown = JSON.parse(readFileSync(join(repoPath, "package.json"), "utf8")).scripts?.test;
    if (typeof script !== "string" || !/^(?:npx )?ng test(?: [\w@./:=,-]+)*$/.test(script.trim()) || /--(?:no-)?watch\b/.test(script)) return decision;
    if (!/"builder"\s*:\s*"[^"]+:karma"/.test(readFileSync(join(repoPath, "angular.json"), "utf8"))) return decision;
  } catch { return decision; }
  return { ...decision, command: `${decision.command}${decision.command === "npm test" ? " --" : ""} --watch=false` };
}

/** Choose the repository's conventional full test command without executing anything. */
export function inferFullCommand(repoPath: string): FullCommandDecision {
  return withoutKarmaWatch(repoPath, conventionalFullCommand(repoPath));
}

function conventionalFullCommand(repoPath: string): FullCommandDecision {
  const bazel = bazelCommand(repoPath);
  if (bazel) return bazel;
  const deno = denoCommand(repoPath);
  if (deno) return deno;
  const gradle = gradleCommand(repoPath);
  if (gradle) return gradle;
  if (existsSync(join(repoPath, "pom.xml"))) {
    const config = readRepositoryConfig(repoPath);
    if (config.configurationError) return { reason: `DiffCI configuration error: ${config.configurationError}` };
    const goal = config.maven?.goal ?? "test";
    const profiles = config.maven?.profiles?.length ? ` -P ${config.maven.profiles.join(",")}` : "";
    return {
      command: `mvn${profiles} ${goal}`,
      reason: config.maven ? "Maven goal and profiles from DiffCI configuration" : "Maven default goal: test; confirm this matches CI",
    };
  }

  const packagePath = join(repoPath, "package.json");
  // A package.json without a test script is often tooling only (prettier, husky, commitlint) beside a
  // Go or Python project, whose own runner is then the full command, as it is for the selection.
  let noTestScript: FullCommandDecision | undefined;
  if (existsSync(packagePath)) {
    let pkg: { scripts?: Record<string, unknown>; packageManager?: unknown };
    try { pkg = JSON.parse(readFileSync(packagePath, "utf8")); }
    catch { return { reason: "package.json could not be read" }; }
    const scripts = Object.fromEntries(Object.entries(pkg.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0));
    if (typeof scripts.test !== "string") {
      noTestScript = { reason: "package.json has no test script" };
      const workflow = workflowTestCommand(repoPath, scripts);
      if (workflow) return { command: workflow, reason: "test script run by a CI workflow" };
      const unit = Object.keys(scripts).find((name) => name === "unit");
      if (unit) {
        const manager = packageManager(repoPath, pkg.packageManager);
        if (!manager) return { reason: `unsupported package manager: ${String(pkg.packageManager).split("@")[0]}` };
        return { command: runScriptCommand(manager, unit), reason: `package.json unit script via ${manager}` };
      }
      // A Turborepo/Nx/Lerna root often has no `test` script, only `test:unit` that hands the run to the
      // orchestrator (2026-12-15 supabase/cli: verify was blocked on 20/20 commits). That script is the
      // repository's own test command. Only these names: `test:e2e`, `test:live` and the like are not it.
      const orchestrated = ORCHESTRATED_TEST_SCRIPTS.find((name) => scripts[name] !== undefined && ORCHESTRATOR_CALL.test(scripts[name]!));
      if (orchestrated) {
        const manager = packageManager(repoPath, pkg.packageManager);
        if (!manager) return { reason: `unsupported package manager: ${String(pkg.packageManager).split("@")[0]}` };
        return { command: runScriptCommand(manager, orchestrated), reason: `package.json ${orchestrated} script (runs tests through the repository's orchestrator) via ${manager}` };
      }
    } else {
      const manager = packageManager(repoPath, pkg.packageManager);
      // `bun test` is Bun's own test runner and ignores scripts.test; `bun run test` runs the script.
      if (manager === "bun") return { command: "bun run test", reason: "package.json test script via bun" };
      if (manager === "pnpm" || manager === "yarn") {
        return { command: `${manager} test`, reason: `package.json test script via ${manager}` };
      }
      if (!manager) return { reason: `unsupported package manager: ${String(pkg.packageManager).split("@")[0]}` };
      if (existsSync(join(repoPath, "pnpm-lock.yaml"))) return { command: "pnpm test", reason: "package.json test script with pnpm lockfile" };
      if (existsSync(join(repoPath, "yarn.lock"))) return { command: "yarn test", reason: "package.json test script with Yarn lockfile" };
      if (existsSync(join(repoPath, "bun.lock")) || existsSync(join(repoPath, "bun.lockb"))) return { command: "bun run test", reason: "package.json test script with Bun lockfile" };
      return { command: "npm test", reason: "package.json test script" };
    }
  }

  if (existsSync(join(repoPath, "go.mod"))) {
    const config = readRepositoryConfig(repoPath);
    if (config.configurationError) return { reason: `DiffCI configuration error: ${config.configurationError}` };
    // ./... never crosses a module boundary. Inferring it as the complete suite would silently
    // omit nested modules; callers must supply the repository's full command instead.
    const nested = (directory: string): boolean => readdirSync(directory, { withFileTypes: true }).some(entry => {
      if (entry.name.startsWith(".") || entry.name.startsWith("_") || entry.name === "testdata" || entry.name === "node_modules") return false;
      if (!entry.isDirectory()) return false;
      const child = join(directory, entry.name);
      return existsSync(join(child, "go.mod")) || nested(child);
    });
    try {
      if (existsSync(join(repoPath, "go.work")) || (config.go?.scope !== "root-module" && nested(repoPath))) {
        return { reason: "Go workspaces and independent modules require an explicit full command covering every module" };
      }
    } catch { return { reason: "Go module ownership could not be inspected; supply an explicit full command" }; }
    return { command: "go test ./...", reason: "root Go module" };
  }
  // Python projects run pytest with the interpreter Core's Python adapter would find (2026-11-06).
  if (["pyproject.toml", "setup.py", "setup.cfg", "pytest.ini", "tox.ini", "conftest.py"].some((file) => existsSync(join(repoPath, file)))) {
    const interpreter = pythonInterpreter(repoPath);
    return interpreter
      ? { command: `${interpreter} -m pytest`, reason: "Python project tested with pytest" }
      : { reason: "Python project, but no Python 3 interpreter (python3, python or py -3) is on PATH" };
  }
  return noTestScript ?? { reason: "no supported full test command could be inferred" };
}

function pythonInterpreter(cwd: string): string | undefined {
  for (const candidate of [["python3"], ["python"], ["py", "-3"]]) {
    const result = spawnSync(candidate[0]!, [...candidate.slice(1), "-c", "import sys; print(sys.version_info[0])"], { cwd, encoding: "utf8", timeout: 10_000, windowsHide: true });
    if (result.status === 0 && result.stdout.trim() === "3") return candidate.join(" ");
  }
  return undefined;
}
