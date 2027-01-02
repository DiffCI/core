/**
 * Turning a selection of test files into a command the TARGET repository could actually run
 * (Phase 01, 2026-08-26).
 *
 * WHY THIS EXISTS. `selective-commands.ts` describes one repository: this one. It splits paths on
 * `ops/` and `scripts/` prefixes and emits `tsx --conditions react-server --test <paths>` - DiffCI's
 * own runner, carrying a `react-server` condition inherited from DentalPresence's Next.js layout.
 * Pointed at an external repository it produces a command that is confidently wrong. Measured on the
 * Phase 01 baseline: for `unjs/h3`, DiffCI narrowed five commits to exactly `test/security.test.ts` -
 * a correct selection - and then proposed
 *
 *     tsx --conditions react-server --test test/security.test.ts
 *
 * for a vitest suite. The same shape came out for `typeorm/typeorm`, a mocha repository. Analysis
 * that is portable and execution that is not is worse than neither, because the selection looks
 * right.
 *
 * WHAT REPLACES IT. Every input here comes from the target repository's own declarations: which
 * frameworks it depends on or invokes, which runner configs it has and which globs they claim, and
 * which package manager its lockfile implies. Nothing is inferred from directory names.
 *
 * WHEN IT CANNOT TELL, IT REFUSES. A repository with no recognisable framework, or selected files no
 * config or framework will claim, yields no command and a stated reason - which leaves the caller to
 * fall back to the full suite. Guessing a runner would produce a plan that silently runs nothing and
 * reports success, which is the same failure this phase fixed in discovery.
 */
import type { PackageManager, RepositoryProfile } from "../repo/types.js";
import type { TestRunnerConfig } from "../repo/test-discovery.js";
import { matchesGlob, testDiscoveryErrors } from "../repo/test-discovery.js";
import { compileIgnoreRegexes, isIgnoredPath, isUnderRoots } from "../repo/runner-universe.js";
import { END_TO_END_FRAMEWORKS, type KnownTestFramework } from "../repo/test-framework.js";
import type { CommandSpec } from "./types.js";
import { isBloodSourcePath } from "../repo/adapters/blood.js";
import { angularTestCalls } from "../repo/angular-projects.js";
import { planRustTestCommands } from "./rust-command.js";

export interface SelectiveTestCommandGroup {
  /** Stable identifier for the group - the runner, plus the config file when one applies. */
  runnerId: string;
  label: string;
  commandSpec: CommandSpec;
  paths: string[];
}

export interface SelectiveTestCommandPlan {
  commands: CommandSpec[];
  groups: SelectiveTestCommandGroup[];
  /** Selected paths no group could claim. Non-empty means the plan does not cover the selection. */
  unroutedPaths: string[];
  /** Selected paths the full test command never runs either: every Vitest project that would include
   * them excludes them, and the test script runs nothing but that config. The caller reports them
   * outside the full suite rather than as run. */
  outsideSuitePaths?: string[];
  /** Set when no complete plan could be produced. The caller must treat this as "cannot run a
   * subset" and fall back, never as "there is nothing to run". */
  refusalReason?: string;
  /** The selected Rust packages and targets, for a repository whose own test wrapper (an xtask,
   * cargo-make, nextest archives) runs them. Set when every Rust check passed except reproducing the
   * wrapper itself, so it can accompany a refusal: DiffCI vouches for what to test, not how. */
  rustSelection?: RustTestSelection;
}

/** One Cargo invocation's share of a Rust selection: what `cargo test` would be given, and the same
 * targets as a nextest filterset. */
export interface RustTestSelectionGroup {
  label: string;
  packages: string[];
  /** Arguments after `cargo`, as the full `cargo test` would take them (`test -p a --test b`). */
  cargoTestArgs: string[];
  /** Absent when a package is named NAME@VERSION, which nextest's `package()` cannot express. */
  nextestFilter?: string;
  paths: string[];
}

/** One Cargo test target the selection runs. */
export interface RustTestSelectionTarget {
  package: string;
  /** Cargo target kind: `lib`, `bin`, `test`, `bench` or `example`. */
  kind: string;
  name: string;
  /** The target's source root, repository-relative. */
  src: string;
  /** nextest's binary id for the target (`pkg`, `pkg::name`, `pkg::bin/name`). */
  nextestBinaryId: string;
}

export interface RustTestSelection {
  /** Every package the selection tests, sorted, including crates added so shared dependencies build
   * with the full run's features. */
  packages: string[];
  groups: RustTestSelectionGroup[];
  /** Every test target the groups run, sorted by package, kind and name: a package named whole lists its
   * lib, bin and integration targets (what `cargo test -p` and nextest's `package()` run). */
  targets: RustTestSelectionTarget[];
  /** The union of the groups' filtersets; absent when any group has none. */
  nextestFilter?: string;
  /** Libraries tested whole, whose doctests `cargo test -p` runs and nextest does not. */
  doctestPackages: string[];
  /** The same selection without the crates added so shared dependencies build with the full run's
   * features: only what the change reaches. A wrapper that builds every test in one Cargo command
   * already has those features and can run this instead of the larger one above. */
  reached: { packages: string[]; targets: RustTestSelectionTarget[]; nextestFilter?: string; doctestPackages: string[] };
}

interface RunnerInvocation {
  binary: string;
  leadingArgs: string[];
  configFlag?: string;
  /** How the runner takes the list of files. Most accept them positionally; cypress wants a single
   * comma-separated `--spec`, and getting that wrong produces a command that runs the wrong specs
   * rather than one that fails loudly. */
  pathStyle?: "positional" | "comma-separated-spec-flag";
}

/** How each runner takes a list of test files, and whether it accepts a config file. */
const RUNNER_INVOCATION: Record<KnownTestFramework, RunnerInvocation> = {
  vitest: { binary: "vitest", leadingArgs: ["run"], configFlag: "--config" },
  jest: { binary: "jest", leadingArgs: [], configFlag: "--config" },
  mocha: { binary: "mocha", leadingArgs: [], configFlag: "--config" },
  ava: { binary: "ava", leadingArgs: [] },
  tap: { binary: "tap", leadingArgs: [] },
  "node:test": { binary: "node", leadingArgs: ["--test"] },
  jasmine: { binary: "jasmine", leadingArgs: [] },
  "bun:test": { binary: "bun", leadingArgs: ["test"] },
  "deno:test": { binary: "deno", leadingArgs: ["test"] },
  playwright: { binary: "playwright", leadingArgs: ["test"], configFlag: "--config" },
  cypress: { binary: "cypress", leadingArgs: ["run"], configFlag: "--config-file", pathStyle: "comma-separated-spec-flag" },
};

/**
 * How to reach a locally-installed binary with each package manager. Every one of these resolves to
 * the same `node_modules/.bin` entry; the package-manager-native form is used because it is what the
 * repository's own contributors and CI would type, and because pnpm's default layout makes the raw
 * path non-obvious.
 */
function execPrefix(packageManager: PackageManager, binary: string): { executable: string; args: string[] } {
  switch (packageManager) {
    case "pnpm":
      return { executable: "pnpm", args: ["exec", binary] };
    case "yarn":
      return { executable: "yarn", args: ["run", binary] };
    case "bun":
      return { executable: "bunx", args: [binary] };
    case "npm":
    case "unknown":
    default:
      return { executable: "npx", args: ["--no-install", binary] };
  }
}

/** Runners that are the runtime itself rather than an installed dependency, so they are invoked
 * directly rather than through a package manager's binary resolution. */
function isDirectlyInvoked(framework: KnownTestFramework): boolean {
  return framework === "node:test" || framework === "bun:test" || framework === "deno:test";
}

function frameworkOfConfig(config: TestRunnerConfig): KnownTestFramework {
  return config.runner;
}

function configAllowsPath(config: TestRunnerConfig, path: string): boolean {
  if (config.suites) return config.suites.some(suite => suite.includes.some(glob => matchesGlob(path, glob))
    && !isIgnoredPath(path, compileIgnoreRegexes(suite.ignoreRegexSources)));
  return !config.excludeGlobs.some(glob => matchesGlob(path, glob))
    && !isIgnoredPath(path, compileIgnoreRegexes(config.ignoreRegexSources))
    && isUnderRoots(path, config.roots);
}

/**
 * Test paths with pattern characters (2026-11-01).
 *
 * WHY. Next.js puts route tests under `[id]`, `[...slug]`, `[[...slug]]` and `(group)` directories.
 * Most runners read a file argument as a pattern, not a path: `node --test` globs it, jest and
 * playwright treat it as a regex, mocha, ava, jasmine, tap and cypress glob it. `[...path]` then
 * becomes a character class that matches nothing, and when other selected files do run the command
 * exits 0 having silently skipped the one that mattered (DentalPresence ebac4289f73a: a seeded bug in
 * `src/app/ingest/[...path]/route.ts` went uncaught while 120 other tests passed).
 *
 * WHAT. `node --test` gets each metacharacter as a one-character class, the only escape its glob
 * accepts: it sets `windowsPathsNoEscape` on every platform, so a backslash never escapes. Vitest and
 * bun match file arguments as substrings, so their paths pass through unchanged. Other runners, and
 * brace lists that no class can escape (brace expansion runs first), are refused, which leaves the
 * caller to run the full suite.
 *
 * The class is wrapped in an extglob, `[` becoming `@([[])` rather than `[[]` (2026-11-02). The CLI
 * runs TypeScript tests as `npx --no-install tsx --test ...`, and npx hands its arguments to a second
 * `sh -c`, quoting only those with characters such as `(` or `*`. A bare `[[]...path[]]` went through
 * unquoted, that shell expanded it back to the real `[...path]` directory, and node's glob matched
 * nothing again (DentalPresence ebac4289f73a under CLI 0.3.22, on Linux; cmd.exe never expands, so
 * Windows passed). The parentheses make npx quote the argument, and `@(x)` matches exactly `x`.
 */
const PATTERN_CHARACTERS = /[[\]*?{}()+^$|]/;
const LITERAL_PATH_FRAMEWORKS: ReadonlySet<KnownTestFramework> = new Set(["vitest", "bun:test"]);

/**
 * Whether `path` has a `{...,...}` or `{...}` range with `..`, as `/\{[^}]*(?:,|\.\.)[^}]*\}/` tests, in linear
 * time (that regex is quadratic on a long run of `{`, CodeQL alert 14). The widest candidate before each `}` starts
 * at the first `{` after the previous `}`, so checking that one per segment is enough.
 */
function hasBraceExpansion(path: string): boolean {
  const segments = path.split("}");
  return segments.slice(0, -1).some((segment) => {
    const open = segment.indexOf("{");
    if (open === -1) return false;
    const body = segment.slice(open + 1);
    return body.includes(",") || body.includes("..");
  });
}

/** `path` as a `node --test` glob that matches only itself, or undefined when none can. */
export function nodeTestGlobForPath(path: string): string | undefined {
  if (hasBraceExpansion(path)) return undefined;
  return path.replace(/[[\]*?{}()]/g, (character) => `@([${character}])`);
}

function unrunnablePaths(framework: KnownTestFramework, paths: readonly string[]): string[] {
  if (LITERAL_PATH_FRAMEWORKS.has(framework)) return [];
  if (framework === "node:test") return paths.filter((path) => nodeTestGlobForPath(path) === undefined);
  return paths.filter((path) => PATTERN_CHARACTERS.test(path));
}

function buildCommand(
  framework: KnownTestFramework,
  packageManager: PackageManager,
  configFile: string | undefined,
  paths: string[],
): CommandSpec {
  const invocation = RUNNER_INVOCATION[framework];
  const configArgs = configFile && invocation.configFlag ? [invocation.configFlag, configFile] : [];
  const pathArgs =
    invocation.pathStyle === "comma-separated-spec-flag" ? ["--spec", paths.join(",")]
    : framework === "node:test" ? paths.map((path) => nodeTestGlobForPath(path) ?? path)
    : [...paths];

  if (isDirectlyInvoked(framework)) {
    return { executable: invocation.binary, args: [...invocation.leadingArgs, ...configArgs, ...pathArgs] };
  }
  const prefix = execPrefix(packageManager, invocation.binary);
  return { executable: prefix.executable, args: [...prefix.args, ...invocation.leadingArgs, ...configArgs, ...pathArgs] };
}

/** Include globs that only ever match runtime test files: `*.test.ts`, or Vitest's default include.
 * Neither matches a `*.test-d.ts` type test. */
function runtimeOnlyGlob(glob: string): boolean {
  return glob.endsWith(".test.ts") || glob.endsWith("*.{test,spec}.?(c|m)[jt]s?(x)");
}

/**
 * Groups for a config with inline Vitest projects: each runtime-only project's selected files, in
 * batches that keep every command under 3,500 characters, and every other project in full. `excluded`
 * lists selected files that a project includes and every such project excludes, which the config
 * never runs. Returns a refusal reason when a selected file has no project otherwise. `paths` are
 * relative to the config's directory; `pathPrefix` makes them repository-relative.
 */
function projectGroups(
  config: TestRunnerConfig,
  paths: readonly string[],
  wrap: (args: string[]) => CommandSpec,
  runnerPrefix: string,
  pathPrefix: string,
): { groups: SelectiveTestCommandGroup[]; excluded: string[] } | string {
  const projects = config.projects!;
  const includes = (project: (typeof projects)[number], path: string) => project.includes.some(glob => matchesGlob(path, glob));
  const claims = (project: (typeof projects)[number], path: string) => includes(project, path)
    && !(project.excludes ?? []).some(glob => matchesGlob(path, glob));
  const unclaimed = paths.filter(path => !projects.some(project => claims(project, path)));
  if (unclaimed.some(path => !projects.some(project => includes(project, path)))) return "Selected test has no declared Vitest project";
  const groups: SelectiveTestCommandGroup[] = [];
  for (const project of projects) {
    // Only conventional runtime-only globs are narrowed. Type/property or
    // unfamiliar projects always retain their full original configuration.
    const runtimeOnly = project.runtimeSelectionSafe && project.includes.every(runtimeOnlyGlob);
    const selected = paths.filter(path => claims(project, path));
    if (runtimeOnly && !selected.length) continue;
    const prefix = ["run", "--config", config.file, "--project", project.name];
    if (!runtimeOnly) {
      groups.push({ runnerId: `${runnerPrefix}project:${project.name}`, label: "Full auxiliary project", paths: [], commandSpec: wrap(prefix) });
      continue;
    }
    const batches: string[][] = [[]];
    for (const path of selected) {
      if (path.length > 3000) return "Vitest project selection exceeds the safe command length";
      const batch = batches[batches.length - 1]!;
      if (batch.length && [...prefix, ...batch, path].join(" ").length > 3500) batches.push([path]);
      else batch.push(path);
    }
    for (const [index, batch] of batches.entries()) {
      groups.push({ runnerId: `${runnerPrefix}project:${project.name}${batches.length > 1 ? `:${index}` : ""}`, label: "Selected runtime project", paths: batch.map(path => `${pathPrefix}${path}`), commandSpec: wrap([...prefix, ...batch]) });
    }
  }
  return { groups, excluded: unclaimed.map(path => `${pathPrefix}${path}`) };
}

function anyVitestProjectIncludes(config: TestRunnerConfig, path: string): boolean {
  return config.projects?.some(project => project.includes.some(glob => matchesGlob(path, glob))) ?? false;
}

function anyVitestProjectClaims(config: TestRunnerConfig, path: string): boolean {
  return config.projects?.some(project => project.includes.some(glob => matchesGlob(path, glob))
    && !(project.excludes ?? []).some(glob => matchesGlob(path, glob))) ?? false;
}

/**
 * Inline Vitest projects and named Vitest configs are separate executions, not competing ways to
 * describe one suite. A test can therefore belong to both (Nuqs' mutation config is the real case).
 * Keep their claims separate while retaining project-level options and the existing full auxiliary
 * project behaviour.
 */
function projectAndVariantGroups(
  config: TestRunnerConfig,
  variants: readonly TestRunnerConfig[],
  paths: readonly string[],
  wrapProject: (args: string[]) => CommandSpec,
  commandForVariant: (config: TestRunnerConfig, paths: string[]) => CommandSpec,
  runnerPrefix: string,
  pathPrefix: string,
): { groups: SelectiveTestCommandGroup[]; excluded: string[] } | string {
  const projectPaths = paths.filter(path => anyVitestProjectIncludes(config, path));
  const planned = projectGroups(config, projectPaths, wrapProject, runnerPrefix, pathPrefix);
  if (typeof planned === "string") return planned;

  const claimedByVariant = new Set<string>();
  const groups = [...planned.groups];
  for (const variant of variants) {
    const claimed = paths.filter(path => configAllowsPath(variant, path)
      && variant.includes.some(glob => matchesGlob(path, glob)));
    if (!claimed.length) continue;
    // A discovery error already blocks a path the variant could own. Retain this guard for callers
    // that construct a RepositoryProfile directly, rather than routing under a partial config.
    if (!variant.authoritative) return "Vitest configurations beside projects require completely understood test includes";
    for (const path of claimed) claimedByVariant.add(path);
    groups.push({
      runnerId: `${runnerPrefix}${variant.file}`,
      label: `vitest (${variant.file})`,
      commandSpec: commandForVariant(variant, claimed),
      paths: claimed.map(path => `${pathPrefix}${path}`),
    });
  }

  if (paths.some(path => !anyVitestProjectIncludes(config, path) && !claimedByVariant.has(path))) {
    return "Selected test has no declared Vitest project";
  }
  const excluded = projectPaths
    .filter(path => !anyVitestProjectClaims(config, path) && !claimedByVariant.has(path))
    .map(path => `${pathPrefix}${path}`);
  return { groups, excluded };
}

/**
 * Whether the `test` script runs only the default Vitest config: each `&&` phase is `vitest` or
 * `vitest run` with flags that keep the config, or a package-manager run of another such script. A
 * script that does not exist runs no tests. Anything else could run files the config excludes.
 */
function runsOnlyDefaultVitest(scripts: Readonly<Record<string, string>>, name = "test", depth = 0): boolean {
  const script = scripts[name];
  if (script === undefined) return depth > 0;
  if (depth > 5 || !script.trim() || scripts[`pre${name}`] || scripts[`post${name}`]) return false;
  return script.split("&&").every((phase) => {
    const run = /^(?:npm|pnpm|yarn|bun) (?:run )?([\w:-]+)$/.exec(phase.trim());
    if (run) return runsOnlyDefaultVitest(scripts, run[1]!, depth + 1);
    const words = phase.trim().split(/\s+/);
    return words[0] === "vitest" && words.slice(1).every((word, index) => (index === 0 && word === "run") || /^--(?:silent|reporter|coverage|passWithNoTests)(?:=\S+)?$/.test(word));
  });
}

/**
 * A workspace package's test script as one Vitest invocation DiffCI can repeat with selected files
 * (2026-11-05): `vitest`, `vitest run` or `vitest --run`, optionally through `bunx`, `npx`, `pnpm exec`,
 * `pnpm`/`yarn`, with `--typecheck`, one `--config`/`-c` file, and flags that only change output
 * (LobeHub's `bunx vitest run --config vitest.config.mts --silent='passed-only'`). Anything else is
 * undefined, `--coverage` included: its thresholds can fail a run that the selection would not repeat.
 */
export function workspaceVitestScript(script: string | undefined): { config?: string; typecheck: boolean } | undefined {
  const words = (script ?? "").trim().split(/\s+/).filter(Boolean);
  if (words[0] === "bunx" || words[0] === "npx") words.shift();
  else if (words[0] === "pnpm" && words[1] === "exec") words.splice(0, 2);
  else if ((words[0] === "pnpm" || words[0] === "yarn") && words[1] === "vitest") words.shift();
  if (words.shift() !== "vitest") return undefined;
  if (words[0] === "run" || words[0] === "--run") words.shift();
  let config: string | undefined;
  let typecheck = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    const inline = /^--config=(.+)$/.exec(word)?.[1];
    if (word === "--typecheck") typecheck = true;
    else if (word === "--run") continue;
    else if (config === undefined && inline) config = inline;
    else if (config === undefined && (word === "--config" || word === "-c") && words[index + 1]) config = words[++index];
    else if (!/^--(?:silent|reporter|passWithNoTests)(?:=\S+)?$/.test(word)) return undefined;
  }
  const file = config?.replace(/^["']|["']$/g, "").replace(/^\.\//, "");
  return { ...(file ? { config: file } : {}), typecheck };
}

/** Options of a workspace-wide test run that change how packages run, not which ones. */
const NEUTRAL_WORKSPACE_FLAGS = new Set(["--parallel", "--stream", "--no-bail", "--if-present", "--aggregate-output", "--continue"]);

/**
 * Whether the root `test` script runs the `test` script of the package called `name`: true or false when the
 * script is one workspace-wide run that DiffCI can read, and undefined otherwise. `--filter=!@example/*` leaves
 * packages out on purpose, often end-to-end suites that need their own setup, so they must not be added back.
 */
export function rootRunsPackageTests(rootScript: string | undefined, packageManager: string, name: string | undefined): boolean | undefined {
  const script = (rootScript ?? "").trim();
  if (/[&|;<>$`()\\]/.test(script)) return undefined;
  const words = script.split(/\s+/).map((word) => word.replace(/^(["'])(.*)\1$/, "$2"));
  const tool = words.shift();
  if (tool !== "turbo" && tool !== "lerna" && !(tool === packageManager && (tool === "pnpm" || tool === "npm"))) return undefined;
  let everywhere = tool === "turbo" || tool === "lerna";
  const excluded: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    const filter = tool === "pnpm" || tool === "turbo" ? /^(?:--filter|-F)(?:=(.+))?$/.exec(word) : null;
    if (filter) {
      const selector = (filter[1] ?? words[++index] ?? "").replace(/^(["'])(.*)\1$/, "$2");
      // Anything but leaving packages out by name (`!e2e`, `!@example/*`) needs the tool's own graph.
      if (!/^!(?:@[\w.*-]+\/)?[\w*][\w.*-]*$/.test(selector)) return undefined;
      excluded.push(selector.slice(1));
    } else if (tool === "pnpm" && (word === "-r" || word === "--recursive") || tool === "npm" && (word === "--workspaces" || word === "-ws")) everywhere = true;
    else if (word === "--concurrency" || word === "--workspace-concurrency") index++;
    else if (!NEUTRAL_WORKSPACE_FLAGS.has(word) && !/^--(?:workspace-)?concurrency=\S+$/.test(word)) rest.push(word);
  }
  if (rest[0] === "run") rest.shift();
  else if (tool === "lerna") return undefined;
  // With only exclusions, pnpm runs every other package, as `-r` does.
  if (rest.length !== 1 || rest[0] !== "test" || !(everywhere || excluded.length)) return undefined;
  if (!excluded.length) return true;
  if (!name) return undefined;
  const matches = (pattern: string, star: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.\\-]/g, "\\$&")).join(star)}$`).test(name);
  if (excluded.some((pattern) => matches(pattern, "[^/]*"))) return false;
  // Tools differ on whether `*` crosses the slash of a scoped name.
  return excluded.some((pattern) => matches(pattern, ".*")) ? undefined : true;
}

/** The configuration a bare `vitest` loads: Vitest prefers its own file over Vite's. */
function defaultVitestConfig(profile: RepositoryProfile): string | undefined {
  const files = (profile.testRunnerConfigs ?? []).filter((config) => config.runner === "vitest").map((config) => config.file);
  return files.find((file) => /^vitest\.config\.[cm]?[jt]s$/.test(file)) ?? files.find((file) => /^vite\.config\.[cm]?[jt]s$/.test(file));
}

/** Another script of the same package, run by name. A bare `pnpm build` could be a package-manager command, so
 * the short form counts only for names none of them has: `test...` or a name with a colon. */
function calledScript(phase: string): string | undefined {
  const run = /^(?:npm|pnpm|yarn|bun) run ([\w:.-]+)$/.exec(phase) ?? /^(?:pnpm|yarn) (test[\w:.-]*|[\w.-]+:[\w:.-]+)$/.exec(phase) ?? /^npm (test)$/.exec(phase);
  return run?.[1];
}

/**
 * Every Vitest invocation behind a workspace package's `test` script, with calls to the package's other scripts
 * followed: Vercel AI's `pnpm test:node && pnpm test:edge` runs two configurations (#610). Undefined when any
 * phase is not a Vitest run DiffCI can repeat, a script is missing, or one of them has a `pre` or `post` hook.
 */
export function workspaceVitestPhases(scripts: Readonly<Record<string, string>>): { config?: string; typecheck: boolean }[] | undefined {
  const phases = new Map<string, { config?: string; typecheck: boolean }>();
  const read = (name: string, callers: readonly string[]): boolean => {
    const script = scripts[name];
    if (!script?.trim() || callers.includes(name) || scripts[`pre${name}`] || scripts[`post${name}`]) return false;
    return script.split("&&").every((part) => {
      const phase = part.trim();
      const called = calledScript(phase);
      if (called !== undefined) return read(called, [...callers, name]);
      const vitest = workspaceVitestScript(phase);
      if (!vitest) return false;
      const key = vitest.config ?? "";
      phases.set(key, { ...vitest, typecheck: vitest.typecheck || (phases.get(key)?.typecheck ?? false) });
      return true;
    });
  };
  return read("test", []) ? [...phases.values()] : undefined;
}

/** Whether one of the package's scripts is a plain `node --test <files>` that runs `path` (relative to the package). */
export function nodeTestScriptRuns(scripts: Readonly<Record<string, string>>, path: string): boolean {
  return Object.values(scripts).some((script) => {
    const files = /^node --test((?: +[\w@./*-]+)+)$/.exec(script.trim())?.[1]?.trim().split(/ +/);
    return files !== undefined && !files.some((file) => file.startsWith("-")) && files.some((file) => matchesGlob(path, file.replace(/^\.\//, "")));
  });
}

/**
 * `ng test` commands for the selected files that Angular projects own (#591), and the files left for the other
 * runners; undefined when no selected file belongs to one, or a reason when the selection cannot be repeated.
 * A repository whose test script runs Jest or Vitest itself keeps that runner, whatever `angular.json` says.
 */
function angularGroups(profile: RepositoryProfile, paths: readonly string[]): { groups: SelectiveTestCommandGroup[]; rest: string[] } | string | undefined {
  const projects = profile.angularTestProjects ?? [];
  const under = (path: string, directory: string) => directory === "" || path.startsWith(`${directory}/`);
  const byProject = new Map<(typeof projects)[number], string[]>();
  const rest: string[] = [];
  for (const path of paths) {
    const owner = projects.filter((project) => project.builder && under(path, project.sourceRoot ?? project.workspace))
      .sort((a, b) => (b.sourceRoot ?? "").length - (a.sourceRoot ?? "").length)[0];
    if (owner) byProject.set(owner, [...(byProject.get(owner) ?? []), path]);
    else rest.push(path);
  }
  if (!byProject.size) return undefined;
  const scripts = profile.packageJson.scripts;
  const calls = angularTestCalls(scripts, new Set(projects.map((project) => project.name)));
  if (calls && !calls.length && /\b(?:jest|vitest)\b/.test(scripts.test ?? "")) return undefined;
  if (!calls) return "The test script runs ng test in a way DiffCI cannot repeat for selected files";
  const prefix = execPrefix(profile.packageManager, "ng");
  const groups: SelectiveTestCommandGroup[] = [];
  for (const [project, selected] of [...byProject].sort(([a], [b]) => a.name < b.name ? -1 : 1)) {
    if (project.workspace) return `The Angular workspace in ${project.workspace} is not at the repository root, where DiffCI runs its commands`;
    if (!project.includes) return `Angular project ${project.name} runs its tests with ${project.builder}, which DiffCI cannot narrow`;
    if (!project.sourceRoot || !/^[\w@.-]+$/.test(project.name)) return `Angular project ${project.name} has no source root or name DiffCI can use`;
    for (const path of selected) {
      if (PATTERN_CHARACTERS.test(path)) return `ng test reads --include as a pattern and cannot be given ${path} literally`;
      const local = path.slice(project.sourceRoot.length + 1);
      // Angular reads these from the source root, and accepts them written from the workspace root.
      const matches = (glob: string) => matchesGlob(local, glob) || matchesGlob(path, glob);
      if (project.include && !project.include.some(matches) || project.exclude?.some(matches)) {
        return `The test target of Angular project ${project.name} may not run ${path}`;
      }
    }
    // Each command of the script that runs this project is repeated, with its own options.
    const covering = calls.filter((call) => call.project === undefined || call.project === project.name);
    for (const [index, call] of (covering.length ? covering : [{ options: [] }]).entries()) {
      groups.push({
        runnerId: `ng:${project.name}${index ? `:${index}` : ""}`,
        label: `ng test (${project.name})`,
        paths: selected,
        commandSpec: {
          executable: prefix.executable,
          args: [...prefix.args, "test", project.name, ...call.options, ...(project.coverage ? [project.coverage] : []), "--watch=false", ...selected.map((path) => `--include=${path}`)],
        },
      });
    }
  }
  return { groups, rest };
}

/**
 * `deno test` for the selected files, with the flags and environment of the repository's own test task (#589).
 * Without that task DiffCI cannot know which permissions the tests need, and a run without them fails.
 * Deno takes a path containing `*` or `?` as a glob, and a leading `-` as a flag, so those are refused.
 */
function denoPlan(profile: RepositoryProfile, project: NonNullable<RepositoryProfile["denoProject"]>, paths: string[]): SelectiveTestCommandPlan {
  const refuse = (reason: string, unrouted = paths): SelectiveTestCommandPlan => ({ commands: [], groups: [], unroutedPaths: unrouted, refusalReason: reason });
  if (project.blockers.length) return refuse(project.blockers.join("; "));
  if (!project.command) return refuse(`${project.config} has no test task DiffCI can repeat for selected files`);
  const known = new Set(profile.testFilePaths);
  const unknown = paths.filter((path) => !known.has(path));
  if (unknown.length) return refuse("Selected files are not tests deno test collects", unknown);
  const unsafe = paths.filter((path) => /[*?]/.test(path) || path.startsWith("-"));
  if (unsafe.length) return refuse(`deno test cannot be given ${unsafe[0]} literally`, unsafe);
  const { flags, env } = project.command;
  const commandSpec: CommandSpec = { executable: "deno", args: ["test", ...flags, ...paths], ...(env ? { env: { ...env } } : {}) };
  return { commands: [commandSpec], groups: [{ runnerId: "deno:test", label: `deno test (${project.config} test task)`, commandSpec, paths }], unroutedPaths: [] };
}

/**
 * Routes each selected test to the runner configuration that claims it, then emits one command per
 * group. A repository with `vitest.config.ts` and `vitest.e2e.config.ts` gets two commands, because
 * running an e2e suite under the unit config is not the same job - the family distinction that
 * test-discovery.ts already models is carried through to execution rather than flattened.
 */
export function planSelectiveTestCommands(
  profile: RepositoryProfile,
  selectedPaths: readonly string[],
  options: { diagnoseEmptySelection?: boolean } = {},
): SelectiveTestCommandPlan {
  // A workspace runner declaration only governs tests in that workspace. A config DiffCI cannot
  // safely narrow in package B must not prevent constructing package A's independent command (#376).
  // An empty selection has no reached runtime path to scope a discovery error to. Keep the all-suite
  // diagnostic conservative, unless workspace routing is merely retaining another package's type phase.
  const discoveryPaths = selectedPaths.length === 0 && options.diagnoseEmptySelection !== false ? undefined : selectedPaths;
  const blockers = [...(profile.adapterBlockers ?? profile.adapters?.flatMap((adapter) => adapter.blockers) ?? []), ...testDiscoveryErrors(profile, discoveryPaths)];
  if (blockers.length) return { commands: [], groups: [], unroutedPaths: [...selectedPaths], refusalReason: blockers.join("; ") };
  if (selectedPaths.some(path => path.endsWith(".rs"))) return planRustTestCommands(profile, selectedPaths);
  if (profile.workspaceTestPackages?.length) {
    const suites = profile.workspaceTestPackages;
    const refuse = (reason: string): SelectiveTestCommandPlan => ({ commands: [], groups: [], unroutedPaths: [...selectedPaths], refusalReason: reason });
    if (!["pnpm", "npm"].includes(profile.packageManager) || suites.some(s => suites.some(other => other !== s && s.packageRoot.startsWith(`${other.packageRoot}/`)))) return refuse("Workspace routing requires non-overlapping declared npm or pnpm packages");
    // A package without a `test` script runs nothing itself; its tests run where the root suite claims them
    // (2026-11-05: LobeHub's apps/server tests run in the root's `server` Vitest project).
    const scripted = suites.filter(s => s.profile.packageJson.scripts.test?.trim());
    const owned = (path: string) => scripted.some(s => path.startsWith(`${s.packageRoot}/`) && s.profile.testFilePaths.includes(path.slice(s.packageRoot.length + 1)));
    // Tests no workspace package owns belong to the root package's own suite, planned as a
    // single-package repository would be (2026-11-04: LobeHub keeps its app and server tests at the
    // root beside `packages/*`, and every selection was refused).
    let rootPaths = selectedPaths.filter(path => !owned(path));
    if (rootPaths.some(path => scripted.some(s => path.startsWith(`${s.packageRoot}/`)))) return refuse("A selected test has no verified workspace owner");
    const rootScript = profile.packageJson.scripts.test ?? "";
    const runsWorkspaceScripts = !rootScript.trim() || /(?:^|\s)(?:-r|--recursive|--filter|-F|--workspaces?|-ws)(?:[\s=]|$)|\b(?:turbo|nx|lerna)\b/.test(rootScript);
    const groups: SelectiveTestCommandGroup[] = [];
    let outsideSuitePaths: string[] | undefined;
    // A package without a `test` script whose tests the root does not run either (#610: Vercel AI's apps/docs runs
    // its own with `node --test scripts/*.test.mjs` as `test:site`). Vitest at the root finds no test in them.
    // The root itself comes last, for files in no such package (`test:tarballs` runs tools/tarballs there).
    const unscripted = profile.unscriptedWorkspacePackages ?? [];
    for (const { packageRoot, name, scripts } of [...unscripted, { packageRoot: "", name: profile.packageJson.name, scripts: profile.packageJson.scripts }]) {
      const mine = rootPaths.filter(path => packageRoot ? path.startsWith(`${packageRoot}/`) && !suites.some(s => path.startsWith(`${s.packageRoot}/`))
        : ![...unscripted, ...suites].some(s => path.startsWith(`${s.packageRoot}/`)));
      if (!mine.length) continue;
      const workspaceWide = rootRunsPackageTests(rootScript, profile.packageManager, name) !== undefined;
      const local = (path: string) => packageRoot ? path.slice(packageRoot.length + 1) : path;
      const nodeTests = profile.packageManager === "pnpm" && (packageRoot || workspaceWide) ? mine.filter(path => nodeTestScriptRuns(scripts, local(path))) : [];
      if (nodeTests.length) {
        const files = nodeTests.map(local).sort();
        if (unrunnablePaths("node:test", files).length || files.join(" ").length > 3500) return refuse(`The selected tests of ${packageRoot || "the repository root"} cannot be given to node --test`);
        const command = buildCommand("node:test", profile.packageManager, undefined, files);
        groups.push({
          runnerId: packageRoot ? `${packageRoot}:node:test` : "node:test", label: "node:test (package script)", paths: [...nodeTests].sort(),
          commandSpec: { executable: "pnpm", args: [...(packageRoot ? ["--dir", packageRoot] : []), "exec", command.executable, ...command.args] },
        });
      }
      // A root script that only runs packages' own `test` scripts runs nothing here.
      const unrun = workspaceWide ? mine.filter(path => !nodeTests.includes(path)) : [];
      if (unrun.length) outsideSuitePaths = [...(outsideSuitePaths ?? []), ...unrun];
      rootPaths = rootPaths.filter(path => !nodeTests.includes(path) && !unrun.includes(path));
    }
    if (rootPaths.length) {
      const root = planSelectiveTestCommands({ ...profile, workspaceTestPackages: undefined }, rootPaths);
      if (root.refusalReason || root.unroutedPaths.length) return refuse(root.refusalReason ?? "A selected root test has no runner");
      groups.push(...root.groups);
      if (root.outsideSuitePaths?.length) outsideSuitePaths = [...(outsideSuitePaths ?? []), ...root.outsideSuitePaths];
    }
    for (const suite of scripted) {
      const child = suite.profile;
      const script = child.packageJson.scripts.test?.trim();
      const phases = workspaceVitestPhases(child.packageJson.scripts);
      const paths = selectedPaths.filter(path => path.startsWith(`${suite.packageRoot}/`)).map(path => path.slice(suite.packageRoot.length + 1));
      // A package the root script leaves out runs none of its tests in the full suite, selected or not.
      const included = rootRunsPackageTests(rootScript, profile.packageManager, child.packageJson.name);
      if (included === false) {
        if (paths.length) outsideSuitePaths = [...(outsideSuitePaths ?? []), ...paths.map(path => `${suite.packageRoot}/${path}`)];
        continue;
      }
      // Another framework's tests are told apart when each phase names a configuration whose includes were read:
      // a file none of them includes is outside the suite (#610: Vercel AI's Playwright specs run under `test:e2e`).
      const onlyVitest = child.testUniverse?.declaredFrameworks.length === 1 || phases?.every((phase) => child.testRunnerConfigs?.some((config) =>
        config.file === phase.config && config.runner === "vitest" && config.includes.length > 0 && !config.discoveryError && !config.projects));
      if (!phases || child.testUniverse?.blindSpot || !child.testUniverse?.declaredFrameworks.includes("vitest") || (paths.length > 0 && !onlyVitest) || child.workspaceTestPackages?.length) {
        // A package with no selected test has nothing to narrow when the root test script never runs
        // workspace scripts, so their extra phases are not part of full validation either, unless it
        // runs type tests, which the graph does not track (2026-11-04: LobeHub's root runs only its own
        // Vitest suite, and 13 packages, `e2e` among them, have other scripts).
        if (!paths.length && !runsWorkspaceScripts && !/--typecheck\b/.test(script ?? "")) continue;
        // One the root script does run is kept whole, hooks included, so that it does not stop the other
        // packages from being narrowed (#610: one `node --test` package among Vercel AI's 94). That covers its
        // selected tests too.
        if (included) {
          groups.push({
            runnerId: `${suite.packageRoot}:script`, label: "Full workspace test script", paths: paths.map(path => `${suite.packageRoot}/${path}`).sort(),
            commandSpec: profile.packageManager === "npm"
              ? { executable: "npm", args: ["run", "test", `--workspace=${suite.packageRoot}`] }
              : { executable: "pnpm", args: ["--dir", suite.packageRoot, "run", "test"] },
          });
          continue;
        }
        return refuse("Workspace test scripts require a single declared Vitest phase without lifecycle hooks or discovery blind spots");
      }
      const several = phases.length > 1;
      // How many phases leave a file out: one that any of them runs is not outside the suite.
      const leftOut = new Map<string, number>();
      const leaveOut = (left: readonly string[]) => { for (const path of new Set(left)) leftOut.set(path, (leftOut.get(path) ?? 0) + 1); };
      const selected = paths;
      for (const vitest of phases) {
        let child = suite.profile;
        let paths = selected;
        const configArgs = vitest.config ? ["--config", vitest.config] : [];
        const suffix = several ? `:${vitest.config ?? "default"}` : "";
        // Beside another phase, a bare `vitest` runs its default configuration only.
        const configFile = vitest.config ?? (several ? defaultVitestConfig(suite.profile) : undefined);
        if (several && !configFile) return refuse("A workspace test script runs several Vitest configurations, one of which DiffCI did not discover");
        if (configFile) {
          // The phase runs one named configuration: plan with only that one, and report files it does not
          // include as outside the suite (apps/cli's vitest.e2e.config.mts tests run under `test:e2e`).
          const named = child.testRunnerConfigs?.find(config => config.file === configFile);
          if (!named || (named.includes.length === 0 && !named.isDefault)) return refuse("A workspace test script names a Vitest configuration DiffCI did not discover");
          child = { ...child, testRunnerConfigs: [named] };
          if (named.includes.length) {
            const outside = paths.filter(path => !configAllowsPath(named, path) || !named.includes.some(glob => matchesGlob(path, glob)));
            leaveOut(outside.map(path => `${suite.packageRoot}/${path}`));
            paths = paths.filter(path => !outside.includes(path));
          }
        }
        const wrap = (args: string[]): CommandSpec => profile.packageManager === "npm"
          ? { executable: "npm", args: ["exec", "--offline", `--workspace=${suite.packageRoot}`, "--", "vitest", ...args] }
          : { executable: "pnpm", args: ["--dir", suite.packageRoot, "exec", "vitest", ...args] };
        const projectConfigs = child.testRunnerConfigs?.filter(config => config.projects !== undefined) ?? [];
        if (projectConfigs.length) {
          const config = projectConfigs[0]!;
          if (projectConfigs.length !== 1 || !config.projects) return refuse("Vitest projects must be statically declared inline in one configuration");
          const variants = child.testRunnerConfigs?.filter(other => other !== config && other.runner === "vitest") ?? [];
          const planned = projectAndVariantGroups(
            config,
            variants,
            paths,
            wrap,
            (variant, claimed) => wrap(["run", "--config", variant.file, ...claimed]),
            `${suite.packageRoot}:`,
            `${suite.packageRoot}/`,
          );
          if (typeof planned === "string") return refuse(planned);
          // The package's test script runs only Vitest (checked above), so files its projects exclude never run.
          groups.push(...planned.groups);
          leaveOut(planned.excluded);
          continue;
        }
        if (child.testRunnerConfigs?.some(config => config.runtimeSelectionUnsafe)) {
          // Preserve state-sharing files together in the original package process.
          // Only whole unaffected packages may be omitted, never files within it.
          if (paths.length) groups.push({ runnerId: `${suite.packageRoot}:full${suffix}`, label: "Full non-isolated workspace suite", paths: child.testFilePaths.map(path => `${suite.packageRoot}/${path}`), commandSpec: wrap(["run", ...configArgs, ...(vitest.typecheck ? ["--typecheck"] : [])]) });
          else if (vitest.typecheck) groups.push({ runnerId: `${suite.packageRoot}:types${suffix}`, label: "Full workspace type tests", paths: [], commandSpec: wrap(["run", ...configArgs, "--typecheck.only", "--passWithNoTests"]) });
          continue;
        }
        // An unselected workspace can still contribute a package-wide type phase. Its runtime config is
        // not part of this command, so do not turn an empty local plan into an all-suite diagnostic (#376).
        const local = planSelectiveTestCommands({ ...child, packageManager: "pnpm" }, paths, { diagnoseEmptySelection: false });
        if (local.refusalReason) return refuse(local.refusalReason);
        leaveOut((local.outsideSuitePaths ?? []).map(path => `${suite.packageRoot}/${path}`));
        for (const group of local.groups) {
          const prefix = group.commandSpec.args.slice(0, group.commandSpec.args.length - group.paths.length);
          const batches: string[][] = [[]];
          for (const path of group.paths) {
            if (path.length > 3000) return refuse("Workspace test path exceeds the safe command length");
            const batch = batches[batches.length - 1]!;
            if (batch.length && batch.join(" ").length + path.length > 3500) batches.push([path]);
            else batch.push(path);
          }
          for (const [index, batch] of batches.entries()) groups.push({ ...group, runnerId: `${suite.packageRoot}:${group.runnerId}:${index}`, paths: batch.map(path => `${suite.packageRoot}/${path}`), commandSpec: wrap([...prefix.slice(2), ...batch]) });
        }
        // Type-test files are not runtime selection candidates. Retain the entire type suite.
        if (vitest.typecheck) groups.push({ runnerId: `${suite.packageRoot}:types${suffix}`, label: "Full workspace type tests", paths: [], commandSpec: wrap(["run", ...configArgs, "--typecheck.only", "--passWithNoTests"]) });
      }
      const outside = [...leftOut].filter(([, count]) => count === phases.length).map(([path]) => path);
      if (outside.length) outsideSuitePaths = [...(outsideSuitePaths ?? []), ...outside];
    }
    if (!groups.some(group => group.paths.length)) return refuse("No workspace runtime suite can be safely narrowed; full validation is required");
    return { commands: groups.map(g => g.commandSpec), groups, unroutedPaths: [], ...(outsideSuitePaths?.length ? { outsideSuitePaths: outsideSuitePaths.sort() } : {}) };
  }
  if (profile.vueScope) {
    const scope = profile.vueScope;
    const known = new Set(profile.testFilePaths);
    const unclaimed = selectedPaths.filter(path => !known.has(path));
    if (unclaimed.length || profile.packageManager !== "pnpm") return { commands: [], groups: [], unroutedPaths: [...unclaimed], refusalReason: "Scoped Vitest execution requires pnpm and verified package test paths" };
    if (!selectedPaths.length) return { commands: [], groups: [], unroutedPaths: [] };
    const paths = [...selectedPaths].sort();
    const local = paths.map(path => scope.packageRoot === "." ? path : path.slice(scope.packageRoot.length + 1));
    const commandSpec: CommandSpec = { executable: "pnpm", args: ["--dir", scope.packageRoot, "exec", "vitest", "run", "--config", scope.testConfig, ...local] };
    return { commands: [commandSpec], groups: [{ runnerId: `vitest:${scope.packageRoot}/${scope.testConfig}`, label: "Declared Vue package suite", paths, commandSpec }], unroutedPaths: [] };
  }
  // pytest takes test files as arguments; conftest.py and rootdir configuration still apply (2026-11-06).
  const pythonPaths = selectedPaths.filter((path) => path.endsWith(".py"));
  if (pythonPaths.length) {
    const known = new Set(profile.pythonTests ?? []);
    const unclaimed = pythonPaths.filter((path) => !known.has(path));
    if (unclaimed.length) return { commands: [], groups: [], unroutedPaths: unclaimed, refusalReason: "Python test files require pytest discovery by the Python adapter" };
    const otherPlan = planSelectiveTestCommands(profile, selectedPaths.filter((path) => !path.endsWith(".py")));
    if (otherPlan.refusalReason) return otherPlan;
    const interpreter = profile.pythonInterpreter ?? ["python"];
    const paths = [...pythonPaths].sort();
    const commandSpec: CommandSpec = { executable: interpreter[0]!, args: [...interpreter.slice(1), "-m", "pytest", ...paths] };
    const group: SelectiveTestCommandGroup = { runnerId: "pytest", label: "pytest", paths, commandSpec };
    return { commands: [...otherPlan.commands, commandSpec], groups: [...otherPlan.groups, group], unroutedPaths: [] };
  }
  // Zig (#456): a selected test is a test compilation's root file. It runs through the step build.zig
  // declares for it, or `zig test <root>` when its module imports no named modules (adapters/zig.ts).
  const zigPaths = selectedPaths.filter((path) => path.endsWith(".zig"));
  if (zigPaths.length) {
    const targets = profile.zigTestTargets ?? {};
    const unclaimed = zigPaths.filter((path) => !Object.hasOwn(targets, path) || !targets[path]!.length);
    if (unclaimed.length) return { commands: [], groups: [], unroutedPaths: unclaimed, refusalReason: "Zig test roots require a statically read build.zig step" };
    const otherPlan = planSelectiveTestCommands(profile, selectedPaths.filter((path) => !path.endsWith(".zig")));
    if (otherPlan.refusalReason) return otherPlan;
    const safe = (value: string) => value.length > 0 && !value.startsWith("-") && !/[\\\r\n]/.test(value) && !value.split("/").includes("..");
    const byCommand = new Map<string, { spec: CommandSpec; runnerId: string; label: string; paths: string[] }>();
    for (const path of [...zigPaths].sort()) {
      for (const target of targets[path]!) {
        if ((target.package && !safe(target.package)) || (target.step !== undefined) === (target.file !== undefined)
          || (target.step !== undefined && !safe(target.step)) || (target.file !== undefined && !safe(target.file))) {
          return { commands: [], groups: [], unroutedPaths: zigPaths, refusalReason: "Invalid Zig test target" };
        }
        const spec: CommandSpec = target.step !== undefined
          ? { executable: "zig", args: ["build", ...(target.package ? ["--build-file", `${target.package}/build.zig`] : []), target.step] }
          : { executable: "zig", args: ["test", target.file!] };
        const runnerId = target.step !== undefined ? `zig:build:${target.package || "."}:${target.step}` : `zig:test:${target.file}`;
        const group = byCommand.get(runnerId) ?? { spec, runnerId, label: target.step !== undefined ? `Zig build step ${target.step}${target.package ? ` (${target.package})` : ""}` : `Zig test ${target.file}`, paths: [] };
        if (!group.paths.includes(path)) group.paths.push(path);
        byCommand.set(runnerId, group);
      }
    }
    const groups: SelectiveTestCommandGroup[] = [...byCommand.values()].sort((a, b) => a.runnerId.localeCompare(b.runnerId))
      .map(({ spec, runnerId, label, paths }) => ({ runnerId, label, paths, commandSpec: spec }));
    return { commands: [...otherPlan.commands, ...groups.map((group) => group.commandSpec)], groups: [...otherPlan.groups, ...groups], unroutedPaths: [] };
  }
  // Blood: `blood test <dir>/` runs every test of the package (adapters/blood.ts), one command for all of them.
  const bloodPaths = selectedPaths.filter(isBloodSourcePath).sort();
  if (bloodPaths.length) {
    const targets = profile.bloodTestTargets ?? {};
    const unclaimed = bloodPaths.filter((path) => !Object.hasOwn(targets, path));
    if (unclaimed.length) return { commands: [], groups: [], unroutedPaths: unclaimed, refusalReason: "Blood test files require verified package metadata" };
    const directories = [...new Set(bloodPaths.map((path) => targets[path]!))].sort();
    if (directories.some((dir) => dir.startsWith("-") || /[\\\r\n]/.test(dir) || dir.split("/").includes(".."))) {
      return { commands: [], groups: [], unroutedPaths: bloodPaths, refusalReason: "Invalid Blood package directory" };
    }
    const otherPlan = planSelectiveTestCommands(profile, selectedPaths.filter((path) => !isBloodSourcePath(path)));
    if (otherPlan.refusalReason) return otherPlan;
    // The root package owns no directory of its own: a bare `blood test` runs it with every member.
    const commandSpec: CommandSpec = { executable: "blood", args: ["test", ...(directories.includes("") ? [] : directories.map((dir) => `${dir}/`))] };
    const group: SelectiveTestCommandGroup = { runnerId: "blood", label: "Blood package tests", paths: bloodPaths, commandSpec };
    return { commands: [...otherPlan.commands, commandSpec], groups: [...otherPlan.groups, group], unroutedPaths: [] };
  }
  const goPaths = selectedPaths.filter((path) => path.endsWith(".go"));
  if (goPaths.length) {
    const packages = profile.goTestPackages ?? {};
    const unclaimed = goPaths.filter((path) => !Object.hasOwn(packages, path));
    if (unclaimed.length) return { commands: [], groups: [], unroutedPaths: unclaimed, refusalReason: "Go test files require verified package metadata" };
    const jsPlan = planSelectiveTestCommands(profile, selectedPaths.filter((path) => !path.endsWith(".go")));
    if (jsPlan.refusalReason) return jsPlan;
    const targets = [...new Set(goPaths.map((path) => packages[path]))].sort();
    if (targets.some((target) => target !== "." && (!target.startsWith("./") || target.split("/").includes("..") || /[\\\r\n]/.test(target)))) {
      return { commands: [], groups: [], unroutedPaths: goPaths, refusalReason: "Invalid Go package target" };
    }
    const byModule = new Map<string, string[]>();
    for (const path of goPaths) {
      const module = profile.goTestModules ? profile.goTestModules[path] : ".";
      if (module === undefined || (module !== "." && (module.startsWith("/") || /^[A-Za-z]:/.test(module) || /[\\\r\n]/.test(module)
        || module.split("/").some(part => !part || part === "." || part === "..") || !path.startsWith(`${module}/`)))) {
        return { commands: [], groups: [], unroutedPaths: goPaths, refusalReason: "Go test files require verified module ownership" };
      }
      const target = packages[path]!;
      if (module !== "." && target !== `./${module}` && !target.startsWith(`./${module}/`)) {
        return { commands: [], groups: [], unroutedPaths: goPaths, refusalReason: "Go package target lies outside its owning module" };
      }
      const group = byModule.get(module) ?? [];
      group.push(path);
      byModule.set(module, group);
    }
    // Declared build tag sets (#82): a package runs once under each set that compiles a selected test of it,
    // with that set's GOFLAGS pinned, as the repository's CI runs it.
    const tagSets = profile.goTestTagSets;
    if (tagSets && goPaths.some(path => !tagSets[path]?.length || tagSets[path]!.some(flags => flags !== "" && !/^-tags=[\p{L}\p{N}_.]+(?:,[\p{L}\p{N}_.]+)*$/u.test(flags)))) {
      return { commands: [], groups: [], unroutedPaths: goPaths, refusalReason: "Go test files require verified build tag set metadata" };
    }
    const groups: SelectiveTestCommandGroup[] = [];
    for (const [module, modulePaths] of [...byModule].sort(([a], [b]) => a.localeCompare(b))) {
      const local = (target: string) => module === "." ? target : target === `./${module}` ? "." : `.${target.slice(module.length + 2)}`;
      const byFlags = new Map<string | undefined, string[]>();
      for (const path of modulePaths) for (const flags of tagSets ? tagSets[path]! : [undefined]) byFlags.set(flags, [...(byFlags.get(flags) ?? []), path]);
      for (const [flags, paths] of [...byFlags].sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""))) {
        const targets = [...new Set(paths.map(path => local(packages[path]!)))].sort();
        const commandSpec: CommandSpec = {
          executable: "go", args: [...(module === "." ? [] : ["-C", module]), "test", "-mod=readonly", "-json", "-count=1", ...targets],
          env: { ...profile.goTestEnvironment, ...(flags !== undefined ? { GOFLAGS: flags } : {}), GOTOOLCHAIN: "local", GOPROXY: "off", GOSUMDB: "off", GONOPROXY: "none", GOVCS: "*:off", GOWORK: profile.goTestEnvironment?.GOWORK ?? "off" },
        };
        const tags = flags ? flags.slice("-tags=".length).replace(/,/g, ", ") : undefined;
        groups.push({
          runnerId: `${module === "." ? "go:test" : `go:test:${module}`}${flags ? `:${flags}` : ""}`,
          label: `${module === "." ? "Go package tests" : `Go module ${module} tests`}${tags ? ` (tags: ${tags})` : ""}`,
          paths: [...paths].sort(), commandSpec,
        });
      }
    }
    return { commands: [...jsPlan.commands, ...groups.map(group => group.commandSpec)], groups: [...jsPlan.groups, ...groups], unroutedPaths: [] };
  }
  const javaPaths = selectedPaths.filter((path) => path.endsWith(".java") || path.endsWith(".kt") || (path.endsWith(".groovy") && Object.hasOwn(profile.gradleTestProjects ?? {}, path)));
  const instrumented = new Set(profile.instrumentedTests ?? []);
  const device = selectedPaths.filter((path) => instrumented.has(path));
  if (device.length) {
    return { commands: [], groups: [], unroutedPaths: device, refusalReason: "Android instrumented tests need a device or emulator; run their connected task, such as connectedDebugAndroidTest" };
  }
  // Gradle (#68 step 3): one `./gradlew :project:test` task per selected project, through the wrapper the
  // repository commits. Selection is per project: Gradle finds test classes by scanning, not by file name.
  const gradleProjects = profile.gradleTestProjects ?? {};
  if (javaPaths.some((path) => Object.hasOwn(gradleProjects, path))) {
    const refuse = (reason: string, unrouted: readonly string[] = javaPaths): SelectiveTestCommandPlan => ({ commands: [], groups: [], unroutedPaths: [...unrouted], refusalReason: reason });
    const unclaimed = javaPaths.filter((path) => !Object.hasOwn(gradleProjects, path));
    if (unclaimed.length) return refuse("Gradle test files require verified subproject metadata", unclaimed);
    if (selectedPaths.length !== javaPaths.length) return refuse("Mixed Gradle/JavaScript selective execution requires separate CI jobs", selectedPaths);
    if (!profile.gradleWrapper) return refuse("Gradle test commands require the Gradle wrapper (gradlew) at the repository root");
    const projects = [...new Set(javaPaths.map((path) => gradleProjects[path]!))].sort();
    if (projects.some((project) => !/^:(?:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*)?$/.test(project))) return refuse("Invalid Gradle project target");
    // An Android project runs the variant tasks its CI runs, when they are known (#586).
    const tasks = (project: string): string[] => Object.hasOwn(profile.gradleTestTasks ?? {}, project) ? profile.gradleTestTasks![project]! : ["test"];
    if (projects.some((project) => !tasks(project).length || tasks(project).some((task) => !/^test\w*$/.test(task)))) return refuse("Invalid Gradle test task");
    const commandSpec: CommandSpec = { executable: "./gradlew", args: [...projects.flatMap((project) => tasks(project).map((task) => project === ":" ? `:${task}` : `${project}:${task}`)), "--continue"] };
    const group: SelectiveTestCommandGroup = { runnerId: "gradle:test", label: "Gradle project tests", paths: [...javaPaths].sort(), commandSpec };
    return { commands: [commandSpec], groups: [group], unroutedPaths: [] };
  }
  if (javaPaths.length) {
    const modules = profile.mavenTestModules ?? {};
    const unclaimed = javaPaths.filter((path) => !Object.hasOwn(modules, path));
    if (unclaimed.length) return { commands: [], groups: [], unroutedPaths: unclaimed, refusalReason: "Maven test files require verified reactor module metadata" };
    if (selectedPaths.some((path) => !path.endsWith(".java") && !path.endsWith(".kt"))) return { commands: [], groups: [], unroutedPaths: [...selectedPaths], refusalReason: "Mixed Maven/JavaScript selective execution requires separate CI jobs" };
    const targets = [...new Set(javaPaths.map((path) => modules[path]!))].sort();
    if (targets.some((target) => target !== "." && (target.startsWith("/") || target.split("/").includes("..") || /[\\\r\n]/.test(target)))) {
      return { commands: [], groups: [], unroutedPaths: javaPaths, refusalReason: "Invalid Maven reactor module target" };
    }
    const maven = profile.diffciConfig?.maven;
    const goal = maven?.goal ?? "test";
    const args = [...(targets.length === 1 && targets[0] === "." ? [] : ["-pl", targets.join(","), "-am"]), goal, ...(maven?.profiles?.length ? ["-P", maven.profiles.join(",")] : [])];
    const commandSpec: CommandSpec = { executable: "mvn", args };
    const group: SelectiveTestCommandGroup = { runnerId: "maven:surefire", label: "Maven reactor tests", paths: [...javaPaths].sort(), commandSpec };
    return { commands: [commandSpec], groups: [group], unroutedPaths: [] };
  }
  const paths = [...selectedPaths].sort();
  if (paths.length === 0) return { commands: [], groups: [], unroutedPaths: [] };
  if (profile.denoProject) return denoPlan(profile, profile.denoProject, paths);

  const frameworks = profile.testUniverse?.declaredFrameworks ?? [];
  const configs = profile.testRunnerConfigs ?? [];
  if (configs.some(config => config.runtimeSelectionUnsafe)) return { commands: [], groups: [], unroutedPaths: paths, refusalReason: "Non-isolated or ambiguous Vitest isolation requires full validation" };

  const angular = angularGroups(profile, paths);
  if (typeof angular === "string") return { commands: [], groups: [], unroutedPaths: paths, refusalReason: angular };
  if (angular) {
    const other = planSelectiveTestCommands({ ...profile, angularTestProjects: undefined }, angular.rest);
    if (other.refusalReason) return other;
    const groups = [...angular.groups, ...other.groups];
    return { ...other, commands: groups.map((group) => group.commandSpec), groups };
  }

  // Inline Vitest projects give each file its project's options, so files run per project. The lifted
  // include globs mix every project's, and routing by them sent `apps/server` tests nowhere and package
  // tests to a config that excludes them (2026-11-04, LobeHub).
  const projectConfigs = configs.filter(config => config.projects !== undefined);
  if (projectConfigs.length) {
    const refuse = (reason: string): SelectiveTestCommandPlan => ({ commands: [], groups: [], unroutedPaths: paths, refusalReason: reason });
    const config = projectConfigs[0]!;
    if (projectConfigs.length !== 1 || !config.projects) return refuse("Vitest projects must be statically declared inline in one configuration");
    const prefix = execPrefix(profile.packageManager, "vitest");
    const variants = configs.filter(other => other !== config && other.runner === "vitest");
    const planned = projectAndVariantGroups(
      config,
      variants,
      paths,
      args => ({ executable: prefix.executable, args: [...prefix.args, ...args] }),
      (variant, claimed) => buildCommand("vitest", profile.packageManager, variant.file, claimed),
      "vitest:",
      "",
    );
    if (typeof planned === "string") return refuse(planned);
    // Files every including project excludes are outside the full suite only when the test script runs
    // nothing but this config (2026-11-04, LobeHub: `apps/desktop` tests, run by a separate CI job).
    if (planned.excluded.length && !runsOnlyDefaultVitest(profile.packageJson.scripts)) return refuse("Selected test has no declared Vitest project");
    return {
      commands: planned.groups.map(group => group.commandSpec),
      groups: planned.groups,
      unroutedPaths: [],
      ...(planned.excluded.length ? { outsideSuitePaths: planned.excluded } : {}),
    };
  }

  if (frameworks.length === 0 && configs.length === 0) {
    return {
      commands: [],
      groups: [],
      unroutedPaths: paths,
      refusalReason:
        "Repository declares no recognised test framework; DiffCI cannot construct a command that would run a subset of its tests",
    };
  }

  const remaining = new Set(paths);
  const groups: SelectiveTestCommandGroup[] = [];
  const routed: Array<{ framework: KnownTestFramework; paths: string[] }> = [];

  // A config with explicit include globs is the strongest statement a repository makes about which
  // command runs which files, so those claims are honoured first.
  for (const config of configs) {
    if (config.includes.length === 0) continue;
    // A file may execute under several configurations with different environments.
    // Retain every applicable invocation; an earlier include is not exclusive ownership.
    const claimed = paths.filter((p) => configAllowsPath(config, p) && config.includes.some((glob) => matchesGlob(p, glob)));
    if (claimed.length === 0) continue;
    for (const p of claimed) remaining.delete(p);
    const framework = frameworkOfConfig(config);
    routed.push({ framework, paths: claimed });
    groups.push({
      runnerId: `${framework}:${config.file}`,
      label: `${framework} (${config.file})`,
      commandSpec: buildCommand(framework, profile.packageManager, config.file, claimed),
      paths: claimed,
    });
  }

  // Everything else goes to the repository's primary framework under its default configuration. A
  // repository with both vitest and playwright has two real frameworks; routing an unclaimed unit
  // test to the e2e runner would produce a command that runs nothing, so e2e runners are only ever
  // chosen when the repository declares nothing else.
  if (remaining.size > 0) {
    const unitFrameworks = frameworks.filter((f) => !END_TO_END_FRAMEWORKS.has(f));
    const primary =
      unitFrameworks[0] ?? frameworks[0] ?? (configs[0] ? frameworkOfConfig(configs[0]) : undefined);
    if (primary === undefined) {
      return {
        commands: groups.map((g) => g.commandSpec),
        groups,
        unroutedPaths: Array.from(remaining).sort(),
        refusalReason: "No framework claims the remaining selected tests",
      };
    }
    const rest = Array.from(remaining).sort();
    const defaultConfigs = configs.filter(config => config.runner === primary && config.isDefault);
    if (defaultConfigs.some(config => rest.some(path => !configAllowsPath(config, path)
      || config.authoritative && !config.includes.some(glob => matchesGlob(path, glob))))) {
      return { commands: [], groups: [], unroutedPaths: rest, refusalReason: "Selected tests are outside the default runner configuration" };
    }
    routed.push({ framework: primary, paths: rest });
    groups.push({
      runnerId: primary,
      label: `${primary} (default configuration)`,
      commandSpec: buildCommand(primary, profile.packageManager, undefined, rest),
      paths: rest,
    });
  }

  const unrunnable = [...new Set(routed.flatMap(({ framework, paths }) => unrunnablePaths(framework, paths)))].sort();
  if (unrunnable.length) {
    return { commands: [], groups: [], unroutedPaths: unrunnable, refusalReason: `The runner reads test paths as patterns and cannot be given ${unrunnable[0]} literally` };
  }
  return { commands: groups.map((g) => g.commandSpec), groups, unroutedPaths: [] };
}

/** Arguments with glob characters are double-quoted when that is safe: `sh` would otherwise expand
 * `[[]` back into the bracketed path, and `cmd.exe` keeps backslashes, so a backslash-escaped
 * `\[` reaches the runner on Windows. Inside double quotes both shells pass the brackets through. */
function shellEscape(arg: string): string {
  if (/[[\]*?{}]/.test(arg) && !/["$`\\%!\r\n]/.test(arg)) return `"${arg}"`;
  return arg.replace(/([\s'"\\$|&;<>(){}\[\]*?#~`])/g, "\\$1");
}

export function commandSpecToString(spec: CommandSpec): string {
  const environment = Object.entries(spec.env ?? {}).map(([key, value]) => `${shellEscape(key)}=${shellEscape(value)}`);
  return [...environment, spec.executable, ...spec.args.map(shellEscape)].join(" ");
}
