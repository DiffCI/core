// SPDX-License-Identifier: MIT
/**
 * Can this GitHub Actions workflow run the repository's tests? (2026-10-21.)
 *
 * WHY. Any change under `.github/workflows/` forced full validation: 48 of 132 verification receipts in one
 * dogfood repository and 25 of 124 in the other. A workflow that runs tests defines the environment the suite
 * runs in, so a change to it can affect every test and full validation is right. A workflow that only
 * deploys, publishes, scans or labels cannot change a test outcome; tests observe it only by reading the
 * file, which the reference resolver (src/repo/file-references.ts) handles like any other data file.
 *
 * THE QUESTION ANSWERED HERE IS ONE-SIDED. `true` means "may run tests" and is the answer whenever the
 * file cannot be read with confidence: unparseable YAML, a reusable workflow, a local or unrecognised
 * action, a test runner anywhere on a command line, an npm script whose closure reaches tests, or an
 * interpreter executing a repository file (which may itself run tests). Only a workflow made entirely
 * of recognised non-test steps answers `false`.
 */
import { posix } from "node:path";
import { parse } from "yaml";
import { testScriptClosure } from "./file-references.js";

/** Actions known not to execute repository tests. Anything else is assumed to. */
const NON_TEST_ACTIONS = [
  "actions/checkout", "actions/setup-node", "actions/setup-go", "actions/setup-java", "actions/setup-python",
  "actions/cache", "actions/upload-artifact", "actions/download-artifact", "actions/configure-pages",
  "actions/upload-pages-artifact", "actions/deploy-pages", "actions/attest-build-provenance", "actions/labeler",
  "actions/create-github-app-token", "actions/stale", "actions/first-interaction", "github/codeql-action/",
  "pnpm/action-setup", "oven-sh/setup-bun", "denoland/setup-deno", "softprops/action-gh-release", "peter-evans/create-pull-request",
  "peter-evans/create-or-update-comment", "aws-actions/configure-aws-credentials", "google-github-actions/auth",
  "google-github-actions/setup-gcloud", "azure/login", "dependabot/fetch-metadata", "cloudflare/wrangler-action",
  // DiffCI's own observer Action only analyses; it runs no repository command (action.yml).
  "diffci/core",
];

/** Actions a test job may use to prepare its checkout without becoming an opaque test runner. */
const TEST_SETUP_ACTIONS = [
  "actions/checkout", "actions/setup-node", "actions/setup-go", "actions/setup-java", "actions/setup-python",
  "actions/cache", "pnpm/action-setup", "oven-sh/setup-bun", "denoland/setup-deno",
];

/** Deno subcommands that run no repository code. Every other one counts as running tests: `deno task` names a
 * task DiffCI does not read here, and `deno run`, `bench`, `eval` and `x` run code that may (#616). */
const DENO_NON_TEST = new Set(["fmt", "lint", "check", "publish", "install", "cache", "doc", "types", "upgrade", "add", "remove", "outdated", "coverage"]);
const DENO_WORD = /(?<![\w.@-])(?:deno(?:\.exe)?|dx)(?=[\s"')};&|]|$)/g;

/** A `shell:` that hands the step's script to Deno. */
const DENO_SHELL = /^\s*(?:-\s+)?["']?shell["']?\s*:.*\bdeno\b/m;

/** Whether a command line may run repository code with Deno. */
function denoMayRunTests(text: string): boolean {
  const joined = text.replace(/\\\r?\n/g, " ");
  for (const match of joined.matchAll(DENO_WORD)) {
    const rest = /^[^\r\n;&|]*/.exec(joined.slice(match.index + match[0].length))![0].replace(/^["')}]+/, "");
    const words = rest.trim().split(/\s+/).filter((word) => word && word !== "-q" && word !== "--quiet");
    if (match[0] === "dx") { if (words.length) return true; continue; }
    // `npm install -g deno` names it without running it; `… | deno` runs what it is given.
    if (!words.length) { if (/\|\s*(?:\S*\/)?$/.test(joined.slice(0, match.index))) return true; continue; }
    if (/^(?:--version|-V|--help|-h)$/.test(words[0]!)) continue;
    // A flag before the subcommand can take a value, so the next word may not be the subcommand.
    if (!DENO_NON_TEST.has(words[0]!)) return true;
  }
  return false;
}
/** DiffCI subcommands that run no tests. `verify`, `check`, `pilot` and `enforce-misses` do, so `diffci`
 * followed by anything else stays a test runner (2026-10-29: DiffCI's own observation workflows were
 * 60 of 65 workflow-triggered fallbacks in one dogfood repository's telemetry). */
const DIFFCI_NON_TEST_COMMAND = /\bdiffci["']?(?:\s+-\S*)*\s+(?:observe|init|version|telemetry|pilot-packet|verify-workflow|validate-specs|mcp)\b/g;

/** `diffci` invoked with a subcommand still present after removing the non-test ones. */
const DIFFCI_COMMAND = /\bdiffci["']?(?:\s+-\S*)*\s+[a-z][\w-]*/;

/** A job whose `if` is the literal false never runs (a retired workflow kept for its history). */
function jobDisabled(job: object): boolean {
  const condition = (job as { if?: unknown }).if;
  return condition === false || (typeof condition === "string" && /^\s*(?:\$\{\{\s*)?false(?:\s*\}\})?\s*$/.test(condition));
}
export const TEST_RUNNERS = /(?:^|[\s/"'`(;&|])(?:vitest|jest|mocha|ava|tap|playwright|cypress|karma|jasmine|pytest|tox|nox|phpunit|rspec|ctest)(?=$|[\s"'`);&|])|(?:node|tsx|bun|deno)(?:\s+-\S*)*\s+--?test\b|\b(?:go|cargo|dotnet|swift|mix|zig|blood)\s+test\b|\b(?:mvn|mvnw|gradle|gradlew|sbt|bazel|make|just)\b/;
const PACKAGE_SCRIPT = /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:run|run-script|-w\s+\S+|--workspace[= ]\S+|--prefix[= ]\S+|--if-present|-r|--recursive|--silent|-s)\s+)*([\w:.-]+)/g;
const INTERPRETER_FILE = /\b(?:node|tsx|ts-node|bash|sh|zsh|pwsh|powershell|python3?|ruby|perl|deno\s+run|bun(?:\s+run)?|npx\s+(?:--\S+\s+)*tsx)\s+(?:-{1,2}[\w-]+(?:=\S+)?\s+)*\.{0,2}\/?[\w./-]+\.(?:m?[jt]s|c[jt]s|sh|ps1|py|rb|pl)\b|(?:^|[\s;&|])\.{1,2}\/[\w./-]+/;
const PACKAGE_MANAGER_BUILTINS = new Set(["ci", "install", "i", "add", "remove", "uninstall", "publish", "pack", "version", "view", "info", "whoami", "login", "config", "cache", "audit", "outdated", "ls", "list", "exec", "dlx", "init", "create", "link", "prune", "dedupe", "rebuild", "set-script", "pkg", "fund", "doctor", "help", "--version", "-v"]);

/** Tools that run package scripts by name without a package manager in front of each. */
const SCRIPT_LIST_RUNNER = /(?:^|[\s/"'])(?:run-s|run-p|npm-run-all2?)\s+(.*)$/;
const NODE_RUN = /\bnode(?:\s+-\S+)*?\s+--run[\s=]+["']?([\w:.-]+)/g;
const CONCURRENTLY_SCRIPT = /\b(?:npm|pnpm|yarn|bun|node):([\w:.*-]+)/g;
/** Task runners whose test task runs the packages' own test scripts (`turbo run test`, `nx run web:test`). */
const TASK_RUNNER_TEST = /(?:^|[\s/"'`])(?:turbo|nx|lerna)\s(?:.*[\s:=,"'])?test(?=$|[\s:,"'`)])/;

/** A package's scripts, for a step that runs one outside the repository root. */
export interface PackageScripts {
  /** Directory from the repository root, with `/` separators and no trailing one. */
  dir: string;
  name?: string;
  /** Undefined when its package.json cannot be read. */
  scripts?: Readonly<Record<string, string>>;
}

/** package.json contents as PackageScripts. */
export function packageScripts(dir: string, manifest: string | undefined): PackageScripts {
  let value: unknown;
  try { value = JSON.parse((manifest ?? "").replace(/^\uFEFF/, "")); } catch { return { dir }; }
  if (!isRecord(value)) return { dir };
  const scripts = value.scripts ?? {};
  return {
    dir,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(isRecord(scripts) ? { scripts: Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string")) } : {}),
  };
}

/** Every package.json of a repository except the root's, read when a step first needs one. */
export function nestedPackageScripts(files: () => readonly string[], read: (paths: readonly string[]) => readonly (string | undefined)[]): () => readonly PackageScripts[] {
  let packages: PackageScripts[] | undefined;
  return () => {
    if (!packages) {
      const paths = files().filter((path) => path.endsWith("/package.json") && !path.split("/").includes("node_modules"));
      const contents = read(paths);
      packages = paths.map((path, index) => packageScripts(posix.dirname(path), contents[index]));
    }
    return packages;
  };
}

interface ScriptSource {
  /** The root package.json's scripts. */
  scripts: Readonly<Record<string, string>>;
  /** Every other package. Without it, a script run outside the root cannot be read. */
  packages?: () => readonly PackageScripts[];
  /** Asks only whether the command runs a test runner or the test script; otherwise running any repository
   * file also counts, because that file may run tests itself. */
  strict?: boolean;
}

/** A directory of the repository, or null when it is not known: a variable, or a path outside the checkout. */
type Directory = string | null;

function resolveDirectory(from: Directory, value: string): Directory {
  const path = value.replace(/^(["'])(.*)\1$/, "$2").replace(/^\$\{\{\s*github\.workspace\s*\}\}(?=\/|$)/, ".");
  if (from === null || !/^[\w.@/-]+$/.test(path) || path.startsWith("-") || path.startsWith("/")) return null;
  const resolved = posix.normalize(posix.join(from, path)).replace(/\/$/, "");
  return resolved === ".." || resolved.startsWith("../") ? null : resolved;
}

/** The packages whose scripts a package manager reads from `directory`: the nearest one above it, or all of them. */
function packagesAt(directory: Directory, source: ScriptSource): readonly PackageScripts[] | undefined {
  const root: PackageScripts = { dir: ".", scripts: source.scripts };
  if (directory === ".") return [root];
  const packages = source.packages?.();
  if (!packages) return undefined;
  if (directory === null) return [root, ...packages];
  for (let dir = directory; dir !== "."; dir = posix.dirname(dir)) {
    const found = packages.find((entry) => entry.dir === dir);
    if (found) return [found];
  }
  return [root];
}

const DIRECTORY_FLAG = /\s(?:--prefix|--dir|--cwd|-C)(?:\s+|=)("[^"]*"|'[^']*'|\S+)/g;
const WORKSPACE_FLAG = /\s(?:-w|--workspace)(?:\s+|=)["']?([^\s"']+)/g;
const MANY_PACKAGES_FLAG = /\s(?:-r|--recursive|-ws|--workspaces|--filter|-F)(?=[\s=]|$)/;

/** The packages one command's scripts can come from, for each directory it may run in. Undefined when one cannot be read. */
function commandPackages(command: string, directories: readonly Directory[], source: ScriptSource): PackageScripts[] | undefined {
  const found = new Map<string, PackageScripts>();
  const add = (packages: readonly PackageScripts[] | undefined): boolean => {
    for (const entry of packages ?? []) found.set(entry.dir, entry);
    return packages !== undefined;
  };
  const moved = [...command.matchAll(DIRECTORY_FLAG)].map((match) => match[1]!);
  const workspaces = [...command.matchAll(WORKSPACE_FLAG)].map((match) => match[1]!);
  if (MANY_PACKAGES_FLAG.test(command)) return add(packagesAt(null, source)) ? [...found.values()] : undefined;
  for (const from of directories) {
    const targets = moved.length ? moved.map((value) => resolveDirectory(from, value)) : [from];
    if (!workspaces.length) { if (!targets.every((target) => add(packagesAt(target, source)))) return undefined; continue; }
    for (const workspace of workspaces) {
      const named = source.packages?.().filter((entry) => entry.name === workspace || targets.some((target) => target !== null && entry.dir === resolveDirectory(target, workspace)));
      if (!add(named?.length ? named : packagesAt(null, source))) return undefined;
    }
  }
  return [...found.values()];
}

const INSTALL_HOOKS = ["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare"];
const PACK_HOOKS = ["prepack", "prepare", "postpack"];
/** The package.json scripts a package manager's own command runs (#620). Over-inclusive across npm, pnpm, yarn
 * and bun: a hook one of them skips is still read. */
const COMMAND_HOOKS: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(["install", "i", "ci", "add", "link", "rebuild", "dedupe"].map((name) => [name, INSTALL_HOOKS])),
  publish: ["prepublishOnly", ...PACK_HOOKS, "publish", "postpublish"],
  pack: PACK_HOOKS,
  version: ["preversion", "version", "postversion"],
};
/** Hooks that run on an install too. Nearly every workflow installs, and these often run a setup file, so they
 * count only when they name a test runner or the test script, not because a file they run might hold tests. */
const ON_INSTALL = new Set([...INSTALL_HOOKS, "prepublish"]);
const IGNORES_HOOKS = /\s--ignore-scripts(?:=true)?(?=\s|$)/;
/** `playwright install` and `cypress install` download browsers. */
const BROWSER_INSTALL = /\b(?:playwright|cypress)\s+install(?:-deps)?\b/g;

/** The hooks `command` runs through the package manager command `name`, with the package each belongs to. */
function commandHooks(command: string, name: string, directories: readonly Directory[], source: ScriptSource): { entry: PackageScripts; hook: string }[] {
  const hooks = COMMAND_HOOKS[name];
  if (!hooks || IGNORES_HOOKS.test(command)) return [];
  const installs = hooks === INSTALL_HOOKS;
  if (installs && /\s(?:-g|--global)(?=\s|$)/.test(command)) return [];
  const root: PackageScripts = { dir: ".", scripts: source.scripts };
  // Without the other packages only the root's hooks can be read. Unlike a script a step names, a hook nobody
  // declared is normal, and a package whose package.json cannot be parsed cannot be installed or published.
  const packages = new Map((commandPackages(command, directories, source) ?? [root]).map((entry) => [entry.dir, entry]));
  if (installs) {
    // An install also runs the hooks of the workspace packages below it.
    for (const entry of source.packages?.() ?? []) if ([...packages.keys()].some((dir) => dir === "." || entry.dir.startsWith(`${dir}/`))) packages.set(entry.dir, entry);
  } else {
    // `npm publish ./web` runs the hooks of `web`; a variable may name any package.
    const words = (command.split(new RegExp(`\\s${name}(?=\\s|$)`))[1] ?? "").match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    for (const word of words) for (const from of directories) {
      const target = resolveDirectory(from, word);
      for (const entry of source.packages?.() ?? []) if (target === null ? word.includes("$") : entry.dir === target) packages.set(entry.dir, entry);
    }
  }
  return [...packages.values()].flatMap((entry) => [...hooks, ...(installs && entry.dir === "." ? ["prepublish"] : [])]
    .filter((hook) => typeof entry.scripts?.[hook] === "string").map((hook) => ({ entry, hook })));
}

/** What running a command line means for the tests. "hook" is a package manager command whose hooks run them, and
 * "unread" a script whose body cannot be found, which may run them. */
type CommandTests = "tests" | "hook" | "unread" | "none";

function commandTests(text: string, source: ScriptSource, directory: Directory = ".", seen: Set<string> = new Set()): CommandTests {
  text = text.replace(DIFFCI_NON_TEST_COMMAND, " ").replace(/\\\r?\n/g, " ");
  // `diffci` runs tests only as a command with a remaining subcommand (verify, check, pilot, ...); as a
  // path segment (`--prefix "$RUNNER_TEMP/diffci"`) it runs nothing.
  if (DIFFCI_COMMAND.test(text)) return "tests";
  if (denoMayRunTests(text)) return "tests";
  if (TEST_RUNNERS.test(text) || (!source.strict && INTERPRETER_FILE.test(text))) return "tests";
  let result = "none" as CommandTests;
  let directories: Directory[] = [directory];
  for (const command of text.split(/&&|\|\||[;\n|&()]/)) {
    const cd = /(?:^|[\s"'])(?:cd|pushd)\s+("[^"]*"|'[^']*'|\S+)/.exec(command);
    // A `cd` in a subshell or after `||` may not hold for the next command, so where it started stays possible.
    if (cd) {
      directories = [...new Set([...directories, ...directories.map((from) => resolveDirectory(from, cd[1]!))])];
      if (directories.length > 16) directories = [null];
    }
    if (TASK_RUNNER_TEST.test(command)) return "tests";

    const names: { name: string; manager?: string; explicit: boolean }[] = [];
    for (const match of command.matchAll(PACKAGE_SCRIPT)) {
      names.push({ name: match[1] ?? "", manager: match[0].split(/\s/)[0]!, explicit: /\srun(?:-script)?\s/.test(match[0]) });
    }
    for (const match of command.matchAll(NODE_RUN)) names.push({ name: match[1]!, explicit: true });
    if (/\bconc(?:urrently)?\s/.test(command)) for (const match of command.matchAll(CONCURRENTLY_SCRIPT)) names.push({ name: match[1]!, explicit: true });
    // Its flags take no script names, and the words of a quoted `"build -- --watch"` past the name are arguments.
    for (const word of SCRIPT_LIST_RUNNER.exec(command)?.[1]?.match(/"[^"]*"|'[^']*'|\S+/g) ?? []) {
      const name = word.replace(/^["']/, "").split(/[\s"']/)[0]!;
      if (/^[\w*!]/.test(name)) names.push({ name, explicit: true });
    }
    // yarn on its own installs.
    if (/^\s*yarn\s*$/.test(command)) names.push({ name: "install", manager: "yarn", explicit: false });
    if (names.length === 0) continue;

    const packages = commandPackages(command, directories, source);
    for (const { name, manager, explicit } of names) {
      if (!name) continue;
      const pattern = name.includes("*") ? new RegExp(`^${name.split(/\*+/).map((part) => part.replace(/[.\\+?^${}()|[\]]/g, "\\$&")).join(".*")}$`) : undefined;
      const declared = (packages ?? []).flatMap((entry) => Object.keys(entry.scripts ?? {}).filter((script) => pattern ? pattern.test(script) : script === name).map((script) => ({ entry, script })));
      // `npm run ci` is the script, `npm ci` the install. yarn has fewer commands of its own: it has no `ci`,
      // and a declared script is read whatever its name.
      const builtin = !explicit && PACKAGE_MANAGER_BUILTINS.has(name) && !(manager === "yarn" && (name === "ci" || declared.length > 0));
      if (builtin) {
        for (const { entry, hook } of commandHooks(command, name, directories, source)) {
          const strict = source.strict || ON_INSTALL.has(hook);
          const key = `${entry.dir}\0${hook}\0${strict}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const inner = commandTests(entry.scripts![hook]!.replace(BROWSER_INSTALL, " "), { ...source, strict }, entry.dir, seen);
          if (inner === "tests" || inner === "hook" || (inner === "unread" && !ON_INSTALL.has(hook))) result = "hook";
        }
        continue;
      }
      if (name === "test" || name === "t" || name.startsWith("test:")) return "tests";
      if (result !== "hook" && (!packages || declared.length === 0 || packages.some((entry) => !entry.scripts))) result = "unread";
      for (const { entry, script } of declared) {
        const key = `${entry.dir}\0${script}\0${source.strict === true}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (script === "test" || script.startsWith("test:")) return "tests";
        for (const hook of [script, `pre${script}`, `post${script}`]) {
          const body = entry.scripts?.[hook];
          const inner = body === undefined ? "none" : commandTests(body, source, entry.dir, seen);
          if (inner === "tests") return "tests";
          if (inner === "hook" || (inner === "unread" && result === "none")) result = inner;
        }
      }
    }
  }
  return result;
}

/** Where a step runs, from its own `working-directory` or the job's or workflow's `defaults.run`. */
function stepDirectory(step: unknown, job: unknown, document: unknown): Directory {
  const directory = workingDirectory(step, job, document);
  return directory === undefined || directory === null ? "." : typeof directory === "string" ? resolveDirectory(".", directory) : null;
}

function workingDirectory(step: unknown, job: unknown, document: unknown): unknown {
  const byDefault = (value: unknown): unknown => (value as { defaults?: { run?: { "working-directory"?: unknown } } }).defaults?.run?.["working-directory"];
  return (step as { "working-directory"?: unknown })["working-directory"] ?? byDefault(job) ?? byDefault(document);
}

/** Inputs that only choose a cache entry: actions/cache's `key` and `restore-keys`, setup-node's
 * `cache-dependency-path`. A file named there (`hashFiles('pnpm-lock.yaml')`) decides which cached
 * store is restored, and the install that follows still installs what the lockfile says, so it does
 * not reach the tests. A cache `path` is different: restoring into it can replace the file. */
const CACHE_KEY_INPUTS: Record<string, readonly string[]> = {
  "actions/cache": ["key", "restore-keys"],
  "actions/cache/restore": ["key", "restore-keys"],
  "actions/setup-node": ["cache-dependency-path"],
};

/** A step as text, for asking whether it names a file, without the inputs that only pick a cache entry (#350). */
function stepText(step: unknown): string {
  if (!step || typeof step !== "object") return JSON.stringify(step);
  const { uses, with: inputs } = step as { uses?: unknown; with?: unknown };
  const keys = typeof uses === "string" ? CACHE_KEY_INPUTS[uses.split("@")[0]!.toLowerCase()] : undefined;
  if (!keys || !inputs || typeof inputs !== "object" || Array.isArray(inputs)) return JSON.stringify(step);
  const kept = Object.fromEntries(Object.entries(inputs).filter(([name]) => !keys.includes(name)));
  return JSON.stringify({ ...step, with: kept });
}

/**
 * Can something a workflow names reach the test suite through that workflow? (2026-10-21.)
 *
 * A workflow step that names a file can only influence test results by preparing what a LATER step in
 * the same job runs tests against. A check script run as its own CI step is required CI, which stays
 * authoritative, not part of the suite DiffCI selects from. One dogfood repository's deploy workflow runs two such
 * checks, and counting them blocked every site HTML change in its replayed history.
 *
 * So the answer is true when a job step `names` matches is, or precedes, a step that runs the test
 * command or a test runner, or an action not known to be test-free; when a reusable-workflow job or
 * job-level configuration names it in a job that runs tests; and whenever the YAML cannot be read.
 */
export function workflowFeedsTests(workflowText: string, names: RegExp | ((text: string) => boolean), scripts: Readonly<Record<string, string>> = {}, packages?: () => readonly PackageScripts[]): boolean {
  let document: unknown;
  try { document = parse(workflowText); } catch { return true; }
  if (!document || typeof document !== "object" || DENO_SHELL.test(workflowText)) return true;
  // A word-level matcher reads steps as JSON text, whose escapes (`\n`, `\"`) would join into words.
  const named = typeof names === "function" ? (text: string) => names(text.replace(/\\[nrt]/g, " ").replace(/\\"/g, '"')) : (text: string) => names.test(text);
  const jobs = (document as { jobs?: unknown }).jobs;
  if (!jobs || typeof jobs !== "object") return named(workflowText);
  const testStep = (job: unknown, step: unknown): boolean => {
    if (!step || typeof step !== "object") return true;
    const { uses, run } = step as { uses?: unknown; run?: unknown };
    if (typeof uses === "string") {
      const action = uses.split("@")[0]!.toLowerCase();
      if (!NON_TEST_ACTIONS.some((known) => known.endsWith("/") ? action.startsWith(known) : action === known)) return true;
    } else if (uses !== undefined) return true;
    if (run !== undefined && typeof run !== "string") return true;
    return typeof run === "string" && commandTests(run, { scripts, packages, strict: true }, stepDirectory(step, job, document)) !== "none";
  };
  for (const job of Object.values(jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object") return true;
    if (jobDisabled(job)) continue;
    const { steps, uses, ...configuration } = job as { steps?: unknown; uses?: unknown };
    if (uses !== undefined) { if (named(JSON.stringify(job))) return true; continue; }
    if (!Array.isArray(steps)) return true;
    const firstNaming = steps.findIndex((step) => named(stepText(step)));
    const jobRunsTests = steps.some((step) => testStep(job, step));
    if (jobRunsTests && named(JSON.stringify(configuration))) return true;
    if (firstNaming !== -1 && steps.slice(firstNaming).some((step) => testStep(job, step))) return true;
  }
  return false;
}

/** The `run:` commands of every job that can run (a job with literal `if: false` cannot). Unreadable YAML
 * yields none: callers use this as positive evidence only, never as proof that nothing runs. */
export function workflowRunCommands(workflowText: string): string[] {
  return workflowRunSteps(workflowText).map((step) => step.command);
}

/** workflowRunCommands with the directory each step runs in, when it or a `defaults.run` sets one. */
export function workflowRunSteps(workflowText: string): Array<{ command: string; directory?: string }> {
  let document: unknown;
  try { document = parse(workflowText); } catch { return []; }
  const jobs = document && typeof document === "object" ? (document as { jobs?: unknown }).jobs : undefined;
  if (!jobs || typeof jobs !== "object") return [];
  const commands: Array<{ command: string; directory?: string }> = [];
  for (const job of Object.values(jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object" || jobDisabled(job)) continue;
    const steps = (job as { steps?: unknown }).steps;
    if (!Array.isArray(steps)) continue;
    for (const step of steps) {
      const run = step && typeof step === "object" ? (step as { run?: unknown }).run : undefined;
      if (typeof run !== "string") continue;
      const directory = workingDirectory(step, job, document);
      commands.push({ command: run, ...(directory === undefined || directory === null ? {} : { directory: String(directory) }) });
    }
  }
  return commands;
}

/** True unless every job in `workflowText` is made of recognised non-test steps. */
export function workflowMayRunTests(workflowText: string | undefined, scripts: Readonly<Record<string, string>> = {}, packages?: () => readonly PackageScripts[]): boolean {
  if (workflowText === undefined) return true;
  let document: unknown;
  try { document = parse(workflowText); } catch { return true; }
  if (!document || typeof document !== "object" || DENO_SHELL.test(workflowText)) return true;
  const jobs = (document as { jobs?: unknown }).jobs;
  if (!jobs || typeof jobs !== "object") return true;
  for (const job of Object.values(jobs as Record<string, unknown>)) {
    if (!job || typeof job !== "object") return true;
    if (jobDisabled(job)) continue;
    const record = job as { uses?: unknown; steps?: unknown; container?: unknown; services?: unknown };
    if (record.uses !== undefined) return true;
    if (!Array.isArray(record.steps)) return true;
    for (const step of record.steps) {
      if (!step || typeof step !== "object") return true;
      const { uses, run } = step as { uses?: unknown; run?: unknown };
      if (typeof uses === "string") {
        const action = uses.split("@")[0]!.toLowerCase();
        if (!NON_TEST_ACTIONS.some((known) => known.endsWith("/") ? action.startsWith(known) : action === known)) return true;
      } else if (uses !== undefined) return true;
      if (typeof run === "string" && commandTests(run, { scripts, packages }, stepDirectory(step, job, document)) !== "none") return true;
      if (run !== undefined && typeof run !== "string") return true;
    }
  }
  return false;
}

/** A test command whose surrounding GitHub Actions job was understood statically. */
export interface WorkflowTestJob {
  job: string;
  /** A simple package-manager test invocation, retained verbatim for the CI job's environment. */
  command: string;
}

export type WorkflowChange =
  | { kind: "no-tests" }
  | { kind: "test-jobs"; jobs: WorkflowTestJob[] }
  | { kind: "unknown"; reason: string; job?: string };

type WorkflowRecord = Record<string, unknown>;
type JobInspection =
  | { kind: "no-tests" }
  | { kind: "test-jobs"; commands: string[] }
  | { kind: "unknown"; reason: string; field?: string };

function isRecord(value: unknown): value is WorkflowRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseWorkflow(text: string | undefined): WorkflowRecord | undefined {
  if (text === undefined) return undefined;
  try {
    const document: unknown = parse(text);
    return isRecord(document) ? document : undefined;
  } catch {
    return undefined;
  }
}

function sameYamlValue(left: unknown, right: unknown): boolean {
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return false; }
}

function actionIsKnown(action: string, allowed: readonly string[]): boolean {
  const name = action.split("@")[0]!.toLowerCase();
  return allowed.some((known) => known.endsWith("/") ? name.startsWith(known) : name === known);
}

/** Commands that release a package. DiffCI runs a planned test command, so a script that reaches one is never planned. */
const RELEASE_COMMAND = /\bpublish\b|\b(?:npm|pnpm|yarn|bun|lerna)\s+(?:-\S+\s+)*version\b|\b(?:semantic-release|release-it)\b/;

/** Does `command` release a package, itself or through a script or hook its scripts name? Any mention counts. */
function mayRelease(command: string, scripts: Readonly<Record<string, string>>): boolean {
  const names = Object.keys(scripts);
  const seen = new Set<string>();
  const queue = [command];
  for (let body = queue.pop(); body !== undefined; body = queue.pop()) {
    if (RELEASE_COMMAND.test(body)) return true;
    const words = new Set(body.split(/[^\w:.-]+/).flatMap((word) => [word, `pre${word}`, `post${word}`]));
    const glob = body.includes("*");
    for (const name of names) if (!seen.has(name) && (glob || words.has(name))) { seen.add(name); queue.push(scripts[name]!); }
  }
  return false;
}

/** A workflow command we can reproduce as the test job's own test invocation, not a shell program. */
function simpleTestCommand(command: string, scripts: Readonly<Record<string, string>>): string | undefined {
  const trimmed = command.trim();
  // No quotes, substitutions, interpolation or redirection: the selected command is later executed by
  // DiffCI, so an opaque shell fragment must stay a full fallback rather than becoming report data.
  if (!/^[A-Za-z0-9_./:@=,+%?{}\[\]-]+(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)) return undefined;
  const match = /^(npm|pnpm|yarn|bun)\s+(?:(?:run|run-script)\s+)?([A-Za-z][\w:.-]*)(?:\s+--(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*)?$/.exec(trimmed);
  if (!match || commandTests(trimmed, { scripts, strict: true }) !== "tests" || mayRelease(trimmed, scripts)) return undefined;
  return trimmed;
}

function setupCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!/^[A-Za-z0-9_./:@=,+%?{}\[\]-]+(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)) return false;
  return /^corepack\s+enable(?:\s+--install-directory\s+[A-Za-z0-9_./-]+)?$/.test(trimmed)
    || /^(?:(?:npm|pnpm|bun)\s+(?:ci|install|i)|yarn\s+install)(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*$/.test(trimmed)
    || (/^deno\s/.test(trimmed) && !denoMayRunTests(trimmed))
    || /^(?:echo(?:\s+[A-Za-z0-9_./:@=,+%?{}\[\]-]+)*|true)$/.test(trimmed);
}

/** Splits the deliberately tiny shell subset we understand. Anything more expressive is opaque. */
function runSegments(run: string): string[] | undefined {
  if (/[|`$<>()\\]/.test(run) || run.replace(/&&/g, "").includes("&")) return undefined;
  const segments = run
    .split(/&&|;|\r?\n/)
    .map((segment) => segment.replace(/\s+#.*$/, "").trim())
    .filter(Boolean);
  return segments.length > 0 ? segments : undefined;
}

function inspectWorkflowJob(value: unknown, scripts: Readonly<Record<string, string>>, packages?: () => readonly PackageScripts[]): JobInspection {
  if (!isRecord(value)) return { kind: "unknown", reason: "is not a mapping" };
  if (jobDisabled(value)) return { kind: "no-tests" };
  if (value.uses !== undefined) return { kind: "unknown", reason: "uses a reusable workflow" };
  const allowedJobKeys = new Set(["name", "if", "runs-on", "permissions", "env", "strategy", "steps", "timeout-minutes", "continue-on-error"]);
  const unsupportedJobKey = Object.keys(value).find((key) => !allowedJobKeys.has(key));
  if (unsupportedJobKey) return { kind: "unknown", reason: `has job field \`${unsupportedJobKey}\` DiffCI cannot model`, field: unsupportedJobKey };
  if (value.if !== undefined && value.if !== true) return { kind: "unknown", reason: "has a conditional job" };
  if (value.env !== undefined && !isRecord(value.env)) return { kind: "unknown", reason: "has a non-mapping job environment" };
  if (value.strategy !== undefined) {
    if (!isRecord(value.strategy) || Object.keys(value.strategy).some((key) => !["matrix", "fail-fast", "max-parallel"].includes(key))) {
      return { kind: "unknown", reason: "has an unsupported strategy" };
    }
  }
  if (!Array.isArray(value.steps)) return { kind: "unknown", reason: "has no step list" };

  const commands: string[] = [];
  for (const step of value.steps) {
    if (!isRecord(step)) return { kind: "unknown", reason: "has a non-mapping step" };
    const allowedStepKeys = new Set(["name", "id", "uses", "with", "env", "run", "continue-on-error", "timeout-minutes"]);
    const unsupportedStepKey = Object.keys(step).find((key) => !allowedStepKeys.has(key));
    if (unsupportedStepKey) return { kind: "unknown", reason: `has a step field \`${unsupportedStepKey}\` DiffCI cannot model` };
    if (step.env !== undefined && !isRecord(step.env)) return { kind: "unknown", reason: "has a non-mapping step environment" };
    if (step.uses !== undefined && step.run !== undefined) return { kind: "unknown", reason: "has a step with both \`uses\` and \`run\`" };
    if (typeof step.uses === "string") {
      if (!actionIsKnown(step.uses, TEST_SETUP_ACTIONS)) return { kind: "unknown", reason: `uses unrecognised action \`${step.uses}\`` };
      continue;
    }
    if (step.uses !== undefined) return { kind: "unknown", reason: "has a non-string action" };
    if (typeof step.run !== "string") return { kind: "unknown", reason: "has a step without \`uses\` or \`run\`" };
    const segments = runSegments(step.run);
    if (!segments) return { kind: "unknown", reason: "has a shell program DiffCI cannot reproduce" };
    for (const segment of segments) {
      const test = simpleTestCommand(segment, scripts);
      if (test) { commands.push(test); continue; }
      const found = /^(?:npm|pnpm|yarn|bun)(?:\s|$)/.test(segment) ? commandTests(segment, { scripts, packages, strict: true }) : "none";
      if (found === "tests" && mayRelease(segment, scripts)) return { kind: "unknown", reason: `runs \`${segment}\`, which runs tests and releases a package` };
      if (found === "hook") return { kind: "unknown", reason: `runs \`${segment}\`, whose package.json hooks run tests` };
      if (found === "unread") return { kind: "unknown", reason: `runs \`${segment}\`, a package script whose body DiffCI cannot find` };
      if (!setupCommand(segment)) return { kind: "unknown", reason: `runs unsupported command \`${segment}\`` };
    }
  }
  return commands.length > 0
    ? { kind: "test-jobs", commands: [...new Set(commands)] }
    : { kind: "no-tests" };
}

/**
 * Names what an edit to a job actually changed. An unmodelled field the edit left alone is why
 * the job cannot be reproduced, not what changed: a pin bump in a job with `outputs` must not read
 * as an `outputs` change.
 */
function changedJobReason(oldJob: unknown, newJob: unknown, inspection: { reason: string; field?: string }): string {
  if (!inspection.field || !isRecord(oldJob) || !isRecord(newJob)) return inspection.reason;
  const changed = [...new Set([...Object.keys(oldJob), ...Object.keys(newJob)])]
    .filter((key) => !sameYamlValue(oldJob[key], newJob[key]));
  if (changed.length === 0 || changed.includes(inspection.field)) return `changes job field \`${inspection.field}\``;
  return `changes ${changed.map((key) => `\`${key}\``).join(", ")} in a job with field \`${inspection.field}\`, which DiffCI cannot model`;
}

function installsDeno(job: unknown): boolean {
  return isRecord(job) && Array.isArray(job.steps) && job.steps.some((step) => isRecord(step) && typeof step.uses === "string" && actionIsKnown(step.uses, ["denoland/setup-deno"]));
}

function workflowJobs(document: WorkflowRecord): WorkflowRecord | undefined {
  return isRecord(document.jobs) ? document.jobs : undefined;
}

/**
 * Test commands in one current workflow job, for verifying an observation's job-scoped command before
 * it is executed. `undefined` deliberately combines no command and an unmodelled job: callers must
 * refuse either rather than trust a command from a report.
 */
export function workflowJobTestCommands(workflowText: string, job: string, scripts: Readonly<Record<string, string>> = {}): string[] | undefined {
  const document = parseWorkflow(workflowText);
  const jobs = document && workflowJobs(document);
  if (!jobs || !Object.hasOwn(jobs, job)) return undefined;
  const inspected = inspectWorkflowJob(jobs[job], scripts);
  return inspected.kind === "test-jobs" ? inspected.commands : undefined;
}

/**
 * Narrows a changed GitHub Actions workflow only when each changed job is either test-free or a small,
 * statically understood setup followed by simple package-manager test commands. This is intentionally
 * stricter than workflowMayRunTests: a job can be known to run tests without being safe to reproduce.
 */
export function classifyWorkflowChange(
  beforeText: string | undefined,
  afterText: string | undefined,
  beforeScripts: Readonly<Record<string, string>> = {},
  afterScripts: Readonly<Record<string, string>> = {},
  beforePackages?: () => readonly PackageScripts[],
  afterPackages?: () => readonly PackageScripts[],
): WorkflowChange {
  if (beforeText === undefined && afterText === undefined) return { kind: "unknown", reason: "could not be read" };
  const mayRunBefore = beforeText !== undefined && workflowMayRunTests(beforeText, beforeScripts, beforePackages);
  const mayRunAfter = afterText !== undefined && workflowMayRunTests(afterText, afterScripts, afterPackages);
  if (!mayRunBefore && !mayRunAfter) return { kind: "no-tests" };

  const before = parseWorkflow(beforeText);
  const after = parseWorkflow(afterText);
  if ((beforeText !== undefined && !before) || (afterText !== undefined && !after)) return { kind: "unknown", reason: "could not be parsed" };
  if (!before && !after) return { kind: "unknown", reason: "could not be parsed" };
  if (before && after) {
    const changedTopLevel = new Set([...Object.keys(before), ...Object.keys(after)]);
    changedTopLevel.delete("jobs");
    changedTopLevel.delete("name");
    if ([...changedTopLevel].some((key) => !sameYamlValue(before[key], after[key]))) {
      return { kind: "unknown", reason: "changes workflow-level configuration" };
    }
  }
  const beforeJobs = before && workflowJobs(before);
  const afterJobs = after && workflowJobs(after);
  if ((before && !beforeJobs) || (after && !afterJobs)) return { kind: "unknown", reason: "has no job mapping" };

  const commands: WorkflowTestJob[] = [];
  for (const job of new Set([...Object.keys(beforeJobs ?? {}), ...Object.keys(afterJobs ?? {})])) {
    const oldJob = beforeJobs?.[job];
    const newJob = afterJobs?.[job];
    if (oldJob !== undefined && newJob !== undefined && sameYamlValue(oldJob, newJob)) continue;
    if (newJob === undefined) {
      const previous = inspectWorkflowJob(oldJob, beforeScripts, beforePackages);
      if (previous.kind === "no-tests") continue;
      return { kind: "unknown", job, reason: previous.kind === "unknown" ? previous.reason : "removes a test job" };
    }
    const next = inspectWorkflowJob(newJob, afterScripts, afterPackages);
    if (next.kind === "unknown") return { kind: "unknown", job, reason: changedJobReason(oldJob, newJob, next) };
    if (oldJob !== undefined) {
      const previous = inspectWorkflowJob(oldJob, beforeScripts, beforePackages);
      if (previous.kind === "unknown") return { kind: "unknown", job, reason: previous.reason };
      if (previous.kind === "test-jobs" && next.kind === "no-tests") return { kind: "unknown", job, reason: "stops a test job from running" };
    }
    // The job's tests may run a Deno this edit changed, which running them here would not show (#616).
    if (next.kind === "test-jobs" && [oldJob, newJob].some(installsDeno)) return { kind: "unknown", job, reason: "installs Deno for a job that runs tests" };
    if (next.kind === "test-jobs") commands.push(...next.commands.map((command) => ({ job, command })));
  }
  return commands.length > 0 ? { kind: "test-jobs", jobs: commands } : { kind: "no-tests" };
}
