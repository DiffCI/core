// SPDX-License-Identifier: MIT
/**
 * Who reads this file? (2026-10-21, telemetry from two dogfood repositories.)
 *
 * WHY. A changed file that is not code - `site/docs/x.html`, `scripts/train.py`, `ops/.../blockers.json`,
 * `.env.example` - previously meant "Unknown changed file" and a full run. Across 256 verification
 * receipts this was the third most common fallback (76 receipts), and 138 of one repository's unknown files
 * were site HTML whose only readers are two tests. The engine has no import edge for these, because tests
 * reach them through the filesystem: `readFileSync(join(root, "site", ...))`, `readdirSync("fixtures")`,
 * `spawn("python3", ["scripts/train.py"])`.
 *
 * THE RULE. A test suite can only observe a non-code file by naming it, or by naming a directory that
 * contains it. So: collect every text file at HEAD that names the changed file's path, its basename, or
 * one of its ancestor directories as a string, and resolve each reader:
 *
 *   - a test reader is selected;
 *   - a code reader in the dependency graph selects the tests that depend on it;
 *   - a package.json reader counts only when the naming script runs as part of `npm test`;
 *   - a test-running workflow, a composite action or an unparseable package.json is unresolvable;
 *   - documentation names files constantly and executes nothing, so it is never a reader;
 *   - any other file - a shell script, a JSON manifest, or code no test imports (a standalone check
 *     script outside the dependency graph) - may itself be executed or read, so ITS readers are
 *     resolved in turn, to a bounded depth. A test can only run such a file by naming it.
 *
 * FAILING CLOSED. No reader at all, or any unresolvable reader, keeps the file unknown (full run).
 * Evidence of who reads a file is required before anything narrows; the absence of a reference is never
 * treated as proof that nothing reads it. Files that tools load implicitly, without any code naming them
 * (`.gitignore`, `.env`, `tsconfig.json`, `wrangler.toml`, `Dockerfile`), never reach this resolver.
 *
 * RESIDUAL RISK. A reader that computes the path from parts that never appear as strings, or walks the
 * whole repository from its root without naming a directory, is invisible here. Required CI stays
 * authoritative for exactly that reason.
 */
import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { matchesGlob } from "./test-discovery.js";
import { LOCKFILE_NAMES } from "./lockfiles.js";

/** Trailing slashes. The lookbehind starts a match only at the first slash of a run; `/\/+$/` alone retries from every
 * slash of a run that is not at the end, which is quadratic on long runs (CodeQL alerts 16, 17). */
const TRAILING_SLASHES = /(?<!\/)\/+$/;

/**
 * `glob` with each `[...]` (up to the next `]`) replaced by `?`, as `/\[[^\]]*\]/g` would, in linear time: that
 * regex rescans to the end from every `[` of a line with no `]`, quadratic on a long run of `[` (CodeQL alert 18).
 */
export function widenCharacterClasses(glob: string): string {
  let out = "";
  let from = 0;
  for (let open = glob.indexOf("["); open !== -1; open = glob.indexOf("[", from)) {
    const close = glob.indexOf("]", open + 1);
    if (close === -1) break;
    out += `${glob.slice(from, open)}?`;
    from = close + 1;
  }
  return out + glob.slice(from);
}

const MAX_READ_BYTES = 1_048_576;
/** The limit for a file only searched for a name (`readLarge`), such as a generated software bill of materials. */
export const MAX_SEARCH_BYTES = 33_554_432;

/** Reads repo-relative text files from a checkout at HEAD, the same tree the dependency graph reads.
 * Binary content (a NUL byte in the first 8 KiB) and files over 1 MiB, or `maxBytes`, are unreadable. */
const TEXT_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|go|java|kt|py|rb|sh|json|jsonc|ya?ml|toml|md|mdx|adoc|asciidoc|html?|css|sql|txt)$/i;

export function repositoryFileReader(repoPath: string): (path: string, maxBytes?: number) => string | undefined {
  return (path, maxBytes = MAX_READ_BYTES) => {
    try {
      const full = join(repoPath, path);
      if (statSync(full).size > maxBytes) return undefined;
      const bytes = readFileSync(full);
      // Source and text files are text even when they contain a stray NUL (a separator literal): treating
      // one as binary hid it as a reader and made suiteMayRunWorkers fail closed (2026-10-29).
      if (!TEXT_EXTENSIONS.test(path) && bytes.subarray(0, 8192).includes(0)) return undefined;
      return bytes.toString("utf8");
    } catch {
      return undefined;
    }
  };
}

/** Names tools read without any code naming them. A change to one of these is never reference-resolved. */
const IMPLICIT_BASENAMES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".npmrc", ".yarnrc", ".yarnrc.yml", ".nvmrc", ".node-version",
  ".tool-versions", ".editorconfig", ".browserslistrc", ".babelrc", ".swcrc", ".mocharc", ".c8rc", ".nycrc",
  "makefile", "procfile", "justfile", "taskfile.yml", "compose.yaml", "compose.yml", "turbo.json", "nx.json", "lerna.json",
]);
const IMPLICIT_PREFIXES = ["tsconfig", "jsconfig", "wrangler.", "dockerfile", "docker-compose", ".dockerignore", ".mocharc.", ".c8rc.", ".nycrc.", "babel.config", ".babelrc."];
const ENV_TEMPLATE_SUFFIX = /\.(?:example|sample|template|dist)$/;

/** True for environment files tools load at runtime, but not copyable templates such as `.env.example`. */
export function isEnvironmentSettingsFile(filePath: string): boolean {
  const base = posix.basename(filePath).toLowerCase();
  return base === ".env" || (base.startsWith(".env.") && !ENV_TEMPLATE_SUFFIX.test(base));
}

/** Docker Compose's four conventional project-file names, at the root or in a subdirectory. */
export function isComposeConfigFile(filePath: string): boolean {
  return /^(?:docker-)?compose\.ya?ml$/i.test(posix.basename(filePath));
}

/**
 * Coding-agent configuration (2026-11-07): MCP server lists, agent hooks, rules and skills. Only coding
 * agents read these; no build, test runner or CI job does, so a change to one, or a package it names,
 * cannot change a test result. `diffci init` writes several of them, and on DentalPresence the first
 * commit carrying them ran all 624 tests ("Unknown changed file: .mcp.json") and kept a DiffCI bump
 * from narrowing.
 */
export function isAgentConfigurationPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized === ".mcp.json") return true;
  return /^\.(?:claude|codex)\//.test(normalized) || /^\.cursor\/(?:mcp\.json$|hooks\.json$|rules\/)/.test(normalized);
}

/**
 * Whether `content` of a tsconfig/jsconfig names something outside `include`, `exclude` and `files`
 * (2026-11-07). Those list paths, not packages: DentalPresence's `"exclude": ["diffci"]`, a directory,
 * read as tsconfig loading the `diffci` CLI and blocked every bump of it. `extends`, `types`, `plugins`
 * and `paths` still count.
 */
export function compilerConfigNames(filePath: string, content: string, named: RegExp): boolean {
  if (!/^[jt]sconfig[^/]*\.json$/i.test(posix.basename(filePath))) return named.test(content);
  return named.test(content.replace(/"(?:include|exclude|files)"\s*:\s*\[[^\]]*\]/g, ""));
}

/** True when tooling may load `filePath` implicitly, so no reference to it would ever be written. */
export function isImplicitlyLoadedFile(filePath: string): boolean {
  const base = posix.basename(filePath).toLowerCase();
  if (IMPLICIT_BASENAMES.has(base)) return true;
  if (IMPLICIT_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  if (/\.config\.[^.]+$/.test(base)) return true;
  if (isEnvironmentSettingsFile(filePath)) return true;
  return /\.(?:tf|tfvars|hcl)$/.test(base);
}

const INFRASTRUCTURE_DIRS = new Set(["ops", "terraform", "cloudformation", "pulumi", "cdktf", "deploy", "deployments", "kubernetes", "k8s", "helm", "docker"]);
const CODE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|go|java|kt)$/i;
const DOCUMENT_EXTENSIONS = /\.(?:md|mdx|adoc|asciidoc)$/i;

/**
 * What a file under an infrastructure directory is (2026-10-21). Everything under `ops/` used to force
 * full validation - 55 of one dogfood repository's 124 receipts - yet that tree holds tested Worker code, runbooks
 * and JSON evidence manifests as well as deployment definitions. Only a definition that tooling loads by
 * convention is global; code goes through the dependency graph, Markdown is documentation, and other
 * files are data whose readers are resolved by reference. `undefined` outside infrastructure trees.
 */
const DATABASE_DIRECTORY_NAMES = new Set(["database", "migrations", "prisma", "drizzle", "supabase", "schema"]);
/** Directory names that only ever hold database definitions, at any depth. */
const DATABASE_ONLY_DIRECTORIES = new Set(["prisma", "drizzle", "supabase"]);
/** Definition files that stay database definitions under a generic `database/`, `schema/` or `migrations/` folder. */
const DATABASE_DEFINITION_EXTENSIONS = new Set([".sql", ".prisma", ".dbml"]);

/**
 * Whether `filePath` is a database schema or migration definition (issue #402).
 *
 * A first segment naming one of the conventional folders always counts. Deeper in a monorepo, the
 * schema usually lives under a workspace package (`packages/prisma/schema.prisma`,
 * `internal-packages/database/prisma/`), so there a `prisma`, `drizzle` or `supabase` folder, a
 * `schema.prisma` or `drizzle.config.*` file, or a `.sql`/`.prisma`/`.dbml` file under a `database`,
 * `schema` or `migrations` folder counts. Source code under a nested `schema/` or `database/` folder
 * (zod schemas, query modules) does not: it is code, and the dependency graph resolves its tests.
 * Inside a nested `prisma`, `drizzle` or `supabase` folder, code files likewise count only under
 * `migrations/` or `schema/`, or as a `schema.*` file: in monorepos that folder is often a whole
 * workspace package whose client, middleware and seed scripts the graph already traces (documenso's
 * `packages/prisma/prisma-middleware.ts` went FULL in the 0.3.77 replay).
 */
export function isDatabaseDefinitionPath(filePath: string): boolean {
  const segments = filePath.split("/");
  if (segments.length > 1 && DATABASE_DIRECTORY_NAMES.has(segments[0]!)) return true;
  if (segments.length === 1) return false;
  const directories = segments.slice(0, -1);
  const base = segments[segments.length - 1]!.toLowerCase();
  if (directories.includes("node_modules")) return false;
  const databaseOnly = directories.findIndex((name) => DATABASE_ONLY_DIRECTORIES.has(name));
  if (databaseOnly >= 0) {
    if (!CODE_EXTENSIONS.test(base)) return true;
    const inside = directories.slice(databaseOnly + 1);
    return inside.includes("migrations") || inside.includes("schema") || /^schema./.test(base);
  }
  if (base === "schema.prisma" || /^drizzle\.config\./.test(base)) return true;
  const dot = base.lastIndexOf(".");
  return dot > 0 && DATABASE_DEFINITION_EXTENSIONS.has(base.slice(dot)) && directories.some((name) => DATABASE_DIRECTORY_NAMES.has(name));
}

export function infrastructureRole(filePath: string): "definition" | "code" | "documentation" | "data" | undefined {
  const base = posix.basename(filePath);
  if (/dockerfile/i.test(base)) return "definition";
  const first = filePath.split("/")[0];
  if (!first || !INFRASTRUCTURE_DIRS.has(first) || !filePath.includes("/")) return undefined;
  if (isImplicitlyLoadedFile(filePath)) return "definition";
  if (CODE_EXTENSIONS.test(base)) return "code";
  if (DOCUMENT_EXTENSIONS.test(base)) return "documentation";
  return "data";
}

interface ReferenceToken { value: string; bare: boolean }

/** The strings whose appearance means a file names `filePath`: the path itself, its basename, and every
 * ancestor directory (as a path and as a name). A bare name (no dot, no slash) must be delimited by
 * quotes or slashes on both sides, so prose and identifiers do not match; anything else may also be
 * delimited by whitespace, as in a shell command line.
 *
 * `ancestors: false` drops the directories. A script is run by naming it, so following who runs a code
 * reader needs only its path and basename; in one dogfood repository the bare `"scripts"` matched nearly every
 * file and no change under `site/` could ever resolve (2026-10-21 replay). */
export function referenceTokens(filePath: string, { ancestors = true }: { ancestors?: boolean } = {}): ReferenceToken[] {
  const tokens = new Map<string, ReferenceToken>();
  const add = (value: string) => { if (value && value !== ".") tokens.set(value, { value, bare: !/[./]/.test(value) }); };
  add(filePath);
  add(posix.basename(filePath));
  let dir = posix.dirname(filePath);
  while (ancestors && dir !== "." && dir !== "/") { add(dir); add(posix.basename(dir)); dir = posix.dirname(dir); }
  return [...tokens.values()];
}

function escape(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/** One regular expression matching any of `tokens` at a reference boundary. */
export function referencePattern(tokens: readonly ReferenceToken[]): RegExp {
  const parts = tokens.map(({ value, bare }) => bare
    ? `["'\`/]${escape(value)}(?=["'\`/])`
    : `(?:^|["'\`/\\s=(])${escape(value)}(?=$|["'\`/\\s),;:])`);
  return new RegExp(parts.join("|"), "m");
}

export type ReaderKind = "test" | "graph-code" | "package-script" | "documentation" | "transitive" | "stylesheet" | "unresolvable";

export interface ReferenceResolutionInput {
  /** Repo-relative paths present at HEAD. */
  files: readonly string[];
  /** Reads a repo-relative file at HEAD; undefined for unreadable, binary or oversized content. */
  read: (path: string) => string | undefined;
  /** Reads a file `read` refused for its size, to search it for a name. */
  readLarge?: (path: string) => string | undefined;
  isTestFile: (path: string) => boolean;
  isDocumentation: (path: string) => boolean;
  /** Whether a code file is part of the dependency graph. */
  inGraph: (path: string) => boolean;
  isCodeFile: (path: string) => boolean;
  /** Whether something a workflow names can reach the test suite through it, given a pattern matching
   * the name (src/repo/workflow-test-steps.ts, workflowFeedsTests). */
  workflowFeedsTests: (content: string, names: (text: string) => boolean) => boolean;
  /** Changed files whose content analyzeGitDelta proved cannot change how tests run
   * (GitDeltaAnalysis.referenceResolvedPaths); a workflow reading them does not block. */
  contentCleared?: ReadonlySet<string>;
  /** The caller has independently modeled this file's implicit effects (e.g. lockfile dependencies).
   * No explicit reader is then acceptable, but every potential reader must be readable and every
   * reader found must still resolve. Defaults to false. */
  allowNoReaders?: boolean;
  /** The target is a module whose importers are graph edges (a Svelte or Astro component, #585), so a file too
   * large to read hides at most a mention of its text, which only matters in a test. */
  targetIsModule?: boolean;
  /** No code in the repository runs a Worker (suiteMayRunWorkers is false), so a wrangler config with
   * no reader is outside the suite. */
  workerConfigsOutsideSuite?: boolean;
  /** Treat a reader that tooling loads implicitly (wrangler config, Dockerfile, `*.config.*`) as
   * unresolvable. Used for code: such a reader can run the file without anything naming it. */
  implicitReadersUnresolvable?: boolean;
  /** The file is gone at HEAD and the graph has shown nothing can still import it (ImpactAnalyzer's
   * resolveRemovedFile). Only a reader naming the file itself, not its directories, can observe its
   * absence, and finding none is not a gap; an unreadable file is skipped as in any other resolution. */
  removed?: boolean;
  /** Resolve a file the root test script runs directly (`node scripts/test-security.js`) to that phase
   * of the script instead of failing closed (ReferenceResolution.phases). Off by default: a caller
   * that does not run the returned phases must keep the fallback. */
  testPhases?: boolean;
}

export interface ReferenceResolution {
  /** Tests that name the file, directly or through a chain of non-code readers. */
  tests: string[];
  /** Graph code that names the file; its dependent tests are selected by the caller. */
  code: string[];
  /** Why the file cannot be narrowed; empty when it can. */
  unresolvable: string[];
  /** Each unresolvable reason with the readers leading to it, from the changed file to the file it was
   * found through. Every blocker of the level where the first one appeared is reported, not only the first,
   * so one run explains a fallback that used to take one fix per blocker to uncover (2026-11-05). */
  blockers: Array<{ reason: string; chain: string[] }>;
  /** Every reader found, for evidence. */
  readers: Array<{ path: string; kind: ReaderKind; via: string }>;
  /** Phases of the root test script, verbatim, that run a reader directly; the caller must run them.
   * Only produced with `testPhases`. */
  phases: string[];
}

/** Compiled sources a native extension build reads: C, C++, CUDA, HIP, Metal, assembly and Cython. */
export const NATIVE_SOURCE = /\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+|inl|ipp|tpp|cu|cuh|hip|cl|metal|s|S|asm|pyx|pxd|pxi|ispc)$/;

const PACKAGING_FILES = new Set(["pyproject.toml", "setup.py", "setup.cfg", "Cargo.toml"]);

/**
 * Whether `path` is a file that packages or builds a project (#573, #569). It names what goes into the
 * package - often just the project's own name, which is also its folder - and nothing about who uses it, so
 * it is never evidence that a search for readers is complete. A `setup.py` inside a regular package is a
 * module of that package (#460).
 */
function isPackagingFile(path: string, files: ReadonlySet<string>): boolean {
  const base = posix.basename(path);
  return PACKAGING_FILES.has(base) && !(base === "setup.py" && files.has(posix.join(posix.dirname(path), "__init__.py")));
}

const MAX_DEPTH = 5;
const MAX_TRANSITIVE_READERS = 50;
const LOCKFILES: ReadonlySet<string> = new Set(LOCKFILE_NAMES);
const TEST_LIFECYCLE = ["pretest", "test", "posttest", "prepare", "preinstall", "install", "postinstall"];
const UNIT_LIFECYCLE = ["preunit", "unit", "postunit", "prepare", "preinstall", "install", "postinstall"];
/** Non-code files that can run something or direct what code reads: shell and interpreter scripts,
 * structured manifests, and stylesheets whose static imports direct bundler reads. Only these are
 * followed to their own readers. */
export const DIRECTING_EXTENSIONS = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|py|rb|pl|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|css|scss|sass|less)$/i;

/** The DIRECTING_EXTENSIONS that run as programs, rather than hold data for one. */
const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|ps1|psm1|bat|cmd|py|rb|pl)$/i;

const EMPTY_SCRIPT_NAME = /(?:^|[\s"'=&|;(])(?=$|[\s"'&|;)])/;
const SCRIPT_LEFT_BOUNDARY = /[\s"'=&|;(]/;
const SCRIPT_RIGHT_BOUNDARY = /[\s"'&|;)]/;

/** Whether `body` mentions script `name` at a shell/command token boundary, without compiling a
 * fresh RegExp per candidate in nested loops. */
function scriptBodyNames(body: string, name: string): boolean {
  if (name.length === 0) return EMPTY_SCRIPT_NAME.test(body);
  let pos = body.indexOf(name);
  while (pos !== -1) {
    const end = pos + name.length;
    if ((pos === 0 || SCRIPT_LEFT_BOUNDARY.test(body[pos - 1]!))
      && (end === body.length || SCRIPT_RIGHT_BOUNDARY.test(body[end]!))) {
      return true;
    }
    pos = body.indexOf(name, pos + 1);
  }
  return false;
}

/** Script names reachable from `npm test`, or from the conventional `unit` fallback when no test script
 * exists, including lifecycle hooks and any script one of those bodies names. Over-inclusive by design:
 * a script name appearing anywhere in a reachable body is followed. */
export function testScriptClosure(scripts: Readonly<Record<string, string>>): Set<string> {
  const closure = new Set<string>();
  const scriptNames = Object.keys(scripts);
  const queue = (typeof scripts.test === "string" ? TEST_LIFECYCLE : typeof scripts.unit === "string" ? UNIT_LIFECYCLE : TEST_LIFECYCLE)
    .filter((name) => typeof scripts[name] === "string");
  for (let head = 0; head < queue.length; head++) {
    const name = queue[head]!;
    if (closure.has(name)) continue;
    closure.add(name);
    for (const hook of [`pre${name}`, `post${name}`]) if (typeof scripts[hook] === "string") queue.push(hook);
    const body = scripts[name] ?? "";
    for (const candidate of scriptNames) {
      if (!closure.has(candidate) && scriptBodyNames(body, candidate)) queue.push(candidate);
    }
  }
  return closure;
}

/** A workspace package as testReachableWorkspaceScripts reads it. */
export interface WorkspaceScripts {
  /** "." for the root. */
  dir: string;
  name?: string;
  scripts: Readonly<Record<string, string>>;
  /** Every dependency name of the manifest, of any field; those naming another workspace package count. */
  dependencies: readonly string[];
}

/** Turbo's task graph, from the root turbo.json: task name (or `pkg#task`) to what it depends on. */
export type TurboTasks = Readonly<Record<string, { dependsOn?: readonly string[] }>>;

const WORKSPACE_RUNNER = /\b(?:turbo|pnpm|npm|yarn|bun|lerna|nx)\b/;

/**
 * The bodies of the workspace scripts a test command can run (#504), or undefined when that cannot be
 * told and every script must count. A recursive test command (`pnpm -r test`, `turbo test`) runs each
 * package's test lifecycle, as the root's (testScriptClosure); a script or Turbo task the root's test
 * closure names (`turbo run test:unit`) runs in every package that has it; Turbo then runs what each
 * task `dependsOn`, `^task` in the package's workspace dependencies and `pkg#task` in that package.
 * Any other script (spotlight's website `dev: astro dev`) is not run by a test, so a dependency it names
 * reaches no test through it, the same rule the root's scripts already follow.
 *
 * Undefined, keeping every script: a root test-closure body that runs a workspace runner with a
 * variable, or a Turbo dependency on a package this does not know.
 */
export function testReachableWorkspaceScripts(packages: readonly WorkspaceScripts[], rootBodies: readonly string[], turbo?: TurboTasks): string[] | undefined {
  if (rootBodies.some((body) => body.includes("$") && WORKSPACE_RUNNER.test(body))) return undefined;
  const byName = new Map(packages.filter((pkg) => pkg.name).map((pkg) => [pkg.name!, pkg]));
  const root = packages.find((pkg) => pkg.dir === ".");
  const rootNamedCache = new Map<string, boolean>();
  const named = (name: string) => {
    let matched = rootNamedCache.get(name);
    if (matched === undefined) {
      matched = rootBodies.some((body) => scriptBodyNames(body, name));
      rootNamedCache.set(name, matched);
    }
    return matched;
  };
  const tasks = turbo ? Object.keys(turbo) : [];
  const packageScriptNames = new Map<WorkspaceScripts, string[]>();
  const queue: Array<[WorkspaceScripts, string]> = [];
  for (const pkg of packages) {
    const scriptNames = Object.keys(pkg.scripts);
    packageScriptNames.set(pkg, scriptNames);
    for (const name of testScriptClosure(pkg.scripts)) queue.push([pkg, name]);
    for (const name of scriptNames) if (named(name)) queue.push([pkg, name]);
    for (const task of tasks) {
      const hash = task.indexOf("#");
      const owner = hash === -1 ? undefined : task.slice(0, hash);
      const name = hash === -1 ? task : task.slice(hash + 1);
      if ((owner === undefined || owner === pkg.name || (owner === "//" && pkg.dir === ".")) && named(name)) queue.push([pkg, name]);
    }
  }
  const seen = new Set<string>();
  const bodies: string[] = [];
  for (let head = 0; head < queue.length; head++) {
    const [pkg, name] = queue[head]!;
    const key = `${pkg.dir}\0${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const body = pkg.scripts[name];
    if (typeof body === "string") {
      bodies.push(body);
      for (const hook of [`pre${name}`, `post${name}`]) if (typeof pkg.scripts[hook] === "string") queue.push([pkg, hook]);
      for (const other of packageScriptNames.get(pkg) ?? []) {
        if (other !== name && scriptBodyNames(body, other) && !seen.has(`${pkg.dir}\0${other}`)) queue.push([pkg, other]);
      }
    }
    if (!turbo) continue;
    for (const dependency of [...(turbo[name]?.dependsOn ?? []), ...(pkg.name ? turbo[`${pkg.name}#${name}`]?.dependsOn ?? [] : [])]) {
      if (dependency.startsWith("$")) continue;
      if (dependency.startsWith("^")) {
        for (const dep of pkg.dependencies) {
          const target = byName.get(dep);
          if (target && target !== pkg) queue.push([target, dependency.slice(1)]);
        }
      } else if (dependency.includes("#")) {
        const [owner, task] = [dependency.slice(0, dependency.indexOf("#")), dependency.slice(dependency.indexOf("#") + 1)];
        const target = owner === "//" ? root : byName.get(owner);
        if (!target) return undefined;
        queue.push([target, task]);
      } else {
        queue.push([pkg, dependency]);
      }
    }
  }
  return bodies;
}

const GLOB_CHARS = /[*?[\]{}]/;
const PATH_WORD = /^[A-Za-z0-9._\-/@+~*?[\]{}!,]+$/;

/**
 * Whether a script body names `target`, judged word by word (2026-10-28). The reference pattern alone
 * matched a test script that lists `ops/cloudflare/src/a.test.mjs` as naming every file under
 * `ops/cloudflare/`, because the directory is a prefix of the listed file - in one dogfood repository, whose
 * `test` script lists ~60 files, that made every data file under `scripts/` and `ops/` unresolvable.
 * A word that is a different concrete path names that file, not its directories. Anything the check
 * cannot read as a plain path or glob (inline code, variables, quotes inside a word) still counts as
 * naming the target whenever the reference pattern matches it.
 */
export function scriptNamesPath(body: string, target: string, pattern: RegExp, { ancestors = true, cwd = "" }: { ancestors?: boolean; cwd?: string } = {}): boolean {
  if (!pattern.test(body)) return false;
  const targetBase = posix.basename(target);
  const dirs: string[] = [];
  for (let dir = posix.dirname(target); ancestors && dir !== "." && dir !== "/"; dir = posix.dirname(dir)) dirs.push(dir);
  // A file name with an extension is the script's own directory's file (`vitest -c vitest.config.mts` in
  // apps/cli/package.json is apps/cli's config, not packages/alint's; 2026-11-05) unless the script runs
  // somewhere else: a `cd`, a workspace-wide run or a directory flag keeps any same-named file.
  const elsewhere = /(?:^|[\s;&|(])(?:cd|pushd)\s|--(?:dir|cwd|prefix|filter|recursive|workspaces?)\b|(?:^|\s)-[rC]\s|\b(?:turbo|nx|lerna)\b/.test(body);
  for (const raw of body.split(/\s+/)) {
    const word = raw.replace(/^["']+|["']+$/g, "");
    if (!word) continue;
    for (const candidate of word.includes("=") ? [word, word.slice(word.indexOf("=") + 1)] : [word]) {
      if (!candidate) continue;
      if (!PATH_WORD.test(candidate)) {
        if (pattern.test(candidate) || pattern.test(raw)) return true;
        continue;
      }
      if (candidate.startsWith("../") || candidate.startsWith("/") || candidate.startsWith("~")) {
        if (posix.basename(candidate) === targetBase || pattern.test(` ${candidate} `)) return true;
        continue;
      }
      const resolved = posix.normalize(posix.join(cwd || ".", candidate)).replace(TRAILING_SLASHES, "");
      if (GLOB_CHARS.test(candidate)) {
        // Character classes are widened to any character, so an unsupported class syntax can only
        // over-match. A glob naming a directory (`ops/*`) reaches the files inside it.
        const widened = widenCharacterClasses(resolved);
        if ([target, ...dirs].some((path) => matchesGlob(path, widened))) return true;
        continue;
      }
      if (resolved === target || dirs.includes(resolved)) return true;
      if (!candidate.includes("/") && ((candidate === targetBase && (elsewhere || !/\.[A-Za-z0-9]+$/.test(candidate))) || dirs.some((dir) => posix.basename(dir) === candidate))) return true;
    }
  }
  return false;
}

const CONTENT_PATH_WORD = /[A-Za-z0-9._\-/@+~*?{}[\]!,$]+/g;

/** `path.join(`, `posix.join(`, `os.path.join(`, `filepath.Join(`, `path.resolve(`. */
const PATH_JOIN_CALL = /\b(?:join|Join|resolve)\s*\(/g;
/** A string literal with no escape or substitution, so its text is exactly the string. */
const PLAIN_LITERAL = /^(["'`])([^"'`\\\n$]*)\1$/;
/** Arguments are scanned this far at most; a longer call is left as written. */
const MAX_JOIN_CALL = 1000;

interface CallArgument { start: number; end: number; literal?: string }
interface ParsedCall { args: CallArgument[]; end: number }

/** The arguments of the call whose `(` ends just before `start`, or undefined if it does not close. */
function callArguments(content: string, start: number): ParsedCall | undefined {
  const args: CallArgument[] = [];
  const limit = Math.min(content.length, start + MAX_JOIN_CALL);
  let depth = 0;
  let argStart = start;
  const finish = (end: number) => {
    const text = content.slice(argStart, end);
    const lead = text.length - text.trimStart().length;
    const trimmed = text.trim();
    if (trimmed) args.push({ start: argStart + lead, end: argStart + lead + trimmed.length, literal: PLAIN_LITERAL.exec(trimmed)?.[2] });
  };
  for (let i = start; i < limit; i++) {
    const char = content[i]!;
    if (char === '"' || char === "'" || char === "`") {
      // Skip the literal; an unclosed one leaves the call unfolded.
      let j = i + 1;
      while (j < limit && content[j] !== char) j += content[j] === "\\" ? 2 : 1;
      if (j >= limit) return undefined;
      i = j;
    } else if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      if (depth === 0) { if (char !== ")") return undefined; finish(i); return { args, end: i }; }
      depth--;
    } else if (char === "," && depth === 0) { finish(i); argStart = i + 1; }
  }
  return undefined;
}

/**
 * `content` with each run of adjacent string-literal arguments to a path-joining call written as the one
 * path they join to (2026-11-20). `path.join("ops", "cloudflare-d1", "gateway", "x.mjs")` names
 * `ops/cloudflare-d1/gateway/x.mjs`, but read word by word its bare `"cloudflare-d1"` named every file
 * under that directory: DentalPresence's scripts/test-security.js, which `npm test` runs, made every
 * change to ops/cloudflare-d1/staging-sync/plans.json - 23 of 29 migration commits - a full run.
 *
 * A run after a non-literal argument (`join(root, "ops", ...)`) is relative to a directory the content
 * does not name, so it is written behind a leading variable (`$base/ops/...`), which contentNamesPath
 * already reads as a path below an unknown directory. A run that ends at a directory still names
 * everything under it, and a single literal between variables (`join(root, "ops", name)`) is left bare,
 * so a dynamic path keeps the conservative answer.
 */
export function foldJoinedLiterals(content: string, bases?: ReadonlyMap<string, string>): string {
  if (!/\b(?:join|Join|resolve)\s*\(/.test(content)) return content;
  let folded = "";
  let last = 0;
  for (const call of content.matchAll(PATH_JOIN_CALL)) {
    const start = call.index + call[0].length;
    if (start < last) continue;
    const parsed = callArguments(content, start);
    if (!parsed) continue;
    const { args } = parsed;
    let from = 0;
    // A known directory first, then literals: one repository path, anchored at the root (`$repo/...`),
    // which names exactly that path instead of any directory of the same name (knownPathBases).
    const base = args[0] && args[0].literal === undefined ? bases?.get(content.slice(args[0].start, args[0].end)) : undefined;
    if (base !== undefined && args[1]?.literal !== undefined) {
      let j = 1;
      while (j + 1 < args.length && args[j + 1]!.literal !== undefined) j++;
      const literals = args.slice(1, j + 1).map((arg) => arg.literal!);
      // resolve() restarts at an absolute literal; the result is then not below the known directory.
      if (!(/^resolve/.test(call[0]) && literals.some((literal) => literal.startsWith("/")))) {
        const joined = posix.normalize(posix.join(base || ".", ...literals));
        if (!joined.startsWith("..") && !posix.isAbsolute(joined)) {
          folded += `${content.slice(last, args[0]!.start)}"$repo/${joined}"`;
          last = args[j]!.end;
          from = j + 1;
        }
      }
    }
    for (let i = from; i < args.length;) {
      if (args[i]!.literal === undefined) { i++; continue; }
      let j = i;
      while (j + 1 < args.length && args[j + 1]!.literal !== undefined) j++;
      if (j > i) {
        const joined = args.slice(i, j + 1).map((arg) => arg.literal!).filter(Boolean).join("/").replace(/\/{2,}/g, "/");
        const path = i > 0 && !joined.startsWith("/") ? `$base/${joined}` : joined;
        folded += `${content.slice(last, args[i]!.start)}"${path}"`;
        last = args[j]!.end;
      }
      i = j + 1;
    }
  }
  return folded + content.slice(last);
}

/** Keys whose list names files a tool skips: tsconfig and Vitest `exclude`, knip `ignore`, ESLint-style
 * `ignores` and `ignorePatterns`, Jest `testPathIgnorePatterns` and its siblings. */
const EXCLUSION_LOOKBACK = 4096;
const EXCLUSION_KEY = /^(?:ignored?|ignores|excluded?|excludes|ignorePatterns|\w*PathIgnorePatterns)$/;

/**
 * Whether the word at `index` is an element of a bracketed list assigned to an exclusion key
 * (`exclude: [...]`, `"exclude": [...]`, `ignores = [...]`) (2026-11-05). A tool never reads what its
 * own ignore list excludes, yet each such glob counted as a reader: on LobeHub, knip's
 * `ignore: ['scripts/**']`, alint's `ignores = ["**\/fixtures/**"]` and a Vitest `exclude` named every
 * data file of a migration under scripts/, and each change to one ran the full suite. YAML block lists
 * and anything not directly inside such a list keep the conservative answer.
 */
function inExclusionList(content: string, index: number): boolean {
  // Closers seen so far, so a balanced `{x,}` or `[!d]` in an earlier glob of the same list is skipped.
  const open: Record<string, number> = { "[": 0, "{": 0, "(": 0 };
  const opener: Record<string, string> = { "]": "[", "}": "{", ")": "(" };
  // Bounded (2026-11-15): scanning back to the start for every matching word was quadratic in large
  // JSON files. A list opened further back than this is not recognised, so the word still counts as a
  // reference, the conservative answer.
  const stop = Math.max(0, index - EXCLUSION_LOOKBACK);
  for (let i = index - 1; i >= stop; i--) {
    const char = content[i]!;
    if (char in opener) { open[opener[char]!]!++; continue; }
    if (!(char in open)) continue;
    if (open[char]! > 0) { open[char]!--; continue; }
    // The innermost unclosed bracket: a list, or an object or call the word sits directly inside.
    if (char !== "[") return false;
    const key = /["']?([A-Za-z_$][\w$]*)["']?\s*[:=]\s*$/.exec(content.slice(Math.max(0, i - 80), i));
    return key !== null && EXCLUSION_KEY.test(key[1]!);
  }
  return false;
}

/**
 * Whether code in `readerPath` could be naming `target` by its bare file name: it sits in the target's
 * directory, or its text names one of the target's directories as a word (`"hotfixWorkflow"`,
 * `scripts/`), which is how code elsewhere would reach that directory to run or read a file there. Only
 * applied to a reader of a reader (`ancestors` false): 2026-11-06, a LobeHub root package.json edit
 * reached scripts/hotfixWorkflow/index.ts, and every code file in the repository containing the word
 * `index.ts` became a further reader until the 50-reader limit forced the full suite. Non-code readers
 * (shell scripts, workflow and tool configuration) set their working directory in ways not modelled
 * here, so they still count on the bare name.
 */
const DIR_LEFT_BOUNDARY = /["'`/\s(]/;
const DIR_RIGHT_BOUNDARY = /["'`/\s),]/;

/** Whether `content` names directory segment `name` at a path/string/whitespace boundary. Every
 * line terminator (`\n`, `\r`, `\u2028`, `\u2029`) is in `\s`, so this matches the multiline
 * `(?:^|["'`/\s(])<name>(?=$|["'`/\s),])` pattern without compiling a RegExp per segment. */
function contentNamesDirectorySegment(content: string, name: string): boolean {
  let pos = content.indexOf(name);
  while (pos !== -1) {
    const end = pos + name.length;
    if ((pos === 0 || DIR_LEFT_BOUNDARY.test(content[pos - 1]!))
      && (end === content.length || DIR_RIGHT_BOUNDARY.test(content[end]!))) {
      return true;
    }
    pos = content.indexOf(name, pos + 1);
  }
  return false;
}

function namesDirectoryOf(content: string, readerPath: string, target: string): boolean {
  if (!/\.[cm]?[jt]sx?$/.test(readerPath)) return true;
  const dir = posix.dirname(target);
  if (dir === "." || posix.dirname(readerPath) === dir) return true;
  const names = dir.split("/").filter(Boolean);
  return names.some((name) => contentNamesDirectorySegment(content, name));
}

/**
 * Whether `content`, read from `readerPath`, names `target` (or, with `ancestors`, one of its
 * directories), once each matching word is read as a whole path (2026-10-28). The reference pattern
 * matches on the basename, so every `wrangler.jsonc` with `"main": "./src/index.js"` named every
 * `src/index.js` in the repository, and `ops/cloudflare/src/a.js` named `ops/cloudflare/src/b.json` by
 * sharing its directory. A word that resolves - from the reader's directory or the repository root - to
 * a different file names that file, and a glob names only what it matches (2026-11-04). Bare names and
 * variables inside a path keep the conservative answer.
 */
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * JavaScript and TypeScript with every comment blanked out, length and line breaks kept (2026-11-23).
 *
 * WHY. A comment executes nothing, so a path named only in one is not read by the file. DentalPresence's
 * route-cache-policy.ts and write-freeze.ts say "see ... in ops/cloudflare/src/index.js" in comments, and
 * since much of the app imports them, every change to index.js selected about 190 tests: 3,030 test
 * selections over 16 narrowed runs. Dockerfile and workflow comments were already ignored the same way.
 *
 * HOW. Comment ranges come from TypeScript's parser, so `//` inside a string, a template literal or a regular
 * expression is never mistaken for a comment. Only trivia before or after a syntax node is blanked; a comment
 * the walk does not reach stays, which can only keep a reader. Triple-slash directives (`/// <reference path>`)
 * are loaded by the compiler and stay.
 */
export function withoutCodeComments(content: string, path: string): string {
  const kind = /\.tsx$/i.test(path) ? ts.ScriptKind.TSX : /\.jsx$/i.test(path) ? ts.ScriptKind.JSX : /\.[cm]?ts$/i.test(path) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, false, kind);
  const ranges = new Map<number, number>();
  const collect = (list: ts.CommentRange[] | undefined) => {
    for (const range of list ?? []) {
      if (/^\/\/\/\s*<(?:reference|amd-)/.test(content.slice(range.pos, range.end))) continue;
      ranges.set(range.pos, range.end);
    }
  };
  const visit = (node: ts.Node) => {
    collect(ts.getLeadingCommentRanges(content, node.getFullStart()));
    collect(ts.getTrailingCommentRanges(content, node.getEnd()));
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (ranges.size === 0) return content;
  let out = "";
  let from = 0;
  for (const [pos, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (pos < from) continue;
    out += content.slice(from, pos) + content.slice(pos, end).replace(/[^\r\n]/g, " ");
    from = end;
  }
  return out + content.slice(from);
}

/**
 * Directories a script's path variables name, worked out from the script's own location (2026-11-23).
 *
 * WHY. `path.join(root, "src")` was read as a bare `"src"`, which names every directory called src: in
 * DentalPresence, scripts/test-security.js walks the repository's src/, and because `npm test` runs it, every
 * change under ops/cloudflare/src/ ran the full suite. Its `root` is `path.resolve(__dirname, "..")`, which
 * says exactly which directory it is.
 *
 * WHAT. The values of `__dirname`, `import.meta.dirname`, and each top-level `const` whose initializer is built
 * only from those, `fileURLToPath(new URL(literal, import.meta.url))`, `dirname(fileURLToPath(import.meta.url))`
 * and `join`/`resolve`/`dirname` of a known directory with string literals: repository-relative, `""` for the
 * root. A name counts only when it is the file's single binding of that name, so no parameter, inner variable
 * or reassignment can shadow it. `process.cwd()`, environment variables and anything else stay unknown, and a
 * join on an unknown base keeps the conservative reading.
 */
export function knownPathBases(content: string, readerPath: string): Map<string, string> {
  if (!/\b(?:__dirname|import\.meta)\b/.test(content)) {
    const readerDir = posix.dirname(readerPath) === "." ? "" : posix.dirname(readerPath);
    return new Map<string, string>([["import.meta.dirname", readerDir]]);
  }
  const source = ts.createSourceFile(readerPath, content, ts.ScriptTarget.Latest, false, /\.[cm]?tsx?$/i.test(readerPath) ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  return pathBaseEvaluator(source, readerPath).known;
}

const pathLiteral = (node: ts.Expression) => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;
const isImportMetaUrl = (node: ts.Expression) => ts.isPropertyAccessExpression(node) && node.name.text === "url" && ts.isMetaProperty(node.expression);

function relativeImportUrl(node: ts.Expression): string | undefined {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "URL"
    || node.arguments?.length !== 2 || !isImportMetaUrl(node.arguments[1]!)) return undefined;
  const path = pathLiteral(node.arguments[0]!);
  return path === undefined || path.startsWith("/") || /^[a-z]+:/i.test(path) ? undefined : path;
}

/** knownPathBases over a parsed file, with the evaluator it uses, so a caller can evaluate one path
 * expression of that file (`join(ROOT, "src", "cli.ts")` in a spawn's arguments) by the same rules. */
export function pathBaseEvaluator(source: ts.SourceFile, readerPath: string): { known: Map<string, string>; evaluate: (node: ts.Expression) => string | undefined } {
  const readerDir = posix.dirname(readerPath) === "." ? "" : posix.dirname(readerPath);
  const known = new Map<string, string>([["import.meta.dirname", readerDir]]);
  const bindings = new Map<string, number>();
  const bind = (name: ts.BindingName | ts.Identifier | undefined) => {
    if (!name) return;
    if (ts.isIdentifier(name)) bindings.set(name.text, (bindings.get(name.text) ?? 0) + 1);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bind(element.name);
  };
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) bind(node.name);
    else if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassDeclaration(node)) && node.name) bind(node.name);
    else if (ts.isImportClause(node) || ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) bind(node.name);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(node.left)) {
      bindings.set(node.left.text, 2); // reassigned: never trusted
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // CommonJS's own __dirname, unless the file declares one (the ESM idiom), which is then judged like any const.
  if (!bindings.has("__dirname")) known.set("__dirname", readerDir);

  const callee = (node: ts.CallExpression) => ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
  const inside = (path: string) => {
    const normal = posix.normalize(path || ".");
    if (normal.startsWith("..") || posix.isAbsolute(normal)) return undefined;
    const trimmed = normal.replace(TRAILING_SLASHES, "");
    return trimmed === "." || trimmed === "" ? "" : trimmed;
  };
  const evaluate = (node: ts.Expression): string | undefined => {
    if (ts.isParenthesizedExpression(node)) return evaluate(node.expression);
    if (ts.isIdentifier(node)) return known.get(node.text);
    if (ts.isPropertyAccessExpression(node) && node.name.text === "dirname" && ts.isMetaProperty(node.expression)) return readerDir;
    if (!ts.isCallExpression(node)) return undefined;
    const name = callee(node);
    const [first, ...rest] = node.arguments;
    if (!first) return undefined;
    // fileURLToPath(new URL("..", import.meta.url)): resolved against this file's URL.
    if (name === "fileURLToPath" && node.arguments.length === 1) {
      const relative = relativeImportUrl(first);
      return relative === undefined ? undefined : inside(posix.join(readerDir || ".", relative));
    }
    if (name === "dirname" && node.arguments.length === 1) {
      // dirname(fileURLToPath(import.meta.url)) is this file's directory.
      if (ts.isCallExpression(first) && callee(first) === "fileURLToPath" && first.arguments.length === 1 && isImportMetaUrl(first.arguments[0]!)) return readerDir;
      const dir = evaluate(first);
      return dir === undefined || dir === "" ? undefined : inside(posix.dirname(dir));
    }
    if (name === "join" || name === "resolve") {
      const base = evaluate(first);
      const parts = rest.map(pathLiteral);
      if (base === undefined || parts.some((part) => part === undefined || part.startsWith("/"))) return undefined;
      return inside(posix.join(base || ".", ...(parts as string[])));
    }
    return undefined;
  };

  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer || bindings.get(declaration.name.text) !== 1) continue;
      const value = evaluate(declaration.initializer);
      if (value !== undefined) known.set(declaration.name.text, value);
    }
  }
  return { known, evaluate };
}

export function contentNamesPath(
  content: string,
  readerPath: string,
  target: string,
  pattern: RegExp,
  ancestors: boolean,
  readGlobs = true,
  /** Known bases from the containing source when `content` is one call rather than the whole file. */
  bases?: ReadonlyMap<string, string>,
): boolean {
  if (!pattern.test(content)) return false;
  // A script that names the path only in comments does not read it.
  const script = SCRIPT_FILE.test(readerPath);
  if (script) {
    content = withoutCodeComments(content, readerPath);
    if (!pattern.test(content)) return false;
  }
  // Every path a join folds to was spelled out by its parts, so the raw test above stays a valid filter.
  content = foldJoinedLiterals(content, script ? (bases ?? knownPathBases(content, readerPath)) : undefined);
  const dirs: string[] = [];
  for (let dir = posix.dirname(target); ancestors && dir !== "." && dir !== "/"; dir = posix.dirname(dir)) dirs.push(dir);
  const names = [target, ...dirs];
  const readerDir = posix.dirname(readerPath);
  let namesTargetDir: boolean | undefined;
  for (const match of content.matchAll(CONTENT_PATH_WORD)) {
    let word = withoutTrailingPunctuation(match[0]);
    // Judged with the characters around it, so a bare directory name in prose (`the overlay packages,`
    // in a workflow comment) does not count, as the reference pattern intends (2026-11-04).
    if (!pattern.test(content.slice(Math.max(0, match.index - 1), match.index + word.length + 1))) continue;
    if (inExclusionList(content, match.index)) continue;
    // A join on a directory the script names exactly (knownPathBases): this repository path and no other.
    const anchored = /^\$repo\/(.*)$/.exec(word);
    if (anchored) {
      const rest = anchored[1]!.replace(TRAILING_SLASHES, "");
      if (rest === "" || rest === ".") return true;
      if (/[*?{}[\]!$]/.test(rest)) {
        if (!readGlobs) continue;
        if (names.some((name) => matchesGlob(name, widenCharacterClasses(rest)))) return true;
        continue;
      }
      if (names.includes(posix.normalize(rest))) return true;
      continue;
    }
    // A leading variable is a directory the content does not name (`$GITHUB_ACTION_PATH/../../scripts/x.sh`
    // names `scripts/x.sh` somewhere, not the repository's `scripts/`), so the rest is a path relative to
    // an unknown directory (2026-11-04: a LobeHub composite action blocked every changed file under scripts/).
    const variable = /^\$(?:\{[\w.]+\}|\w+)\/(.+)$/.exec(word);
    if (variable && !/[*?{}[\]!$]/.test(variable[1]!)) {
      const rest = variable[1]!.replace(/^(?:\.\.?\/)+/, "").replace(TRAILING_SLASHES, "");
      if (names.some((name) => name === rest || name.endsWith(`/${rest}`) || rest.endsWith(`/${name}`))) return true;
      continue;
    }
    if (!word.includes("/") && !/[!$]/.test(word) && !ancestors && !(namesTargetDir ??= namesDirectoryOf(content, readerPath, target))) continue;
    if (!word.includes("/") || /[!$]/.test(word)) return true;
    if (/[*?{}[\]]/.test(word)) {
      if (!readGlobs) continue;
      if (word.startsWith("../")) return true;
      // A glob names what it matches, from the reader's directory, the root, or any directory below the
      // root; `packages/sdk/**` in a workflow's `paths` filter does not name `packages/database/`.
      word = bracketClassesAsAnyCharacter(word).replace(/^\/+/, "");
      const globs = word.startsWith("./") ? [posix.join(readerDir, word), word.slice(2)] : [word, posix.join(readerDir, word), `**/${word}`];
      if (names.some((name) => globs.some((glob) => matchesGlob(name, glob)))) return true;
      continue;
    }
    const trimmed = word.replace(TRAILING_SLASHES, "");
    const resolved = [posix.normalize(posix.join(readerDir, trimmed))];
    if (!trimmed.startsWith("../")) resolved.push(posix.normalize(trimmed.replace(/^\/+/, "")));
    if (resolved.some((path) => names.includes(path))) return true;
    if (trimmed.startsWith(".")) continue;
    // Relative to an unknown working directory, or an absolute path: any suffix relation counts.
    if (names.some((name) => name === trimmed || name.endsWith(`/${trimmed}`) || trimmed.endsWith(`/${name}`))) return true;
  }
  return false;
}

/** Calls that list a directory's contents, in the languages Core analyses and the scripts tests run. */
const DIRECTORY_WALK = /\b(?:readdir(?:Sync)?|readDir(?:Sync)?|expandGlob(?:Sync)?|opendir(?:Sync)?|globSync|glob|fastGlob|fg|globby|walk(?:Sync)?|scandir|listdir|iterdir|rglob|WalkDir|Walk|ReadDir|Files\.(?:walk|list|find)|listFiles)\s*\(/;
const DIRECTORY_WALK_CALL = new RegExp(DIRECTORY_WALK.source, "g");
const NODE_DIRECTORY_LIST_NAMES = new Set(["readdir", "readdirSync", "opendir", "opendirSync", "readDir", "readDirSync"]);
const NODE_DIRECTORY_GLOB_NAMES = new Set(["glob", "globSync", "fastGlob", "fg", "globby"]);

interface DirectoryWalkerCall { arguments: string; filters: string[] }

/**
 * The path-bearing arguments and immediate `Array#filter` predicates for each directory walk.
 *
 * It is tempting to scan a whole test after finding one `readdir`, but a test can also mention an
 * unrelated fixture elsewhere. That made Sentry's directory tests select packages their walk never
 * visits (#369). Keeping each call's input separate means a path only counts when it is actually an
 * input to that walk. Unknown chained operations stay conservative: only literal filter forms narrow.
 */
function directoryWalkerCalls(content: string): DirectoryWalkerCall[] {
  const calls: DirectoryWalkerCall[] = [];
  for (const match of content.matchAll(DIRECTORY_WALK_CALL)) {
    const parsed = callArguments(content, match.index + match[0].length);
    if (!parsed || parsed.args.length === 0) continue;
    const first = parsed.args[0]!;
    const last = parsed.args[parsed.args.length - 1]!;
    calls.push({ arguments: content.slice(first.start, last.end), filters: directoryWalkerFilters(content, parsed.end + 1) });
  }
  return calls;
}

/** A directly chained filter still sees the names returned by the walk. */
function directoryWalkerFilters(content: string, cursor: number): string[] {
  const filters: string[] = [];
  for (;;) {
    const chain = /^\s*(?:\?\.|\.)\s*filter\s*\(/.exec(content.slice(cursor));
    if (!chain) break;
    const predicate = callArguments(content, cursor + chain[0].length);
    if (!predicate) break;
    filters.push(content.slice(cursor + chain[0].length, predicate.end));
    cursor = predicate.end + 1;
  }
  return filters;
}

const ENDS_WITH_FILTER = /(?:!\s*)?[\w$.]+\s*\.\s*endsWith\s*\(\s*(["'`])([^"'`\\\n$]*)\1\s*\)/g;
const GLOB_FILTER = /(?:minimatch|isMatch|matchesGlob|micromatch\.isMatch)\s*\(\s*[^,]+,\s*(["'`])([^"'`\\\n$]*)\1/g;

/** Whether the static suffix/glob predicates immediately chained to a walk admit this path. */
function directoryFiltersAllow(path: string, filters: readonly string[]): boolean {
  const basename = posix.basename(path);
  for (const filter of filters) {
    const positives: ((candidate: string) => boolean)[] = [];
    const negatives: ((candidate: string) => boolean)[] = [];
    for (const match of filter.matchAll(ENDS_WITH_FILTER)) {
      const suffix = match[2]!;
      const predicate = (candidate: string) => candidate.endsWith(suffix);
      (match[0]!.trimStart().startsWith("!") ? negatives : positives).push(predicate);
    }
    for (const match of filter.matchAll(GLOB_FILTER)) {
      const glob = match[2]!;
      const predicate = (candidate: string) => matchesGlob(candidate, glob);
      positives.push(predicate);
    }
    if (negatives.some(predicate => predicate(basename) || predicate(path))) return false;
    // `a.endsWith(".ts") || a.endsWith(".tsx")` is the usual shape. Treating an unfamiliar compound
    // predicate as an OR can only retain an extra test, while rejecting a known non-match is precise.
    if (positives.length && !positives.some(predicate => predicate(basename) || predicate(path))) return false;
  }
  return true;
}

/** Whether `content` calls a directory-listing API; callers pre-filter tests with it once per analysis. */
export function listsDirectories(content: string | undefined): boolean {
  return content !== undefined && DIRECTORY_WALK.test(content);
}

/**
 * Tests that list a directory containing `filePath` (2026-11-04). The CI replay's one miss: a commit
 * added `scripts/ci-reproduction.ts`, and a test that reads every file under `scripts/` failed. Nothing
 * imports a new script, so the graph selected nothing for it, and no fallback said so. A test that calls a
 * directory-listing API and names one of the file's ancestor directories now counts as reading it.
 * Additive only: it never narrows a selection. A walk that starts at the repository root without naming
 * a directory is still invisible here (repositoryListing covers it), as in resolveFileReferences.
 */
export function directoryWalkers(filePath: string, tests: readonly string[], read: (path: string) => string | undefined): string[] {
  const pattern = referencePattern(referenceTokens(filePath));
  return tests.filter((test) => {
    const content = read(test);
    if (!listsDirectories(content)) return false;
    // Comments must not fabricate a directory reader, but keep the original file's known path bases so
    // `readdirSync(join(root, "scripts"))` remains anchored at exactly that repository directory.
    const script = SCRIPT_FILE.test(test);
    const walkerContent = script ? withoutCodeComments(content!, test) : content!;
    const bases = script ? knownPathBases(walkerContent, test) : undefined;
    return directoryWalkerCalls(walkerContent).some((walk) =>
      // A walk over a variable (`readdirSync(current)` in a helper called with each of
      // `["src/git", "src/repo"]`) cannot name its directory in its own arguments. Core's
      // repo-agnostic-engine test was skipped that way (2026-12-18): then a directory the test names
      // anywhere counts. A walk with a literal path keeps the narrow #369 rule.
      contentNamesPath(/[\x22\x27\x60]/.test(walk.arguments) ? walk.arguments : walkerContent, test, filePath, pattern, true, true, bases)
      && directoryFiltersAllow(filePath, walk.filters),
    );
  });
}

const ARRAY_ITERATORS = new Set(["every", "filter", "find", "flatMap", "forEach", "map", "some"]);

/**
 * The paths an expression in a script can name: a path pathBaseEvaluator knows, a literal, a `const` in any
 * scope, `join`/`resolve` of those, and the variable of a loop over an array of them (`for (const dir of DIRS)`,
 * `DIRS.flatMap((dir) => ...)`). Names resolve lexically, so a parameter or `let` that shadows a constant
 * stays unknown. Unknown parts give no path, so `join(callerRoot, "src")` names nothing.
 */
function staticPaths(source: ts.SourceFile, path: string): { paths: (node: ts.Expression) => string[]; elements: (node: ts.Expression) => string[] } {
  const { evaluate } = pathBaseEvaluator(source, path);
  const resolving = new Set<ts.Node>();
  const unwrap = (node: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? unwrap(node.expression) : node;
  const names = (binding: ts.BindingName | undefined, name: string): boolean => binding !== undefined && (ts.isIdentifier(binding)
    ? binding.text === name : binding.elements.some((element) => !ts.isOmittedExpression(element) && names(element.name, name)));
  const declared = (list: ts.VariableDeclarationList, name: string) => list.declarations.find((declaration) => names(declaration.name, name));
  /** The nearest declaration of a name; "other" when it is one whose value is not followed. */
  const declarationOf = (id: ts.Identifier): ts.VariableDeclaration | ts.ParameterDeclaration | "other" | undefined => {
    for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
      let found: ts.VariableDeclaration | ts.ParameterDeclaration | undefined;
      if (ts.isFunctionLike(scope)) found = scope.parameters.find((parameter) => names(parameter.name, id.text));
      else if (ts.isForOfStatement(scope) || ts.isForInStatement(scope) || ts.isForStatement(scope)) {
        if (scope.initializer && ts.isVariableDeclarationList(scope.initializer)) found = declared(scope.initializer, id.text);
      } else if (ts.isCatchClause(scope)) {
        if (names(scope.variableDeclaration?.name, id.text)) return "other";
      } else if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseOrDefaultClause(scope)) {
        for (const statement of scope.statements) {
          if (ts.isVariableStatement(statement)) found ??= declared(statement.declarationList, id.text);
          else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name?.text === id.text) return "other";
        }
      }
      if (found) return ts.isIdentifier(found.name) ? found : "other";
    }
    return undefined;
  };
  const follow = (id: ts.Identifier, loopVariable: boolean): string[] => {
    const declaration = declarationOf(id);
    if (!declaration || declaration === "other" || resolving.has(declaration)) return [];
    resolving.add(declaration);
    try {
      if (ts.isParameter(declaration)) {
        const callback = declaration.parent;
        const call = callback.parent;
        return loopVariable && callback.parameters[0] === declaration && ts.isCallExpression(call) && call.arguments[0] === callback
          && ts.isPropertyAccessExpression(call.expression) && ARRAY_ITERATORS.has(call.expression.name.text) ? elements(call.expression.expression) : [];
      }
      const list = declaration.parent;
      if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const)) return [];
      if (ts.isForOfStatement(list.parent)) return loopVariable ? elements(list.parent.expression) : [];
      return !declaration.initializer ? [] : loopVariable ? paths(declaration.initializer) : elements(declaration.initializer);
    } finally { resolving.delete(declaration); }
  };
  const paths = (wrapped: ts.Expression): string[] => {
    const node = unwrap(wrapped);
    const relativeUrl = relativeImportUrl(node);
    if (relativeUrl !== undefined) return [posix.join(posix.dirname(path), relativeUrl)];
    const value = pathLiteral(node) ?? evaluate(node);
    if (value !== undefined) return [value];
    if (ts.isIdentifier(node)) return follow(node, true);
    if (!ts.isCallExpression(node) || !node.arguments.length) return [];
    const name = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
    if (name !== "join" && name !== "resolve") return [];
    const [first, ...rest] = node.arguments;
    return rest.reduce((bases, part) => {
      const parts = paths(part).filter((candidate) => !candidate.startsWith("/"));
      return bases.flatMap((base) => parts.map((candidate) => posix.join(base || ".", candidate)));
    }, paths(first!));
  };
  const elements = (wrapped: ts.Expression): string[] => {
    const node = unwrap(wrapped);
    if (ts.isIdentifier(node)) return follow(node, false);
    return ts.isArrayLiteralExpression(node) ? node.elements.flatMap((element) => ts.isSpreadElement(element) ? elements(element.expression) : paths(element)) : [];
  };
  return { paths, elements };
}

/** Changes under statically named directories listed by a JavaScript or TypeScript helper (#547). */
export function helperDirectoryChanges(path: string, content: string | undefined, changes: readonly string[]): string[] {
  if (!SCRIPT_FILE.test(path) || content === undefined || !listsDirectories(content)) return [];
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const { paths, elements } = staticPaths(source, path);
  const callName = (node: ts.CallExpression) => ts.isIdentifier(node.expression) ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
  const listsParameter = (fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression): boolean => {
    const parameter = fn.parameters[0]?.name;
    if (!fn.body || !parameter || !ts.isIdentifier(parameter)) return false;
    const visit = (node: ts.Node): true | undefined => {
      if (ts.isFunctionLike(node)) return undefined;
      if (ts.isCallExpression(node) && NODE_DIRECTORY_LIST_NAMES.has(callName(node))) {
        const first = node.arguments[0];
        if (first && ts.isIdentifier(first) && first.text === parameter.text) return true;
      }
      return ts.forEachChild(node, visit);
    };
    return visit(fn.body) === true;
  };
  const walkers = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && listsParameter(statement)) walkers.add(statement.name.text);
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        && listsParameter(initializer)) walkers.add(name.text);
    }
  }

  const matched = new Set<string>();
  const matchCall = (node: ts.CallExpression): void => {
    const name = callName(node);
    const glob = NODE_DIRECTORY_GLOB_NAMES.has(name);
    const wrapper = ts.isIdentifier(node.expression) && walkers.has(name);
    const first = node.arguments[0];
    if (!first) return;
    // Caller-dependent expressions cannot establish a repository path for a helper.
    let values: string[];
    if (glob) values = globPatterns(first, node.arguments[1]);
    else if (wrapper || NODE_DIRECTORY_LIST_NAMES.has(name)) values = paths(first);
    // `DIRS.flatMap(collect)` calls the walker with each element.
    else if (ARRAY_ITERATORS.has(name) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(first) && walkers.has(first.text)) values = elements(node.expression.expression);
    else return;
    const filters = directoryWalkerFilters(content, node.end);
    for (const value of new Set(values)) {
      if (!value || posix.isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.includes("\\")) continue;
      const directory = posix.normalize(value).replace(TRAILING_SLASHES, "");
      if (directory === "." || directory === ".." || directory.startsWith("../")) continue;
      if (glob && /[*?{\[]/.test(directory.split("/")[0]!)) continue;
      for (const change of changes) {
        const matches = glob ? matchesGlob(change, directory) : change.startsWith(`${directory}/`);
        if (matches && directoryFiltersAllow(change, filters)) matched.add(change);
      }
    }
  };
  /** A glob's patterns, below its `cwd` option when that names a directory. */
  const globPatterns = (first: ts.Expression, options: ts.Expression | undefined): string[] => {
    const patterns = [...paths(first), ...elements(first)].filter((pattern) => pattern && !pattern.startsWith("!"));
    const cwd = options && ts.isObjectLiteralExpression(options) ? options.properties.find((property) => property.name?.getText(source) === "cwd") : undefined;
    const bases = cwd && ts.isPropertyAssignment(cwd) ? paths(cwd.initializer) : cwd && ts.isShorthandPropertyAssignment(cwd) ? paths(cwd.name) : [];
    return bases.length ? bases.flatMap((base) => patterns.map((pattern) => posix.isAbsolute(pattern) ? pattern : posix.join(base || ".", pattern))) : patterns;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) matchCall(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...matched];
}

/** Calls that read a file's bytes, in the languages Core analyses. A helper that wraps one
 * (`const source = (p) => readFile(p, "utf8")`) still puts the call in the test's content. */
const FILE_READ = /\b(?:readFile(?:Sync)?|readTextFile(?:Sync)?|createReadStream|read_text|read_bytes|ReadFile|readString|readAllLines|readAllBytes)\s*\(/;

/** Whether `content` calls a file-reading API; callers pre-filter tests with it once per analysis. */
export function readsFiles(content: string | undefined, path?: string): boolean {
  return content !== undefined && (FILE_READ.test(content) || (path?.endsWith(".py") === true && /\bopen\s*\(/.test(content)));
}

/**
 * Tests that read `filePath`, a code file, as text (2026-11-28). The dogfood record's first miss: a
 * DentalPresence commit changed `src/lib/index/public-profiles.ts`, and a guard test that does
 * `readFile("src/lib/index/public-profiles.ts")` and matches the source against a pattern failed. It never
 * imports the file, so the graph had no edge, and code files are not resolved by reference the way data
 * files are. A test that calls a file-reading API and names the file's own path now counts as reading it.
 * Only the path and basename count, not ancestor directories: reading a directory's files means listing it,
 * which directoryWalkers covers. Additive only: it never narrows a selection.
 */
export function sourceTextReaders(filePath: string, tests: readonly string[], read: (path: string) => string | undefined): string[] {
  const pattern = referencePattern(referenceTokens(filePath, { ancestors: false }));
  return tests.filter((test) => {
    const content = read(test);
    return readsFiles(content, test) && contentNamesPath(content!, test, filePath, pattern, false);
  });
}

/** Directory-listing calls whose first argument is the directory (globs take a pattern instead). */
const DIRECTORY_LIST_NAMES = new Set([...NODE_DIRECTORY_LIST_NAMES, "walk", "walkSync", "listFiles", "scandir"]);
// Quotes as \x22 \x27 \x60: a raw quote in a regex literal reads as an open string to source scanners.
const REPOSITORY_LISTING_HINT = /\bls-files\b|\bgit\b[\s\x22\x27\x60,[\]]+grep\b|\b(?:readdir|readDir|opendir|walk|listFiles|scandir)\w*\s*\(/;
const GIT_GREP_COMMAND = /^git\s+(?:-C\s+\S+\s+)?grep(?:\s|$)/;
const GIT_LS_FILES_COMMAND = /^git\s+(?:-C\s+\S+\s+)?ls-files(?:\s|$)/;

/**
 * Tests that read the whole repository (DiffCI/core#363 finding 4, 2026-12-18). QM's `test/qm-brand.test.ts`
 * reads the content of every `git ls-files` path and fails on a legacy product name, so any change can break
 * it, and DiffCI never selected it. A file list taken from `git ls-files` (or `git grep`, which reads them),
 * or a directory walk that starts at the repository root (`readdirSync(ROOT, { recursive: true })`, a local
 * walker called with ROOT, `process.cwd()` or `"."`; ROOT as knownPathBases evaluates it), names no
 * directory, so directoryWalkers could never tie it to a changed path.
 *
 * "contents" when the test also calls a file-reading API (or uses `git grep`): it depends on every file.
 * "names" when it only lists them: only additions, deletions and renames change what it sees. Undefined
 * otherwise. Conservative: any `ls-files` counts as the whole repository (a pathspec is not read), and any
 * file read in the test counts as reading the listed files.
 */
export function repositoryListing(content: string | undefined, testPath: string): "contents" | "names" | undefined {
  if (content === undefined || !SCRIPT_FILE.test(testPath) || !REPOSITORY_LISTING_HINT.test(content)) return undefined;
  const code = withoutCodeComments(content, testPath);
  const kind = /\.tsx$/i.test(testPath) ? ts.ScriptKind.TSX : /\.jsx$/i.test(testPath) ? ts.ScriptKind.JSX : /\.[cm]?ts$/i.test(testPath) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(testPath, code, ts.ScriptTarget.Latest, true, kind);
  // Whole strings only: a fixture's source text that mentions `git ls-files` inside a longer string runs nothing.
  const strings = new Set<string>();
  const gather = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) strings.add(node.text.trim());
    ts.forEachChild(node, gather);
  };
  gather(source);
  const runsGitCommand = (sub: string, pattern: RegExp) => {
    if (strings.has("git") && strings.has(sub)) return true;
    for (const text of strings) if (pattern.test(text)) return true;
    return false;
  };
  if (runsGitCommand("grep", GIT_GREP_COMMAND)) return "contents";
  let lists = runsGitCommand("ls-files", GIT_LS_FILES_COMMAND);
  if (!lists) {
    const { evaluate } = pathBaseEvaluator(source, testPath);
    const callee = (node: ts.CallExpression) => ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined;
    // Local functions that list a directory: `function walk(dir) { for (const e of readdirSync(dir)) ... }`.
    const walkers = new Set(DIRECTORY_LIST_NAMES);
    const listsInside = (node: ts.Node): boolean => {
      let found = false;
      const visit = (child: ts.Node) => {
        if (found) return;
        if (ts.isCallExpression(child) && DIRECTORY_LIST_NAMES.has(callee(child) ?? "")) found = true;
        else ts.forEachChild(child, visit);
      };
      visit(node);
      return found;
    };
    const collect = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name && node.body && listsInside(node.body)) walkers.add(node.name.text);
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
        && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) && listsInside(node.initializer.body)) walkers.add(node.name.text);
      ts.forEachChild(node, collect);
    };
    collect(source);
    // `"."` is the working directory for a listing API, but only a directory relative to something else for a
    // local walker (`walk("")` over `join(tmp, dir)`).
    const isRoot = (input: ts.Expression, direct: boolean): boolean => {
      let node = input;
      while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
      if (direct && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /^(?:\.\/?|)$/.test(node.text)) return true;
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "cwd"
        && ts.isIdentifier(node.expression.expression) && /^(?:process|Deno)$/.test(node.expression.expression.text)) return true;
      return evaluate(node) === "";
    };
    const visit = (node: ts.Node): void => {
      if (lists) return;
      const name = ts.isCallExpression(node) ? callee(node) ?? "" : "";
      if (ts.isCallExpression(node) && walkers.has(name) && node.arguments[0] && isRoot(node.arguments[0], /^(?:readdir|readDir|opendir)(?:Sync)?$|^scandir$/.test(name))) lists = true;
      else ts.forEachChild(node, visit);
    };
    visit(source);
  }
  if (!lists) return undefined;
  return readsFiles(code) ? "contents" : "names";
}

/** Configs that tooling loads by their default name and that can run a repository file - a Worker
 * entry point, a container command, a test setup file, a bundler plugin - without a test naming
 * either. `tsconfig.json`, `.gitignore` and lint or style configs list paths but run nothing; a
 * non-default `wrangler.validation.json` is used only when a command names it. */
const RUNS_FILES_WITHOUT_NAMING = /^(?:wrangler\.(?:toml|json|jsonc)|dockerfile.*|docker-compose.*|compose\.ya?ml|procfile|makefile|justfile|taskfile\.ya?ml|(?:vitest|vite|jest|playwright|cypress|ava|babel|webpack|rollup|esbuild|vue|nuxt|svelte|astro|next)\.config\..+|\.mocharc.*|\.babelrc.*|\.c8rc.*|\.nycrc.*)$/i;

/** TypeScript project files: they list what to compile, and a non-code file they name is read only
 * through an import, which the dependency graph already has. */
const PATH_LIST_CONFIG = /^[jt]sconfig(?:\.[^/]+)?\.json$/i;
const LINTERS = new Set(["eslint", "oxlint", "stylelint", "prettier", "alint", "cspell", "markdownlint", "commitlint", "lintstaged", "lint-staged", "biome", "knip", "dprint"]);

/** A linter's or formatter's configuration (`alint.config.toml`, `.eslintrc.json`, `biome.json`). */
export function isLintConfig(filePath: string): boolean {
  const base = posix.basename(filePath).toLowerCase();
  const stem = base.replace(/^\./, "").split(".")[0]!;
  const tool = stem.replace(/rc$/, "");
  if (!LINTERS.has(tool)) return false;
  return stem !== tool || base.includes(".config.") || /^(?:biome|knip|dprint|cspell)\.(?:json|jsonc|ts|js|mjs|cjs|ya?ml)$/.test(base);
}

export function loadsWithoutNaming(path: string): boolean {
  return RUNS_FILES_WITHOUT_NAMING.test(posix.basename(path));
}

/** A dependency manifest that a Dockerfile names only in `COPY`/`ADD` instructions, which put it
 * into the image for a package manager to install from. Any other instruction naming it (a `RUN` that
 * reads it) does not qualify. Comment lines execute nothing and are ignored, so a Dockerfile that names
 * the file only in comments qualifies too (2026-11-05: two dogfood-repository Dockerfiles' `# ... pinned in
 * package.json` comments blocked every dependency bump). A workspace package's manifest is judged the same way. */
function copiesOnly(content: string, target: string): boolean {
  const base = posix.basename(target);
  if (!["package.json", ...LOCKFILES].includes(base)) return false;
  // Any mention at all, so an unusual boundary (`RUN jq .version<package.json`) still counts as a read.
  // A workspace package's manifest (`packages/web/package.json`) qualifies too (#439): a Dockerfile
  // reaches the repository only through COPY and ADD sources, and every other instruction names paths
  // in the image, so a directory mention such as spotlight's `ENTRYPOINT ["/app/spotlight"]` beside
  // `COPY packages/spotlight/dist-bin/... /app/spotlight` reads nothing of the package's manifest.
  const lines = content.split(/\r?\n/).filter((line) => !/^\s*#/.test(line) && line.includes(base));
  return lines.every((line) => /^\s*(?:COPY|ADD)\s/i.test(line));
}

/** A Cloudflare Workers deployment config (`wrangler.toml`, `wrangler.product.jsonc`, `defaultWrangler.jsonc`). */
export function isWorkerConfig(filePath: string): boolean {
  return /^(?:wrangler(?:\.[^./]+)?|[a-z0-9_-]+wrangler)\.(?:toml|json|jsonc)$/i.test(posix.basename(filePath));
}

const RUNS_WORKER = /unstable_dev|unstable_startWorker|\bminiflare\b|getPlatformProxy|vitest-pool-workers|\b(?:spawn|exec|execFile|execa|fork)(?:Sync)?\([^)]{0,80}["'`](?:npx\s+)?wrangler\b|["'`]wrangler["'`]\s*,\s*\[/i;

/**
 * Whether anything in the repository may run a Worker during tests (2026-10-29). Tooling loads a
 * wrangler config without code naming it, but only when wrangler, Miniflare or the Workers test pool
 * runs. If no code file and no root or package-level test-closure script does, a test can only observe the
 * config by reading it by name - which the reference resolver handles - so the config need not force full
 * validation. Package manifests are deliberately checked repository-wide: task runners can invoke package
 * scripts even when package-manager workspace metadata does not declare them.
 * Deliberately repository-wide rather than limited to tests' imports: a test helper may spawn wrangler.
 * Missing contents or an unparseable manifest answer true.
 */
export function suiteMayRunWorkers(files: readonly string[], read: (path: string) => string | undefined, isCodeFile: (path: string) => boolean): boolean {
  const manifests = files.filter((path) => posix.basename(path) === "package.json");
  // Without a root manifest we cannot know what invokes package-level test commands.
  if (!manifests.includes("package.json")) return true;
  for (const path of manifests) {
    const manifest = read(path);
    if (manifest === undefined) return true;
    let scripts: Record<string, string>;
    try {
      const parsed = (JSON.parse(manifest) as { scripts?: unknown }).scripts ?? {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
      scripts = Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch {
      return true;
    }
    if ([...testScriptClosure(scripts)].some((name) => /\b(?:wrangler|miniflare)\b/i.test(scripts[name] ?? ""))) return true;
  }
  return files.some((path) => {
    if (!isCodeFile(path) && !/\.config\.[cm]?[jt]s$/.test(path)) return false;
    const content = read(path);
    return content === undefined || RUNS_WORKER.test(content);
  });
}

const ENV_TEMPLATE =/^\.env(?:\.[^.]+)*\.(?:example|sample|template|dist)$|^env\.(?:example|sample|template)$/i;
/** Packages that load `.env.example` without being told its name. */
const IMPLICIT_ENV_TEMPLATE_LOADERS = /["'](?:dotenv-safe|dotenv-extended|dotenv-mono)["']/;

/**
 * Files whose only loader is outside the test process, so with no reader at all the suite cannot
 * observe them (2026-10-28):
 *   - a workflow analyzeGitDelta already showed runs no tests (contentCleared) - GitHub runs it, a test
 *     only sees it by naming it;
 *   - an environment template (`.env.example`) - a person copies it; dotenv loads `.env`, never the
 *     template, unless the repository depends on a loader that reads the template by default.
 * Every other file with no reader stays unknown: absence of a reference is not proof in general.
 */
function loadedOnlyOutsideTests(filePath: string, input: ReferenceResolutionInput, read: (path: string) => string | undefined): boolean {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(filePath)) return input.contentCleared?.has(filePath) === true;
  if (isWorkerConfig(filePath)) return input.workerConfigsOutsideSuite === true;
  if (!ENV_TEMPLATE.test(posix.basename(filePath))) return false;
  const manifest = read("package.json");
  return manifest !== undefined && !IMPLICIT_ENV_TEMPLATE_LOADERS.test(manifest);
}

const PHASE_INTERPRETERS = new Set(["node", "tsx"]);
const PHASE_VALUE_FLAGS = new Set(["--conditions", "-C", "--import", "--require", "-r", "--loader", "--experimental-loader", "--env-file", "--tsconfig"]);

/**
 * The `&&` phases of the root test closure that run `target` directly with an interpreter
 * (`node scripts/test-security.js`, `tsx --import ./setup.mjs scripts/x.ts`), when those phases
 * are the only way the closure names it; undefined otherwise (2026-10-28). Such a phase is a test in
 * all but name: one dogfood repository's `npm test` ends with two, one of which reads every file under `src/`
 * and `scripts/`, and every data file there fell back to the full suite for it. Running the phase
 * itself covers it.
 */
function directTestPhases(content: string, target: string, pattern: RegExp, ancestors: boolean): string[] | undefined {
  let record: Record<string, string>;
  try {
    const scripts = (JSON.parse(content) as { scripts?: unknown }).scripts;
    if (!scripts || typeof scripts !== "object") return undefined;
    record = Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return undefined;
  }
  const found: string[] = [];
  for (const name of testScriptClosure(record)) {
    const rest: string[] = [];
    for (const phase of (record[name] ?? "").split("&&").map((part) => part.trim())) {
      const words = phase.split(/\s+/);
      const runs = words.length >= 2 && PHASE_INTERPRETERS.has(words[0]!)
        && posix.normalize(words[words.length - 1]!) === target
        && words.slice(1, -1).every((word, index, middle) => word.startsWith("-") || PHASE_VALUE_FLAGS.has(middle[index - 1] ?? ""))
        && !/[|;<>`$(]/.test(phase);
      if (runs) found.push(phase); else rest.push(phase);
    }
    if (scriptNamesPath(rest.join(" && "), target, pattern, { ancestors })) return undefined;
  }
  return found.length > 0 ? found : undefined;
}

const PROGRAM_INTERPRETERS = new Set(["node", "tsx", "ts-node", "bun"]);
const NO_PROGRAM_FLAGS = /^(?:--test(?:=|$)|--run(?:=|$)|-e$|--eval(?:=|$)|-p$|--print(?:=|$)|--check$|-c$|--help$|-h$|--version$|-v$)/;

/**
 * The programs the root test closure runs with an interpreter, by repository path, each with the `&&`
 * phases that run it and whether every one of them can run alone (`direct`, as for directTestPhases)
 * (2026-11-18). `node scripts/check.mjs && node --test` runs `scripts/check.mjs` as part of the suite,
 * though no test imports it, so a change to it, or to code it imports, is a change to the suite.
 * `node --test`, `node -e` and similar phases run no program file.
 */
export function testScriptPrograms(scripts: Readonly<Record<string, string>>): Map<string, { phases: string[]; direct: boolean }> {
  const programs = new Map<string, { phases: string[]; direct: boolean }>();
  for (const name of testScriptClosure(scripts)) {
    // A phase of `a || b` or `a; b` is not one that can run alone, so only whole `&&` phases are direct.
    const parts = (scripts[name] ?? "").split("&&").flatMap((part) => {
      const pieces = part.split(/\|\||;/).map((piece) => piece.trim());
      return pieces.map((phase) => ({ phase, alone: pieces.length === 1 }));
    });
    for (const { phase, alone } of parts) {
      const words = phase.split(/\s+/).map((word) => word.replace(/^[\x22\x27]+|[\x22\x27]+$/g, ""));
      // An `npx tsx` or `npx --yes tsx` prefix runs the same interpreter.
      let start = 0;
      if (words[0] === "npx") { start = 1; while (words[start]?.startsWith("-")) start += 1; }
      if (!PROGRAM_INTERPRETERS.has(words[start] ?? "")) continue;
      let index = start + 1;
      let runsNoProgram = false;
      while (index < words.length && words[index]!.startsWith("-")) {
        if (NO_PROGRAM_FLAGS.test(words[index]!)) runsNoProgram = true;
        index += PHASE_VALUE_FLAGS.has(words[index]!) ? 2 : 1;
      }
      const program = words[index];
      if (runsNoProgram || !program || !/\.[cm]?[jt]sx?$/.test(program) || /[*?[\]{}$\x60]/.test(program)) continue;
      const path = posix.normalize(program);
      if (path.startsWith("../") || posix.isAbsolute(path)) continue;
      const direct = alone && start === 0 && index === words.length - 1 && !/[|;<>\x60$(]/.test(phase);
      const entry = programs.get(path) ?? { phases: [], direct: true };
      if (!entry.phases.includes(phase)) entry.phases.push(phase);
      entry.direct &&= direct;
      programs.set(path, entry);
    }
  }
  return programs;
}

function packageJsonNames(content: string, pattern: RegExp, target: string, ancestors: boolean, cwd: string): "yes" | "no" | "unparseable" {
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { return "unparseable"; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unparseable";
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (!scripts || typeof scripts !== "object") return "no";
  const record = Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  for (const name of testScriptClosure(record)) if (scriptNamesPath(record[name] ?? "", target, pattern, { ancestors, cwd })) return "yes";
  return "no";
}

/**
 * Searches already made in this analysis, keyed by the analysis's `read` function (2026-11-15). On
 * diffci.com, 55 changed research files each followed up to 50 readers through the same handful of
 * manifests, and every hop re-read all ~2,800 repository files: verify spent 6-25 minutes here while the
 * full suite takes under 2. Which files name a target depends only on the target and the repository at
 * HEAD, so each target is searched once per analysis.
 */
const namerCache = new WeakMap<(path: string) => string | undefined, Map<string, Set<string>>>();

/** Files whose content names `target` (contentNamesPath), among those resolveFileReferences reads as text. */
function namersOf(target: string, ancestors: boolean, input: ReferenceResolutionInput, read: (path: string) => string | undefined): Set<string> {
  let cache = namerCache.get(input.read);
  if (!cache) namerCache.set(input.read, cache = new Map());
  const key = `${ancestors ? "a" : "f"}:${target}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const pattern = referencePattern(referenceTokens(target, { ancestors }));
  const exactPattern = ancestors ? referencePattern(referenceTokens(target, { ancestors: false })) : pattern;
  const targetIsCode = input.isCodeFile(target);
  const found = new Set<string>();
  for (const candidate of input.files) {
    const base = posix.basename(candidate);
    if (candidate === target || LOCKFILES.has(base) || base === "package.json" || PATH_LIST_CONFIG.test(base) || input.isDocumentation(candidate)) continue;
    const content = read(candidate);
    // A test runner's include and exclude globs select test files, so one matching a data file does not
    // make the runner read it; an exact path in the config still counts (2026-11-05: LobeHub's
    // packages/alint/vitest.config.mts excludes fixture directories under scripts/).
    const globsSelectTests = loadsWithoutNaming(candidate) && !targetIsCode;
    if (content === undefined) continue;
    if (ancestors && input.isTestFile(candidate) && listsDirectories(content)) {
      // A test which walks a directory needs a stricter answer than generic path text: the directory
      // must be an argument to that walk and its static filter must admit the changed path. Preserve a
      // true direct file reference elsewhere in the test, but do not let an unrelated `"src"` or a
      // glob filter turn every directory mention into a reader (#369).
      if (contentNamesPath(content, candidate, target, exactPattern, false, !globsSelectTests)
        || directoryWalkers(target, [candidate], read).length > 0) found.add(candidate);
      continue;
    }
    if (contentNamesPath(content, candidate, target, pattern, ancestors, !globsSelectTests)) found.add(candidate);
  }
  cache.set(key, found);
  return found;
}

/** Resolves who reads `filePath`. See the module comment for the rule and its limits. */
export function resolveFileReferences(filePath: string, input: ReferenceResolutionInput): ReferenceResolution {
  const resolution: ReferenceResolution = { tests: [], code: [], unresolvable: [], blockers: [], readers: [], phases: [] };
  const parent = new Map<string, string>();
  const chainOf = (path: string) => { const chain = [path]; while (parent.has(chain[0]!)) chain.unshift(parent.get(chain[0]!)!); return chain; };
  const block = (reason: string, through: string) => { resolution.unresolvable.push(reason); resolution.blockers.push({ reason, chain: chainOf(through) }); };
  const phases = new Set<string>();
  const tests = new Set<string>();
  const code = new Set<string>();
  const visited = new Set<string>([filePath]);
  // `lint`: the file configures a linter, so only a test or graph code naming it is followed; anything else
  // that reads it is lint tooling and runs no test (isLintConfig; 2026-11-05: LobeHub's oxlint.config.mts
  // chain under scripts/stylexMigration/legacyFiles.json went past the depth limit).
  let frontier: Array<{ path: string; via: string; lint?: boolean }> = [{ path: filePath, via: filePath }];
  let transitiveCount = 0;
  const contents = new Map<string, string | undefined>();
  const read = (path: string) => { if (!contents.has(path)) contents.set(path, input.read(path)); return contents.get(path); };
  const namers = (target: string, ancestors: boolean) => namersOf(target, ancestors, input, read);

  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
    const next: Array<{ path: string; via: string; lint?: boolean }> = [];
    for (const target of frontier) {
      // Directories are matched only for the changed file itself, which a test may find by listing its
      // directory. A reader reached through the changed file (a script, a manifest) matters only if
      // something runs or reads it by name; matching its directories as well made `"tests"` and
      // `"fixtures"` match nearly every file and no generic name (package.json) could resolve.
      const ancestors = target.path === filePath && !input.removed;
      const tokens = referenceTokens(target.path, { ancestors });
      const pattern = referencePattern(tokens);
      for (const candidate of input.files) {
        if (visited.has(candidate) || candidate === target.path || LOCKFILES.has(posix.basename(candidate))) continue;
        const base = posix.basename(candidate);
        // A lint step in a workflow or a package's lint script reads a linter's configuration to lint,
        // which no test observes; a test or graph code naming it is still followed (2026-11-05: LobeHub's
        // alint.config.toml names fixture directories and its test workflow runs alint before the tests).
        if (target.lint && (base === "package.json" || candidate.startsWith(".github/"))) continue;
        if (base === "package.json") {
          const content = read(candidate);
          if (content === undefined) {
            if (input.allowNoReaders) block(`${candidate} could not be read`, target.path);
            continue;
          }
          const named = packageJsonNames(content, pattern, target.path, ancestors, posix.dirname(candidate));
          if (named === "no") continue;
          visited.add(candidate);
          if (named === "unparseable") { block(`${candidate} could not be parsed`, target.path); continue; }
          resolution.readers.push({ path: candidate, kind: "package-script", via: target.path });
          const direct = input.testPhases && candidate === "package.json" ? directTestPhases(content, target.path, pattern, ancestors) : undefined;
          if (direct) { for (const phase of direct) phases.add(phase); continue; }
          block(`${candidate} runs ${target.path} as part of its test script`, target.path);
          continue;
        }
        if (input.isDocumentation(candidate)) continue;
        // 2026-11-05: LobeHub's root tsconfig `include` names scripts/, and with every tsconfig extending it
        // the readers of scripts/stylexMigration/legacyFiles.json passed the transitive limit. tsc compiles
        // what a tsconfig lists and runs none of it, and changed code it compiles is a compiled project's.
        if (PATH_LIST_CONFIG.test(base)) continue;
        // DiffCI's own configuration lists paths to match against changes. Only DiffCI reads it, and it never
        // opens what is listed (2026-12-29: declaring the release files here made Core's tests, whose code
        // names diffci.json, readers of every one of them).
        if (candidate === "diffci.json") continue;
        const content = read(candidate);
        if (content === undefined && input.targetIsModule && !input.isTestFile(candidate)) continue;
        if (content === undefined && input.allowNoReaders && (input.isCodeFile(candidate) || DIRECTING_EXTENSIONS.test(candidate) || isImplicitlyLoadedFile(candidate))) {
          // A file over the size limit that does not hold the name is no reader, like any other file (#624:
          // ownCloud's 9 MB sbom.json). One that does is not followed further.
          const large = input.readLarge?.(candidate);
          if (large !== undefined && !(tokens.some(({ value }) => large.includes(value)) && pattern.test(large))) continue;
          block(large === undefined ? `${candidate} could not be read` : `${candidate} names ${target.path} and is too large to follow`, target.path);
          continue;
        }
        if (content === undefined || !namers(target.path, ancestors).has(candidate)) continue;
        visited.add(candidate);
        if (input.allowNoReaders && /^dockerfile/i.test(base) && copiesOnly(content, target.path)) {
          // The caller modelled what the file does when installed (dependency selection); a Dockerfile
          // that only copies it into the image to install from it adds nothing (2026-11-04: a dogfood repository's
          // `COPY package.json package-lock.json ./` made every dependency bump a full run).
          resolution.readers.push({ path: candidate, kind: "documentation", via: target.path });
        } else if (input.implicitReadersUnresolvable && loadsWithoutNaming(candidate)) {
          resolution.readers.push({ path: candidate, kind: "unresolvable", via: target.path });
          block(`${candidate} is loaded by tooling and names ${target.path}`, target.path);
        } else if (candidate.startsWith(".github/")) {
          // A workflow step that comes before a test step in its job, or a composite action, may feed
          // the file to the suite's environment; issue templates and standalone CI checks do not.
          // A change content inspection already showed cannot alter how tests run (a version bump)
          // stays that way when a workflow reads the file.
          const executes = candidate.startsWith(".github/actions/")
            || (/^\.github\/workflows\//.test(candidate) && !input.contentCleared?.has(target.path) && input.workflowFeedsTests(content, (text) => contentNamesPath(text, candidate, target.path, pattern, ancestors)));
          if (!executes) continue;
          resolution.readers.push({ path: candidate, kind: "unresolvable", via: target.path });
          block(`${candidate} names ${target.path}`, target.path);
        } else if (input.isCodeFile(candidate) && input.isTestFile(candidate)) {
          resolution.readers.push({ path: candidate, kind: "test", via: target.path });
          tests.add(candidate);
        } else if (input.isCodeFile(candidate) && input.inGraph(candidate)) {
          resolution.readers.push({ path: candidate, kind: "graph-code", via: target.path });
          code.add(candidate);
        } else if (!target.lint && (input.isCodeFile(candidate) || DIRECTING_EXTENSIONS.test(candidate))) {
          // A stylesheet can direct a bundler to another stylesheet, but cannot itself execute. It must
          // ultimately lead to graph code or a test; unlike scripts and manifests it is not evidence that
          // the suite cannot observe an otherwise-unreferenced asset.
          const stylesheet = /\.(?:css|scss|sass|less)$/i.test(candidate);
          resolution.readers.push({ path: candidate, kind: stylesheet ? "stylesheet" : "transitive", via: target.path });
          if (++transitiveCount > MAX_TRANSITIVE_READERS) { block(`more than ${MAX_TRANSITIVE_READERS} non-code files name ${filePath}`, target.path); break; }
          parent.set(candidate, target.path);
          next.push({ path: candidate, via: target.path, lint: isLintConfig(candidate) });
        } else {
          // Markup, prose, images and licences name paths in links and URLs but execute nothing and
          // direct no reads, so nothing reaches the suite through them.
          resolution.readers.push({ path: candidate, kind: "documentation", via: target.path });
        }
      }
      if (transitiveCount > MAX_TRANSITIVE_READERS) break;
    }
    if (resolution.unresolvable.length > 0) break;
    frontier = next;
  }
  if (resolution.unresolvable.length === 0 && frontier.length > 0) {
    block(`reference chain from ${filePath} is deeper than ${MAX_DEPTH} files`, filePath);
  }
  // Found readers that something could run (check scripts, manifests), none of which any test, test
  // script or test-feeding workflow step reaches: the suite cannot observe the file. Finding no such
  // reader at all is different - the file's reader is unknown, so it stays unknown.
  const executableReaders = resolution.readers.some((reader) => reader.kind === "transitive");
  if (resolution.unresolvable.length === 0 && tests.size === 0 && code.size === 0 && !executableReaders && !input.allowNoReaders && !input.removed && !loadedOnlyOutsideTests(filePath, input, read)) {
    block(`no test or source file names ${filePath}`, filePath);
  }
  if (resolution.unresolvable.length === 0 && !input.allowNoReaders) {
    const fileSet = new Set(input.files);
    const packaging = resolution.readers.filter((reader) => reader.via === filePath && isPackagingFile(reader.path, fileSet)).map((reader) => reader.path);
    // A compiled source reaches tests through the module the build makes of it, which no reader of its text
    // shows. An extension the Python adapter recognised has its inputs in the graph and never gets here, so
    // for a source some setup.py builds the importers are unknown, whatever else names it (#569). A deleted
    // one is no longer named by a glob, so its removal is never shown to be unobserved.
    const builder = NATIVE_SOURCE.test(filePath) ? packaging.find((path) => posix.basename(path) === "setup.py") : undefined;
    // Everything found through a packaging file only says who reads that file (a test checking the version
    // in pyproject.toml), so one reader of the changed file itself has to be something else (#573).
    const otherReader = resolution.readers.some((reader) => reader.via === filePath && !packaging.includes(reader.path)
      && (reader.kind !== "documentation" && (reader.kind !== "stylesheet" || tests.size > 0 || code.size > 0)));
    if (builder) block(`${builder} builds ${filePath}, and no import of what it builds could be traced`, filePath);
    else if (input.removed && NATIVE_SOURCE.test(filePath) && !otherReader) block(`the build that compiled the removed ${filePath} could not be traced`, filePath);
    else if (packaging.length > 0 && !otherReader) block(`only packaging files name ${filePath} (${packaging.join(", ")}), which does not show who uses it`, filePath);
    else if (!input.removed && !loadedOnlyOutsideTests(filePath, input, read)) {
      // A linter's or coverage tool's config and a script nothing runs mention folders all the time, which
      // does not show who reads a file in one (#578). A folder counts when a test or graph code names it, or
      // a script one of those or the test command reaches; a reader that names the file itself counts as it always did.
      const exact = namers(filePath, false);
      const reached = new Set(resolution.readers.flatMap((reader) => reader.kind === "test" || reader.kind === "graph-code" || reader.kind === "package-script" ? chainOf(reader.via)[1] ?? [] : []));
      const direct = resolution.readers.filter((reader) => reader.via === filePath && !packaging.includes(reader.path));
      const folderOnly = direct.filter((reader) => reader.kind === "transitive" && !exact.has(reader.path)
        && !(reached.has(reader.path) && (input.isCodeFile(reader.path) || SCRIPT_EXTENSIONS.test(reader.path))));
      const shown = direct.some((reader) => reader.kind !== "documentation" && !folderOnly.includes(reader)
        && (reader.kind !== "stylesheet" || tests.size > 0 || code.size > 0));
      if (folderOnly.length > 0 && !shown) block(`only the folder of ${filePath} is named (${folderOnly.slice(0, 5).map((reader) => reader.path).join(", ")}), which does not show who reads it`, filePath);
    }
  }
  resolution.phases = resolution.unresolvable.length === 0 ? [...phases].sort() : [];
  resolution.tests = [...tests].sort();
  resolution.code = [...code].sort();
  return resolution;
}

/** `word` without trailing `,` and `.`: a loop, since `/[,.]+$/` backtracks on a long run of commas (CodeQL #43). */
function withoutTrailingPunctuation(word: string): string {
  let end = word.length;
  while (end > 0 && (word[end - 1] === "," || word[end - 1] === ".")) end -= 1;
  return word.slice(0, end);
}

/** Each `[...]` class of a glob as `?`, as `/\[[^\]]*\]/g` would, without rescanning from every `[` (CodeQL #44). */
function bracketClassesAsAnyCharacter(word: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = word.indexOf("[", from);
    const close = open < 0 ? -1 : word.indexOf("]", open + 1);
    if (close < 0) return out + word.slice(from);
    out += `${word.slice(from, open)}?`;
    from = close + 1;
  }
}
