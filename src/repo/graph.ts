import { denoReferencedSpecifiers, denoSpawnedEntries, readDenoProject } from "./deno.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createTestFileMatcher, DEFAULT_TEST_FILE_MATCHER, testFileMatcherForProfile, type TestFileMatcher } from "./test-discovery.js";
import { isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, normalize, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { adapterFiles, REPOSITORY_ADAPTERS } from "./adapters/index.js";
import { rustAdapter } from "./adapters/rust.js";
import type { AdapterContribution } from "./adapters/types.js";
import { rustTestInvocation } from "./adapters/rust-invocation.js";
import { pythonProjectKind } from "./adapters/python.js";
import { gradleAdapter } from "./adapters/gradle.js";
import { analyzeRepository, type AnalyzeRepositoryOptions } from "./analyzer.js";
import { componentScript, configurationAddsImports, configurationAddsMarkdownImports, FRAMEWORK_MODULE, GENERATED_TYPES, READABLE_COMPONENT } from "./component-scripts.js";
import { componentMentions, isFrameworkModule, isUnknownVirtualModule, svelteKitLibPath, UNREAD_COMPONENT } from "./component-imports.js";
import { applyVueScope, inVuePackage } from "./vue-scope.js";
import { platformFilePattern } from "./platform-suffixes.js";
import { extendsSvelteKitConfig, GENERATED_CONFIGS, routeCompanions, routeFilesByDirectory, SVELTE_CONFIG, svelteKitAliases, type SvelteKitAliases, usesSvelteKitPlugin } from "./sveltekit.js";
import { ASTRO_CONTENT_CONFIG, extractFromSourceFile, type ExtractedImports, type ImportRef, type ParseOptions } from "./import-refs.js";
import { extractImportRefsForFiles, type ExtractionInput, type ImportRefCacheOptions } from "./import-ref-extraction.js";
import { declaredWorkspaceRoots } from "./workspaces.js";
import { infrastructureRole } from "./file-references.js";
import { runnerSetupFiles } from "./runner-setup-files.js";
import { scriptConfigs } from "./script-configs.js";
import { maySpawnNode, spawnedEntries } from "./spawned-entries.js";
import { WorkspaceSources } from "./workspace-sources.js";
import { gitIgnoreMatcher } from "./gitignore.js";
import { isStylesheetPath, readStyleImports, resolveStyleImport } from "./style-imports.js";
import type {
  DependencyEdge,
  ModuleBindings,
  DependencyEdgeKind,
  DependencyGraph,
  DependencyGraphNode,
  DependencyGraphResult,
  DependentsOptions,
  GraphConfidence,
  GraphIntegrityFinding,
  GraphIntegrityReport,
  GraphPerformanceMetrics,
  RepositoryProfile,
  ResolutionReference,
  ScopedAdapterBlocker,
  SourceRoot,
  UnresolvedDependency,
} from "./types.js";


/** Whether this importer's emit keeps statements whose specifiers are all inline `type`. Without these
 * options TypeScript, esbuild and oxc drop the whole statement, so it never loads the target. */
function keepsTypeOnlyImports(options: ts.CompilerOptions): boolean {
  return Boolean(options.verbatimModuleSyntax || options.preserveValueImports || options.importsNotUsedAsValues === ts.ImportsNotUsedAsValues.Preserve);
}


const VITE_CONFIG_NAMES = ["vite", "vitest"].flatMap((tool) => ["ts", "mts", "cts", "js", "mjs", "cjs"].map((ext) => `${tool}.config.${ext}`));


const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".vue",
]);

const ASSET_EXTENSIONS = new Set([
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".json",
  ".jsonc",
  ".yml",
  ".yaml",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".wasm",
  ".md",
  ".adoc",
  ".asciidoc",
  ".txt",
]);

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

function isSourceFileName(fileName: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(fileName).toLowerCase());
}

function isAssetFileName(fileName: string): boolean {
  return ASSET_EXTENSIONS.has(extname(fileName).toLowerCase());
}

function isNodeBuiltin(specifier: string): boolean {
  return isBuiltin(specifier);
}


function toRelativeInternal(
  repoPath: string,
  absolutePath: string,
): string | undefined {
  const rel = toPosix(normalize(relative(repoPath, absolutePath)));
  if (rel.startsWith("..")) return undefined;
  if (rel === "node_modules" || rel.startsWith("node_modules/")) return undefined;
  return rel;
}

function isExcludedPath(rel: string, excludeDirs: string[]): boolean {
  return excludeDirs.some(
    (dir) => rel === dir || rel.startsWith(`${dir}/`),
  );
}


/**
 * Whether the nearest package.json at or above `path` (inside the repository) declares its JavaScript free of
 * side effects: `"sideEffects": false`, or a list naming only stylesheets. This is the contract bundlers
 * rely on to drop unused re-exports; without it a module's evaluation may matter, so imports stay whole.
 */
function sideEffectFreePackage(repoPath: string, path: string, cache: Map<string, boolean | undefined>): boolean {
  let dir = dirname(path);
  while (true) {
    let declared = cache.get(dir);
    if (!cache.has(dir)) {
      declared = undefined;
      try {
        const pkg = JSON.parse(readFileSync(join(repoPath, dir, "package.json"), "utf8")) as { sideEffects?: unknown };
        const se = pkg.sideEffects;
        declared = se === false || (Array.isArray(se) && se.length > 0 && se.every((glob) => typeof glob === "string" && /\.(s?css|sass|less|styl)$/.test(glob)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") declared = false;
      }
      cache.set(dir, declared);
    }
    if (declared !== undefined) return declared;
    if (dir === "." || dir === "" || dirname(dir) === dir) return false;
    dir = dirname(dir);
  }
}


class DependencyGraphImpl implements DependencyGraph {
  readonly nodes: DependencyGraphNode[];
  readonly edges: DependencyEdge[];
  readonly forward: Record<string, string[]> = {};
  readonly reverse: Record<string, string[]> = {};
  /** `reverse` without `import type` edges, which TypeScript erases before anything runs. */
  private readonly reverseRuntime: Record<string, string[]> = {};
  /** `reverse` and `reverseRuntime` without `reads` and `test-reads` edges, which the walks apply only from the changed path. */
  private readonly reverseCode: Record<string, string[]> = {};
  private readonly reverseRuntimeCode: Record<string, string[]> = {};
  /** `reverseRuntimeCode` without `replacedMock` edges, built on first use. */
  private reverseRuntimeLoaded: Record<string, string[]> | undefined;
  /** Readers by the directory whose files they read ("" for the repository root). */
  private readonly readersByDirectory = new Map<string, Array<{ reader: string; terminal: boolean }>>();
  private readonly normalizedQueries = new Map<string, string>();

  constructor(
    sourcePaths: ReadonlySet<string>,
    assetPaths: ReadonlySet<string>,
    edges: DependencyEdge[],
    private repoPath: string,
    isTestFile: TestFileMatcher = DEFAULT_TEST_FILE_MATCHER,
  ) {
    this.edges = [...edges].sort(DependencyGraphImpl.compareEdges);
    this.nodes = [
      ...Array.from(sourcePaths).map((p) => ({
        path: p,
        isSource: true,
        isAsset: false,
        isTest: isTestFile(p),
        isEntryPoint: false,
      })),
      ...Array.from(assetPaths).map((p) => ({
        path: p,
        isSource: false,
        isAsset: true,
        assetType: extname(p).toLowerCase(),
        isTest: false,
        isEntryPoint: false,
      })),
    ].sort((a, b) => a.path.localeCompare(b.path));

    for (const node of this.nodes) {
      this.forward[node.path] = [];
      this.reverse[node.path] = [];
      this.reverseRuntime[node.path] = [];
      this.reverseCode[node.path] = [];
      this.reverseRuntimeCode[node.path] = [];
    }

    for (const edge of this.edges) {
      if (this.forward[edge.from] !== undefined) {
        this.forward[edge.from]!.push(edge.to);
      }
      if (this.reverse[edge.to] !== undefined) {
        this.reverse[edge.to]!.push(edge.from);
        if (edge.kind !== "type-import") this.reverseRuntime[edge.to]!.push(edge.from);
        if (edge.kind === "reads" || edge.kind === "test-reads") {
          if (this.reverse[edge.from] === undefined) continue;
          // A manifest stands for its directory's files; any other target for itself.
          const manifest = edge.to === "Cargo.toml" || edge.to.endsWith("/Cargo.toml");
          const directory = !manifest ? `${edge.to}\0` : posix.dirname(edge.to) === "." ? "" : posix.dirname(edge.to);
          const readers = this.readersByDirectory.get(directory) ?? this.readersByDirectory.set(directory, []).get(directory)!;
          readers.push({ reader: edge.from, terminal: edge.kind === "test-reads" });
          continue;
        }
        this.reverseCode[edge.to]!.push(edge.from);
        if (edge.kind !== "type-import") this.reverseRuntimeCode[edge.to]!.push(edge.from);
      }
    }

    for (const adjacency of [this.forward, this.reverse, this.reverseRuntime, this.reverseCode, this.reverseRuntimeCode]) {
      for (const key of Object.keys(adjacency)) {
        adjacency[key] = [...new Set(adjacency[key]!)].sort();
      }
    }
  }

  private static compareEdges(a: DependencyEdge, b: DependencyEdge): number {
    return (
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to) ||
      a.kind.localeCompare(b.kind)
    );
  }

  dependenciesOf(filePath: string): string[] {
    const rel = this.normalizeQuery(filePath);
    return this.forward[rel] ?? [];
  }

  dependentsOf(filePath: string): string[] {
    const rel = this.normalizeQuery(filePath);
    return this.reverse[rel] ?? [];
  }

  transitiveDependenciesOf(filePath: string): string[] {
    return this.transitiveTraversal(filePath, this.forward);
  }

  transitiveDependentsOf(filePath: string, options?: DependentsOptions): string[] {
    return this.dependentsWalk(filePath, this.reverseCode, options);
  }

  transitiveRuntimeDependentsOf(filePath: string, options?: DependentsOptions): string[] {
    return this.dependentsWalk(filePath, options?.replacedMocks === false ? this.runtimeLoaded() : this.reverseRuntimeCode, options);
  }

  private runtimeLoaded(): Record<string, string[]> {
    if (this.reverseRuntimeLoaded) return this.reverseRuntimeLoaded;
    const mocked = new Set(this.edges.filter((edge) => edge.replacedMock).map((edge) => edge.to));
    if (mocked.size === 0) return (this.reverseRuntimeLoaded = this.reverseRuntimeCode);
    const loaded = { ...this.reverseRuntimeCode };
    for (const path of mocked) if (loaded[path]) loaded[path] = [];
    for (const edge of this.edges) {
      if (!mocked.has(edge.to) || edge.replacedMock || edge.kind === "type-import" || edge.kind === "reads" || edge.kind === "test-reads") continue;
      loaded[edge.to]?.push(edge.from);
    }
    return (this.reverseRuntimeLoaded = loaded);
  }

  /** Dependents through code edges, plus what reads the files of `filePath`'s directories. A reader is
   * reached only from the changed path itself, never through another edge: there no file it reads
   * changed. A `test-reads` reader is reached and not followed. */
  private dependentsWalk(filePath: string, adjacency: Record<string, string[]>, options?: DependentsOptions): string[] {
    const rel = this.normalizeQuery(filePath);
    const followed: string[] = [];
    const terminal: string[] = [];
    if (options?.reads !== false && this.readersByDirectory.size) {
      for (const { reader, terminal: isTerminal } of this.readersByDirectory.get(`${rel}\0`) ?? []) (isTerminal ? terminal : followed).push(reader);
      for (let directory = posix.dirname(rel); ; directory = posix.dirname(directory)) {
        for (const { reader, terminal: isTerminal } of this.readersByDirectory.get(directory === "." ? "" : directory) ?? []) (isTerminal ? terminal : followed).push(reader);
        if (directory === "." || directory === "/" || directory === "") break;
      }
    }
    const reached = new Set(this.transitiveTraversal(rel, adjacency, followed));
    for (const reader of terminal) if (reader !== rel) reached.add(reader);
    return [...reached].sort();
  }

  private transitiveTraversal(filePath: string, adjacency: Record<string, string[]>, seeds: readonly string[] = []): string[] {
    const rel = this.normalizeQuery(filePath);
    const visited = new Set<string>([rel]);
    // An index, not shift(): shift() is O(n) and made dependents of hub modules quadratic (2026-11-03,
    // 379 s of impact analysis on one LobeHub commit whose changed files had ~14k dependents).
    const queue: string[] = [rel];
    for (const seed of seeds) if (!visited.has(seed)) { visited.add(seed); queue.push(seed); }
    for (let head = 0; head < queue.length; head++) {
      for (const next of adjacency[queue[head]!] ?? []) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push(next);
      }
    }
    return queue.slice(1).sort();
  }

  private normalizeQuery(filePath: string): string {
    // A walk asks about the same files many times, and resolving a path costs more than the lookup (#566).
    let rel = this.normalizedQueries.get(filePath);
    if (rel === undefined) {
      rel = toPosix(normalize(relative(this.repoPath, resolve(this.repoPath, filePath))));
      this.normalizedQueries.set(filePath, rel);
    }
    return rel;
  }
}

/** Restores a cached graph. `testPatterns` (from the cached profile) keeps isTest flags consistent with
 * the test universe the graph was built under; without it the pre-2026-08-23 defaults apply. */
export function hydrateDependencyGraph(graph: DependencyGraph, repoPath: string, testPatterns?: readonly string[]): DependencyGraph {
  const sourcePaths = new Set(graph.nodes.filter((n) => n.isSource).map((n) => n.path));
  const assetPaths = new Set(graph.nodes.filter((n) => n.isAsset).map((n) => n.path));
  // Cargo target roots such as src/lib.rs are tests by metadata, not by file name. Only Rust nodes
  // are added here so other languages keep their pattern-based test identity.
  const declaredTests = new Set(graph.nodes.filter(node => node.isTest && node.path.endsWith(".rs")).map(node => node.path));
  const baseMatcher = testPatterns ? createTestFileMatcher(testPatterns) : DEFAULT_TEST_FILE_MATCHER;
  const matcher = ((path: string) => declaredTests.has(path) || baseMatcher(path)) as TestFileMatcher;
  Object.defineProperty(matcher, "patterns", { value: baseMatcher.patterns });
  return new DependencyGraphImpl(sourcePaths, assetPaths, graph.edges, repoPath, matcher);
}

/**
 * TypeScript "solution style" tsconfigs (`"files": [], "references": [...]`) parse to zero
 * root file names via ts.parseJsonConfigFileContent — it does not expand `references` into
 * `fileNames` (that requires solution-build APIs this module doesn't otherwise use). Left
 * unhandled, that produces an empty ts.Program and therefore an empty dependency graph,
 * which computeConfidence() would otherwise happily report as "COMPLETE" (nothing to
 * flag as unresolved when there's nothing to resolve). Recursively resolve each
 * referenced project's own file list and compiler options so the program actually
 * contains the real source files.
 */
function resolveProjectReferenceInputs(
  configPath: string,
  visited: Set<string>,
): { fileNames: string[]; optionsList: ts.CompilerOptions[] } {
  const collected: { fileNames: string[]; optionsList: ts.CompilerOptions[] } = { fileNames: [], optionsList: [] };
  const normalized = ts.sys.resolvePath ? ts.sys.resolvePath(configPath) : configPath;
  if (visited.has(normalized)) return collected; // guard against reference cycles
  visited.add(normalized);

  const { config, error } = ts.readConfigFile(toPosix(configPath), ts.sys.readFile);
  if (error || !config) return collected;

  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath), undefined, configPath);
  collected.fileNames.push(...parsed.fileNames);
  if (parsed.fileNames.length > 0) collected.optionsList.push(parsed.options);

  for (const ref of parsed.projectReferences ?? []) {
    const refConfigPath = ts.resolveProjectReferencePath(ref);
    if (!ts.sys.fileExists(refConfigPath)) continue;
    const nested = resolveProjectReferenceInputs(refConfigPath, visited);
    collected.fileNames.push(...nested.fileNames);
    collected.optionsList.push(...nested.optionsList);
  }

  return collected;
}

const FALLBACK_SCAN_IGNORED_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "coverage", "tmp", "temp"]);
/** Bound on how many files this walk will ever collect, purely as a defensive cap against pathological
 * repos - real source roots are never anywhere close to this in practice. */
const FALLBACK_SCAN_MAX_FILES = 20_000;

/** Stage 1B fix (2026-08-21, docs/research/2026-08-21-stage1b-*.md): recursively collects real
 * TS/JS source file paths under the given source-root directories. Used only as a fallback when the
 * repository's own tsconfig scopes the compiler Program to something that excludes real source
 * entirely (see the doc comment on the caller below) - independent of, and not a replacement for, the
 * repo's own tsconfig-driven file discovery. */
function discoverFallbackSourceFiles(repoPath: string, sourceRoots: SourceRoot[]): string[] {
  const found: string[] = [];
  function walk(dirAbs: string): void {
    if (found.length >= FALLBACK_SCAN_MAX_FILES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return; // root doesn't exist / unreadable - not this function's concern to report, just skip it
    }
    for (const entry of entries) {
      if (found.length >= FALLBACK_SCAN_MAX_FILES) return;
      if (FALLBACK_SCAN_IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && isSourceFileName(entry.name) && !entry.name.endsWith(".d.ts")) {
        found.push(full);
      }
    }
  }
  for (const root of sourceRoots) walk(join(repoPath, root.path));
  return found;
}

/**
 * The source files of a repository that has a `package.json` but no tsconfig anywhere (#478). Such a
 * project is analysed with the options a minimal `{ "allowJs": true }` tsconfig would give, so it needs
 * no configuration file of its own. A repository without a manifest is not treated as a project.
 */
function plainJavaScriptFiles(repoPath: string): string[] {
  if (!existsSync(join(repoPath, "package.json"))) return [];
  // JavaScript only: TypeScript needs its configuration's paths and options to resolve imports, so a
  // lone .ts file without a tsconfig stays unmodelled. Deployment code under ops/ and similar stays out,
  // as a tsconfig scoped to src and test would leave it.
  return discoverFallbackSourceFiles(repoPath, [{ path: ".", kind: "source" }]).filter((file) => {
    const rel = relative(repoPath, file).replace(/\\/g, "/");
    return /\.(?:[cm]?js|jsx)$/i.test(rel) && infrastructureRole(rel) !== "code";
  });
}

const PLAIN_JAVASCRIPT_OPTIONS: ts.CompilerOptions = {
  allowJs: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
};

/** Monorepo layouts without a root `tsconfig.json` (a `tsconfig.json` per package under per-package
 * subdirectories such as `packages/`, `apps/`, or `crates/` - e.g. biomejs/biome, calcom/cal.diy) are
 * never seen by `ts.findConfigFile()`, which starts at the repository root and walks UP, never DOWN
 * into subdirectories. This recursively discovers those per-package `tsconfig.json` files so the graph
 * can still be built from the repository's real TypeScript surface instead of crashing. Mirrors the
 * ignore set used by the source-file fallback scan so `node_modules` / build output / VCS internals are
 * never descended into. */
const NESTED_TSCONFIG_IGNORED_DIRS = FALLBACK_SCAN_IGNORED_DIRS;
/** Defensive cap on how many tsconfig files the nested walk will ever collect, mirroring the
 * source-file fallback's own bound - real monorepos have one per package, nowhere near this. */
const NESTED_TSCONFIG_MAX_FILES = 1_000;
/** Directory names whose nested tsconfigs describe test fixtures, not projects of the repository (#458). */
const FIXTURE_DIRECTORY = /^(?:__)?(?:test-?)?fixtures?(?:__)?$|^testdata$/i;

export function discoverNestedTsconfigPaths(repoPath: string): string[] {
  const found: string[] = [];
  function walk(dirAbs: string): void {
    if (found.length >= NESTED_TSCONFIG_MAX_FILES) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return; // unreadable directory - skip it, not this function's concern to report
    }
    for (const entry of entries) {
      if (found.length >= NESTED_TSCONFIG_MAX_FILES) return;
      if (NESTED_TSCONFIG_IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name === "tsconfig.json") {
        found.push(full);
      }
    }
  }
  walk(repoPath);
  // Deterministic order: the option-merge below is "last wins", so a stable source order makes the
  // merged compiler options reproducible across filesystems (readdir order is OS-dependent).
  return found.sort();
}

function createProgram(
  repoPath: string,
  fallbackSourceRoots: SourceRoot[] = [],
  additionalSources: string[] = [],
  syntaxOnly = false,
  denoSources?: string[],
): {
  program: ts.Program;
  options: ts.CompilerOptions;
  fileNames: readonly string[];
  resolvedViaProjectReferences: boolean;
  /** The text and parse options of every file the Program loaded, by the file name it was given. */
  rootTexts: Map<string, ExtractionInput>;
} {
  // Phase 01 F5 (2026-08-26). This was `ts.findConfigFile(repoPath, ...)`, which starts at repoPath
  // and walks UP - so a repository cloned beneath any directory containing a tsconfig.json was
  // silently analysed against that ANCESTOR's project instead of its own. Flagged as a known latent
  // bug in src/research/repository/collector.ts and left unfixed since. It never bit the container
  // pipeline (clones land at /repos/<name>, with nothing above them) but it corrupts every local run,
  // which is precisely how this phase's own verification is done. Clamped to the repository root:
  // identical behaviour when a root tsconfig exists, and no escape when it does not.
  const rootConfigCandidate = join(repoPath, "tsconfig.json");
  const configPath = !denoSources && ts.sys.fileExists(rootConfigCandidate) ? rootConfigCandidate : undefined;

  let fileNames: readonly string[] = [];
  let options: ts.CompilerOptions = {};
  let resolvedViaProjectReferences = false;
  let configFileParsingDiagnostics: readonly ts.Diagnostic[] = [];

  if (denoSources) {
    // A Deno project needs no tsconfig: every script file is a module, and deno.ts resolves the imports (#589).
    fileNames = denoSources;
    options = { ...PLAIN_JAVASCRIPT_OPTIONS, jsx: ts.JsxEmit.Preserve };
  } else if (configPath) {
    const { config, error } = ts.readConfigFile(toPosix(configPath), ts.sys.readFile);
    if (error) {
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
    }

    const parsed = ts.parseJsonConfigFileContent(
      config,
      ts.sys,
      dirname(configPath),
      undefined,
      configPath,
    );

    fileNames = parsed.fileNames;
    options = parsed.options;
    configFileParsingDiagnostics = parsed.errors;

    // Expand project references whenever the root DECLARES them - not only when the root itself
    // yielded no files.
    //
    // The condition was `fileNames.length === 0`, which assumed a solution-style root contributes
    // nothing of its own. Real ones do. Measured 2026-08-30:
    //
    //   typescript-eslint  root has "files": [] yet parses to 3 file names and 19 references. The gate
    //                      was false, references were never expanded, and the graph came back with 310
    //                      nodes of which 308 were tests and TWO were non-test files - the repository's
    //                      entire source absent, while ast-spec/tsconfig.build.json alone holds 253
    //                      files two levels down.
    //   babel              the same gate, masked: its root `include` pulls in ~500 files directly, so
    //                      the graph looked plausible at 511 nodes while holding 421 of 697
    //                      packages/*/src files - 60% coverage, silently.
    //
    // THE INVARIANT IS A UNION, not a replacement: the program contains the root project's own inputs
    // AND the recursively resolved reference inputs. Replacing would delete Babel's 421 root-included
    // files the moment expansion began working for it.
    if (parsed.projectReferences && parsed.projectReferences.length > 0) {
      const visited = new Set<string>([ts.sys.resolvePath ? ts.sys.resolvePath(configPath) : configPath]);
      const collected: { fileNames: string[]; optionsList: ts.CompilerOptions[] } = { fileNames: [], optionsList: [] };
      for (const ref of parsed.projectReferences) {
        const refConfigPath = ts.resolveProjectReferencePath(ref);
        if (!ts.sys.fileExists(refConfigPath)) continue;
        const nested = resolveProjectReferenceInputs(refConfigPath, visited);
        collected.fileNames.push(...nested.fileNames);
        collected.optionsList.push(...nested.optionsList);
      }
      if (collected.fileNames.length > 0) {
        fileNames = Array.from(new Set([...fileNames, ...collected.fileNames]));
        // Best-effort merge, as before: later-referenced projects' options win over earlier ones. The
        // root's own options are applied LAST so the config the caller actually pointed at still wins -
        // which is also what keeps a mixed root's existing behaviour unchanged. This is an
        // approximation (referenced projects can legitimately differ) but it is used only for import
        // resolution and AST parsing here, not for type checking.
        const mergedReferences = collected.optionsList.reduce((merged, opts) => ({ ...merged, ...opts }), {} as ts.CompilerOptions);
        options = { ...mergedReferences, ...options };
        resolvedViaProjectReferences = true;
      }
    } else {
      // A root project that references nothing and reaches no file in a nested project's directory does not
      // describe that project: dify's root tsconfig includes only `*.ts` at the root, so `web/tsconfig.json`
      // (7,483 files) was never loaded, imports pulled web files in one at a time until the follow budget
      // ran out, and every commit was UNSAFE on ~247 "scoped source inventory" blockers (DiffCI/core#458).
      // Their inputs join the inventory only: every importer already resolves with its own nearest tsconfig
      // (optionsFor), so the root's options stay as they are and confidence is not capped, which would end
      // enforce mode for a repository whose root simply leaves a package to its own tsconfig.
      const rootDirectory = dirname(configPath);
      const reached = fileNames.map((file) => toPosix(relative(rootDirectory, file)));
      // A directory the root excludes by name was left out on purpose (DentalPresence excludes `devvit`).
      const rootExcludes = (Array.isArray(config.exclude) ? config.exclude : []).filter((entry: unknown): entry is string => typeof entry === "string")
        .map((entry: string) => entry.replace(/^\.\//, "").replace(/\/+$/, "")).filter((entry: string) => entry && !/[*?[{]/.test(entry));
      const uncovered = discoverNestedTsconfigPaths(repoPath).filter((nestedPath) => {
        const directory = toPosix(relative(rootDirectory, dirname(nestedPath)));
        // Test fixtures hold deliberately partial projects; a file there an import reaches is still followed.
        if (directory.split("/").some((part) => FIXTURE_DIRECTORY.test(part))) return false;
        if (rootExcludes.some((entry: string) => directory === entry || directory.startsWith(`${entry}/`))) return false;
        return directory !== "" && !directory.startsWith("..") && !reached.some((file) => file.startsWith(`${directory}/`));
      });
      const visited = new Set<string>([ts.sys.resolvePath ? ts.sys.resolvePath(configPath) : configPath]);
      const collected: { fileNames: string[]; optionsList: ts.CompilerOptions[] } = { fileNames: [], optionsList: [] };
      for (const nestedPath of uncovered) {
        const nested = resolveProjectReferenceInputs(nestedPath, visited);
        collected.fileNames.push(...nested.fileNames);
        collected.optionsList.push(...nested.optionsList);
      }
      if (collected.fileNames.length > 0) fileNames = Array.from(new Set([...fileNames, ...collected.fileNames]));
    }
  } else {
    // No root tsconfig.json. Instead of throwing (which previously crashed the whole analysis for
    // every monorepo with only per-package tsconfigs - biomejs/biome, calcom/cal.diy, and the 2026-08-24
    // blind baseline's "tsconfig crash" finding), discover the repository's nested per-package tsconfigs
    // and merge their inputs exactly like project references. The same "multiple sub-projects' compiler
    // options merged into one best-effort approximation" caveat applies, so resolvedViaProjectReferences
    // is set to cap confidence at PARTIAL. If there is genuinely no tsconfig anywhere (pure-Rust repo,
    // plain-JS repo), fileNames stays empty and computeConfidence() reports UNSAFE - a conservative
    // FALLBACK rather than an unhandled exception.
    const nestedConfigPaths = discoverNestedTsconfigPaths(repoPath);
    if (nestedConfigPaths.length > 0) {
      const visited = new Set<string>();
      const collected: { fileNames: string[]; optionsList: ts.CompilerOptions[] } = { fileNames: [], optionsList: [] };
      for (const nestedPath of nestedConfigPaths) {
        const nested = resolveProjectReferenceInputs(nestedPath, visited);
        collected.fileNames.push(...nested.fileNames);
        collected.optionsList.push(...nested.optionsList);
      }
      if (collected.fileNames.length > 0) {
        fileNames = Array.from(new Set(collected.fileNames));
        options = collected.optionsList.reduce((merged, opts) => ({ ...merged, ...opts }), {} as ts.CompilerOptions);
        resolvedViaProjectReferences = true;
      }
    } else {
      const plain = plainJavaScriptFiles(repoPath);
      if (plain.length > 0) {
        fileNames = plain;
        options = { ...PLAIN_JAVASCRIPT_OPTIONS };
      }
    }
  }

  // Stage 1B fix (2026-08-21, docs/research/2026-08-21-stage1b-*.md), root-caused in Stage 1A
  // (sindresorhus/execa): a real repository's tsconfig can exist and be entirely valid (so the repo is
  // correctly not excluded by the "no tsconfig" rule) yet be scoped ONLY to declaration-file validation
  // via an explicit "files" list with no "include" glob (a genuine, non-niche pattern for ESM-first
  // packages that hand-author both .js source and a separate .d.ts for `tsc`-only type-checking) - the
  // resulting Program never loads any real .js/.ts implementation source at all, producing a graph with
  // (effectively) zero source nodes despite real, testable code existing. Trigger is narrow and
  // specific: the tsconfig's own file list resolved to at least one file, but EVERY one of them is a
  // declaration file - not "the file list is merely small" (a genuinely small, correctly-scoped
  // tsconfig should not be second-guessed). When triggered, independently-discovered source files
  // (analyzer.ts's own glob-based source-root scan, entirely separate from and unaffected by the
  // tsconfig's own file-list scoping) are ADDED to the Program's root files - never replacing what the
  // tsconfig specified, only supplementing it.
  if (fileNames.length > 0 && fileNames.every((f) => f.endsWith(".d.ts")) && fallbackSourceRoots.length > 0) {
    const discovered = discoverFallbackSourceFiles(repoPath, fallbackSourceRoots);
    if (discovered.length > 0) {
      fileNames = Array.from(new Set([...fileNames, ...discovered]));
      // Real-world validation finding (2026-08-21, docs/research/2026-08-21-stage1b-*.md): merely
      // adding discovered .js files to rootNames is not sufficient - a tsconfig scoped to declaration-
      // only validation (this fallback's whole trigger condition) was never designed to compile .js at
      // all, so it correctly never sets allowJs. Without it, TypeScript does not treat the
      // fallback-added .js files as valid program members for AST/import extraction purposes. Only
      // forced on when the fallback itself already fired - never changes behavior for a repo whose
      // tsconfig was never mis-scoped in the first place.
      options = { ...options, allowJs: true };
    }
  }

  if (additionalSources.length) {
    fileNames = [...new Set([...fileNames, ...additionalSources])];
    options = { module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, target: ts.ScriptTarget.ES2022, ...options, allowJs: true };
  }
  // The graph extracts syntax and import edges; it never asks TypeScript for a type checker or
  // semantic diagnostics. Letting the Program resolve imports made it load every lib and node_modules
  // declaration file: 5.6s of a median 8.2s analysis across a dogfood repository's paired runs (2026-10-21
  // telemetry). Imports are resolved explicitly below with the original options, and an implementation
  // file the root list missed is parsed when an import reaches it, within a budget that fails closed.
  // `syntaxOnly` (scoped analysis) used to be the only caller given these options.
  void syntaxOnly;
  //
  // The Program is kept only for its file list: which root names exist, have a supported extension
  // and are not duplicates. Its host records each file's text and hands back an EMPTY source file
  // (2026-11-06). Parsing the real text there cost ~19.6 s of a ~32 s LobeHub analysis, and
  // `noResolve` does not stop the Program resolving every import it parsed - it only stops it adding
  // the targets - so each one was also probed on disk and then discarded. With noResolve and noLib the
  // file list does not depend on file contents, so it is unchanged. The text is parsed afterwards, in
  // parallel, with the options the Program passed here (see import-ref-extraction.ts).
  const programOptions: ts.CompilerOptions = { ...options, noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(programOptions);
  const rootTexts = new Map<string, ExtractionInput>();
  host.getSourceFile = (fileName, languageVersionOrOptions, onError) => {
    // As TypeScript's own host: an unreadable file is reported and parsed as empty, a missing one is absent.
    let text: string | undefined;
    try { text = host.readFile(fileName); } catch (error) { onError?.((error as Error).message); text = ""; }
    if (text === undefined) return undefined;
    const parse: ParseOptions = typeof languageVersionOrOptions === "object"
      ? { languageVersion: languageVersionOrOptions.languageVersion, impliedNodeFormat: languageVersionOrOptions.impliedNodeFormat, jsDocParsingMode: languageVersionOrOptions.jsDocParsingMode }
      : { languageVersion: languageVersionOrOptions };
    rootTexts.set(fileName, { fileName, text, parse });
    return ts.createSourceFile(fileName, "", languageVersionOrOptions);
  };
  const program = ts.createProgram({
    rootNames: fileNames,
    options: programOptions,
    host,
    configFileParsingDiagnostics,
  });

  return { program, options, fileNames, resolvedViaProjectReferences, rootTexts };
}

/**
 * Module resolution asks whether the same `node_modules` directories and candidate files exist for
 * every importer; the moduleResolutionCache does not cover those probes. They were the largest single
 * cost of graph construction (2026-10-21 profile). The tree does not change during one analysis, so
 * each answer is read from the disk once.
 */
function memoizedResolutionHost(system: ts.System): ts.ModuleResolutionHost {
  const memo = <T>(fn: (path: string) => T) => {
    const answers = new Map<string, T>();
    return (path: string) => {
      if (!answers.has(path)) answers.set(path, fn(path));
      return answers.get(path)!;
    };
  };
  return {
    fileExists: memo((path) => system.fileExists(path)),
    directoryExists: memo((path) => system.directoryExists(path)),
    readFile: memo((path) => system.readFile(path)),
    realpath: system.realpath ? memo((path) => system.realpath!(path)) : undefined,
    getCurrentDirectory: () => system.getCurrentDirectory(),
    getDirectories: memo((path) => system.getDirectories(path)),
    useCaseSensitiveFileNames: system.useCaseSensitiveFileNames,
  };
}

function classifySpecifier(specifier: string): "relative" | "absolute" | "alias" | "package" {
  if (specifier.startsWith("`./") || specifier.startsWith("`../")) return "relative";
  // `require("..")`, which a package's bin file often uses to load the package itself.
  if (specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../")) return "relative";
  if (specifier.startsWith("`/")) return "absolute";
  if (specifier.startsWith("/")) return "absolute";
  if (specifier.startsWith("`@/")) return "alias";
  if (specifier.startsWith("@/")) return "alias";
  if (specifier.startsWith("`~/")) return "alias";
  if (specifier.startsWith("~/")) return "alias";
  if (specifier.startsWith("`#")) return "alias";
  if (specifier.startsWith("#")) return "alias";
  return "package";
}

function expandAliasCandidates(
  specifier: string,
  aliases: { pattern: string; substitutions: string[] }[],
  repoPath: string,
): string[] {
  // As in TypeScript, an exact pattern wins, then the wildcard with the longest prefix, whatever their order.
  // SvelteKit's generated tsconfig lists `$lib` before `$lib/*`, and `$lib/Card.svelte` became the directory
  // `src/lib` (#585). An exact pattern still covers paths below it when no wildcard does.
  const rank = (pattern: string) => pattern === specifier ? Infinity : pattern.endsWith("/*") ? pattern.length : 0;
  for (const { pattern, substitutions } of [...aliases].sort((left, right) => rank(right.pattern) - rank(left.pattern))) {
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (specifier.startsWith(prefix)) {
        const rest = specifier.slice(prefix.length);
        return substitutions.map((sub) => {
          const base = sub.endsWith("/*") ? sub.slice(0, -1) : sub;
          return resolve(repoPath, base, rest);
        });
      }
    } else if (specifier === pattern || specifier.startsWith(`${pattern}/`)) {
      return substitutions.map((sub) => resolve(repoPath, sub));
    }
  }
  return [];
}

// Whether anything exists where a `paths` pattern sends `specifier`, or sends the package it names: a file, a
// directory, or a module written without its extension. Substitutes `*` as TypeScript does, wherever it is in
// the target (`"@vue/*": ["./packages/*/src"]`).
function aliasTargetExists(specifier: string, packageName: string, aliases: { pattern: string; substitutions: string[] }[], root: string): boolean {
  for (const name of new Set([specifier, packageName])) for (const { pattern, substitutions } of aliases) {
    const star = pattern.indexOf("*");
    const prefix = star < 0 ? pattern : pattern.slice(0, star), suffix = star < 0 ? "" : pattern.slice(star + 1);
    if (star < 0 ? name !== pattern : name.length < prefix.length + suffix.length || !name.startsWith(prefix) || !name.endsWith(suffix)) continue;
    const matched = name.slice(prefix.length, name.length - suffix.length);
    for (const substitution of substitutions) {
      // TypeScript allows one `*` in a target, and fills in the first.
      const at = substitution.indexOf("*");
      const target = resolve(root, at < 0 ? substitution : substitution.slice(0, at) + matched + substitution.slice(at + 1));
      if (["", ...SOURCE_EXTENSIONS, ".vue"].some((extension) => existsSync(target + extension))) return true;
    }
  }
  return false;
}

/**
 * Bundler import-query suffixes (2026-08-23, deepseek-harness Phase 5): Vite/webpack allow
 * `import css from "../styles/base.css?inline"` / `?raw` / `?url` / `?worker` (no `#` handling). The
 * query changes HOW the bundler loads the file, never WHICH file - so for resolution purposes the
 * specifier is the path before the first `?`/`#`. Without this every such import was "unresolved
 * internal module", which made the whole ui-theme package UNSAFE and blocked 5 of 30 deepseek merges
 * on nothing else. Applied only to relative/absolute/alias specifiers (bare package names cannot carry
 * a query); the original specifier is still what gets recorded in references.
 */
function stripImportQuery(specifier: string): string {
  // Only `?` - a leading `#` is a Node subpath import (`#internal/x`), and `#fragment` is not a bundler convention.
  const cut = specifier.indexOf("?");
  return cut <= 0 ? specifier : specifier.slice(0, cut);
}

function assetCandidates(
  importerAbs: string,
  specifier: string,
  aliases: { pattern: string; substitutions: string[] }[],
  repoPath: string,
): string[] {
  const candidates: string[] = [];
  if (specifier.startsWith(".")) {
    candidates.push(resolve(dirname(importerAbs), specifier));
  } else if (specifier.startsWith("/")) {
    candidates.push(resolve(repoPath, specifier.slice(1)));
  } else {
    candidates.push(...expandAliasCandidates(specifier, aliases, repoPath));
  }

  return candidates;
}

function findAssetCandidate(
  importerAbs: string,
  specifier: string,
  aliases: { pattern: string; substitutions: string[] }[],
  repoPath: string,
): string | undefined {
  // A directory satisfies `existsSync`, and a folder whose only entry points are platform files
  // (`only/index.native.js`, no `only/index.js`) then counted as an asset instead of an unresolved module,
  // so nothing selected the tests that load it (#597).
  return assetCandidates(importerAbs, specifier, aliases, repoPath).find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/** A file's extracted imports and exports; the graph keeps no syntax trees. */
interface ParsedSourceFile extends ExtractedImports {
  fileName: string;
}

function parsedSourceFile(sourceFile: ts.SourceFile): ParsedSourceFile {
  return { fileName: sourceFile.fileName, ...extractFromSourceFile(sourceFile) };
}

export interface BuildDependencyGraphOptions extends AnalyzeRepositoryOptions {
  vueAnalysisCache?: { directory: string; version: string };
  /** Per-file cache of extracted imports, keyed by content; warm runs skip parsing unchanged files. */
  importRefCache?: ImportRefCacheOptions;
  /** Worker threads for import extraction. Undefined chooses from the file count; 0 disables them. */
  parseWorkers?: number;
}

export async function buildDependencyGraph(
  options: BuildDependencyGraphOptions = {},
): Promise<DependencyGraphResult> {
  const start = process.hrtime.bigint();
  const phasesMs: Record<string, number> = {};
  let phaseStart = start;
  const markPhase = (name: string) => {
    const now = process.hrtime.bigint();
    phasesMs[name] = Number(now - phaseStart) / 1_000_000;
    phaseStart = now;
  };
  const repoPath = options.repoPath ? resolve(options.repoPath) : process.cwd();

  const profile = analyzeRepository(options);
  markPhase("repositoryDiscovery");
  const deno = profile.denoProject ? readDenoProject(repoPath, options.excludeDirs) : undefined;
  const scopeBlockers = applyVueScope(repoPath, profile);
  markPhase("scopeDiscovery");
  const scope = profile.vueScope;
  const physicalRepoRoot = scope ? realpathSync.native(repoPath) : "";
  const physicalPackageRoot = scope ? realpathSync.native(join(repoPath, scope.packageRoot)) : "";
  const scopePathChecks = new Map<string, boolean>();
  const outsideScope = (path: string): boolean => {
    if (!scope) return false;
    const cached = scopePathChecks.get(path);
    if (cached !== undefined) return cached;
    const lexicalOutside = !inVuePackage(path, scope.packageRoot) && !path.split("/").includes("node_modules");
    let outside = lexicalOutside;
    if (!outside && existsSync(join(repoPath, path))) {
      const physical = realpathSync.native(join(repoPath, path));
      const packageRelative = relative(physicalPackageRoot, physical).replace(/\\/g, "/");
      const repositoryRelative = relative(physicalRepoRoot, physical).replace(/\\/g, "/");
      outside = (packageRelative === ".." || packageRelative.startsWith("../") || /^[A-Za-z]:|^\//.test(packageRelative)) &&
        !(!repositoryRelative.startsWith("../") && !/^[A-Za-z]:|^\//.test(repositoryRelative) && (repositoryRelative.startsWith("node_modules/") || repositoryRelative.includes("/node_modules/")));
    }
    scopePathChecks.set(path, outside);
    return outside;
  };
  const files = adapterFiles(repoPath, options.excludeDirs).filter(path => !scope || inVuePackage(path, scope.packageRoot));
  markPhase("adapterInventory");
  const context = { repoPath, files, profile, vueAnalysisSession: {} };
  const cachedVue = options.vueAnalysisCache ? (await import("../cache/vue-analysis-cache.js")).analyzeVueCached : undefined;
  const adapterResults = REPOSITORY_ADAPTERS
    // CI runs the tests of only one of the repository's Maven and Gradle builds: the other says nothing about them.
    .filter((adapter) => !profile.jvmBuild || adapter.id !== (profile.jvmBuild === "maven" ? "gradle" : "maven"))
    .filter((adapter) => adapter.detect(context)).map((adapter) => adapter.id === "vue" && cachedVue && options.vueAnalysisCache
    ? cachedVue(context, options.vueAnalysisCache.directory, options.vueAnalysisCache.version) : adapter.analyze(context));
  markPhase("adapters");
  // An adapter that only confines blockers to directories models nothing, so it is not an active adapter:
  // it neither marks the repository as mixed-language nor adds that adapter's per-change checks.
  const contributions = adapterResults.filter((item) => !item.confinedOnly);
  // Deno settings DiffCI cannot read, or a package.json beside them (#589).
  const adapterBlockers = [...(profile.adapterBlockers ?? []), ...(deno?.profile.blockers ?? []), ...scopeBlockers, ...adapterResults.flatMap((item) => item.blockers)];
  // The directories each narrowable blocker is confined to ("" when one of its files is not confined).
  // Outside a declared Vue suite, a blocker confined to directories only is scoped to them below.
  const blockerScopes = new Map<string, Set<string>>();
  // Blockers a change reaches only through a changed file or one depending on it (see ScopedAdapterBlocker.reach).
  const dependentsOnly = new Set<string>();
  // Files outside a blocker's directories whose change reaches it (see ScopedAdapterBlocker.files).
  const blockerFiles = new Map<string, Set<string>>();
  // Files an unread component may load (see ScopedAdapterBlocker.dependencies).
  const blockerDependencies = new Map<string, Set<string>>();
  // Blockers about what an app's own files load, which a leaf app keeps to itself (see leafApps).
  const appBlockers = new Set<string>();
  // Unmodeled files of a language other than Svelte and Astro, which a leaf app is checked against (see leafApps).
  const otherLanguageFiles: string[] = [];
  const addScope = (reason: string, directory: string) => {
    if (scope) return;
    let scopes = blockerScopes.get(reason);
    if (!scopes) blockerScopes.set(reason, scopes = new Set());
    scopes.add(directory);
  };
  for (const { directory, reason } of deno?.profile.directoryBlockers ?? []) {
    if (!adapterBlockers.includes(reason)) adapterBlockers.push(reason);
    addScope(reason, directory);
  }
  const packageDirectories = new Map<string, string>();
  const packageScope = (path: string) => nearestPackageDirectory(repoPath, path, packageDirectories);
  // A root package can host an independent frontend beside a backend (Gitea's `web_src/` is one
  // package.json beside its Go module). Vue uncertainty originates in an SFC and cannot affect a
  // backend change unless the dependency graph reaches that frontend directory. Nested package
  // ownership remains stronger evidence when it exists; root-level and CI files stay global.
  const vueScope = (path: string) => packageScope(path)
    || (path.includes("/") && !path.startsWith(".github/") ? path.slice(0, path.indexOf("/")) : "");
  const declaredPackages = new Map<string, Set<string>>();
  /** Whether the importer's own package.json, or the root one, declares `name` as a dependency. */
  const declaresPackage = (importerRel: string, name: string) => [packageScope(importerRel), ""].some((directory) => {
    let names = declaredPackages.get(directory);
    if (!names) {
      let manifest: { dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object } | null = null;
      try { manifest = JSON.parse(readFileSync(join(repoPath, directory, "package.json"), "utf8")); } catch { /* No readable manifest declares nothing. */ }
      names = new Set([manifest?.dependencies, manifest?.devDependencies, manifest?.peerDependencies, manifest?.optionalDependencies].flatMap((group) => Object.keys(group ?? {})));
      declaredPackages.set(directory, names);
    }
    return names.has(name);
  });
  const workspaceRoots = new Set(declaredWorkspaceRoots(repoPath));
  const workspaceSources = new WorkspaceSources(repoPath, workspaceRoots);
  // The package manager links workspace packages only into workspace members (and the root project).
  const inWorkspace = (rel: string) => { const directory = packageScope(rel); return directory === "" || workspaceRoots.has(directory); };
  let realRepoRoot: string | undefined;
  const physicalRelative = (file: string): string | undefined => {
    try {
      realRepoRoot ??= realpathSync.native(repoPath);
      const rel = relative(realRepoRoot, realpathSync.native(file)).replace(/\\/g, "/");
      return rel && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel) ? rel : undefined;
    } catch { return undefined; }
  };
  // A Go package is a directory (#78): its blockers are scoped to the directory of the file that names them.
  const goScope = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  for (const item of contributions) for (const { path, reason } of [...(item.fileBlockers ?? []), ...(item.subjectBlockers ?? [])]) {
    if (item.id === "vue") appBlockers.add(reason);
    addScope(reason, item.id === "vue" ? vueScope(path) : item.id === "go" ? goScope(path) : packageScope(path));
  }
  for (const item of adapterResults) {
    for (const { directory, reason, files: reaching } of item.directoryBlockers ?? []) {
      if (!adapterBlockers.includes(reason)) adapterBlockers.push(reason);
      // Inside a declared Vue suite nothing is scoped, so the blocker stays global (fails closed).
      addScope(reason, directory);
      if (reaching?.length) {
        let known = blockerFiles.get(reason);
        if (!known) blockerFiles.set(reason, known = new Set());
        for (const file of reaching) known.add(file);
      }
    }
  }
  if (profile.diffciConfig?.configurationError && !adapterBlockers.includes(profile.diffciConfig.configurationError)) adapterBlockers.push(profile.diffciConfig.configurationError);
  // `go.crossLanguage` (#77): the repository declares its Go/JavaScript edges in `inputs`, so the graph plus
  // those declarations is the whole picture. Without it the hidden edges (HTTP, served build output, shared
  // schemas) make every change fall back.
  if (contributions.some((item) => item.id === "go") && files.some((file) => /\.(?:[cm]?[jt]sx?|vue)$/.test(file)) && !profile.diffciConfig?.go?.crossLanguage) {
    adapterBlockers.push("Mixed Go/JavaScript repositories require explicit cross-language dependencies; full validation required");
  }
  const rustModeled = contributions.some((item) => item.id === "rust");
  // Without a root Cargo.toml, every Rust file lies in a nested Cargo root that the Rust adapter confined
  // to its directory (#363): those files are not unmodeled files of the other adapters.
  const rustConfined = adapterResults.some((item) => item.id === "rust" && item.confinedOnly);
  const rustScope = rustLanguageFileScope(contributions);
  const cargoOnly = contributions.length === 1 && contributions[0]!.id === "rust";
  const mixedRustFiles = rustModeled ? files.filter(file => /\.(?:[cm]?[jt]sx?|vue|go|py|java|kt|cs|svelte|astro|c|h|cpp|cc|cxx)$/.test(file)) : [];
  if (mixedRustFiles.length) {
    const reason = "Mixed Rust/language repositories require explicit cross-language dependencies; full validation required";
    adapterBlockers.push(reason);
    for (const file of mixedRustFiles) addScope(reason, rustScope(file));
    if (cargoOnly) dependentsOnly.add(reason);
  }
  const pythonModeled = contributions.some((item) => item.id === "python");
  // A component under a test directory that only modeled test files import is a fixture (#495): the tests
  // that import it are modeled, so it hides nothing the planner cannot see. Sentry's one Dummy.svelte made
  // every change in packages/core plan the full suite. A component imported by anything else, or by nothing,
  // keeps the blocker; so does a change to the fixture itself (an unknown file falls back).
  const testFileSet = new Set([...profile.testFilePaths, ...contributions.flatMap((item) => item.testFiles)]);
  const fixtureOnly = (file: string): boolean => {
    if (!/\.(?:svelte|astro)$/.test(file) || !/(?:^|\/)(?:tests?|__tests__|__fixtures__|fixtures)\//.test(file)) return false;
    const directory = packageScope(file);
    if (!directory) return false;
    const name = posix.basename(file);
    let tested = false;
    for (const candidate of files) {
      if (candidate === file || !candidate.startsWith(`${directory}/`) || !/\.(?:[cm]?[jt]sx?|svelte|vue|astro)$/.test(candidate)) continue;
      let text: string;
      try { text = readFileSync(join(repoPath, candidate), "utf8"); } catch { return false; }
      if (!text.includes(name)) continue;
      const importers = [...text.matchAll(/["'`]([^"'`\n]*?)["'`]/g)].some((match) => /^\.\.?\//.test(match[1]!) && posix.normalize(posix.join(posix.dirname(candidate), match[1]!.replace(/[?#].*$/, ""))) === file);
      if (!importers) continue;
      if (!testFileSet.has(candidate)) return false;
      tested = true;
    }
    return tested;
  };
  const unmodeledLanguageFiles = contributions.length ? files.filter((file) => ((!pythonModeled && /\.py$/.test(file)) || (!rustModeled && !rustConfined && /\.rs$/.test(file)) || /\.(?:cs|svelte|astro)$/.test(file) || !contributions.some((item) => item.id === "maven" || item.id === "gradle") && /\.(?:java|kt)$/.test(file)) && !fixtureOnly(file)) : [];
  if (unmodeledLanguageFiles.length) {
    const reason = UNMODELED_LANGUAGES;
    adapterBlockers.push(reason);
    // A file outside every nested package is confined to its top-level directory (2026-11-26, decided with the
    // maintainer). A change to the file itself, or one reaching that directory through the graph, still falls
    // back, so a modeled test that runs the script stays covered. Accepted gap: unmodeled code that reads a
    // modeled file in another directory (a Python test opening a fixture elsewhere) no longer forces the full
    // suite when that file changes. Before this, one root package.json made every script in the repository
    // global (an outside Maven/TypeScript/Python adopter planned in full on every run). Root-level files and
    // .github/ (CI can run them against anything) stay global.
    for (const file of unmodeledLanguageFiles) {
      const directory = packageScope(file) || (file.includes("/") && !file.startsWith(".github/") ? file.slice(0, file.indexOf("/")) : "") || rustScope(file);
      addScope(reason, directory);
      if (!/\.(?:svelte|astro)$/.test(file)) otherLanguageFiles.push(file);
    }
    // An app with a package.json that no test loads and nothing uses matters only when it changes (decided with the
    // maintainer, #613: Svelte and Astro first, then every language, for Vercel AI's `examples/next-fastapi`).
    // Scripts outside such an app keep the rule above: what they read is not modelled.
    appBlockers.add(reason);
    // In a Cargo-only repository the unmodeled files are scripts Cargo never runs (#415).
    if (cargoOnly) dependentsOnly.add(reason);
  }
  profile.adapters = contributions.map(({ id, version, blockers }) => ({ id, version, blockers }));
  // Rust test targets and Gradle project paths are not Go packages; other adapters keep their existing routing here.
  profile.goTestPackages = Object.assign({}, ...contributions.filter((item) => item.id !== "rust" && item.id !== "gradle").map((item) => item.testPackages));
  profile.goTestEnvironment = contributions.find((item) => item.id === "go")?.executionEnv;
  profile.goTestModules = contributions.find((item) => item.id === "go")?.goTestModules;
  profile.goTestTagSets = contributions.find((item) => item.id === "go")?.goTestTagSets;
  const goContribution = contributions.find((item) => item.id === "go");
  profile.goModuleDependencies = goContribution?.goModuleDependencies;
  profile.goDependencyPaths = goContribution ? {
    sources: [...new Set(goContribution.sourcePaths)].sort(),
    embeds: [...new Set(goContribution.assetPaths)].sort(),
  } : undefined;
  profile.mavenTestModules = Object.assign({}, ...contributions.filter((item) => item.id === "maven").map((item) => item.testPackages));
  const gradleContribution = contributions.find((item) => item.id === "gradle");
  if (gradleContribution) {
    profile.gradleTestProjects = { ...gradleContribution.testPackages };
    profile.gradleWrapper = gradleContribution.gradleWrapper === true;
    if (gradleContribution.gradleTestTasks) profile.gradleTestTasks = gradleContribution.gradleTestTasks;
    if (gradleContribution.instrumentedTests) profile.instrumentedTests = gradleContribution.instrumentedTests;
    if (gradleContribution.androidResourceRoots) profile.androidResourceRoots = gradleContribution.androidResourceRoots;
  }
  const jvmContributions = contributions.filter((item) => item.jvmProjects);
  if (jvmContributions.length) {
    profile.jvmProjects = {};
    // A directory that both tools build keeps an entry only when they agree, else its removals run everything.
    for (const [dir, file] of jvmContributions.flatMap((item) => Object.entries(item.jvmProjects!))) {
      profile.jvmProjects[dir] = Object.hasOwn(profile.jvmProjects, dir) && profile.jvmProjects[dir] !== file ? "" : file;
    }
  }
  const rustContribution = contributions.find(item => item.id === "rust");
  if (rustContribution) {
    profile.rustTestPackages = { ...rustContribution.testPackages };
    profile.rustTestTargets = { ...rustContribution.rustTestTargets };
    profile.rustSources = [...new Set(rustContribution.sourcePaths)].sort();
    profile.rustAssets = [...new Set(rustContribution.assetPaths)].sort();
    if (rustContribution.rustManifestDirectories) profile.rustManifestDirectories = rustContribution.rustManifestDirectories;
    if (rustContribution.rustLockPackages) profile.rustLockPackages = rustContribution.rustLockPackages;
    if (rustContribution.rustRootFileReaders) profile.rustRootFileReaders = rustContribution.rustRootFileReaders;
    profile.rustTestInvocation = rustTestInvocation(repoPath, files, { allMembersTested: rustContribution.rustAllMembersTested });
    if (rustContribution.rustFeatureCoverage) profile.rustFeatureCoverage = rustContribution.rustFeatureCoverage;
    profile.rustDocumentationReaders = [...new Set(rustContribution.rustDocumentationReaders ?? [])].sort();
    if (rustContribution.rustTestOnlyFiles) profile.rustTestOnlyFiles = rustContribution.rustTestOnlyFiles;
  }
  const zigContribution = contributions.find((item) => item.id === "zig");
  if (zigContribution) {
    profile.zigSources = [...new Set(zigContribution.sourcePaths)].sort();
    profile.zigAssets = [...new Set(zigContribution.assetPaths)].sort();
    profile.zigTestTargets = { ...zigContribution.zigTestTargets };
  }
  const bloodContribution = contributions.find((item) => item.id === "blood");
  if (bloodContribution) {
    profile.bloodSources = [...new Set(bloodContribution.sourcePaths)].sort();
    profile.bloodTestTargets = { ...bloodContribution.bloodTestTargets };
  }
  const pythonContribution = contributions.find((item) => item.id === "python");
  if (pythonContribution) {
    profile.pythonSources = [...new Set(pythonContribution.sourcePaths)].sort();
    if (pythonContribution.assetPaths.length) profile.pythonAssets = pythonContribution.assetPaths;
    // Keep discovered tests in the graph, but never offer a partial pytest command for a Django suite.
    profile.pythonTests = [...new Set(pythonContribution.testFiles)].filter((file) =>
      !pythonContribution.djangoProjectDirectories?.some((dir) => !dir || file.startsWith(dir + "/"))).sort();
    if (pythonContribution.interpreter) profile.pythonInterpreter = pythonContribution.interpreter;
    if (pythonContribution.djangoSettings) profile.djangoSettings = pythonContribution.djangoSettings;
    if (pythonContribution.djangoTestLabels) profile.djangoTestLabels = pythonContribution.djangoTestLabels;
    if (pythonContribution.djangoRequestFiles) profile.djangoRequestFiles = pythonContribution.djangoRequestFiles;
  }
  const adapterTests = contributions.flatMap((item) => item.testFiles);
  profile.testFilePaths = [...new Set([...profile.testFilePaths, ...adapterTests])].sort();
  if (profile.testUniverse) {
    profile.testUniverse.discoveredTestFiles = profile.testFilePaths.length;
    const runners: Record<string, string> = { go: "go test", maven: "Maven", gradle: "Gradle", python: "pytest", rust: "cargo test", zig: "zig build", blood: "blood test" };
    const adapterRunners = contributions.flatMap((item) => {
      if (item.djangoProjectDirectories) return profile.pythonTests?.length ? ["Django", "pytest"] : ["Django"];
      return runners[item.id] ? [runners[item.id]!] : [];
    });
    if (adapterRunners.length) profile.testUniverse.adapterRunners = adapterRunners;
    profile.testUniverse.blindSpot = (profile.testUniverse.declaredFrameworks.length > 0 || adapterRunners.length > 0) && profile.testFilePaths.length === 0;
  }
  const entryPointPaths = new Set(profile.entryPoints.map((e) => e.path));

  const vueSources = scope || contributions.some((item) => item.id === "vue")
    ? files.filter((file) => /\.[cm]?[jt]sx?$/.test(file)).map((file) => join(repoPath, file)) : [];
  // Runner tests excluded by tsconfig still need their import edges in the graph.
  const testSources = profile.testFilePaths
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file))
    .map((file) => join(repoPath, file));
  let { program, options: compilerOptions, resolvedViaProjectReferences, rootTexts } = createProgram(scope ? join(repoPath, scope.packageRoot) : repoPath, scope ? [] : profile.sourceRoots, [...vueSources, ...testSources], Boolean(scope), deno?.sources.map((file) => join(repoPath, file)));
  markPhase("typescriptProgram");
  let moduleResolutionCache = ts.createModuleResolutionCache(
    repoPath,
    (x) => x,
    compilerOptions,
  );

  const programFiles = program
    .getSourceFiles()
    .map((sf) => sf.fileName)
    .filter((fileName) => fileName && !fileName.endsWith(".d.ts") && (!scope || inVuePackage(toRelativeInternal(repoPath, fileName) ?? "", scope.packageRoot)));
  // Imports are read only from the files the loop below resolves for.
  const extractionInputs = programFiles.filter((fileName) => {
    const rel = toRelativeInternal(repoPath, fileName);
    return rel && isSourceFileName(fileName) && !isExcludedPath(rel, options.excludeDirs ?? []);
  }).map((fileName) => {
    const input = rootTexts.get(fileName);
    if (!input) throw new Error(`TypeScript Program loaded ${fileName} without reading it through the graph host`);
    return input;
  });
  const extraction = await extractImportRefsForFiles(extractionInputs, { repoPath, workers: options.parseWorkers, cache: options.importRefCache });
  const extracted = new Map(extractionInputs.map((input, i) => [input.fileName, extraction.results[i]!]));
  // Decided while the texts are at hand, so the spawned-entry search below reads only files that can spawn.
  const neverSpawns = new Set<string>();
  for (const { fileName, text } of rootTexts.values()) if (!maySpawnNode(text)) neverSpawns.add(fileName);
  rootTexts.clear();
  const sourceFiles: ParsedSourceFile[] = programFiles.map((fileName) => ({
    fileName,
    ...(extracted.get(fileName) ?? { refs: [], referencedFiles: 0, locals: [], opaque: false, pathLiterals: [] }),
  }));
  for (const item of contributions) {
    for (const virtual of item.virtualSources) {
      sourceFiles.push(parsedSourceFile(ts.createSourceFile(join(repoPath, virtual.path), virtual.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)));
    }
  }
  markPhase("importExtraction");

  const internalSourcePaths = new Set<string>();

  for (const sf of sourceFiles) {
    const rel = toRelativeInternal(repoPath, sf.fileName);
    if (rel && isSourceFileName(sf.fileName) && !isExcludedPath(rel, options.excludeDirs ?? [])) {
      internalSourcePaths.add(rel);
    }
  }

  const edges: DependencyEdge[] = contributions.flatMap((item) => item.edges);
  const unresolved: UnresolvedDependency[] = [];
  const references: ResolutionReference[] = [];
  const assetPaths = new Set<string>(contributions.flatMap((item) => item.assetPaths));
  for (const item of contributions) for (const path of item.sourcePaths) internalSourcePaths.add(path);
  // Language adapters can identify a computed load but cannot add an edge to its unknown target.
  // Represent it in the common unresolved shape so ImpactAnalyzer selects only the tests that reach
  // the importer. Python sources are genuine graph nodes even though TypeScript did not parse them (#382).
  for (const item of contributions) {
    for (const importer of item.computedImportPaths ?? []) {
      unresolved.push({
        importer,
        specifier: "<computed Python import>",
        reason: PYTHON_COMPUTED_IMPORT_REASON,
        dynamic: true,
        computed: true,
        typeOnly: false,
      });
    }
  }
  const edgeKeys = new Set<string>(edges.map((edge) => `${edge.from}|${edge.to}|${edge.kind}`));
  const replacedMockEdges = new Map<string, DependencyEdge>();
  const bindings: Record<string, ModuleBindings> = {};
  const bindingsOf = (path: string): ModuleBindings => (bindings[path] ??= { locals: [], imports: {}, reexports: {} });

  /** Records what a runtime edge binds; an edge without a parsed statement binds the whole module. */
  function recordBinding(from: string, to: string, kind: DependencyEdgeKind, ref?: ImportRef): void {
    if (kind === "asset") return;
    const b = bindingsOf(from);
    if (kind === "type-import") {
      if (!(b.typeImports ??= []).includes(to)) b.typeImports.push(to);
      return;
    }
    if (ref?.reexport) {
      const r = (b.reexports[to] ??= { pairs: [], star: false, namespaces: [] });
      if (ref.reexport.star) r.star = true;
      if (ref.reexport.namespace) r.namespaces.push(ref.reexport.namespace);
      for (const pair of ref.reexport.pairs ?? []) r.pairs.push(pair);
      return;
    }
    const current = b.imports[to];
    if (!ref?.names || current === "*") b.imports[to] = "*";
    else b.imports[to] = [...new Set([...(current ?? []), ...ref.names])];
  }

  function addEdge(from: string, to: string, kind: DependencyEdgeKind, ref?: ImportRef): void {
    recordBinding(from, to, kind, ref);
    const key = `${from}|${to}|${kind}`;
    if (edgeKeys.has(key)) {
      // A second statement that loads the module (an import, an automock) makes this a real dependency.
      if (!ref?.mockReplaced) delete replacedMockEdges.get(key)?.replacedMock;
      return;
    }
    edgeKeys.add(key);
    const edge: DependencyEdge = { from, to, kind, ...(ref?.mockReplaced ? { replacedMock: true } : {}) };
    if (edge.replacedMock) replacedMockEdges.set(key, edge);
    edges.push(edge);
  }

  /** Followed files with a syntax error (#621). */
  const unparsedFiles = new Set<string>();

  function recordUnresolved(
    importerRel: string,
    ref: ImportRef,
    reason: string,
    generatedIn?: string,
    targetRoot?: string,
  ): void {
    // An unparsed file's own record already selects every test that loads it, and an import recovered from
    // broken text may be one it does not have.
    if (ref.mock || unparsedFiles.has(importerRel)) return;
    // A nested workspace package can safely confine a computed load only when impact analysis can
    // also prove that every known caller remains in that package. Root and unowned files deliberately
    // carry no scope, so they retain the repository-wide conservative behavior.
    // `generatedIn` is "" for the root package of a single-package repository (#481), so it is tested
    // against undefined rather than for truthiness.
    const generated = generatedIn !== undefined;
    const workspaceRoot = generatedIn ?? (ref.computed ? workspaceSources.packageContaining(importerRel)?.root : undefined);
    unresolved.push({
      importer: importerRel,
      specifier: ref.specifier,
      reason,
      dynamic: ref.dynamic,
      ...(ref.computed || generated ? { computed: true } : {}),
      ...(generated ? { generated: true } : {}),
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      ...(targetRoot !== undefined ? { targetRoot } : {}),
      ...(ref.astroContentGlob ? { astroContentGlob: true } : {}),
      ...(ref.computed && ref.jsonOnly ? { jsonOnly: true } : {}),
      ...(ref.computed && ref.bareDefault ? { bareDefault: true } : {}),
      typeOnly: ref.kind === "type-import",
    });
  }

  // A relative import of a file the importer's own workspace package gitignores is build output that a
  // clean checkout lacks (sentry-mcp's src/generated grammar, Prisma clients: #411). Its target is not
  // knowable, but its contents come from the package's generator, so it is modelled as a computed load
  // owned by that package: the tests that run the importer are selected whenever the package changes
  // or a change reaches the importer. Root, unowned and cross-package targets stay unresolved.
  const isGitIgnored = gitIgnoreMatcher((path) => { try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; } });
  //
  // A single-package repository (renewedtab's gitignored src/app/locale/compiled/*.json, written by
  // `npm run trans:compile`: #481) has no workspace package, so its root package.json is the owner and
  // the "package" is the whole repository. That is only sound when nothing else can own the files: no
  // declared workspaces, and no package.json between the root and the importer or its target. Then
  // every change counts as a change to the owning package, so the importer's tests run for any change.
  // Which change feeds the generator (its script, its inputs, a file its inputs import) is not provable,
  // and selecting those tests on every change is what keeps that case safe: the generated module can
  // only affect a test that loads the importer. Tests that never load the importer stay unselected,
  // which is the whole gain over a full run.
  const singlePackageRoot = workspaceRoots.size === 0 && existsSync(join(repoPath, "package.json"));
  /** The directory a relative import names when it holds a package.json: Node loads that package's `main`. */
  function importedPackageDirectory(importerRel: string, specifier: string): string | undefined {
    const target = posix.join(posix.dirname(importerRel), specifier).replace(/\/+$/, "");
    const directory = target === "." ? "" : target;
    return directory !== ".." && !directory.startsWith("../") && existsSync(join(repoPath, directory, "package.json")) ? directory : undefined;
  }

  function generatedTargetPackage(importerRel: string, specifier: string): string | undefined {
    // The root package's own entry, missing until a build: nothing says which source it is made from, so the
    // tests that load it run on every code change.
    if (specifier.startsWith(".") && importedPackageDirectory(importerRel, specifier) === "") return "";
    const pkg = workspaceSources.packageContaining(importerRel)
      ?? (singlePackageRoot && packageScope(importerRel) === "" ? { root: "" } : undefined);
    if (!pkg) return undefined;
    const within = (path: string) => pkg.root === "" ? !path.startsWith("../") && path !== ".." && packageScope(path) === "" : path.startsWith(`${pkg.root}/`) && workspaceSources.packageContaining(path)?.root === pkg.root;
    const targets = specifier.startsWith("#") ? packageImportsTargets(pkg.root, specifier) : [posix.normalize(posix.join(posix.dirname(importerRel), specifier.split(/[?#]/)[0]!))];
    const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".d.ts", ".json"];
    for (const target of targets) {
      if (!within(target)) continue;
      const candidates = [target, ...extensions.map((ext) => `${target}${ext}`), ...extensions.map((ext) => `${target}/index${ext}`)];
      // A directory-only ignore (`styled-system`, no slash) matches the directory, not the files below it.
      const prefix = pkg.root ? `${pkg.root}/` : "";
      const parts = target.slice(prefix.length).split("/");
      for (let i = 1; i < parts.length; i++) candidates.push(`${prefix}${parts.slice(0, i).join("/")}`);
      if (candidates.some(isGitIgnored)) return pkg.root;
    }
    return undefined;
  }

  // Build output left on disk (2026-12-23, DiffCI/core's own dist-client). A gitignored file that a local build
  // wrote resolves like source, but its contents come from sources no edge names: once `packages/a/dist` or
  // `dist-client` existed, a test that imported or spawned it was no longer selected for a change it runs, while
  // a clean checkout, where the file is missing, selected it. So such a file is treated as if it were missing. A
  // file Git tracks despite an ignore rule is source. Its own imports still count: the edge to it is kept.
  let trackedFiles: Set<string> | undefined;
  function isBuiltOutput(path: string): boolean {
    const parts = path.split("/");
    if (parts.includes("node_modules") || !parts.some((_, index) => isGitIgnored(parts.slice(0, index + 1).join("/")))) return false;
    if (!trackedFiles) {
      try {
        trackedFiles = new Set(execFileSync("git", ["ls-files", "-z"], { cwd: repoPath, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).split("\0"));
      } catch { trackedFiles = new Set(); }
    }
    return !trackedFiles.has(path);
  }

  /** Records an import that resolved to build output on disk as the same import is recorded without the build.
   * True when an edge to the source it is compiled from is the whole picture. */
  function recordBuiltImport(importerRel: string, ref: ImportRef, specifier: string, target: string): boolean {
    const pkg = workspaceSources.packageContaining(target);
    const source = pkg ? workspaceSources.sourceForFile(pkg, target) : undefined;
    if (source && source !== target && !isBuiltOutput(source) && followImplementation(join(repoPath, source), source)) {
      addEdge(importerRel, source, ref.kind, ref);
      recordReference("internal-source", importerRel, ref);
      return true;
    }
    const owner = specifier.startsWith(".") || specifier.startsWith("#") ? generatedTargetPackage(importerRel, specifier)
      : pkg?.root ?? (singlePackageRoot && packageScope(target) === "" ? "" : undefined);
    if (owner !== undefined && !ref.dynamic) bindingsOf(importerRel).computedAtLoad = true;
    recordUnresolved(importerRel, ref, owner === undefined ? "resolved to gitignored build output of another package"
      : owner ? `gitignored generated module inside workspace package ${owner}` : "gitignored generated module inside the repository's single package", owner);
    return false;
  }

  // A `#name` import resolves through the package's own `imports` map. Returns the repository-relative
  // targets it names (a string, or every string in a conditions object), `*` filled in from the specifier.
  function packageImportsTargets(packageRoot: string, specifier: string): string[] {
    let map: unknown;
    try { map = (JSON.parse(readFileSync(join(repoPath, packageRoot, "package.json"), "utf8")) as { imports?: unknown }).imports; } catch { return []; }
    if (!map || typeof map !== "object") return [];
    const out: string[] = [];
    const collect = (value: unknown, star: string): void => {
      if (typeof value === "string") { if (value.startsWith("./")) out.push(posix.normalize(posix.join(packageRoot, value.replace(/\*/g, star)))); }
      else if (Array.isArray(value)) value.forEach((item) => collect(item, star));
      else if (value && typeof value === "object") Object.values(value).forEach((item) => collect(item, star));
    };
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      const at = key.indexOf("*");
      if (at < 0) { if (key === specifier) collect(value, ""); continue; }
      const head = key.slice(0, at), tail = key.slice(at + 1);
      if (specifier.length >= key.length - 1 && specifier.startsWith(head) && specifier.endsWith(tail)) collect(value, specifier.slice(head.length, specifier.length - tail.length));
    }
    return out;
  }

  function recordReference(
    resolution: ResolutionReference["resolution"],
    importer: string,
    ref: ImportRef,
  ): void {
    if (ref.mock && resolution === "unresolved") return;
    references.push({
      resolution,
      specifier: ref.specifier,
      importer,
      kind: ref.kind,
      dynamic: ref.dynamic,
    });
  }

  let routeFiles: Map<string, string[]> | undefined;
  function addAsset(assetRel: string): void {
    if (assetPaths.has(assetRel)) return;
    assetPaths.add(assetRel);
    readComponent(assetRel);
    for (const companion of routeCompanions(assetRel, routeFiles ??= routeFilesByDirectory(files))) {
      if (isExcludedPath(companion, options.excludeDirs ?? [])) continue;
      if (!isSourceFileName(companion)) recordAssetEdge(assetRel, companion);
      else if (followImplementation(join(repoPath, companion), companion)) addEdge(assetRel, companion, "import");
    }
  }
  function recordAssetEdge(importerRel: string, assetRel: string, ref?: ImportRef): void {
    addAsset(assetRel);
    // A component runs its own imports, so export-level selection must see the import that loads it (#585).
    if (ref && READABLE_COMPONENT.test(assetRel)) addEdge(importerRel, assetRel, ref.kind, ref);
    else addEdge(importerRel, assetRel, "asset");
  }

  /** Svelte and Astro components whose scripts are resolved like any module's (component-scripts.ts, #585).
   * One not in here, or with an import that does not resolve, keeps the unread-component blocker (#584). */
  const readComponents = new Set<string>();
  const componentConfigs = files.filter((file) => /(?:^|\/)(?:svelte|vite|vitest|astro|next|jest|webpack|rspack|rsbuild|rslib)(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/.test(file));
  const configsAddingImports = new Map<string, boolean>();
  /** The configuration of this component's package, or of one around it, that can add imports the component
   * does not state; undefined when there is none. */
  function configAddingImports(rel: string): string | undefined {
    const markdown = /\.(?:mdx|svx)$/.test(rel);
    return componentConfigs.find((config) => {
      const directory = packageScope(config);
      if (directory && !rel.startsWith(`${directory}/`)) return false;
      const key = `${markdown}:${config}`;
      let adds = configsAddingImports.get(key);
      if (adds === undefined) {
        try {
          const text = readFileSync(join(repoPath, config), "utf8");
          adds = markdown ? configurationAddsMarkdownImports(text, config) : configurationAddsImports(text, config);
        } catch { adds = true; }
        configsAddingImports.set(key, adds);
      }
      return adds;
    });
  }
  function readComponent(rel: string): void {
    if (scope || !READABLE_COMPONENT.test(rel) || isExcludedPath(rel, options.excludeDirs ?? [])) return;
    try {
      if (configAddingImports(rel)) return;
      const script = componentScript(rel, readFileSync(join(repoPath, rel), "utf8"));
      if (script === undefined) return;
      const parsed = parsedSourceFile(ts.createSourceFile(join(repoPath, rel), script, ts.ScriptTarget.Latest, true, rel.endsWith(".mdx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
      // The default export is the compiled component, which the script does not show.
      sourceFiles.push({ ...parsed, refs: parsed.refs.filter((ref) => !GENERATED_TYPES.test(ref.specifier)), opaque: true });
      readComponents.add(rel);
    } catch { /* Unreadable: its imports stay unknown. */ }
  }

  let fileSet: Set<string> | undefined;
  /** Where Vite may resolve a root-absolute glob for this importer: each enclosing directory holding a
   * Vite or Vitest configuration, and the repository root (Vite's default root when run from there).
   * Matches in every candidate are unioned, which can only over-select (2026-11-06: LobeHub's
   * `import.meta.glob('/locales/*\/ui.json')` kept two desktop tests selected on every commit). */
  function viteRoots(importerAbs: string): string[] {
    const roots = new Set<string>([repoPath]);
    for (let directory = dirname(importerAbs); toRelativeInternal(repoPath, directory) !== undefined; directory = dirname(directory)) {
      const rel = toRelativeInternal(repoPath, directory)!;
      const prefix = rel === "." ? "" : `${rel}/`;
      if (VITE_CONFIG_NAMES.some((name) => (fileSet ??= new Set(files)).has(prefix + name))) roots.add(directory);
      if (rel === "." || dirname(directory) === directory) break;
    }
    return [...roots];
  }

  // `astro:content` is a virtual module that serves the collections the project's content config declares. No
  // edge joined it back to that config, so a changed content file reached the config and no test (#593).
  const astroConfigs = files.filter((file) => ASTRO_CONTENT_CONFIG.test(file) && !isExcludedPath(file, options.excludeDirs ?? []));
  /** The directory Astro's `src/content` paths and loader paths are relative to. */
  const astroProjectRoot = (config: string): string => {
    const source = config.replace(ASTRO_CONTENT_CONFIG, "");
    return source === "src" ? "" : source.endsWith("/src") ? source.slice(0, -4) : packageScope(config);
  };
  const contentLoads: NonNullable<DependencyGraphResult["contentLoads"]> = [];
  /** Collections without a loader are read from `src/content/`, whether a config declares them or not. */
  function astroContentFiles(reader: string, directory: string): string[] {
    contentLoads.push({ reader, directory, regex: ".*" });
    return files.filter((file) => file.startsWith(directory) && !isSourceFileName(file));
  }
  /** What an `astro:content` import of this file may load: its own package's configs, else every config, and
   * without any config the package's content files themselves. */
  function astroContentTargets(importerRel: string): string[] {
    const own = astroConfigs.filter((config) => packageScope(config) === packageScope(importerRel));
    const configs = own.length ? own : astroConfigs;
    return configs.length ? configs : astroContentFiles(importerRel, posix.join(packageScope(importerRel), "src/content/"));
  }

  /** Every repository file a bounded computed load can name, or undefined to keep it computed: the
   * base directory does not resolve, nothing matches, or a match is neither an asset nor source that can
   * be read. Source outside every tsconfig is followed as for a literal import (#617: Strapi's admin loads
   * `./translations/${locale}.js`, and its one `.js` file is in no tsconfig). Alias directories resolve as in
   * findAssetCandidate, and all candidates are unioned. */
  function resolvePatternTargets(importerAbs: string, patterns: NonNullable<ImportRef["patterns"]>, importerOptions: ts.CompilerOptions): string[] | undefined {
    const compilerAliases = Object.entries(importerOptions.paths ?? {}).map(([pattern, substitutions]) => ({ pattern, substitutions }));
    const aliasRoot = importerOptions.baseUrl ?? (importerOptions as { pathsBasePath?: string }).pathsBasePath ?? repoPath;
    const included = new Set<string>();
    const excluded = new Set<string>();
    for (const pattern of patterns) {
      const base = pattern.base.replace(/\/+$/, "") || ".";
      if (base.startsWith("/") && !pattern.viteRoot) return undefined;
      const directories = pattern.astroContentBase ? [resolve(repoPath, astroProjectRoot(toRelativeInternal(repoPath, importerAbs)!), base)]
        : pattern.viteRoot ? viteRoots(importerAbs).map((root) => join(root, base))
        : base.startsWith(".") ? [resolve(dirname(importerAbs), base)]
        : [...expandAliasCandidates(base, compilerAliases, aliasRoot), ...expandAliasCandidates(base, profile.pathAliases, repoPath)];
      const matcher = new RegExp(`^${pattern.regex}$`);
      for (const directory of directories) {
        const rel = toRelativeInternal(repoPath, directory);
        if (rel === undefined) continue;
        const prefix = rel === "." ? "" : `${rel}/`;
        if (pattern.astroContentBase && !pattern.negated) contentLoads.push({ reader: toRelativeInternal(repoPath, importerAbs)!, directory: prefix, regex: pattern.regex });
        for (const file of files) {
          if (file.startsWith(prefix) && matcher.test(file.slice(prefix.length))) (pattern.negated ? excluded : included).add(file);
        }
        // `./x/${name}.js` also loads `x/name.ts` where TypeScript is resolved by its output name.
        if (!pattern.negated && !pattern.viteRoot && !pattern.astroContentBase && [...included].some((file) => /\.[cm]?js$/.test(file))) {
          for (const file of files) {
            if (/\.[cm]?tsx?$/.test(file) && file.startsWith(prefix) && matcher.test(file.slice(prefix.length).replace(/\.([cm]?)tsx?$/, ".$1js"))) included.add(file);
          }
        }
      }
    }
    const importerRel = toRelativeInternal(repoPath, importerAbs);
    const targets = [...included].filter((file) => !excluded.has(file) && file !== importerRel).sort();
    // An Astro loader reads any match as data, `.mdx` and `.mdoc` included.
    if (!targets.length || !patterns.some((pattern) => pattern.astroContentBase) && targets.some((file) => !internalSourcePaths.has(file) && !isAssetFileName(file)
      && (scope !== undefined || !isSourceFileName(file) || infrastructureRole(file) === "code" || !followImplementation(join(repoPath, file), file, true)))) return undefined;
    return targets;
  }

  let filesParsed = sourceFiles.length;
  let followedImplementationFiles = 0;
  // Implementation files outside the tsconfig inventory that an import may still pull in before the graph
  // fails closed. A fixed 500 was too small for monorepos whose tests and their helpers sit outside every
  // tsconfig: 2026-11-06, payloadcms/payload's solution tsconfig covers packages/*/src only, while test/,
  // templates/ and tools/ hold about 2,700 imported source files, so every commit was UNSAFE with about
  // 220 blockers. Scale with the repository instead, keeping a floor for small inventories.
  const followBudget = Math.max(5000, sourceFiles.length);

  // Resolve each importer with its own nearest project, never another package's
  // aliases. Invalid project configuration remains a hard safety blocker.
  const projectOptions = new Map<string, ts.CompilerOptions>();
  const resolutionHost = memoizedResolutionHost(ts.sys);
  /** Whether an invalid configuration is invalid only because a base it extends comes from a package that is not
   * installed. A read-only source clone deliberately has no node_modules, so TypeScript reports a package-based
   * `extends` as 5083/6053. The options the repository's own files state are still parsed, and are safer than
   * borrowing another package's aliases. The package can be named directly, by a local configuration this one
   * extends (Sanity, Jest, Formbricks, Backstage), or as a path into node_modules (Vercel's AI SDK).
   * Two things keep the blocker: any other diagnostic, and a base that is a package of this repository and
   * states aliases, because ignoring those would hide imports. */
  function hasUnavailableExternalBase(config: unknown, errors: readonly ts.Diagnostic[], configFile: string): boolean {
    if (!errors.every(error => isNoInputError(error) || error.code === 5083 || error.code === 6053)) return false;
    const visited = new Set<string>([resolve(configFile)]);
    let packageBase = false, missingLocal = false, hiddenAliases = false;
    const basesOf = (value: unknown): string[] => {
      const raw = value && typeof value === "object" ? (value as { extends?: unknown }).extends : undefined;
      return (Array.isArray(raw) ? raw : [raw]).filter((entry): entry is string => typeof entry === "string");
    };
    const isPath = (value: string) => value.startsWith(".") || value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
    const readable = (path: string) => [path, `${path}.json`, join(path, "tsconfig.json")].find((file) => ts.sys.fileExists(file));
    const visit = (value: unknown, directory: string, insidePackage: boolean): void => {
      const options = value && typeof value === "object" ? (value as { compilerOptions?: Record<string, unknown> }).compilerOptions : undefined;
      if (insidePackage && options && ["paths", "baseUrl", "rootDirs"].some((name) => options[name] !== undefined)) hiddenAliases = true;
      for (const base of basesOf(value)) {
        const installed = /(?:^|[\\/])node_modules[\\/](?!.*[\\/]node_modules[\\/])(.+)$/.exec(base)?.[1]?.replace(/\\/g, "/");
        const local = isPath(base) ? readable(resolve(directory, base)) : undefined;
        const specifier = installed ?? (isPath(base) ? undefined : base);
        let file = local;
        if (!file && specifier) {
          packageBase = true;
          const owner = workspaceSources.packageFor(specifier);
          file = owner && readable(join(repoPath, owner.pkg.root, owner.subpath));
        } else if (!file) { missingLocal = true; continue; }
        if (!file || visited.has(resolve(file))) continue;
        visited.add(resolve(file));
        const read = ts.readConfigFile(toPosix(file), ts.sys.readFile);
        if (!read.error) visit(read.config, dirname(file), insidePackage || !local);
      }
    };
    visit(config, dirname(configFile), false);
    if (hiddenAliases || !packageBase) return false;
    // A local base that is missing too stays fatal, unless this file itself names the package beside it.
    return !missingLocal || basesOf(config).some((base) => !isPath(base));
  }
  // No file matches `include` (18003), or `files` is an empty list (18002), as in Vercel AI's Angular example
  // (#610). Neither changes how a file the configuration does govern resolves its imports.
  function isNoInputError(error: ts.Diagnostic): boolean {
    return error.code === 18003 || error.code === 18002;
  }
  // The bundled TypeScript (5.9) rejects `target`/`lib` values that newer compilers accept, such as
  // TypeScript 6's "es2025" (jshttp/cookie, first GitLab run 2026-11-05: every plan FULL). Neither
  // option names a file or alias, so the rejection does not change what an import resolves to - with
  // one exception: an unset `module` defaults from `target`, and `moduleResolution` from `module`.
  // The diagnostic is therefore ignored only when the project states `module` or `moduleResolution`
  // itself. Every other 6046 (an unknown `module` or `moduleResolution` value) stays fatal.
  function isNewerTargetOrLibValue(error: ts.Diagnostic, parsedOptions: ts.CompilerOptions): boolean {
    if (error.code !== 6046) return false;
    if (parsedOptions.module === undefined && parsedOptions.moduleResolution === undefined) return false;
    const text = ts.flattenDiagnosticMessageText(error.messageText, "\n");
    return /'--(?:target|lib)'/.test(text);
  }
  // Nearest tsconfig.json per importer directory. Probing the disk for every importer walked to the
  // repository root once per file: about a third of graph build time on a 2,000-file repository (2026-10-21).
  const nearestConfig = new Map<string, ts.CompilerOptions>();
  function optionsFor(file: string): ts.CompilerOptions {
    const key = dirname(file);
    let options = nearestConfig.get(key);
    if (!options) { options = withSvelteKitAliases(file, findOptionsFor(file)); nearestConfig.set(key, options); }
    return options;
  }

  const svelteKitProjects = new Map<string, SvelteKitAliases | undefined>();
  /** The aliases of the SvelteKit project in this package directory; undefined when it is not one (#585). */
  function svelteKitProject(directory: string): SvelteKitAliases | undefined {
    if (svelteKitProjects.has(directory)) return svelteKitProjects.get(directory);
    const prefix = directory ? `${directory}/` : "";
    const own = files.filter((path) => path.startsWith(prefix) && !path.slice(prefix.length).includes("/") && (SVELTE_CONFIG.test(path) || VITE_CONFIG_NAMES.includes(path.slice(prefix.length))));
    let project: SvelteKitAliases | undefined;
    if (own.length && declaresPackage(`${prefix}package.json`, "@sveltejs/kit")) {
      try {
        const configs = own.map((path) => ({ path, text: readFileSync(join(repoPath, path), "utf8") }));
        if (configs.some(({ path, text }) => SVELTE_CONFIG.test(path) || usesSvelteKitPlugin(text))) project = svelteKitAliases(configs);
      } catch { project = { paths: {}, unknown: `${own[0]} cannot be read` }; }
    }
    svelteKitProjects.set(directory, project);
    return project;
  }

  /** SvelteKit resolves `$lib` and its `alias` option itself. TypeScript learns them from a generated tsconfig,
   * which a clean checkout does not have and a project without a tsconfig.json never uses (#585). */
  function withSvelteKitAliases(file: string, found: ts.CompilerOptions): ts.CompilerOptions {
    const importer = toRelativeInternal(repoPath, file);
    const directory = importer === undefined ? "" : packageScope(importer);
    const project = importer === undefined || found.paths?.$lib ? undefined : svelteKitProject(directory);
    if (!project) return found;
    if (project.unknown && found.paths && GENERATED_CONFIGS.some((path) => existsSync(join(repoPath, directory, path)))) return found;
    if (project.unknown) {
      const reason = `SvelteKit path aliases are not known: ${project.unknown}; run \`svelte-kit sync\` before DiffCI, or full validation is required`;
      if (!adapterBlockers.includes(reason)) adapterBlockers.push(reason);
      addScope(reason, directory);
      return found;
    }
    const root = join(repoPath, directory);
    const paths = Object.fromEntries(Object.entries(project.paths).map(([name, target]) => [name, [toPosix(resolve(root, target))]]));
    return { ...found, paths: { ...paths, ...found.paths } };
  }

  // Sibling directories share every ancestor above them, so each directory is probed once.
  const holdsConfig = new Map<string, boolean>();
  function findOptionsFor(file: string): ts.CompilerOptions {
    // Deno resolves through deno.json, not through a tsconfig an editor may keep beside it.
    if (deno) return compilerOptions;
    let directory = dirname(file);
    while (toRelativeInternal(repoPath, directory) !== undefined) {
      const config = join(directory, "tsconfig.json");
      let held = holdsConfig.get(directory);
      if (held === undefined) holdsConfig.set(directory, held = existsSync(config));
      if (held) {
        if (!projectOptions.has(config)) {
          const read = ts.readConfigFile(toPosix(config), ts.sys.readFile);
          // The base SvelteKit generates is not committed. Its resolver options are fixed, and its aliases
          // come from `withSvelteKitAliases`, so without the file the project's own options are enough (#585).
          const configPath = toRelativeInternal(repoPath, config);
          if (!read.error && configPath && extendsSvelteKitConfig(read.config) && !GENERATED_CONFIGS.some((path) => existsSync(join(directory, path))) && svelteKitProject(packageScope(configPath))) {
            const { extends: _generated, ...own } = read.config as { extends?: unknown; compilerOptions?: object };
            read.config = { ...own, compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "esnext", allowJs: true, verbatimModuleSyntax: true, ...own.compilerOptions } };
          }
          const parsed = read.error ? undefined : ts.parseJsonConfigFileContent(read.config, ts.sys, directory, undefined, config);
          const errors = parsed ? parsed.errors.filter(error => !isNewerTargetOrLibValue(error, parsed.options)) : [];
          const invalid = !parsed || errors.some(error => !isNoInputError(error))
            && !hasUnavailableExternalBase(read.config, errors, config);
          if (invalid) {
            const configRel = toRelativeInternal(repoPath, config);
            const reason = `Invalid importer TypeScript configuration: ${configRel}`;
            adapterBlockers.push(reason);
            appBlockers.add(reason);
            // Only the files this configuration governs resolve with the wrong options. That is confined
            // to a nested package only when no workspace package links to it by name and nothing the
            // configuration states points outside the package (an alias there would hide its edges).
            if (configRel) addScope(reason, read.error ? "" : confinedConfigScope(repoPath, configRel, read.config, packageScope(configRel), workspaceRoots, extendsGeneratedFrameworkConfig(read.config)));
            projectOptions.set(config, compilerOptions);
          } else {
            // A target newer than the bundled compiler knows is at least its newest one.
            const droppedTarget = parsed.errors.some(error => !errors.includes(error) && /'--target'/.test(ts.flattenDiagnosticMessageText(error.messageText, "\n")));
            projectOptions.set(config, droppedTarget && parsed.options.target === undefined ? { ...parsed.options, target: ts.ScriptTarget.ESNext } : parsed.options);
          }
        }
        return projectOptions.get(config)!;
      }
      if (directory === repoPath || dirname(directory) === directory) break;
      directory = dirname(directory);
    }
    return compilerOptions;
  }

  /** Whether a repository-relative path exists, remembered for this build. Most path strings name nothing on disk,
   * and each is tried with a dozen extensions, so a missing directory answers for everything below it. */
  const pathExistence = new Map<string, boolean>();
  function repositoryPathExists(path: string): boolean {
    let exists = pathExistence.get(path);
    if (exists === undefined) {
      const parent = posix.dirname(path);
      exists = (parent === "." || repositoryPathExists(parent)) && existsSync(join(repoPath, path));
      pathExistence.set(path, exists);
    }
    return exists;
  }

  /** The existing code file a path string names, relative to the file holding it. */
  function pathLiteralTarget(importerRel: string, literal: string): string | undefined {
    return codeFileAt(posix.normalize(posix.join(posix.dirname(importerRel), literal)));
  }

  /** The existing code file at a repository-relative path, with Node's and TypeScript's extension guesses. */
  function codeFileAt(base: string): string | undefined {
    if (base.startsWith("../") || base === ".." || base === "." || posix.isAbsolute(base)) return undefined;
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    const candidates = [base, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((ext) => stem + ext), ...["index.ts", "index.tsx", "index.js"].map((name) => `${base}/${name}`)];
    for (const candidate of candidates) {
      if (!isSourceFileName(candidate) || candidate.endsWith(".d.ts") || isExcludedPath(candidate, options.excludeDirs ?? [])) continue;
      if (internalSourcePaths.has(candidate) || repositoryPathExists(candidate)) return candidate;
    }
    return undefined;
  }

  /** The JavaScript file a repository declaration file describes, when it exists and is not excluded. */
  function declarationImplementation(declarationRel: string): string | undefined {
    const match = /^(.*)\.d\.([mc]?)ts$/.exec(declarationRel);
    if (!match) return undefined;
    const extensions = match[2] === "m" ? [".mjs"] : match[2] === "c" ? [".cjs"] : [".js", ".jsx"];
    for (const extension of extensions) {
      const candidate = match[1] + extension;
      if (isExcludedPath(candidate, options.excludeDirs ?? []) || candidate.split("/").includes("node_modules")) continue;
      if (internalSourcePaths.has(candidate) || repositoryPathExists(candidate)) return candidate;
    }
    return undefined;
  }

  /** Every analyzed file that is a platform variant, by the module it is a variant of: `src/size.native.js`
   * under `src/size`, `src/only/index.ios.js` under `src/only/index`. One pass over the file list, because
   * compiling two regular expressions and scanning a directory for every import made the graph 1.5 to 2 times
   * slower on a 3,000-file project (#597). */
  let platformFilesByModule: Map<string, string[]> | undefined;
  function platformFiles(module: string): string[] {
    if (!platformFilesByModule) {
      platformFilesByModule = new Map();
      const pattern = platformFilePattern(files, (path) => {
        try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; }
      });
      for (const file of files) {
        const match = pattern.exec(file);
        if (!match || !SOURCE_EXTENSIONS.has(match[1]!)) continue;
        const module = file.slice(0, match.index);
        const variants = platformFilesByModule.get(module);
        if (variants) variants.push(file);
        else platformFilesByModule.set(module, [file]);
      }
    }
    return platformFilesByModule.get(module) ?? [];
  }

  /** The platform files a runner may load for a module instead of, or beside, its plain file: `size.native.js`
   * for `./size`, `only/index.native.js` for `./only`, and `index.ios.js` beside `index.js`. TypeScript's
   * resolver tries none of those suffixes, so the importer kept no edge to the file the runner loads (#597).
   * Only a known platform suffix counts, so `foo.test.ts` is not a variant of `foo.ts`. */
  function platformVariants(rel: string): string[] {
    const extension = extname(rel);
    const stem = SOURCE_EXTENSIONS.has(extension.toLowerCase()) ? rel.slice(0, rel.length - extension.length) : rel;
    // A hand-written declaration beside the platform files (`size.d.ts` with `size.native.js`) is what
    // TypeScript resolves the import to, and the runner loads the platform file (#597).
    const named = /\.d\.[mc]?ts$/.test(rel) ? stem.slice(0, -2) : stem;
    // The module is the file's path without its extension, and the repository root is no special case:
    // `App.native.js` is filed under `App`, the same key `App.js` looks up.
    const variants = new Set([...platformFiles(named), ...platformFiles(`${named}/index`)]);
    variants.delete(rel);
    return [...variants];
  }

  /** Adds an edge to every platform variant of `rel`, and reports whether the module has one. */
  function addPlatformVariantEdges(importerRel: string, rel: string, ref: ImportRef): boolean {
    let added = false;
    for (const variant of platformVariants(rel)) {
      if (!followImplementation(join(repoPath, variant), variant)) continue;
      addEdge(importerRel, variant, ref.kind, ref);
      added = true;
    }
    return added;
  }

  /** Files of `__mocks__` folders by the name Jest and Vitest replace: a package under any root, or the module
   * beside the folder. */
  let manualMocks: { packages: Map<string, string[]>; modules: Map<string, string[]> } | undefined;
  function mocksOf(importerRel: string, ref: ImportRef): readonly string[] {
    if (!manualMocks) {
      manualMocks = { packages: new Map(), modules: new Map() };
      const add = (to: Map<string, string[]>, name: string, file: string) => { const known = to.get(name); if (known) known.push(file); else to.set(name, [file]); };
      for (const file of files) {
        const at = `/${file}`.lastIndexOf("/__mocks__/");
        if (at < 0 || !isSourceFileName(file) || /\.d\.[cm]?ts$/.test(file)) continue;
        const name = file.slice(at + "__mocks__/".length).replace(/\.[^./]+$/, "");
        add(manualMocks.packages, name, file);
        add(manualMocks.modules, `${file.slice(0, at)}${name}`, file);
      }
    }
    if (!manualMocks.packages.size) return [];
    const specifier = stripImportQuery(ref.specifier);
    if (!/^\.\.?(?:\/|$)/.test(specifier)) return isNodeBuiltin(specifier) && !ref.mock ? [] : manualMocks.packages.get(specifier) ?? [];
    const path = posix.join(posix.dirname(importerRel), specifier).replace(/\/$/, "");
    return [path, path.replace(/\.[cm]?[jt]sx?$/, ""), `${path}/index`].flatMap((candidate) => manualMocks!.modules.get(candidate) ?? []);
  }

  /** Parses an implementation file an import reaches outside the initial walk, rather than silently dropping
   * the edge or loading every TypeScript declaration library again; false, with a blocker, past the budget. */
  function followImplementation(absolute: string, rel: string, optional = false): boolean {
    if (internalSourcePaths.has(rel)) return true;
    try {
      if (isExcludedPath(rel, options.excludeDirs ?? []) || followedImplementationFiles >= followBudget || statSync(absolute).size > 5 * 1024 * 1024) throw new Error("excluded or exceeds parse budget");
      const followed = ts.createSourceFile(absolute, readFileSync(absolute, "utf8"), ts.ScriptTarget.Latest, true);
      if ((followed as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) {
        if (scope) throw new Error("invalid implementation syntax");
        // Jest commits broken fixtures to test its own errors, and each one made every change run everything.
        // Imports TypeScript still recovers become edges; the rest may load any file, as the module loads.
        sourceFiles.push({ ...parsedSourceFile(followed), opaque: true });
        unparsedFiles.add(rel);
        Object.assign(bindingsOf(rel), { opaque: true, computedAtLoad: true });
        unresolved.push({ importer: rel, specifier: "<syntax error>", reason: UNPARSED_FILE_REASON, dynamic: false, computed: true, typeOnly: false });
      } else sourceFiles.push(parsedSourceFile(followed));
      followedImplementationFiles++;
    } catch {
      if (!optional) adapterBlockers.push(`Resolved implementation cannot be included in the scoped source inventory: ${rel}`);
      return false;
    }
    internalSourcePaths.add(rel);
    return true;
  }

  /** Resolves one specifier as Deno does and records it; the file must exist under the name it is given (#589). */
  function followDenoImport(importerRel: string, ref: ImportRef): void {
    const found = deno!.resolve(ref.specifier, importerRel);
    if (found.kind === "external" || (found.kind === "unmapped" && isNodeBuiltin(ref.specifier))) {
      recordReference(found.kind === "external" ? "external-package" : "platform-builtin", importerRel, ref);
      return;
    }
    const exact = found.kind === "local" ? found.path : undefined;
    let isFile = false;
    try { isFile = exact !== undefined && statSync(join(repoPath, exact)).isFile(); } catch { /* not under that name */ }
    // `unstable: ["sloppy-imports"]` guesses an extension or index file. Without it Deno fails on such an
    // import, so the guess can only add an edge.
    const target = isFile ? exact : exact === undefined ? undefined : codeFileAt(exact);
    const reason = found.kind === "unresolved" ? found.reason : found.kind === "unmapped" ? "bare specifier is in no Deno import map or workspace package" : "unresolved internal module";
    if (target === undefined || isBuiltOutput(target)) {
      recordUnresolved(importerRel, ref, target === undefined ? reason : "resolved to gitignored build output");
      recordReference("unresolved", importerRel, ref);
    } else if (!isSourceFileName(target)) {
      recordAssetEdge(importerRel, target, ref);
      recordReference("internal-asset", importerRel, ref);
    } else if (target === importerRel || followImplementation(join(repoPath, target), target)) {
      if (target !== importerRel) addEdge(importerRel, target, ref.kind, ref);
      recordReference("internal-source", importerRel, ref);
    }
  }

  /** What a Deno module loads without an import statement: type directives, resolved paths, child processes. */
  function followDenoReferences(importerRel: string): void {
    let text: string;
    try { text = readFileSync(join(repoPath, importerRel), "utf8"); } catch { return; }
    for (const { specifier, types } of denoReferencedSpecifiers(text)) {
      const found = deno!.resolve(specifier, importerRel);
      // A bare type name (`lib.dom`) or a pragma's package is not a repository file.
      if (found.kind === "local") followDenoImport(importerRel, { specifier, kind: types ? "type-import" : "import", dynamic: false });
    }
    const spawned = denoSpawnedEntries(text, importerRel);
    for (const path of spawned.paths) {
      for (const directory of new Set(["", posix.dirname(importerRel), ...deno!.profile.members.filter((member) => importerRel.startsWith(`${member}/`))])) {
        const target = codeFileAt(posix.normalize(posix.join(directory || ".", path)));
        if (target && target !== importerRel && followImplementation(join(repoPath, target), target)) addEdge(importerRel, target, "spawn");
      }
    }
    for (const call of spawned.unresolved) {
      unresolved.push({ importer: importerRel, specifier: `<spawned entry point> ${call}`, reason: SPAWNED_ENTRY_REASON, dynamic: true, computed: true, typeOnly: false });
    }
  }

  // `deno test` type-checks and runs every test with these.
  for (const { directory, path } of deno?.profile.setupFiles ?? []) {
    if (!isSourceFileName(path) || !followImplementation(join(repoPath, path), path)) continue;
    for (const test of profile.testFilePaths) if (test !== path && (!directory || test.startsWith(`${directory}/`))) addEdge(test, path, "import");
  }
  // Every component is in the graph, like every source file, so a change to one no test reaches selects nothing
  // instead of being an unknown file, and one only an unread page loads is still read (#585).
  if (!scope) for (const file of files) if (/\.(?:svelte|astro)$/.test(file) && !isExcludedPath(file, options.excludeDirs ?? [])) addAsset(file);

  for (const sf of sourceFiles) {
    const importerRel = toRelativeInternal(repoPath, sf.fileName);
    if (!importerRel || (!isSourceFileName(sf.fileName) && !readComponents.has(importerRel))) continue;
    if (isExcludedPath(importerRel, options.excludeDirs ?? [])) continue;

    const importerOptions = optionsFor(sf.fileName);

    const keepsTypeImports = keepsTypeOnlyImports(importerOptions);
    const refs = sf.refs.map((ref) => ref.inlineTypeOnly && !keepsTypeImports ? { ...ref, kind: "type-import" as const } : ref);
    const { locals, opaque } = sf;
    const own = bindingsOf(importerRel);
    own.locals = locals;
    if (opaque) own.opaque = true;
    for (const literal of sf.pathLiterals) {
      const target = pathLiteralTarget(importerRel, literal);
      if (!target || target === importerRel) continue;
      // Infrastructure code outside the graph (ops/, a Worker entry) is resolved through the tests that read
      // it, and stays global when a deployment definition runs it (ImpactAnalyzer, INFRASTRUCTURE_GLOBAL); a
      // string naming it must not pull it into the graph and around that rule.
      if (!internalSourcePaths.has(target) && infrastructureRole(target) === "code") continue;
      if (followImplementation(join(repoPath, target), target)) addEdge(importerRel, target, "path-literal");
    }
    // `content/config.ts` is an ordinary name outside Astro, so the file must also import from it.
    if (astroConfigs.includes(importerRel) && refs.some((ref) => /^astro[:/]/.test(ref.specifier))) {
      for (const file of astroContentFiles(importerRel, importerRel.replace(/(?:\.config|\/config)\.\w+$/, "/"))) recordAssetEdge(importerRel, file);
    }
    if (scope && sf.referencedFiles) adapterBlockers.push(`Triple-slash file references in the scoped suite require full validation: ${importerRel}`);
    if (deno) followDenoReferences(importerRel);
    for (const ref of refs) {
      // A path asked for by name matters when it is in a workspace package: a change there reaches whoever loads
      // it (#625). An installed package is found through the lockfile change, and a name nothing answers to is
      // usually probed inside a `try`.
      if (ref.resolveOnly) {
        const named = scope || deno || !inWorkspace(importerRel) ? undefined : workspaceSources.packageFor(ref.specifier);
        if (named?.subpath === "./package.json") {
          recordAssetEdge(importerRel, `${named.pkg.root}/package.json`, ref);
          continue;
        }
        if (named ? !workspaceSources.names(named.pkg, named.subpath) || workspaceSources.blocksSubpath(named.pkg, named.subpath) : !/^\.\.?(?:\/|$)/.test(ref.specifier) || !importedPackageDirectory(importerRel, ref.specifier)) continue;
      }
      // Expression text is not a module name. In particular, import(name) must
      // not be classified as an external package called "name".
      if (ref.computed && ref.atLoad) bindingsOf(importerRel).computedAtLoad = true;
      if (ref.computed && ref.patterns) {
        const targets = resolvePatternTargets(sf.fileName, ref.patterns, importerOptions);
        if (targets) {
          for (const target of targets) {
            if (internalSourcePaths.has(target)) addEdge(importerRel, target, ref.kind, ref);
            else recordAssetEdge(importerRel, target, ref);
          }
          recordReference(targets.some((target) => internalSourcePaths.has(target)) ? "internal-source" : "internal-asset", importerRel, ref);
          continue;
        }
      }
      if (ref.computed) {
        recordUnresolved(
          importerRel,
          ref,
          ref.astroContentGlob
            ? "Astro content glob pattern or base could not be resolved statically"
            : COMPUTED_SPECIFIER_REASON,
        );
        recordReference("unresolved", importerRel, ref);
        continue;
      }
      if (!ref.specifier) {
        recordUnresolved(importerRel, ref, "empty specifier");
        recordReference("unresolved", importerRel, ref);
        continue;
      }
      if (deno) {
        followDenoImport(importerRel, ref);
        continue;
      }

      // Jest and Vitest load `__mocks__/axios.js` for `axios`, and `src/__mocks__/api.ts` for a mocked `./api`.
      // No names: the code gets the mock in place of the module it names.
      if (ref.kind !== "type-import") {
        for (const mock of new Set(mocksOf(importerRel, ref))) {
          if (mock !== importerRel && followImplementation(join(repoPath, mock), mock, true)) addEdge(importerRel, mock, ref.kind);
        }
      }

      if (isNodeBuiltin(ref.specifier)) {
        recordReference("platform-builtin", importerRel, ref);
        continue;
      }

      // `./$types` declares a route's types and has no runtime module.
      if (GENERATED_TYPES.test(ref.specifier) && svelteKitProject(packageScope(importerRel))) continue;

      if (ref.specifier === "astro:content" && ref.kind !== "type-import") {
        for (const target of astroContentTargets(importerRel)) {
          // No names: the module serves the config's collections, not its exports.
          if (!isSourceFileName(target)) recordAssetEdge(importerRel, target);
          else if (target !== importerRel && followImplementation(join(repoPath, target), target)) addEdge(importerRel, target, ref.kind);
        }
      }

      // TypeScript `paths` aliases are not necessarily shaped like the conventional `@/` or
      // `~/` aliases. Recognize a mapping declared by this importing file's tsconfig so an
      // unresolved non-code target can reach the asset fallback below (#370).
      const compilerAliases = Object.entries(importerOptions.paths ?? {}).map(([pattern, substitutions]) => ({ pattern, substitutions }));
      const aliases = compilerAliases.length ? compilerAliases : profile.pathAliases;
      const aliasRoot = compilerAliases.length
        ? importerOptions.baseUrl ?? (importerOptions as { pathsBasePath?: string }).pathsBasePath ?? dirname(sf.fileName)
        : profile.tsconfig?.baseUrl ? resolve(repoPath, profile.tsconfig.baseUrl) : repoPath;
      const pathAlias = expandAliasCandidates(stripImportQuery(ref.specifier), aliases, aliasRoot).length > 0;
      const specifierCategory = classifySpecifier(ref.specifier);
      const resolvableSpecifier = pathAlias || specifierCategory === "relative" || specifierCategory === "absolute" || specifierCategory === "alias" ? stripImportQuery(ref.specifier) : ref.specifier;
      // A relative path into an installed package (`../../ui/node_modules/vite/dist/node/index.js`) is a
      // dependency import spelled as a path. A clean checkout has no such file, and an installed one resolves
      // it into node_modules, which is outside the source inventory, so it was "unresolved" and every change
      // reaching the importer fell back (Paperclip, 2026-11-11: 7 of its 14 unresolved imports). Record it
      // under the package's own specifier so dependency changes still find the importer. A workspace package
      // linked into node_modules is repository source and keeps the normal handling.
      if (specifierCategory === "relative") {
        const installed = installedPackageSpecifier(importerRel, resolvableSpecifier);
        if (installed && !workspaceSources.packageFor(installed)) {
          recordReference("external-package", importerRel, { ...ref, specifier: installed });
          continue;
        }
      }
      // TypeScript may resolve a Vue import to a declaration shim. Preserve the actual SFC edge.
      if (resolvableSpecifier.endsWith(".vue")) {
        const compilerAliases = Object.entries(importerOptions.paths ?? {}).map(([pattern, substitutions]) => ({ pattern, substitutions }));
        // `paths` resolve against `baseUrl`, or without one against the declaring tsconfig's directory
        // (TypeScript's pathsBasePath), never the importer's. Root aliases are repo-relative, as for assets.
        const candidate = compilerAliases.length
          ? findAssetCandidate(sf.fileName, resolvableSpecifier, compilerAliases, importerOptions.baseUrl ?? (importerOptions as { pathsBasePath?: string }).pathsBasePath ?? dirname(sf.fileName))
          : findAssetCandidate(sf.fileName, resolvableSpecifier, profile.pathAliases, profile.tsconfig?.baseUrl ? resolve(repoPath, profile.tsconfig.baseUrl) : repoPath);
        const target = candidate && toRelativeInternal(repoPath, candidate);
        if (target && internalSourcePaths.has(target)) {
          addEdge(importerRel, target, ref.kind, ref);
          recordReference("internal-source", importerRel, ref);
          continue;
        }
        recordUnresolved(importerRel, ref, "Vue component not found in analyzed source inventory");
        recordReference("unresolved", importerRel, ref);
        continue;
      }
      // A bundler loads the component a specifier names exactly. TypeScript prefers `Card.svelte.ts` or a
      // declaration file beside it, which hid the component (#585).
      if (READABLE_COMPONENT.test(resolvableSpecifier) && (pathAlias || specifierCategory !== "package")) {
        // SvelteKit 3 imports its library through the package's own `imports` (`#lib/Card.svelte`).
        const component = findAssetCandidate(sf.fileName, resolvableSpecifier, aliases, aliasRoot)
          ?? (resolvableSpecifier.startsWith("#") ? packageImportsTargets(packageScope(importerRel), resolvableSpecifier).map((path) => join(repoPath, path)).find((path) => existsSync(path)) : undefined);
        const componentRel = component && toRelativeInternal(repoPath, component);
        if (componentRel && !(!scope && isBuiltOutput(componentRel))) {
          recordAssetEdge(importerRel, componentRel, ref);
          recordReference("internal-asset", importerRel, ref);
          continue;
        }
      }
      const resolution = ts.resolveModuleName(
        resolvableSpecifier,
        sf.fileName,
        importerOptions,
        resolutionHost,
        moduleResolutionCache,
      );

      // A workspace package's build output is not its source (2026-11-09, Sentry: `@sentry/server-utils`
      // resolves to nothing before a build and to build/types/index.d.ts after one). Map the import to the
      // package's source file, or keep the missing edge on its importer so only a delta that reaches that
      // importer falls back (#389).
      // `bin/jest.js` loads its own package with `require("..")`: the directory's `main`, never its `exports`.
      const importedDirectory = !scope && specifierCategory === "relative" && workspaceSources.size ? importedPackageDirectory(importerRel, resolvableSpecifier) : undefined;
      const directoryPackage = importedDirectory ? workspaceSources.packageContaining(`${importedDirectory}/package.json`) : undefined;
      const workspaceImport = directoryPackage && directoryPackage.root === importedDirectory ? { pkg: directoryPackage, subpath: "." }
        : !scope && specifierCategory === "package" && workspaceSources.size && inWorkspace(importerRel)
          ? workspaceSources.packageFor(resolvableSpecifier)
          : undefined;
      if (workspaceImport) {
        const { pkg, subpath } = workspaceImport;
        // An explicit `exports: { "./internal/*": null }` is a deliberately unavailable
        // module, not an unmappable package interface. Keep its uncertainty on this importer;
        // otherwise one stale/internal import makes every change to the package fall back (#389).
        if (importedDirectory === undefined && workspaceSources.blocksSubpath(pkg, subpath)) {
          recordUnresolved(importerRel, ref, "workspace package export explicitly blocks this subpath");
          recordReference("unresolved", importerRel, ref);
          continue;
        }
        const resolvedFile = resolution.resolvedModule?.resolvedFileName;
        // Through real paths: a workspace link, or a repository path spelled differently (a Windows 8.3
        // short name), must still land inside the package.
        const resolvedRel = resolvedFile ? physicalRelative(resolvedFile) : undefined;
        const insidePackage = resolvedRel !== undefined && resolvedRel.startsWith(`${pkg.root}/`);
        if (!resolvedFile || (insidePackage && (/\.d\.[mc]?ts$/.test(resolvedRel!) || !internalSourcePaths.has(resolvedRel!)))) {
          const source = (insidePackage ? workspaceSources.sourceForFile(pkg, resolvedRel!) : undefined) ?? (importedDirectory === undefined ? workspaceSources.sourceForSubpath(pkg, subpath) : workspaceSources.sourceForDirectory(pkg));
          const asset = source || importedDirectory !== undefined ? undefined : workspaceSources.assetForSubpath(pkg, subpath);
          if (asset) {
            recordAssetEdge(importerRel, asset, ref);
            recordReference("internal-asset", importerRel, ref);
            continue;
          }
          // The package's source may sit outside the tsconfig inventory (payloadcms/payload's solution tsconfig
          // references only some packages): parse it like any other followed implementation.
          if (source && (internalSourcePaths.has(source) || (!/\.d\.[mc]?ts$/.test(source) && followImplementation(join(repoPath, source), source)))) {
            addEdge(importerRel, source, ref.kind, ref);
            // The package's entry file can have platform siblings too (`src/index.native.ts` beside the
            // `src/index.ts` its manifest exports), and the runner loads one of those instead (#597).
            addPlatformVariantEdges(importerRel, source, ref);
            recordReference("internal-source", importerRel, ref);
            continue;
          }
          // A committed declaration file that is the package's interface is followed like any other
          // declaration TypeScript resolves to, so its own imports keep the edge into the package's
          // sources. Before this, LobeHub's `@lobehub/desktop-ipc-typings` was unresolved at every importer
          // and 12 of 40 replayed commits reached it and fell back (2026-12-10, CLI 0.3.83).
          const declaration = source ? undefined : workspaceSources.handWrittenDeclaration(pkg, subpath, isGitIgnored);
          if (declaration && followImplementation(join(repoPath, declaration), declaration)) {
            addEdge(importerRel, declaration, ref.kind, ref);
            recordReference("internal-source", importerRel, ref);
          } else if (workspaceSources.generatedExportTarget(pkg, subpath, isGitIgnored)) {
            // The dependency's export is output its own generator writes and its .gitignore lists (#448).
            if (!ref.dynamic) bindingsOf(importerRel).computedAtLoad = true;
            recordUnresolved(importerRel, ref, `gitignored generated module inside workspace package ${pkg.root}`, pkg.root);
            recordReference("unresolved", importerRel, ref);
          } else {
            recordUnresolved(importerRel, ref, `workspace package ${pkg.name} import could not be mapped to source`, undefined, pkg.root);
            recordReference("unresolved", importerRel, ref);
          }
          continue;
        }
      }

      // A `paths` pattern can cover a package's own npm scope and so match installed packages too: vuejs/core maps
      // `@vue/*` to `packages/*/src`, and its playground imports `@vue/repl` from npm. TypeScript and bundlers fall
      // through to node_modules when the mapped target does not exist. It was read as a missing repository module,
      // and 16 of 20 replayed commits fell back (2026-12-23). Without an install, the manifest must declare it.
      if (pathAlias && specifierCategory === "package") {
        const file = resolution.resolvedModule?.resolvedFileName;
        const name = resolvableSpecifier.split("/").slice(0, resolvableSpecifier.startsWith("@") ? 2 : 1).join("/");
        if ((file ? toRelativeInternal(repoPath, file) === undefined && toPosix(file).includes("/node_modules/") : declaresPackage(importerRel, name))
          && !workspaceSources.packageFor(resolvableSpecifier) && !aliasTargetExists(resolvableSpecifier, name, aliases, aliasRoot)) {
          recordReference("external-package", importerRel, ref);
          continue;
        }
      }

      if (!resolution.resolvedModule || !resolution.resolvedModule.resolvedFileName) {
        const category = pathAlias ? "alias" : specifierCategory;
        if (category === "relative" || category === "absolute" || category === "alias") {
          // Assets are not TypeScript modules, so module resolution deliberately leaves them unresolved.
          // Their aliases still follow the importing file's tsconfig: a workspace package can map
          // `@assets/*` relative to its own pathsBasePath, independently of the root config (#370).
          const assetAbs = findAssetCandidate(
            sf.fileName,
            resolvableSpecifier,
            aliases,
            aliasRoot,
          );
          if (assetAbs) {
            const assetRel = toRelativeInternal(repoPath, assetAbs);
            if (assetRel) {
              if (!scope && !ref.jsonAsset && isBuiltOutput(assetRel) && recordBuiltImport(importerRel, ref, resolvableSpecifier, assetRel)) continue;
              recordAssetEdge(importerRel, assetRel, ref);
              recordReference("internal-asset", importerRel, ref);
              continue;
            }
          }
          // A module that exists only as platform files (`./size` with `size.native.js` and `size.web.js`,
          // `./only` with `only/index.native.js`) resolves to none of them here, and the change reached no
          // importer at all (#597).
          let platformVariant = false;
          for (const candidate of assetCandidates(sf.fileName, resolvableSpecifier, aliases, aliasRoot)) {
            const base = toRelativeInternal(repoPath, candidate);
            if (base && addPlatformVariantEdges(importerRel, base, ref)) platformVariant = true;
          }
          if (platformVariant) {
            recordReference("internal-source", importerRel, ref);
            continue;
          }
          // A generated JSON file is still data, even when a clean checkout has not run its generator.
          // Keeping it as an asset preserves the importer-to-data edge without making unrelated changes
          // unsafe merely because the generated output is absent (GitBook #380). Other missing assets
          // remain unresolved so a typo or an unmodelled loader stays fail-closed.
          if (ref.jsonAsset && isAssetFileName(resolvableSpecifier)) {
            const assetAbs = assetCandidates(sf.fileName, resolvableSpecifier, aliases, aliasRoot)[0];
            const assetRel = assetAbs && toRelativeInternal(repoPath, assetAbs);
            if (assetRel) {
              recordAssetEdge(importerRel, assetRel, ref);
              recordReference("internal-asset", importerRel, ref);
              continue;
            }
          }
          // Build output a fresh checkout does not have, inside a workspace package whose tsconfig maps it back:
          // payloadcms/payload's packages/payload/bin.js does `import('./dist/cli/index.js')`, compiled from
          // src/cli/index.ts. The import depends on that source, so follow it rather than leave it unresolved.
          if (category === "relative") {
            const built = posix.normalize(posix.join(posix.dirname(importerRel), resolvableSpecifier));
            const pkg = workspaceSources.packageContaining(built);
            const source = pkg ? workspaceSources.sourceForFile(pkg, built) : undefined;
            if (source && source !== built && followImplementation(join(repoPath, source), source)) {
              addEdge(importerRel, source, ref.kind, ref);
              recordReference("internal-source", importerRel, ref);
              continue;
            }
          }
          const generatedIn = category === "relative" || resolvableSpecifier.startsWith("#") ? generatedTargetPackage(importerRel, resolvableSpecifier) : undefined;
          if (generatedIn !== undefined) {
            // A static import runs the generated module whenever the importer loads.
            if (!ref.dynamic) bindingsOf(importerRel).computedAtLoad = true;
            recordUnresolved(importerRel, ref, generatedIn ? `gitignored generated module inside workspace package ${generatedIn}` : "gitignored generated module inside the repository's single package", generatedIn);
          } else {
            recordUnresolved(importerRel, ref, "unresolved internal module");
          }
          recordReference("unresolved", importerRel, ref);
        } else {
          recordReference("external-package", importerRel, ref);
        }
        continue;
      }

      const resolved = resolution.resolvedModule.resolvedFileName;
      const targetRel = toRelativeInternal(repoPath, resolved);
      // The generic internal-path helper intentionally hides root node_modules.
      // Scope validation must still follow those paths to catch workspace symlinks.
      const scopeTarget = scope ? relative(physicalRepoRoot, realpathSync.native(resolved)).replace(/\\/g, "/") : targetRel;
      if (scopeTarget && outsideScope(scopeTarget)) {
        adapterBlockers.push(`Vue dependency crosses the declared package boundary: ${importerRel} -> ${scopeTarget}`);
        continue;
      }
      if (scope && resolution.resolvedModule.isExternalLibraryImport && (!targetRel || targetRel.split("/").includes("node_modules"))) {
        recordReference("external-package", importerRel, ref);
        continue;
      }

      if (targetRel && !scope && !ref.jsonAsset && isBuiltOutput(targetRel)) {
        if (recordBuiltImport(importerRel, ref, resolvableSpecifier, targetRel)) continue;
        if (isExcludedPath(targetRel, options.excludeDirs ?? [])) {
          recordReference("unresolved", importerRel, ref);
          continue;
        }
      }

      if (targetRel && isSourceFileName(resolved)) {
        if (!resolved.endsWith(".d.ts") && !followImplementation(resolved, targetRel)) continue;
        internalSourcePaths.add(targetRel);
        addEdge(importerRel, targetRel, ref.kind, ref);
        // A hand-written declaration beside its JavaScript (`foo.d.ts` next to `foo.js`) is what TypeScript
        // resolves to, but the runner loads the JavaScript. Without this edge a change to `foo.js` reached
        // no importer and selected nothing.
        const implementation = declarationImplementation(targetRel);
        if (implementation && followImplementation(join(repoPath, implementation), implementation)) addEdge(importerRel, implementation, ref.kind, ref);
        // The runner loads the platform file beside the plain one (`index.native.js` next to `index.js`),
        // and TypeScript resolves the import to the plain file (#597).
        addPlatformVariantEdges(importerRel, targetRel, ref);
        recordReference("internal-source", importerRel, ref);
        continue;
      }

      if (targetRel && isAssetFileName(resolved)) {
        recordAssetEdge(importerRel, targetRel, ref);
        recordReference("internal-asset", importerRel, ref);
        continue;
      }

      const category = pathAlias ? "alias" : specifierCategory;
      if (category === "relative" || category === "absolute" || category === "alias") {
        const reason = targetRel
          ? "resolved to non-source internal file"
          : "resolved outside repository";
        recordUnresolved(importerRel, ref, reason);
        recordReference("unresolved", importerRel, ref);
      } else {
        recordReference("external-package", importerRel, ref);
      }
    }
  }

  // Entry points a test (or a test helper) runs in a child Node process (spawned-entries.ts, #363 finding 3).
  // Each becomes a runtime edge; an entry point that cannot be resolved is a computed load of the spawning
  // file, so the tests that run it are selected on every non-documentation change (COMPUTED_IMPORT).
  {
    const spawnTests = new Set(profile.testFilePaths);
    const testSupport = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|testing|test-?utils|test-?helpers)\//;
    const packageDirectory = (dir: string): string | undefined => {
      for (let current = dir; current !== "" && current !== "."; current = posix.dirname(current) === "." ? "" : posix.dirname(current)) {
        if (existsSync(join(repoPath, current, "package.json"))) return current;
      }
      return undefined;
    };
    const resolved = (path: string): string | undefined => {
      const target = codeFileAt(path);
      if (!target || target.split("/").includes("node_modules")) return undefined;
      return followImplementation(join(repoPath, target), target) ? target : undefined;
    };
    for (const sf of [...sourceFiles]) {
      const rel = toRelativeInternal(repoPath, sf.fileName);
      if (!rel || !isSourceFileName(sf.fileName) || isExcludedPath(rel, options.excludeDirs ?? [])) continue;
      if (neverSpawns.has(sf.fileName) || (!spawnTests.has(rel) && !testSupport.test(rel))) continue;
      let content: string;
      try { content = readFileSync(join(repoPath, rel), "utf8"); } catch { continue; }
      if (!maySpawnNode(content)) continue;
      const dir = posix.dirname(rel) === "." ? "" : posix.dirname(rel);
      const cwds = [...new Set(["", packageDirectory(dir) ?? "", dir])];
      const analysis = spawnedEntries(content, rel, cwds);
      const record = (specifier: string) => unresolved.push({ importer: rel, specifier, reason: SPAWNED_ENTRY_REASON, dynamic: true, computed: true, typeOnly: false });
      for (const reason of analysis.unresolved) record(`<spawned entry point> ${reason}`);
      for (const target of analysis.targets) {
        const found = new Set<string>();
        for (const path of target.paths) {
          const file = resolved(path);
          if (file) found.add(file);
        }
        if (target.suffix !== undefined && target.suffix !== "") {
          const stem = target.suffix.replace(/\.[cm]?jsx?$/, "");
          const names = [target.suffix, ...[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].map((ext) => stem + ext)];
          for (const path of internalSourcePaths) {
            if (names.some((name) => path === name || path.endsWith(`/${name}`))) {
              const file = resolved(path);
              if (file) found.add(file);
            }
          }
        }
        for (const file of found) if (file !== rel) addEdge(rel, file, "spawn");
        // A build output's edge says nothing about the source it is compiled from (isBuiltOutput).
        if (![...found].some((file) => !isBuiltOutput(file)) && (target.required || found.size > 0)) record(`<spawned entry point> ${target.text} (not a repository source file)`);
      }
    }
  }

  let runnerSetup: ReturnType<typeof runnerSetupFiles> | undefined;
  /** Every file a test, or a setup file a runner configuration names, loads. Undefined when that is not known:
   * no tests, a setup key that could not be read, or a test or setup file whose imports were not parsed. */
  const filesTestsLoad = (): Set<string> | undefined => {
    if (!profile.testFilePaths.length) return undefined;
    // Asked up to three times, as edges are added; the setup files themselves do not depend on the edges.
    const setup = runnerSetup ??= runnerSetupFiles(files, (path) => { try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; } });
    if (setup.unreadable.length) return undefined;
    const roots = [...new Set([...profile.testFilePaths, ...setup.named.keys()])].filter(isSourceFileName);
    const parsed = new Set(sourceFiles.map((file) => toRelativeInternal(repoPath, file.fileName)));
    if (!roots.length || !roots.every((path) => parsed.has(path))) return undefined;
    const outgoing = new Map<string, string[]>();
    for (const edge of edges) (outgoing.get(edge.from) ?? outgoing.set(edge.from, []).get(edge.from)!).push(edge.to);
    const loaded = new Set(roots);
    const queue = [...roots];
    while (queue.length) for (const target of outgoing.get(queue.pop()!) ?? []) if (!loaded.has(target)) { loaded.add(target); queue.push(target); }
    return loaded;
  };

  /** The package directories among `directories` that hold no test and that nothing outside uses (#613): Vercel
   * AI's `examples/nuxt-openai` imports `ai`, so every change to `ai` reached the app and ran the full suite,
   * although no test loads it. An edge into the directory, or a manifest or a file tests load that names the
   * package or its directory, keeps it out: a test may build or start the app. */
  const leafApps = (directories: string[]): Set<string> => {
    const leaves = new Set<string>();
    if (scope || !directories.length || !profile.testFilePaths.length) return leaves;
    const textOf = (path: string): string | undefined => { try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; } };
    const runnerConfigs = [...(profile.testRunnerConfigs ?? []).map((config) => config.file), ...files.filter((file) => /(?:^|\/)(?:vitest|jest|playwright|cypress|karma)\.[^/]+$/.test(file))];
    const manifests = files.filter((file) => posix.basename(file) === "package.json");
    // A test in a language DiffCI does not model here: by its name or folder, or inside a Rust source file.
    const holdsOtherTest = (file: string) => /(?:^|[/_.-])(?:tests?|spec|conftest)(?=[/_.-])|(?:Tests?|TestCase|IT|Spec)\.\w+$/.test(file)
      || (file.endsWith(".rs") && /#\[(?:cfg\(test\)|(?:\w+::)*test\b)/.test(textOf(file) ?? "#[test]"));
    const candidates = new Map<string, (text: string) => boolean>();
    for (const directory of directories) {
      const inside = (path: string) => path.startsWith(`${directory}/`);
      if (!manifests.includes(`${directory}/package.json`) || [...testFileSet].some(inside) || runnerConfigs.some(inside)) continue;
      if (files.some((file) => inside(file) && /\.(?:py|rs|cs|java|kt|go|rb|php)$/.test(file) && holdsOtherTest(file))) continue;
      if (edges.some((edge) => inside(edge.to) && !inside(edge.from))) continue;
      const names = [directory];
      const known = manifests.filter(inside).every((manifest) => {
        try {
          const parsed = JSON.parse(textOf(manifest) ?? "") as { name?: unknown; scripts?: Record<string, unknown> };
          if (typeof parsed.name === "string" && parsed.name) names.push(parsed.name);
          // A test script without a test file DiffCI found is a suite it does not know.
          return !Object.keys(parsed.scripts ?? {}).some((name) => /^test(?::|$)/.test(name));
        } catch { return false; }
      });
      if (!known) continue;
      // `../nuxt-app` and `join(root, "examples", "nuxt-app")` name the directory by its last segment alone.
      const last = posix.basename(directory).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const segment = new RegExp(`["'\`/]${last}(?=["'\`/])`);
      candidates.set(directory, (text) => names.some((name) => text.includes(name)) || segment.test(text));
    }
    // When what tests load is not known (a setup file that cannot be read), a test may load any app.
    const loaded = candidates.size ? filesTestsLoad() : undefined;
    if (!loaded) return leaves;
    // A configuration file can alias an import into the app, or start it before the tests.
    const configs = [...runnerConfigs, ...files.filter((file) => /(?:^|\/)[^/]+\.(?:config|workspace)\.[^/]+$|(?:^|\/)\.[^/]+rc(?:\.[^/]+)?$/.test(file))];
    // A script in another language, or that language's test settings, can name the app as a test does.
    const otherScripts = otherLanguageFiles.length ? [...otherLanguageFiles, ...files.filter((file) => /(?:^|\/)(?:pyproject\.toml|setup\.cfg|tox\.ini|pytest\.ini|Cargo\.toml|Makefile)$/.test(file))] : [];
    for (const path of new Set([...manifests, ...configs, ...loaded, ...otherScripts])) {
      const text = textOf(path);
      for (const [directory, mentioned] of candidates) {
        if (!path.startsWith(`${directory}/`) && (text === undefined || mentioned(text))) candidates.delete(directory);
      }
      if (!candidates.size) return leaves;
    }
    for (const directory of candidates.keys()) leaves.add(directory);
    return leaves;
  };

  // A test's edge to a `.svelte`, `.astro` or `.mdx` file ends there, so a test that reached a change only
  // through such a component was left out of a SELECTIVE plan with no reason (#584). What the components tests
  // load may use is followed here, through further components and through code. A change that reaches one of
  // those files falls back; any other change still narrows. When something a component loads cannot be followed,
  // the blocker also covers its directory, like the unmodeled files above. Reading the imports is #585.
  // Only a JavaScript or TypeScript test can load one: a Go repository's `docs/guide.mdx` is documentation.
  if (profile.testFilePaths.some(isSourceFileName) && files.some((file) => UNREAD_COMPONENT.test(file))) {
    const known = new Set(files);
    const outgoing = new Map<string, string[]>();
    for (const edge of edges) (outgoing.get(edge.from) ?? outgoing.set(edge.from, []).get(edge.from)!).push(edge.to);
    // The inventory answers what a disk lookup would, without one per guess and component.
    const inventoryCode = (base: string): string | undefined => {
      const stem = base.replace(/\.[cm]?jsx?$/, "");
      const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue"];
      return [...extensions.map((extension) => stem + extension), ...extensions.map((extension) => `${base}/index${extension}`)].find((path) => known.has(path));
    };
    /** The repository files a specifier names from `importerRel`: components, code or anything else. */
    const targetsOf = (importerRel: string, written: string, isImport = true): string[] => {
      const specifier = stripImportQuery(written);
      if (specifier === "astro:content") return astroContentTargets(importerRel);
      const importer = join(repoPath, importerRel);
      const importerOptions = optionsFor(importer);
      const compilerAliases = Object.entries(importerOptions.paths ?? {}).map(([pattern, substitutions]) => ({ pattern, substitutions }));
      const aliases = compilerAliases.length ? compilerAliases : profile.pathAliases;
      const aliasRoot = compilerAliases.length
        ? importerOptions.baseUrl ?? (importerOptions as { pathsBasePath?: string }).pathsBasePath ?? dirname(importer)
        : profile.tsconfig?.baseUrl ? resolve(repoPath, profile.tsconfig.baseUrl) : repoPath;
      const bases = [
        ...assetCandidates(importer, specifier, aliases, aliasRoot).map((path) => toRelativeInternal(repoPath, path)),
        svelteKitLibPath(specifier, packageScope(importerRel)),
        ...(specifier.startsWith("#") ? packageImportsTargets(packageScope(importerRel), specifier) : []),
        // A path without a leading `./` in markup or a stylesheet is relative to the component.
        // An import written that way may instead start at the package or the repository root, through an alias
        // the configuration computes.
        ...(classifySpecifier(specifier) === "package" ? [posix.normalize(posix.join(posix.dirname(importerRel), specifier)),
          ...(isImport ? [posix.join(packageScope(importerRel), specifier), posix.normalize(specifier)] : [])] : []),
      ];
      const found = new Set<string>();
      for (const base of bases) {
        const target = base === undefined || known.has(base) ? base : inventoryCode(base);
        if (target) found.add(target);
      }
      if (found.size) return [...found];
      const workspace = workspaceSources.size ? workspaceSources.packageFor(specifier) : undefined;
      const source = workspace && (workspaceSources.sourceForSubpath(workspace.pkg, workspace.subpath) ?? workspaceSources.assetForSubpath(workspace.pkg, workspace.subpath));
      if (source) return [source];
      if (!isImport) return [];
      const module = ts.resolveModuleName(specifier, importer, importerOptions, resolutionHost, moduleResolutionCache).resolvedModule?.resolvedFileName;
      const rel = module ? physicalRelative(module) : undefined;
      return rel && !rel.split("/").includes("node_modules") ? [rel] : [];
    };
    /** Whether an import that names no repository file may still load one, rather than an installed package. */
    const hidden = (importerRel: string, written: string): boolean => {
      const specifier = stripImportQuery(written);
      if (isUnknownVirtualModule(specifier)) return true;
      if (isFrameworkModule(specifier) || isNodeBuiltin(specifier)) return false;
      if (classifySpecifier(specifier) !== "package" || specifier.startsWith("$")) return true;
      if (workspaceSources.size && workspaceSources.packageFor(specifier)) return true;
      const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
      return UNREAD_COMPONENT.test(specifier) && !declaresPackage(importerRel, name);
    };

    // A component that was read has its edges in the graph, provided every import resolved to a file or a declared
    // package (#585). A computed load in it is recorded as in any module.
    const followed = new Set(readComponents);
    for (const ref of unresolved) if (!ref.computed) followed.delete(ref.importer);
    for (const ref of references) {
      if (ref.resolution !== "external-package" || !followed.has(ref.importer) || FRAMEWORK_MODULE.test(ref.specifier)) continue;
      const name = ref.specifier.split("/").slice(0, ref.specifier.startsWith("@") ? 2 : 1).join("/");
      // An undeclared package is usually another package's dependency. It matters only when the specifier may
      // name a repository file some other way.
      if (workspaceSources.packageFor(stripImportQuery(ref.specifier))
        || !declaresPackage(ref.importer, name) && (hidden(ref.importer, ref.specifier) || targetsOf(ref.importer, ref.specifier).length)) followed.delete(ref.importer);
    }

    // Code can name a component in a way the resolution above did not follow (`$lib/Card.svelte`).
    // So can code beside the components import a virtual module that is built from files it does not name.
    const unfollowedRefs = new Map<string, string[]>();
    const componentPackages = new Set(files.filter((file) => /\.(?:svelte|astro)$/.test(file)).map(packageScope));
    for (const ref of references) {
      if (ref.resolution === "internal-asset" || ref.resolution === "internal-source") continue;
      const virtual = ref.kind !== "type-import" && isUnknownVirtualModule(ref.specifier) && componentPackages.has(packageScope(ref.importer));
      if (!virtual && !UNREAD_COMPONENT.test(stripImportQuery(ref.specifier))) continue;
      (unfollowedRefs.get(ref.importer) ?? unfollowedRefs.set(ref.importer, []).get(ref.importer)!).push(ref.specifier);
    }
    const byDirectory = new Map<string, { components: Set<string>; dependencies: Set<string>; complete: boolean }>();
    const entryFor = (path: string) => {
      const directory = vueScope(path);
      return byDirectory.get(directory) ?? byDirectory.set(directory, { components: new Set(), dependencies: new Set(), complete: true }).get(directory)!;
    };
    // Unknown when a test or setup file was not parsed: then all code counts as loaded. A component nothing
    // imports still does not, or every page of an `.mdx` documentation site would.
    const queue = [...filesTestsLoad() ?? internalSourcePaths];
    const seen = new Set<string>(queue);
    const load = (path: string) => { if (!seen.has(path)) { seen.add(path); queue.push(path); } };
    while (queue.length) {
      const path = queue.pop()!;
      for (const target of outgoing.get(path) ?? []) load(target);
      if (followed.has(path)) continue;
      if (!UNREAD_COMPONENT.test(path)) {
        for (const specifier of unfollowedRefs.get(path) ?? []) {
          const targets = targetsOf(path, specifier);
          for (const target of targets) {
            load(target);
            // No edge joins the test to this component, so a change to the component needs the blocker too.
            entryFor(target).components.add(target);
            entryFor(target).dependencies.add(target);
          }
          if (!targets.length && hidden(path, specifier)) {
            const entry = entryFor(path);
            entry.components.add(`${specifier} from ${path}`);
            entry.complete = false;
          }
        }
        continue;
      }
      const targets = new Set<string>();
      let complete = true;
      // Why the component's own text does not settle what it loads, for the reason the user sees.
      let cause = "";
      const addedBy = configAddingImports(path);
      if (addedBy) { complete = false; cause = `${addedBy} can add imports to it`; }
      try {
        const mentions = componentMentions(readFileSync(join(repoPath, path), "utf8"), path);
        if (mentions.computed) { complete = false; cause ||= "computed import"; }
        for (const specifier of mentions.imports) {
          const found = targetsOf(path, specifier);
          if (!found.length && hidden(path, specifier)) { complete = false; cause ||= `${specifier} is not known`; }
          for (const target of found) targets.add(target);
        }
        for (const mentioned of mentions.paths) for (const target of targetsOf(path, mentioned, false)) targets.add(target);
      } catch { complete = false; }
      targets.delete(path);
      for (const target of targets) {
        load(target);
        // Code outside the analysed inventory has imports of its own that no edge records.
        if (isSourceFileName(target) && !target.endsWith(".d.ts") && !internalSourcePaths.has(target)) complete = false;
      }
      // An `.mdx` file is classified as documentation, but this one is code a test loads.
      if (path.endsWith(".mdx")) targets.add(path);
      if (complete && !targets.size) continue;
      const entry = entryFor(path);
      entry.components.add(cause ? `${path} (${cause})` : path);
      if (!complete) entry.complete = false;
      for (const target of targets) entry.dependencies.add(target);
    }
    for (const [directory, { components, dependencies, complete }] of [...byDirectory].sort(([a], [b]) => a < b ? -1 : 1)) {
      const list = [...components].sort();
      const reason = `Tests load components whose imports DiffCI does not read: ${list.slice(0, 3).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}; full validation required`;
      adapterBlockers.push(reason);
      if (!complete) addScope(reason, directory);
      if (!scope) blockerDependencies.set(reason, dependencies);
    }
  }

  // Only a verified scoped suite can establish that a component is not executed.
  // Every test and setup/config root must actually have been parsed, not merely
  // added as a leaf test node. Unknown reachable components still block the suite.
  if (scope && scopeBlockers.length === 0 && profile.testFilePaths.length) {
    const roots = [...profile.testFilePaths, ...(profile.vueSetupPaths ?? [])];
    const parsedPaths = new Set(sourceFiles.map(file => toRelativeInternal(repoPath, file.fileName)).filter(Boolean));
    if (roots.every(path => parsedPaths.has(path))) {
      const outgoing = new Map<string, string[]>();
      for (const edge of edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
      const reachable = new Set(roots); const pending = [...roots];
      while (pending.length) for (const target of outgoing.get(pending.pop()!) ?? []) if (!reachable.has(target)) { reachable.add(target); pending.push(target); }
      const vue = contributions.find(item => item.id === "vue");
      const irrelevant = new Set((vue?.fileBlockers ?? []).filter(item => !reachable.has(item.path)).map(item => item.reason));
      const outOfSuiteBlockers = irrelevant.size;
      if (profile.vueRuntimeIsolationVerified) {
        const closure = (starts: string[]) => {
          const visited = new Set(starts); const queue = [...starts];
          while (queue.length) for (const target of outgoing.get(queue.pop()!) ?? []) if (!visited.has(target)) { visited.add(target); queue.push(target); }
          return visited;
        };
        const shared = closure(profile.vueSetupPaths ?? []);
        const runtime = (vue?.fileBlockers ?? []).filter(item => item.reason === `Vue ${item.path}: runtime component/directive resolution requires full validation` && reachable.has(item.path));
        // Unknown outgoing runtime edges affect every test reaching this component.
        // Run all such isolated test files for EVERY delta, regardless of static impact.
        // Shared setup/configuration uncertainty cannot be confined to those files.
        if (runtime.length && runtime.every(item => !shared.has(item.path))) {
          const targets = new Set(runtime.map(item => item.path));
          profile.vueRuntimeAlwaysRunPaths = profile.testFilePaths.filter(path => [...closure([path])].some(dependency => targets.has(dependency)));
          for (const item of runtime) irrelevant.add(item.reason);
        }
      }
      for (let i = adapterBlockers.length - 1; i >= 0; i--) if (irrelevant.has(adapterBlockers[i])) adapterBlockers.splice(i, 1);
      if (vue?.performance) Object.assign(vue.performance.counts, { verifiedSuiteRoots: roots.length, reachablePaths: reachable.size, outOfSuiteBlockers, runtimeAlwaysRunTests: profile.vueRuntimeAlwaysRunPaths?.length ?? 0 });
    }
  }
  let unresolvedVue = unresolved.filter((ref) => ref.importer.endsWith(".vue") || stripImportQuery(ref.specifier).endsWith(".vue"));
  if (unresolvedVue.length && !scope) {
    // Whatever a missing import points at, it can change only the tests that load its importer. vuejs/core's
    // playground holds a project template whose `main.js` imports an `./App.vue` written at download time; no
    // test loads it, yet it ran the whole suite on 16 of 20 replayed commits (2026-12-23). A change that reaches
    // the importer itself is still held back by relevantUnresolvedImportsForDelta.
    const loaded = filesTestsLoad();
    if (loaded) unresolvedVue = unresolvedVue.filter((ref) => loaded.has(ref.importer));
  }
  if (unresolvedVue.length) {
    // One reason per package directory, naming what to fix.
    const byDirectory = new Map<string, Set<string>>();
    for (const ref of unresolvedVue) {
      const directory = vueScope(ref.importer);
      byDirectory.set(directory, (byDirectory.get(directory) ?? new Set()).add(`${ref.specifier} from ${ref.importer}`));
    }
    for (const [directory, imports] of byDirectory) {
      const named = [...imports].sort();
      const list = `${named.slice(0, 3).join(", ")}${named.length > 3 ? ` and ${named.length - 3} more` : ""}`;
      const reason = `Unresolved Vue dependencies require full validation: ${list}`;
      adapterBlockers.push(reason);
      appBlockers.add(reason);
      addScope(reason, directory);
    }
  }
  filesParsed = sourceFiles.length;
  if (scope && unresolved.length) adapterBlockers.push("Unresolved dependencies in the declared Vue suite require full validation");
  if (scope && edges.some(edge => outsideScope(edge.from) || outsideScope(edge.to))) adapterBlockers.push("Vue asset or macro dependency crosses the declared package boundary");
  const scopedAdapterBlockers = scopeAdapterBlockers(adapterBlockers, blockerScopes, dependentsOnly, blockerFiles, blockerDependencies);
  const leaves = leafApps([...new Set(scopedAdapterBlockers.filter((blocker) => appBlockers.has(blocker.reason)).flatMap((blocker) => blocker.directories))]);
  for (const blocker of scopedAdapterBlockers) {
    if (!appBlockers.has(blocker.reason)) continue;
    const leafDirectories = blocker.directories.filter((directory) => leaves.has(directory));
    if (!leafDirectories.length) continue;
    blocker.leafDirectories = leafDirectories;
    blocker.directories = blocker.directories.filter((directory) => !leafDirectories.includes(directory));
  }
  // A type-only import of a subpath the package neither exports nor contains resolves nowhere, installed or not
  // (payloadcms/payload's stale `import type { ... } from 'payload/types'`): it hides no edge a change can reach.
  const namesNothing = (ref: ResolutionReference) => {
    if (ref.kind !== "type-import") return false;
    const target = workspaceSources.packageFor(stripImportQuery(ref.specifier));
    return target !== undefined && !workspaceSources.names(target.pkg, target.subpath);
  };
  // A file only path strings point at (payloadcms/payload's codemod fixtures `basic.input.ts`, read as text
  // and full of deliberately stale imports) may never run. Its unmapped workspace imports are unresolved
  // imports of that file, which matter to a change that reaches it (refineConfidenceForDelta), rather than a
  // blocker on every change that reaches the imported package.
  const testFiles = new Set(profile.testFilePaths);
  const incomingKinds = new Map<string, Set<DependencyEdgeKind>>();
  for (const edge of edges) (incomingKinds.get(edge.to) ?? incomingKinds.set(edge.to, new Set()).get(edge.to)!).add(edge.kind);
  const pathLiteralOnly = new Set([...incomingKinds].filter(([file, kinds]) => !testFiles.has(file) && kinds.has("path-literal") && [...kinds].every((kind) => kind === "path-literal")).map(([file]) => file));
  const workspaceRefs = references.filter((ref) => inWorkspace(ref.importer) && !namesNothing(ref));
  for (const ref of workspaceRefs) {
    if (!pathLiteralOnly.has(ref.importer) || ref.resolution !== "external-package" || !workspaceSources.packageFor(stripImportQuery(ref.specifier))) continue;
    unresolved.push({ importer: ref.importer, specifier: ref.specifier, reason: "workspace import not mapped to source, in a file only path strings name", dynamic: ref.dynamic, typeOnly: ref.kind === "type-import" });
  }
  profile.adapterBlockers = [...adapterBlockers];
  markPhase("importExtractionAndResolution");

  // Nested-package test visibility (2026-08-24, biomejs/biome finding): `internalSourcePaths` above is
  // strictly the TS PROGRAM's own file list (createProgram()'s `include`/nested-tsconfig-merged
  // fileNames) - so a package whose own tsconfig deliberately excludes its test directory (a real,
  // common pattern; confirmed verbatim on biome: `packages/@biomejs/js-api/tsconfig.json` has
  // `"exclude": ["./tests", "./dist"], "include": ["./src"]`) NEVER contributes those files to the
  // program, so they never became graph nodes and `totalTestsInGraph` stayed 0 even though
  // `profile.testFilePaths` (the separate, tsconfig-agnostic glob walk in analyzer.ts's discoverTests())
  // already found them correctly. Source-ROOT discovery itself was already correct (the 2026-08-21
  // zod/trpc fallback already lists `packages`/`crates` as roots for exactly this monorepo shape) - the
  // gap was narrower: the graph never incorporated what that walk found. Fix: union in any test file
  // discoverTests() found that the TS program's own file list missed, as an ADDITIONAL leaf node
  // (isTest true; no import edges - we have no real resolution info for a file the type-checker was
  // never asked to see, so dependency-graph traversal through it is honestly absent, not guessed at).
  // This does NOT add Rust visibility of any kind - testFilePaths only ever contains files already
  // matched by the JS/TS test-file patterns; a `.rs` test is never in it and stays "unknown" as before.
  for (const testPath of profile.testFilePaths) {
    if (!internalSourcePaths.has(testPath) && !assetPaths.has(testPath)) internalSourcePaths.add(testPath);
  }

  // A stylesheet an imported stylesheet `@import`s, `@use`s or `@forward`s is part of what the importer
  // loads (#476). Only stylesheets some module already reaches are followed, so one nothing imports
  // stays an unknown file, and a specifier that names no repository file is ignored here (a package
  // such as `tailwindcss`; Vue blocks on it separately, #479).
  {
    const stylesheetFiles = new Set(files);
    const queue = [...assetPaths].filter(isStylesheetPath);
    const visited = new Set<string>();
    for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
      if (visited.has(path) || !stylesheetFiles.has(path)) continue;
      visited.add(path);
      let source: string;
      try { source = readFileSync(join(repoPath, path), "utf8"); } catch { continue; }
      for (const specifier of readStyleImports(source, path).specifiers) {
        const target = resolveStyleImport(path, specifier, (candidate) => stylesheetFiles.has(candidate));
        if (!target || target === path) continue;
        assetPaths.add(target);
        addEdge(path, target, "asset");
        queue.push(target);
      }
    }
  }

  // Django can serve JavaScript that the TypeScript program also analyses. Keep one source node
  // and retain the app's asset edge to it.
  for (const file of profile.pythonAssets ?? []) if (internalSourcePaths.has(file)) assetPaths.delete(file);
  const graph = new DependencyGraphImpl(internalSourcePaths, assetPaths, edges, repoPath, testFileMatcherForProfile(profile));

  for (const node of graph.nodes) {
    node.isEntryPoint = entryPointPaths.has(node.path);
  }

  const heapDuringBuildMb = process.memoryUsage
    ? Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) / 100
    : undefined;

  // Release the heavy TypeScript AST / program after graph extraction.
  program = undefined as unknown as ts.Program;
  moduleResolutionCache = undefined as unknown as ts.ModuleResolutionCache;
  if (typeof globalThis.gc === "function") {
    try { globalThis.gc(); } catch { /* ignore */ }
  }

  const heapAfterExtractionMb = process.memoryUsage
    ? Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) / 100
    : undefined;

  profile.stats.sourceFiles = graph.nodes.filter((n) => n.isSource).length;
  profile.stats.testFiles = graph.nodes.filter((n) => n.isTest).length;

  const integrity = validateDependencyGraph(graph);
  const dynamicUnresolvedCount = unresolved.filter((u) => u.dynamic).length;
  const confidenceWithoutScopedBlockers = adapterBlockers.length ? "UNSAFE" : computeConfidence(
    unresolved.length,
    dynamicUnresolvedCount,
    integrity.criticalCount,
    profile.stats.sourceFiles,
    resolvedViaProjectReferences,
  );
  // The graph's own confidence still counts scoped blockers; only a delta can rule them out.
  const confidence = scopedAdapterBlockers.length ? "UNSAFE" : confidenceWithoutScopedBlockers;

  const internalAssetEdges = edges.filter((e) => e.kind === "asset").length;
  const externalReferences = references.filter((r) => r.resolution === "external-package").length;
  const platformBuiltinReferences = references.filter(
    (r) => r.resolution === "platform-builtin",
  ).length;
  const counts = {
    internalSource: references.filter((r) => r.resolution === "internal-source").length,
    internalAsset: internalAssetEdges,
    externalPackage: externalReferences,
    platformBuiltin: platformBuiltinReferences,
    unresolved: unresolved.length,
  };

  const durationMs = Number(process.hrtime.bigint() - start) / 1_000_000;
  markPhase("graphFinalization");

  const performance: GraphPerformanceMetrics = {
    durationMs,
    phasesMs,
    adapterMetrics: Object.fromEntries(contributions.filter(item => item.performance).map(item => [item.id, item.performance!])),
    heapUsedMb: heapDuringBuildMb,
    heapAfterExtractionMb,
    importExtraction: { ...extraction.counts },
    filesDiscovered: filesParsed,
    filesParsed: filesParsed,
  };

  const sideEffectsByDir = new Map<string, boolean | undefined>();
  for (const [path, b] of Object.entries(bindings)) if (sideEffectFreePackage(repoPath, path, sideEffectsByDir)) b.sideEffectFree = true;

  return {
    graph,
    bindings,
    adapterBlockers,
    ...(scopedAdapterBlockers.length ? { scopedAdapterBlockers, confidenceWithoutScopedBlockers } : {}),
    profile,
    unresolved,
    ...(contentLoads.length ? { contentLoads } : {}),
    references,
    counts,
    externalReferences,
    platformBuiltinReferences,
    internalAssetEdges,
    performance,
    confidence,
    integrity,
    resolvedViaProjectReferences,
    runtimeTestSelection: runtimeTestSelectionEligible(repoPath, files, profile),
    typeTestGlobs: typeTestGlobs(repoPath, files),
  };
}

export type TypeScriptProjectKind = "root" | "nested" | "javascript" | "none";

/** Product eligibility includes native adapters; legacy TS corpus classification stays separate. */
export function classifyRepositoryProject(repoPath: string): { capable: boolean; reason: string } {
  const typescript = classifyTypeScriptProject(repoPath);
  if (typescript.capable) return typescript;
  const deno = readDenoProject(repoPath);
  if (deno?.sources.length) return { capable: true, reason: `Deno project (${deno.profile.config})` };
  const files = adapterFiles(repoPath);
  if (files.includes("go.mod") || files.includes("go.work")) return { capable: true, reason: "Go module or workspace (package-level analysis)" };
  if (files.some((file) => file.endsWith(".vue"))) return { capable: true, reason: "Vue single-file components" };
  if (files.includes("pom.xml") && files.some((file) => file.endsWith(".java") || file.endsWith(".kt"))) return { capable: true, reason: "Maven reactor (module-level Java analysis)" };
  if (gradleAdapter.detect({ repoPath, files, profile: {} as RepositoryProfile })) return { capable: true, reason: "Gradle multi-project build (project-level Java and Kotlin analysis)" };
  if (rustAdapter.detect({ repoPath, files, profile: {} as RepositoryProfile })) return { capable: true, reason: "Cargo workspace (crate-level Rust analysis)" };
  const python = pythonProjectKind(repoPath, files);
  if (python === "Django") return { capable: true, reason: "Django project (full validation required)" };
  if (python === "pytest") return { capable: true, reason: "Python project tested with pytest (file-level import analysis)" };
  if (files.includes("build.zig")) return { capable: true, reason: "Zig package (module-level analysis of build.zig)" };
  if (files.includes("workspace.blood") || files.includes("package.blood")) return { capable: true, reason: "Blood workspace or package (package-level analysis)" };
  return { capable: false, reason: "No TypeScript project, Vue components, root Go module or workspace, Maven reactor, Gradle build, Python project, Cargo workspace, root Zig package or root Blood package found" };
}

export interface TypeScriptProjectCapability {
  /** Whether createProgram() has any tsconfig at all to build a Program from. */
  capable: boolean;
  kind: TypeScriptProjectKind;
  /** Number of per-package tsconfigs found when `kind` is "nested". */
  nestedCount: number;
  reason: string;
}

/**
 * Can DiffCI build a dependency graph for this repository? (Phase 01 F3, 2026-08-26.)
 *
 * This exists so the eligibility gate cannot drift from what the graph builder can actually do -
 * which is exactly what happened. `src/repo/graph.ts` gained nested per-package tsconfig support on
 * 2026-08-24 (for biome and cal.diy); `collectMetadata()` kept refusing anything without a ROOT
 * tsconfig, with the message "DiffCI cannot analyze this repository". On the Phase 01 baseline both
 * `vitest-dev/vitest` and `facebook/docusaurus` were refused by that gate and then built real graphs
 * of 2118 and 1131 nodes. The message was not a limitation, it was out of date - and it cost roughly
 * 144 container launches a day before the ramp caught it.
 *
 * A nested-only layout is capable but not equivalent: createProgram() merges several sub-projects'
 * compiler options into one approximation, which caps graph confidence at PARTIAL. Callers should
 * report the kind rather than flatten it to a boolean.
 */
export function classifyTypeScriptProject(repoPath: string): TypeScriptProjectCapability {
  if (existsSync(join(repoPath, "tsconfig.json"))) {
    return { capable: true, kind: "root", nestedCount: 0, reason: "tsconfig.json at the repository root" };
  }
  const nested = discoverNestedTsconfigPaths(repoPath);
  if (nested.length > 0) {
    return {
      capable: true,
      kind: "nested",
      nestedCount: nested.length,
      reason: `no root tsconfig.json, but ${nested.length} per-package tsconfig.json file(s) the graph builder merges`,
    };
  }
  if (plainJavaScriptFiles(repoPath).length > 0) {
    return { capable: true, kind: "javascript", nestedCount: 0, reason: "package.json and JavaScript files without a tsconfig.json (analysed as allowJs)" };
  }
  return {
    capable: false,
    kind: "none",
    nestedCount: 0,
    reason: "no tsconfig.json anywhere in the repository - there is no TypeScript project to build a graph from",
  };
}

export function validateDependencyGraph(graph: DependencyGraph): GraphIntegrityReport {
  const findings: GraphIntegrityFinding[] = [];
  const nodePaths = new Set(graph.nodes.map((n) => n.path));

  for (const edge of graph.edges) {
    if (!nodePaths.has(edge.from)) {
      findings.push({
        level: "critical",
        message: `Edge from nonexistent node: ${edge.from} -> ${edge.to}`,
      });
    }
    if (!nodePaths.has(edge.to)) {
      findings.push({
        level: "critical",
        message: `Edge to nonexistent node: ${edge.from} -> ${edge.to}`,
      });
    }
    if (edge.from.startsWith("../") || edge.from.includes("/../")) {
      findings.push({
        level: "critical",
        message: `Edge path escapes repository: ${edge.from} -> ${edge.to}`,
      });
    }
    if (edge.to.startsWith("../") || edge.to.includes("/../")) {
      findings.push({
        level: "critical",
        message: `Edge path escapes repository: ${edge.from} -> ${edge.to}`,
      });
    }
    if (edge.from.includes("\\") || edge.to.includes("\\")) {
      findings.push({
        level: "critical",
        message: `Edge path contains backslash: ${edge.from} -> ${edge.to}`,
      });
    }
  }

  const expectedForward: Record<string, string[]> = {};
  const expectedReverse: Record<string, string[]> = {};
  for (const path of nodePaths) {
    expectedForward[path] = [];
    expectedReverse[path] = [];
  }
  for (const edge of graph.edges) {
    if (expectedForward[edge.from] !== undefined) {
      expectedForward[edge.from].push(edge.to);
    }
    if (expectedReverse[edge.to] !== undefined) {
      expectedReverse[edge.to].push(edge.from);
    }
  }

  for (const path of nodePaths) {
    const expectedF = [...new Set(expectedForward[path])].sort();
    const actualF = graph.forward[path]?.slice().sort() ?? [];
    if (JSON.stringify(expectedF) !== JSON.stringify(actualF)) {
      findings.push({
        level: "critical",
        message: `Forward adjacency mismatch for ${path}`,
      });
    }
    const expectedR = [...new Set(expectedReverse[path])].sort();
    const actualR = graph.reverse[path]?.slice().sort() ?? [];
    if (JSON.stringify(expectedR) !== JSON.stringify(actualR)) {
      findings.push({
        level: "critical",
        message: `Reverse adjacency mismatch for ${path}`,
      });
    }
  }

  const connected = new Set<string>();
  for (const edge of graph.edges) {
    connected.add(edge.from);
    connected.add(edge.to);
  }
  for (const node of graph.nodes) {
    if (!connected.has(node.path) && !node.isEntryPoint) {
      findings.push({
        level: "warning",
        message: `Isolated node: ${node.path}`,
      });
    }
    if (!node.path) {
      findings.push({ level: "critical", message: "Node with empty path" });
    } else if (node.path.includes("\\")) {
      findings.push({
        level: "critical",
        message: `Malformed node path with backslash: ${node.path}`,
      });
    }
  }

  return {
    findings,
    criticalCount: findings.filter((f) => f.level === "critical").length,
    warningCount: findings.filter((f) => f.level === "warning").length,
    stats: {
      nodeCount: graph.nodes.length,
      sourceNodeCount: graph.nodes.filter((n) => n.isSource).length,
      assetNodeCount: graph.nodes.filter((n) => n.isAsset).length,
      edgeCount: graph.edges.length,
      assetEdgeCount: graph.edges.filter((e) => e.kind === "asset").length,
    },
  };
}

/**
 * Whether an `import type` edge can be ignored when selecting tests (2026-11-03). Vitest transpiles
 * without type checking, so a type-only change cannot alter a runtime test's outcome; ts-jest and Vitest's
 * typecheck mode check every test's types. Vitest typecheck mode anywhere, or Jest at the repository root,
 * keeps type-only edges selecting every test. Jest in a sub-package, tsd and tstyche check only their own
 * files (typeTestGlobs), and those tests are selected through every edge either way (impact.ts).
 */
function runtimeTestSelectionEligible(repoPath: string, files: readonly string[], profile: RepositoryProfile): boolean {
  // `deno test` type-checks by default, so a type-only change can fail a test.
  if (profile.denoProject) return false;
  const configs = profile.testRunnerConfigs ?? [];
  if (configs.some((config) => config.runner !== "vitest")) return false;
  const read = (path: string) => { try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; } };
  // Without a Vitest config, Node's own runner qualifies the same way (#363, yc-software/qm 2026-12-01):
  // `node --test` strips types and `tsx --test` transpiles with esbuild, so neither type-checks a test.
  // Every test runner any package script names must be one of those two; ts-node type-checks by default.
  if (!configs.length && !nodeTestRunnerOnly(files, read)) return false;
  for (const file of files) {
    if (file.split("/").includes("node_modules")) continue;
    const name = file.slice(file.lastIndexOf("/") + 1);
    // Jest inside a sub-package governs that package's tests only (typeCheckedPackageDirs, typeTestGlobs).
    const atRoot = !file.includes("/");
    if (/^jest\.config\./.test(name)) { if (atRoot) return false; continue; }
    if (/^vit(?:e|est)[\w.-]*\.(?:config|workspace|projects)\.[cm]?[jt]s$/.test(name)) {
      const text = read(file);
      if (text === undefined || vitestTypecheckMayCheckRegularTests(file, text)) return false;
    } else if (name === "package.json") {
      let manifest: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object };
      try { manifest = JSON.parse(read(file) ?? ""); } catch { return false; }
      const packages = [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap((group) => Object.keys(group ?? {}));
      // tsd and tstyche check types only in their own test files (typeTestGlobs), which keep type edges;
      // Jest (ts-jest) and `--typecheck` type-check every test they run (2026-11-10: tstyche alone turned
      // off runtime selection for all of payloadcms/payload's Vitest tests).
      const scripts = Object.values(manifest.scripts ?? {});
      if (scripts.some((script) => typeof script !== "string" || /--typecheck/.test(script))) return false;
      // A Vitest config only a script names can turn type checking on too.
      for (const named of scriptConfigs(manifest.scripts ?? {}, "vitest").keys()) {
        const text = read(posix.join(posix.dirname(file), named));
        if (text !== undefined && vitestTypecheckMayCheckRegularTests(named, text)) return false;
      }
      if (atRoot && (packages.some((name) => ["jest", "ts-jest"].includes(name)) || scripts.some((script) => /(?:^|[\s&;|(])jest(?:\s|$)/.test(String(script))))) return false;
    }
  }
  return true;
}

/**
 * Whether a Vitest configuration's `typecheck` setting may type-check files other than type tests.
 *
 * Typecheck mode runs `tsc` over the files `typecheck.include` names, `*.test-d.*` by default, and every other
 * test is only transpiled, so it keeps runtime selection on when the include names type tests alone: those files
 * keep every type edge (impact.ts, TYPE_TEST_FILE). `enabled: false` turns it off, even over a spread base.
 * Anything it cannot read (a base spread without `enabled: false`, an include that is not string literals, a
 * shorthand or non-object value) stays conservative (2026-12-09 Sanity replay s84, #438: `typecheck: { enabled:
 * true }` in five configs had turned runtime selection off for all of Sanity).
 */
function vitestTypecheckMayCheckRegularTests(path: string, text: string): boolean {
  if (!/\btypecheck\b/.test(text)) return false;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  let risky = false;
  const visit = (node: ts.Node): void => {
    if (risky) return;
    const named = (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === "typecheck";
    if (named) {
      if (!ts.isPropertyAssignment(node) || !ts.isObjectLiteralExpression(node.initializer)) { risky = true; return; }
      const fields = new Map<string, ts.Expression>();
      let spreads = false;
      for (const field of node.initializer.properties) {
        if (ts.isSpreadAssignment(field)) { spreads = true; continue; }
        if (!ts.isPropertyAssignment(field) || !(ts.isIdentifier(field.name) || ts.isStringLiteral(field.name))) { risky = true; return; }
        fields.set(field.name.text, field.initializer);
      }
      if (fields.get("enabled")?.kind === ts.SyntaxKind.FalseKeyword) return;
      const include = fields.get("include");
      if (include === undefined) { if (spreads) risky = true; return; }
      const globs: string[] = [];
      const literals = (child: ts.Node): void => {
        if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) globs.push(child.text);
        else if (!ts.isArrayLiteralExpression(child) && !ts.isParenthesizedExpression(child)) risky = true;
        if (ts.isArrayLiteralExpression(child)) child.elements.forEach(literals);
        else if (ts.isParenthesizedExpression(child)) literals(child.expression);
      };
      literals(include);
      if (spreads || globs.length === 0 || !globs.every((glob) => /-d\.[^/]*$/.test(glob))) risky = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return risky;
}

/** At least one package script runs `node --test` or `tsx --test`, and no package declares or runs another
 * test runner (Jest, Mocha, AVA, tap, Jasmine, Bun, Vitest without a config DiffCI read) or ts-node. */
function nodeTestRunnerOnly(files: readonly string[], read: (path: string) => string | undefined): boolean {
  const nodeTest = /(?:^|[\s;&|(])(?:node|tsx)\s[^;&|]*--test(?:$|[\s;&|=])/;
  const otherRunner = /(?:^|[\s;&|(/])(?:jest|mocha|ts-mocha|ava|tap|jasmine|vitest|ts-node)(?:$|[\s;&|/])|(?:^|[\s;&|(])bun\s+test\b|ts-node\//;
  const otherPackages = ["jest", "ts-jest", "@swc/jest", "jest-cli", "mocha", "ts-mocha", "ava", "tap", "libtap", "jasmine", "jasmine-core", "vitest", "ts-node"];
  let found = false;
  for (const file of files) {
    if (file.split("/").includes("node_modules") || !(file === "package.json" || file.endsWith("/package.json"))) continue;
    let manifest: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object };
    try { manifest = JSON.parse(read(file) ?? ""); } catch { return false; }
    const packages = [manifest.dependencies, manifest.devDependencies].flatMap((group) => Object.keys(group ?? {}));
    if (packages.some((name) => otherPackages.includes(name))) return false;
    for (const script of Object.values(manifest.scripts ?? {})) {
      if (typeof script !== "string" || otherRunner.test(script)) return false;
      if (nodeTest.test(script)) found = true;
    }
  }
  return found;
}

/** The files tstyche or tsd check, when either is installed: tstyche.json's `testFileMatch` or tstyche's
 * defaults, and tsd's `*.test-d.ts`. */
function typeTestGlobs(repoPath: string, files: readonly string[]): string[] {
  const read = (path: string) => { try { return readFileSync(join(repoPath, path), "utf8"); } catch { return undefined; } };
  let tstyche = false, tsd = false;
  for (const file of files) {
    if (file.split("/").includes("node_modules") || !file.endsWith("package.json")) continue;
    let manifest: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object };
    try { manifest = JSON.parse(read(file) ?? ""); } catch { continue; }
    const packages = [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap((group) => Object.keys(group ?? {}));
    const scripts = Object.values(manifest.scripts ?? {}).filter((script): script is string => typeof script === "string");
    if (packages.includes("tstyche") || scripts.some((script) => /(?:^|[\s&;|(])tstyche(?:\s|$)/.test(script))) tstyche = true;
    if (packages.includes("tsd") || scripts.some((script) => /(?:^|[\s&;|(])tsd(?:\s|$)/.test(script))) tsd = true;
  }
  const globs: string[] = [];
  if (tstyche) {
    let match: unknown;
    for (const name of ["tstyche.config.json", "tstyche.json"]) {
      const text = read(name);
      if (text === undefined) continue;
      const parsed = ts.parseConfigFileTextToJson(name, text);
      match = (parsed.config as { testFileMatch?: unknown } | undefined)?.testFileMatch;
      break;
    }
    globs.push(...(Array.isArray(match) && match.every((glob) => typeof glob === "string") ? match as string[]
      : ["**/*.tst.*", "**/__typetests__/*.test.*", "**/typetests/*.test.*"]));
  }
  if (tsd) globs.push("**/*.test-d.ts", "**/*.test-d.tsx");
  for (const dir of typeCheckedPackageDirs(repoPath, files)) globs.push(`${dir}/**`);
  return globs;
}

/**
 * Sub-package directories whose own tests Jest (or ts-jest) may type-check as they run: a jest.config there, or
 * a package.json depending on jest/ts-jest or running `jest`. 2026-11-10: payloadcms/payload's
 * `.github/actions/triage` (a GitHub Action with its own Jest setup) and `packages/payload-cloud` (a `jest`
 * test script) had turned off runtime selection for the whole Vitest suite. A repository-root signal still
 * turns it off everywhere (runtimeTestSelectionEligible).
 */
function typeCheckedPackageDirs(repoPath: string, files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    if (file.split("/").includes("node_modules") || !file.includes("/")) continue;
    const name = file.slice(file.lastIndexOf("/") + 1);
    const dir = file.slice(0, file.lastIndexOf("/"));
    if (/^jest\.config\./.test(name)) dirs.add(dir);
    else if (name === "package.json") {
      let manifest: { scripts?: Record<string, unknown>; dependencies?: object; devDependencies?: object; peerDependencies?: object; optionalDependencies?: object };
      try { manifest = JSON.parse(readFileSync(join(repoPath, file), "utf8")); } catch { dirs.add(dir); continue; }
      const packages = [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap((group) => Object.keys(group ?? {}));
      if (packages.some((pkg) => pkg === "jest" || pkg === "ts-jest") || Object.values(manifest.scripts ?? {}).some((script) => /(?:^|[\s&;|(])jest(?:\s|$)/.test(String(script)))) dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

function computeConfidence(
  unresolvedCount: number,
  dynamicUnresolvedCount: number,
  integrityCriticalCount: number,
  sourceFileCount: number,
  resolvedViaProjectReferences: boolean,
): GraphConfidence {
  // An empty graph has nothing to flag as unresolved and nothing to violate integrity
  // checks, so without this it would fall through to "COMPLETE" — the worst possible
  // failure mode (confidently wrong rather than honestly unsure). Zero source files means
  // we could not build a trustworthy view of the repository at all.
  if (sourceFileCount === 0) return "UNSAFE";
  if (integrityCriticalCount > 0) return "UNSAFE";
  if (dynamicUnresolvedCount > 0) return "UNSAFE";
  if (unresolvedCount > 0) return "UNSAFE";
  // Project-reference resolution merges multiple sub-projects' compiler options into one
  // best-effort approximation (see resolveProjectReferenceInputs) rather than the exact
  // settings TypeScript itself would use per sub-project, so cap confidence at PARTIAL
  // even when nothing else flagged a problem.
  if (resolvedViaProjectReferences) return "PARTIAL";
  return "COMPLETE";
}

/** Stage 1B fix (2026-08-21, docs/research/2026-08-21-stage1b-*.md): per-delta refinement of a graph's
 * raw, delta-independent confidence(). Stage 1A's forensic investigation of all 7 fully-UNSAFE
 * repositories found that in 5 of 7, the unresolved-import count was under 0.1% of total graph edges
 * and confined to files structurally unrelated to the actual library/test surface (a build-tooling
 * script, a non-committed generated fixture, an optional peer-dependency shim) - yet computeConfidence()
 * unconditionally treats ANY unresolved import anywhere in the repository as disqualifying the ENTIRE
 * graph for EVERY delta, for as long as that one file's import stays unresolved, regardless of whether
 * the delta being analyzed has anything to do with it.
 *
 * For static unresolved references, this narrows that: an unresolved import makes THIS delta's
 * confidence untrustworthy if its importer is actually reachable from the changed files (in either
 * direction - the changed file might depend on the incomplete file, or something reachable from the
 * changed file might). If none of the graph's unresolved imports are anywhere near this delta, the
 * graph's real incompleteness elsewhere cannot plausibly affect what can safely be determined about
 * THIS specific change.
 *
 * Deliberately NOT narrowed - these remain hard, global blockers regardless of the delta:
 * - Unresolved runtime imports/requires: a computed target has no known graph edge, so lack of
 *   reachability cannot establish that it does not load one of the changed files.
 * - `sourceFileCount === 0` (an empty graph gives no reachability information to reason about at all).
 * - `integrity.criticalCount > 0` (the graph's own internal structure is broken - a construction bug,
 *   not a property of any one file, so no delta-specific narrowing is meaningful).
 * These match computeConfidence()'s own priority order - both are checked before the unresolved-import
 * conditions this function narrows, and are returned as-is, unchanged, before reachability is examined.
 *
 * This function accepts the SAME confidence-relevant fields as computeConfidence() (rather than the
 * bare enum) precisely so a `confidence === "UNSAFE"` return value can be disambiguated: reachability
 * narrowing only applies when unresolved/dynamic-unresolved imports are the actual reason, never when
 * sourceFileCount or integrity triggered it. */
export function refineConfidenceForDelta(result: DependencyGraphResult, changedFiles: string[]): GraphConfidence {
  if (result.adapterBlockers?.length) return "UNSAFE";
  if (result.scopedAdapterBlockers?.length) {
    if (relevantScopedAdapterBlockers(result, changedFiles).length) return "UNSAFE";
    // An older result without the unscoped confidence fails closed.
    return refineUnscopedConfidence({ ...result, confidence: result.confidenceWithoutScopedBlockers ?? "UNSAFE" }, changedFiles);
  }
  return refineUnscopedConfidence(result, changedFiles);
}

/**
 * Names the condition that leaves a particular delta's graph confidence UNSAFE. This follows the same
 * priority order as refineConfidenceForDelta(): global and reached scoped blockers win before the raw
 * graph checks, and a critical integrity finding wins before an unresolved import that happens to coexist
 * with it. The final generic reason is only for an old or internally inconsistent cached result whose
 * UNSAFE confidence has no matching raw condition.
 */
export function explainUnsafeConfidenceForDelta(result: DependencyGraphResult, changedFiles: string[]): string[] {
  if (result.adapterBlockers?.length) return [...new Set(result.adapterBlockers)];
  const reachedScopedBlockers = relevantScopedAdapterBlockers(result, changedFiles);
  if (reachedScopedBlockers.length) return [...new Set(reachedScopedBlockers.map((blocker) => blocker.reason))];

  const unscoped = result.scopedAdapterBlockers?.length
    ? { ...result, confidence: result.confidenceWithoutScopedBlockers ?? "UNSAFE" }
    : result;
  if (refineUnscopedConfidence(unscoped, changedFiles) !== "UNSAFE") return [];
  if (unscoped.graph.nodes.every((node) => !node.isSource)) {
    const message = "No source files were analysed; full validation required";
    return [message];
  }
  const criticalFindings = unscoped.integrity.findings.filter((finding) => finding.level === "critical");
  if (unscoped.integrity.criticalCount > 0) {
    const message = (detail: string) => `Dependency graph integrity problem: ${detail}; full validation required`;
    return criticalFindings.length
      ? [...new Set(criticalFindings.map((finding: GraphIntegrityFinding) => message(finding.message)))]
      : [message(`${unscoped.integrity.criticalCount} critical finding(s) without details`)];
  }
  const unresolved = relevantUnresolvedImportsForDelta(unscoped, changedFiles);
  if (unresolved.length) {
    const message = (ref: UnresolvedDependency) => `Unresolved import ${ref.specifier} from ${ref.importer} is reached by the change; full validation required`;
    return [...new Set(unresolved.map(message))].sort();
  }
  const message = "Dependency graph confidence is UNSAFE; full validation required";
  return [message];
}

/** The scoped blockers a delta reaches: a changed file, or a file the changed files depend on or that
 * depends on them, lies inside one of the blocker's package directories. A missing edge starts at a file
 * inside that directory, so this is stricter than the per-importer narrowing of unresolved imports. A
 * blocker with `reach: "dependents"` ignores the files the changed files depend on. A changed file listed
 * in the blocker's `files` (a build file naming a nested Cargo root) reaches it too, and so does a change
 * to one of its `dependencies` or to anything they depend on. One of its `leafDirectories` is reached only by
 * a changed file inside it. */
export function relevantScopedAdapterBlockers(result: DependencyGraphResult, changedFiles: string[]): ScopedAdapterBlocker[] {
  const blockers = result.scopedAdapterBlockers ?? [];
  if (!blockers.length) return [];
  const dependents = new Set<string>(changedFiles);
  for (const file of changedFiles) for (const dep of result.graph.transitiveDependentsOf(file)) dependents.add(dep);
  const touched = new Set<string>(dependents);
  for (const file of changedFiles) for (const dep of result.graph.transitiveDependenciesOf(file)) touched.add(dep);
  const directoriesOf = (paths: Set<string>) => {
    const directories = new Set<string>();
    for (const path of paths) {
      let index = path.lastIndexOf("/");
      while (index > 0) { directories.add(path.slice(0, index)); index = path.lastIndexOf("/", index - 1); }
    }
    return directories;
  };
  const reached = directoriesOf(touched), reachedByDependents = directoriesOf(dependents);
  return blockers.filter((blocker) => blocker.directories.some((directory) => (blocker.reach === "dependents" ? reachedByDependents : reached).has(directory))
    || (blocker.files ?? []).some((file) => changedFiles.includes(file))
    || (blocker.dependencies ?? []).some((file) => dependents.has(file))
    || (blocker.leafDirectories ?? []).some((directory) => changedFiles.some((file) => file.startsWith(`${directory}/`))));
}

/** The `reason` of the unresolved record a spawned Node entry point DiffCI cannot resolve becomes (#363). */
export const SPAWNED_ENTRY_REASON = "spawned Node entry point DiffCI cannot resolve";
/** The `reason` of the record a file with a syntax error becomes: what it imports is unknown (#621). */
export const UNPARSED_FILE_REASON = "file DiffCI cannot parse";
/** The `reason` of the unresolved record a Python adapter's computed import becomes (#382); #461 keys on it. */
export const PYTHON_COMPUTED_IMPORT_REASON = "computed Python import";

function refineUnscopedConfidence(result: DependencyGraphResult, changedFiles: string[]): GraphConfidence {
  // A computed runtime target can be any file, so its missing edge proves nothing about which changed
  // file it loads. It cannot, however, change the behaviour of a test that never runs the importer:
  // ImpactAnalyzer selects every test that does (COMPUTED_IMPORT) and falls back when the importer is
  // outside the graph. Computed references are therefore excluded from reachability below rather
  // than blocking every delta. A literal dynamic import names its only possible target and is
  // narrowed like any other unresolved import.
  // Anything that was never UNSAFE in the first place passes through untouched - there is nothing to
  // narrow, and re-deriving sourceFileCount/integrity from raw fields here (rather than trusting the
  // already-computed confidence) would be both redundant and a real correctness risk: a caller's
  // profile object could be stale/unrelated to the graph actually being evaluated for reasons that have
  // nothing to do with this delta, and computeConfidence() already made the authoritative call once.
  if (result.confidence !== "UNSAFE") return result.confidence;
  // sourceFileCount===0 can never co-occur with unresolved.length>0 in a real graph (buildDependencyGraph
  // only ever records an unresolved entry for a file that isSourceFileName(), and any such file is
  // unconditionally added to internalSourcePaths before unresolved-detection ever runs - so
  // unresolved.length>0 guarantees sourceFileCount>=1 by construction). No need to re-check it
  // independently; result.confidence already reflects it correctly.
  //
  // integrity.criticalCount>0 is different - it's a genuinely independent condition (graph edge/adjacency
  // consistency, orthogonal to import resolution) that COULD co-occur with real unresolved imports, and
  // is never narrowable by reachability (an internally-broken graph gives no trustworthy reachability
  // information to reason about at all) - checked explicitly here, only within this already-UNSAFE
  // branch, not as an unconditional gate that could override a confidence that was never UNSAFE.
  if (result.integrity.criticalCount > 0) return "UNSAFE";
  if (result.unresolved.length === 0) return result.confidence;

  if (relevantUnresolvedImportsForDelta(result, changedFiles).length) return "UNSAFE";

  // None of the unresolved imports are reachable from this delta's changed files - narrow to what
  // confidence would have been without the unresolved-import trigger (still respecting the
  // project-references cap, exactly as computeConfidence()'s own final two branches do).
  return result.resolvedViaProjectReferences ? "PARTIAL" : "COMPLETE";
}

/** Static unresolved imports that can still add a test beyond this delta's selected dependents. */
export function relevantUnresolvedImportsForDelta(result: DependencyGraphResult, changedFiles: string[]): UnresolvedDependency[] {
  if (result.unresolved.length === 0) return [];
  const reachableFromChanged = new Set<string>();
  const dependents = new Set<string>();
  const runtimeDependents = new Set<string>();
  const runtimeOnly = result.runtimeTestSelection === true && typeof result.graph.transitiveRuntimeDependentsOf === "function";
  for (const file of changedFiles) {
    for (const dep of result.graph.transitiveDependenciesOf(file)) reachableFromChanged.add(dep);
    for (const dep of result.graph.transitiveDependentsOf(file)) { reachableFromChanged.add(dep); dependents.add(dep); }
    if (runtimeOnly) for (const dep of result.graph.transitiveRuntimeDependentsOf!(file)) runtimeDependents.add(dep);
  }
  const changedSet = new Set(changedFiles);

  // An importer that already depends on a changed file is affected, and so is everything depending on
  // it: whatever its missing edge points at, following that edge cannot reach a test that is not already
  // selected (2026-11-03: one broken `import type` in a LobeHub test file made 35 of 40 commits UNSAFE).
  // "Already depends" means through the edges that select tests: runtime edges when type-only ones do
  // not select (runtimeTestSelection), unless the missing edge is itself type-only.
  const alreadyAffected = (u: UnresolvedDependency) => (runtimeOnly && !u.typeOnly ? runtimeDependents : dependents).has(u.importer);
  return result.unresolved.filter((u) => !u.computed && !alreadyAffected(u) && (changedSet.has(u.importer) || reachableFromChanged.has(u.importer)));
}

/** The package specifier a relative import into a node_modules directory inside the repository names
 * (`vite/dist/node/index.js`, `@scope/pkg/dist/x.js`), or undefined when the path does not pass through
 * node_modules, leaves the repository, or names no package. The last node_modules segment wins, as Node's
 * resolution would land there. */
export function installedPackageSpecifier(importerRel: string, specifier: string): string | undefined {
  const target = posix.normalize(posix.join(posix.dirname(importerRel), specifier));
  if (target === ".." || target.startsWith("../") || posix.isAbsolute(target)) return undefined;
  const parts = target.split("/");
  const index = parts.lastIndexOf("node_modules");
  if (index < 0) return undefined;
  const rest = parts.slice(index + 1);
  if (!rest.length || rest[0] === "" || rest[0] === "." || rest[0] === ".bin") return undefined;
  if (rest[0]!.startsWith("@") && (rest.length < 2 || !rest[1])) return undefined;
  return rest.join("/");
}

/** Nearest directory holding a package.json, relative to the repository; "" is the repository root. */
function nearestPackageDirectory(repoPath: string, path: string, cache: Map<string, string>): string {
  const visited: string[] = [];
  let directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  let found = "";
  while (directory) {
    const cached = cache.get(directory);
    if (cached !== undefined) { found = cached; break; }
    visited.push(directory);
    if (existsSync(join(repoPath, directory, "package.json"))) { found = directory; break; }
    directory = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : "";
  }
  for (const item of visited) cache.set(item, found);
  return found;
}

/** A Nuxt/SvelteKit app's generated base only exists after its own prepare step. It does not make a
 * missing resolver configuration global when the app is a declared workspace member. */
function extendsGeneratedFrameworkConfig(config: unknown): boolean {
  if (!config || typeof config !== "object") return false;
  const raw = (config as { extends?: unknown }).extends;
  const entries = Array.isArray(raw) ? raw : [raw];
  return entries.some(value => typeof value === "string" && /^(?:\.\/|(?:\.\.\/)+)(?:\.nuxt|\.svelte-kit)\//.test(value));
}

/** The package directory an invalid importer tsconfig is confined to, or "" when it is not: the package
 * is the repository root or a declared workspace member, or a path the configuration states leaves it.
 * A generated Nuxt/SvelteKit base is an exception: it is produced inside that app and is not a package
 * interface that another workspace member can resolve through. */
function confinedConfigScope(repoPath: string, configRel: string, config: unknown, directory: string, workspaceRoots: ReadonlySet<string>, generatedFrameworkBase = false): string {
  const workspacePackage = workspaceRoots.has(directory) || [...workspaceRoots].some((root) => root.startsWith(`${directory}/`));
  if (!directory || (!generatedFrameworkBase && workspacePackage)) return "";
  const configDirectory = resolve(repoPath, dirname(configRel));
  const packageRoot = resolve(repoPath, directory);
  const strings: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) { strings.push(key); collect(item); }
  };
  collect(config);
  for (const value of strings) {
    if (!value.includes("..") && !value.startsWith("/") && !/^[A-Za-z]:/.test(value)) continue;
    const target = relative(packageRoot, resolve(configDirectory, value.replace(/\*.*$/, "")));
    if (target === ".." || target.startsWith(`..${sep}`) || target.startsWith("../") || /^[A-Za-z]:|^[\\/]/.test(target)) return "";
  }
  return directory;
}

/** In a Cargo-only repository, the directory a helper script or native source is confined to: the
 * deepest member crate that contains it, or its top-level directory outside every crate of a virtual
 * workspace. A change to the file itself, or one reaching that directory, keeps the full suite. "" (global)
 * when another adapter is active, for languages another engine could test (JavaScript, Go, Java and so
 * on), and inside a root package.
 * #415 (Storytold, decided with the maintainer 2026-12-07): this holds whatever the Rust code does. A
 * workspace whose Rust starts other programs (a shell, a tool, a computed command) used to keep every
 * script global, and narrower name-based rules still caught every range through incidental words
 * ("scripts" as a JSON key). Cargo never runs a script on its own, and a crate that runs one is selected
 * through the graph when it changes. Accepted gap: a script Rust runs that reads files outside its own
 * folder (a generator parsing another crate's sources) no longer forces the full suite when those
 * files change. Files named like pytest tests are confined too: Cargo never runs them. */
function rustLanguageFileScope(contributions: readonly AdapterContribution[]): (file: string) => string {
  const rust = contributions.length === 1 && contributions[0]!.id === "rust" ? contributions[0]! : undefined;
  const crates = rust?.rustCrateDirectories;
  if (!crates) return () => "";
  return (file: string) => {
    if (!/\.(?:py|c|h|cc|cpp|cxx)$/.test(file)) return "";
    const crate = crates.filter(directory => directory === "" || file.startsWith(`${directory}/`)).sort((a, b) => b.length - a.length)[0];
    return crate ?? (file.includes("/") ? file.slice(0, file.indexOf("/")) : "");
  };
}

/** The reason recorded for an `import(x)` or `require(x)` whose target is unknown. */
export const COMPUTED_SPECIFIER_REASON = "computed module specifier requires full validation";

const UNMODELED_LANGUAGES = "Unmodeled languages alongside an adapter require full validation";

/** Moves blockers confined to directories out of `adapterBlockers` and returns them scoped to those
 * directories (2026-11-08: Sentry's JavaScript SDK keeps 19 Nuxt, SvelteKit and Vue E2E applications whose
 * tsconfig extends generated `.nuxt/`/`.svelte-kit/` files; they made every change in its SDK packages fall
 * back to full validation, although no package imports them). A blocker with any unconfined file, or with
 * no recorded files, stays global. */
function scopeAdapterBlockers(adapterBlockers: string[], scopes: Map<string, Set<string>>, dependentsOnly: ReadonlySet<string>, reachingFiles: ReadonlyMap<string, ReadonlySet<string>> = new Map(), dependencies: ReadonlyMap<string, ReadonlySet<string>> = new Map()): ScopedAdapterBlocker[] {
  const scoped = new Map<string, Set<string>>();
  for (const reason of new Set(adapterBlockers)) {
    const directories = scopes.get(reason) ?? new Set<string>();
    if ((!directories.size && !dependencies.has(reason)) || directories.has("")) continue;
    scoped.set(reason, directories);
  }
  for (let i = adapterBlockers.length - 1; i >= 0; i--) if (scoped.has(adapterBlockers[i]!)) adapterBlockers.splice(i, 1);
  return [...scoped].map(([reason, directories]) => {
    const files = [...reachingFiles.get(reason) ?? []].sort();
    const loaded = [...dependencies.get(reason) ?? []].sort();
    return { reason, directories: [...directories].sort(), ...(dependentsOnly.has(reason) ? { reach: "dependents" as const } : {}), ...(files.length ? { files } : {}), ...(loaded.length ? { dependencies: loaded } : {}) };
  });
}

/** Why the graph's own confidence is below COMPLETE, in counts only (no paths), so a report can say why a
 * repository-wide UNSAFE did not decide this change's verdict. 2026-11-06: every LobeHub receipt read
 * "UNSAFE" beside "safe to propose" with nothing connecting the two. Empty when the graph is COMPLETE. */
export function explainGraphConfidence(result: DependencyGraphResult): string[] {
  const reasons: string[] = [];
  const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  if (result.graph.nodes.every((node) => !node.isSource)) reasons.push("no source files were analysed");
  if (result.integrity.criticalCount > 0) reasons.push(`${plural(result.integrity.criticalCount, "graph integrity problem")}; every change falls back to full validation`);
  if (result.adapterBlockers?.length) reasons.push(`${plural(result.adapterBlockers.length, "unsupported framework or language relationship")}; every change falls back to full validation`);
  if (result.scopedAdapterBlockers?.length) reasons.push(`${plural(result.scopedAdapterBlockers.length, "unsupported relationship")} confined to package directories; a change that reaches one falls back to full validation`);
  const computed = result.unresolved.filter((ref) => ref.computed);
  const staticRefs = result.unresolved.filter((ref) => !ref.computed);
  if (computed.length) {
    const importers = new Set(computed.map((ref) => ref.importer)).size;
    reasons.push(`${plural(computed.length, "computed module load")} in ${plural(importers, "file")}; the tests that run them are selected for every code change`);
  }
  if (staticRefs.length) reasons.push(`${plural(staticRefs.length, "unresolved import")}; a change that reaches one falls back to full validation`);
  if (result.resolvedViaProjectReferences) reasons.push("compiler options are merged across TypeScript project references, which caps confidence at PARTIAL");
  return reasons;
}

export function graphToJson(result: DependencyGraphResult): string {
  const { graph, profile, unresolved, references, counts, externalReferences, platformBuiltinReferences, internalAssetEdges, performance, confidence, integrity } = result;
  return JSON.stringify(
    {
      profile,
      graph: {
        nodes: graph.nodes,
        edges: graph.edges,
      },
      unresolved,
      references,
      counts,
      externalReferences,
      platformBuiltinReferences,
      internalAssetEdges,
      performance,
      confidence,
      integrity,
    },
    (_key, value) => (typeof value === "bigint" ? value.toString() : value),
    2,
  );
}
