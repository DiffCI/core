import type { DiffCiRepositoryConfig } from "./repo-config.js";
import type { KnownTestFramework } from "./test-framework.js";
import type { TestRunnerConfig } from "./test-discovery.js";
import type { DenoProjectProfile } from "./deno.js";
export type PackageManager = "npm" | "yarn" | "pnpm" | "bun" | "unknown";

export interface PathAlias {
  pattern: string;
  substitutions: string[];
}

export interface SourceRoot {
  path: string;
  kind: "source" | "tests" | "scripts" | "operations" | "app" | "api";
}

export interface TestLocation {
  glob: string;
  count: number;
}

export interface Workflow {
  path: string;
  name?: string;
}

export interface EntryPoint {
  path: string;
  kind:
    | "next-page"
    | "next-layout"
    | "next-route"
    | "next-api"
    | "next-loading"
    | "next-error"
    | "next-template"
    | "script"
    | "test"
    | "unknown";
}

/** The one invocation whose flags and context DiffCI can reproduce: plain `cargo test`, plain `cargo nextest run`,
 * or `cargo nextest run` with `cargo test --doc` for the doctests nextest does not run (DiffCI/core#436). */
export type RustTestInvocation = "cargo test" | "cargo nextest" | "cargo nextest and doctests";

/** Django settings modules and their local readers, without setting values (#87). */
export interface DjangoSettingsProject {
  root: string;
  files: string[];
  readers: Array<{ file: string; names: string[]; dynamic: boolean }>;
  derivedModule?: string;
}

export interface RepositoryProfile {
  /** Declared package ownership; child profiles retain package-local runner configuration. */
  workspaceTestPackages?: { packageRoot: string; profile: RepositoryProfile }[];
  /** Declared packages without a `test` script: a workspace-wide test run does nothing in them (#610). */
  unscriptedWorkspacePackages?: { packageRoot: string; name?: string; scripts: Record<string, string> }[];
  /** Adapter coverage and concrete Go test-file to package routing. */
  adapters?: { id: string; version: string; blockers: string[] }[];
  adapterBlockers?: string[];
  goTestPackages?: Record<string, string>;
  /** Independently analyzed modules: repository-relative module directory per test ("." for root). */
  goTestModules?: Record<string, string>;
  goTestEnvironment?: Record<string, string>;
  /** Declared build tag sets (diffci.json go.tags, #82): per Go test file, the GOFLAGS values ("" or
   * "-tags=a,b") of the sets that compile it. Absent means one build context, `goTestEnvironment`'s. */
  goTestTagSets?: Record<string, string[]>;
  /** Complete external module closure per local package anchor, from offline go list. */
  goModuleDependencies?: { modulePath: string; versions: Record<string, string>; packages: Record<string, string[]> };
  /** Exact source/embed ownership reported by Go metadata, not generic graph membership.
   * Absent (including older cached profiles) means changed paths require full validation. */
  goDependencyPaths?: { sources: string[]; embeds: string[] };
  /** Maven/JUnit test file to owning reactor module (repo-relative, "." for root). */
  mavenTestModules?: Record<string, string>;
  /** Local Maven parent evidence, without absolute cache paths. */
  mavenExternalParents?: Array<{ pom: string; coordinates: string; status: "read" | "missing" | "invalid" }>;
  /** Gradle test file to owning project path (":" for the root project, ":services:api"), #68. */
  gradleTestProjects?: Record<string, string>;
  /** Whether the repository commits the Gradle wrapper (`gradlew`), which runs its pinned Gradle version. */
  gradleWrapper?: boolean;
  /** Gradle project path to the Android unit-test tasks CI runs for it (`testDebugUnitTest`). Absent: `test` (#586). */
  gradleTestTasks?: Record<string, string[]>;
  /** Android tests in `src/androidTest`, which need a device or emulator: no unit-test command runs them (#586). */
  instrumentedTests?: string[];
  /** Android `res/`, `assets/` and similar directories (ending in `/`) and manifests, and resource folders that a
   * Gradle `sourceSets` block adds (#623), to a file of the project that
   * packages them. A path under one, present or deleted, affects what that file affects (#586). */
  androidResourceRoots?: Record<string, string>;
  /** In a repository with both a root `pom.xml` and Gradle settings, the one build whose tests the GitHub workflows
   * run. Absent when they run both, neither, or can't be read: every change then runs everything. */
  jvmBuild?: "maven" | "gradle";
  /** Gradle project and Maven module directories ("" for the root), to a file of each, or "" when it has none.
   * A removed source or resource affects what that file affects. */
  jvmProjects?: Record<string, string>;
  /** Cargo target source to owning package name and target, verified by metadata. */
  rustTestPackages?: Record<string, string>;
  rustTestTargets?: Record<string, { name: string; kind: "lib" | "bin" | "test" | "bench" | "example"; requiredFeatures?: string[] }>;
  rustSources?: string[];
  /** Rust files that may read documentation (adapters/rust.ts). While one exists, documentation
   * changes keep the full suite; otherwise they follow the shared documentation classification. */
  rustDocumentationReaders?: string[];
  /** Rust files compiled only into test targets: the targets, and crates reading the owner's files. */
  rustTestOnlyFiles?: Record<string, { tests: string[]; readers: string[]; readerTests?: string[] }>;
  /** Cargo feature resolution per tested crate (adapters/rust.ts). Absent means a selective command
   * cannot be shown to keep the full invocation's features. */
  rustFeatureCoverage?: { deficits: Record<string, string[]>; units: Array<{ crates: string[]; covers: string[] }> };
  rustAssets?: string[];
  /** Virtual Cargo workspaces only (#463): the directories of every tracked Cargo.toml but the root one.
   * A changed file outside them that no Rust source names (not in rustAssets) selects no Rust tests. */
  rustManifestDirectories?: string[];
  /** Workspace members by Cargo.lock key (`name version`) to their manifests (#445). */
  rustLockPackages?: Record<string, string>;
  /** Rust sources that may read the root Cargo.lock or Cargo.toml as data, keyed by that file (#445). */
  rustRootFileReaders?: Record<string, string[]>;
  /** Set only when the repository's test invocation is supported and reproducible. */
  rustTestInvocation?: RustTestInvocation;
  /** Python files and pytest test files the Python adapter modelled (adapters/python.ts), and the
   * interpreter it found. Only these `.py` files are code; other `.py` files stay unknown files. */
  pythonSources?: string[];
  pythonTests?: string[];
  pythonInterpreter?: string[];
  /** Templates, static files and fixtures under installed Django apps (#87). */
  pythonAssets?: string[];
  djangoSettings?: DjangoSettingsProject[];
  /** Candidate Django test modules and their project-relative labels or the reason to withhold them. */
  djangoTestLabels?: Record<string, { cwd: string; label: string } | { reason: string }>;
  /** URL configurations, app configurations, template tags and modules the settings name. Any test using Django's test client can run code behind them. */
  djangoRequestFiles?: string[];
  /** Zig files and embedded or imported data files the Zig adapter modelled (adapters/zig.ts), and the
   * commands that run each test root. Only these files are Zig code; any other changed path falls back. */
  zigSources?: string[];
  zigAssets?: string[];
  zigTestTargets?: Record<string, Array<{ package: string; step?: string; file?: string }>>;
  /** Blood sources and manifests the Blood adapter modelled (adapters/blood.ts), and the package directory
   * that runs each file with tests. Any other changed path falls back. */
  bloodSources?: string[];
  bloodTestTargets?: Record<string, string>;
  /** A Deno project at the repository root (deno.ts, #589): how `deno test` runs and what blocks narrowing it. */
  denoProject?: DenoProjectProfile;
  /** Nested modules excluded by an explicit root-module execution scope. Changes here force full CI. */
  goExcludedModuleRoots?: string[];
  vueScope?: { packageRoot: string; testConfig: string };
  vueSetupPaths?: string[];
  vueTypeTestPaths?: string[];
  vueRuntimeIsolationVerified?: boolean;
  vueRuntimeAlwaysRunPaths?: string[];
  packageManager: PackageManager;
  packageJson: {
    name?: string;
    version?: string;
    scripts: Record<string, string>;
    dependencies: string[];
    devDependencies: string[];
  };
  lockfile?: string;
  tsconfig?: {
    path: string;
    baseUrl?: string;
    pathAliases: PathAlias[];
    allowJs: boolean;
    include: string[];
    exclude: string[];
  };
  nextConfig?: {
    exists: boolean;
    file?: string;
  };
  sourceRoots: SourceRoot[];
  tests: TestLocation[];
  /** Repo-relative paths of every individual test file discovered (same match as `tests`,
   * unaggregated). The authoritative source for "all tests" callers that need real file
   * paths rather than glob-pattern strings (e.g. per-test PATH-baseline comparisons). */
  testFilePaths: string[];
  /** Effective test-file globs (DEFAULT_TEST_PATTERNS + test-runner config includes) - the ONE
   * definition of "is this a test?" shared by analyzer discovery, graph node flags and impact
   * classification (src/repo/test-discovery.ts). Optional for fixture compatibility; absent = defaults. */
  testPatterns?: string[];
  /** Default exclude globs of the frameworks this repository declares (e.g. ava's `**\/fixtures\/**`).
   * They disqualify only files that a framework's DEFAULT includes pulled in - never one the
   * repository itself named. Absent = no exclusions. */
  testExcludePatterns?: string[];
  /** The subset of `testPatterns` whose match is final: DiffCI's conventional `.test.`/`.spec.`
   * globs and every glob the repository declared explicitly in its own runner config. */
  testAuthoritativePatterns?: string[];
  /** Jest `testPathIgnorePatterns` regex sources from the repository own config, when its
   * declaration is in force. Carried on the profile so analyzer discovery, graph node flags and
   * impact classification cannot disagree about what the RUNNER can execute (defect 17). */
  testIgnoreRegexSources?: string[];
  /** Jest `roots`, likewise. Empty or absent means no root restriction. */
  testRoots?: string[];
  /** Test-runner configs found at the repo root, with their include globs, invoking scripts and family. */
  testRunnerConfigs?: TestRunnerConfig[];
  /** What this repository declares about how DiffCI should treat it (src/repo/repo-config.ts).
   * Absent means the repository has declared nothing, which is not the same as a default. */
  diffciConfig?: DiffCiRepositoryConfig;
  /** Projects of the repository's `angular.json` files, whose tests run through `ng test` (#591). */
  angularTestProjects?: import("./angular-projects.js").AngularTestProject[];
  /** Set when the repository's own tooling already narrows tests: Nx, Turbo, Lerna, moon or Bazel, or a Vitest or Jest
   * script with a change-based flag. The planner then delegates test selection to that tool. */
  nativeTestSelection?: import("./native-selection.js").NativeTestSelection;
  /** What the repository declares it tests with, and whether DiffCI could actually see any of it
   * (Phase 01, 2026-08-26). Optional for fixture compatibility; absent means "not evaluated", which
   * is treated as no blind spot rather than as one. */
  testUniverse?: {
    declaredFrameworks: KnownTestFramework[];
    /** How each framework was detected - "dependency:<pkg>" or "script:<name>". */
    frameworkEvidence: Record<string, string>;
    discoveredTestFiles: number;
    /** Runners that language adapters found sources for (`go test`, `Maven`, `pytest`, `cargo test`). */
    adapterRunners?: string[];
    /** True when the repository declares a test framework and zero test files were discovered - the
     * engine does not understand this repository's test layout, and must not propose a selection
     * against an empty universe. */
    blindSpot: boolean;
  };
  workflows: Workflow[];
  configFiles: string[];
  pathAliases: PathAlias[];
  entryPoints: EntryPoint[];
  stats: {
    sourceFiles: number;
    testFiles: number;
    workflowFiles: number;
    configFiles: number;
  };
}

export type DependencyEdgeKind =
  | "import"
  | "type-import"
  | "re-export"
  | "dynamic-import"
  | "require"
  | "asset"
  /** A string naming a code file by path (`'./config.ts'`), which code may load at run time. */
  | "path-literal"
  /** `from` runs `to` as the entry point of a child Node process (`spawn(process.execPath, ["src/cli.ts"])`,
   * spawned-entries.ts): a runtime dependency on everything `to` loads. */
  | "spawn"
  /** `from` reads files stored in the directory of `to` (a Cargo manifest) as data, without depending on
   * its code. Dependents follow it only from a changed path inside that directory: when `to` is reached
   * through another edge, none of its files changed, so what `from` reads is the same (Storytold #412). */
  | "reads"
  /** As `reads`, where only the test target rooted at `from` reads them: it is reached, and nothing
   * reaches further through it, since no other code compiles that test. `to` is a Cargo manifest
   * (its directory's files) or a single file test code embeds (`include_str!` in a `#[cfg(test)]` module). */
  | "test-reads";

export type DependencyResolution =
  | "internal-source"
  | "external-package"
  | "platform-builtin"
  | "internal-asset"
  | "unresolved";

export interface DependencyEdge {
  from: string;
  to: string;
  kind: DependencyEdgeKind;
  /** Every statement behind this edge mocks `to` with a factory that never loads it. */
  replacedMock?: boolean;
}

export interface DependentsOptions {
  reads?: boolean;
  /** `false` leaves out edges that only mock their target with a replacement (`replacedMock`). */
  replacedMocks?: boolean;
}

export interface DependencyGraphNode {
  path: string;
  isSource: boolean;
  isAsset: boolean;
  assetType?: string;
  isTest: boolean;
  isEntryPoint: boolean;
}

export interface DependencyGraph {
  nodes: DependencyGraphNode[];
  edges: DependencyEdge[];
  forward: Record<string, string[]>;
  reverse: Record<string, string[]>;
  dependenciesOf(filePath: string): string[];
  dependentsOf(filePath: string): string[];
  transitiveDependenciesOf(filePath: string): string[];
  /** `reads: false` when `filePath` itself is unchanged and only stands for code that may behave
   * differently: then nothing that reads its files is reached through it. */
  transitiveDependentsOf(filePath: string, options?: DependentsOptions): string[];
  /** Dependents through edges that exist at runtime (`import type` excluded). Absent means unknown, and
   * callers fall back to transitiveDependentsOf. */
  transitiveRuntimeDependentsOf?(filePath: string, options?: DependentsOptions): string[];
}

export interface UnresolvedDependency {
  importer: string;
  specifier: string;
  reason: string;
  dynamic: boolean;
  /** The specifier is an expression, not a module name, so the target is unknown. */
  computed?: boolean;
  /** A relative import of a file its workspace package gitignores (generated output, #411). Always
   * recorded with `computed` and `workspaceRoot`, so it is selected like a package-owned computed load. */
  generated?: boolean;
  /** Declared workspace package containing a computed importer. Absent for root or unowned importers,
   * except "" for a generated import owned by a single-package repository's root package (#481). */
  workspaceRoot?: string;
  /** The workspace package a literal import names when DiffCI cannot tell which of its files loads. The
   * missing edge ends somewhere in this directory, so a change that reaches it selects the importer's tests. */
  targetRoot?: string;
  /** An Astro content-collection glob loader whose pattern or base could not be read statically. */
  astroContentGlob?: boolean;
  /** A computed load of a path built from a `.json` file name: only a changed `.json` file can alter it (#482). */
  jsonOnly?: boolean;
  /** A computed load of `process.env.X || "package"`: the default is a node_modules package (#482). */
  bareDefault?: boolean;
  typeOnly: boolean;
}

export interface ResolutionReference {
  resolution: DependencyResolution;
  specifier: string;
  importer: string;
  kind: DependencyEdgeKind;
  dynamic: boolean;
}

export interface ResolutionCounts {
  internalSource: number;
  internalAsset: number;
  externalPackage: number;
  platformBuiltin: number;
  unresolved: number;
}

export type GraphConfidence = "COMPLETE" | "PARTIAL" | "UNSAFE";

export interface GraphIntegrityFinding {
  level: "critical" | "warning";
  message: string;
}

export interface GraphIntegrityReport {
  findings: GraphIntegrityFinding[];
  criticalCount: number;
  warningCount: number;
  stats: {
    nodeCount: number;
    sourceNodeCount: number;
    assetNodeCount: number;
    edgeCount: number;
    assetEdgeCount: number;
  };
}

export interface GraphPerformanceMetrics {
  durationMs: number;
  phasesMs?: Record<string, number>;
  adapterMetrics?: Record<string, { phasesMs: Record<string, number>; counts: Record<string, number> }>;
  heapUsedMb?: number;
  heapAfterExtractionMb?: number;
  /** Import extraction: files, cache hits/misses, worker threads and files parsed in them. */
  importExtraction?: Record<string, number>;
  filesDiscovered: number;
  filesParsed: number;
}

/** A framework/language blocker whose missing relationships belong to files inside known package
 * directories (an E2E test application with a generated tsconfig, a Nuxt app). It decides a delta only
 * when a changed file, or a file reachable from one, lies inside one of those directories. */
export interface ScopedAdapterBlocker {
  reason: string;
  /** Repository-relative package directories, never the repository root. Empty when only `dependencies` decide. */
  directories: string[];
  /** "dependents": only a changed file, or a file depending on one, inside the directories decides the
   * delta; files the changed files depend on do not. For scripts in a Cargo-only repository (#415,
   * Storytold, decided with the maintainer 2026-12-07): Cargo never runs them, and an unchanged file a
   * Rust change depends on (an `include_str!` asset beside a script) cannot change what a script does. */
  reach?: "dependents";
  /** Files outside the directories whose own change reaches the blocker: a build file naming a nested Cargo
   * root, or Cargo configuration in a parent directory (#363). Only a changed path is compared. */
  files?: string[];
  /** Files that components DiffCI does not read may load (#584). A change to one of them, or to a file one of
   * them depends on, reaches the blocker. */
  dependencies?: string[];
  /** Directories of apps no test loads and nothing outside uses (#613). Every relationship DiffCI cannot see
   * starts at a file inside, so only a changed path inside one reaches the blocker. */
  leafDirectories?: string[];
}

/**
 * What one module defines and forwards, and which names it imports from each runtime dependency
 * (2026-11-10). ImpactAnalyzer uses it to skip a test that imports `{ x }` from a side-effect-free barrel
 * when the changed file is not reached through `x`. A dependency missing from `imports` and `reexports`
 * is a whole-module import.
 */
export interface ModuleBindings {
  locals: string[];
  /** Exports cannot be listed (CommonJS, `export =`, destructuring): any import means the whole module. */
  opaque?: boolean;
  /** The nearest package.json declares `sideEffects: false`, or lists only stylesheets. */
  sideEffectFree?: boolean;
  /** Names imported from each target, or "*" for the whole module. */
  imports: Record<string, string[] | "*">;
  /** The module makes a computed load when it loads (not inside a function), so every test that loads it may
   * run that load. */
  computedAtLoad?: boolean;
  /** Targets imported with `import type` (or only inline `type` specifiers), which can fail a test that is
   * type-checked as it runs. */
  typeImports?: string[];
  /** What `export ... from` forwards from each target. */
  reexports: Record<string, { pairs: [string, string][]; star: boolean; namespaces: string[] }>;
}

export interface DependencyGraphResult {
  /** Export-level bindings per parsed module. Absent (older caches) means file level. */
  bindings?: Record<string, ModuleBindings>;
  /** Missing framework/language relationships are global, not reachability-narrowable. */
  adapterBlockers?: string[];
  /** Blockers confined to package directories; see ScopedAdapterBlocker. `confidence` still counts them. */
  scopedAdapterBlockers?: ScopedAdapterBlocker[];
  /** What `confidence` would be if no scoped blocker applied. Absent means none was recorded. */
  confidenceWithoutScopedBlockers?: GraphConfidence;
  graph: DependencyGraph;
  profile: RepositoryProfile;
  unresolved: UnresolvedDependency[];
  /** Directories Astro content collections are read from, with a pattern for the paths below each, and the
   * file that stands for the read. A deleted or renamed-away content file has no node or edge at HEAD, so
   * its readers are found here (#593). */
  contentLoads?: { reader: string; directory: string; regex: string }[];
  references: ResolutionReference[];
  counts: ResolutionCounts;
  externalReferences: number;
  platformBuiltinReferences: number;
  internalAssetEdges: number;
  performance: GraphPerformanceMetrics;
  confidence: GraphConfidence;
  integrity: GraphIntegrityReport;
  /** Stage 1B (2026-08-21): whether TS project-reference resolution was used anywhere in this graph -
   * exposed so refineConfidenceForDelta() can correctly cap a per-delta-narrowed confidence at PARTIAL
   * rather than assuming COMPLETE, matching computeConfidence()'s own priority (project-reference use
   * caps confidence even when nothing else flags a problem). Previously computed but never exposed. */
  resolvedViaProjectReferences: boolean;
  /** Tests may be selected through runtime edges alone: every test runner found compiles without type
   * checking, so an `import type` edge cannot change a test's outcome (2026-11-03). Absent or false
   * means type-only edges select tests too. */
  runtimeTestSelection?: boolean;
  /** Globs of the files a type-test runner checks (tstyche's `testFileMatch`, tsd's `*.test-d.ts`). They keep
   * their type-only dependents under runtime selection, and export-level selection never narrows them. */
  typeTestGlobs?: string[];
}
