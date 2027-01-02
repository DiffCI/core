import type { DependencyEdge, RepositoryProfile } from "../types.js";

/** Adapters contribute to the same graph; uncertainty is never an empty successful graph. */
export interface AdapterContext {
  repoPath: string;
  files: readonly string[];
  profile: RepositoryProfile;
  vueComponentPaths?: readonly string[];
  recordVueRead?: (path: string) => void;
  vueAnalysisSession?: object;
}

export interface AdapterContribution {
  id: string;
  version: string;
  sourcePaths: string[];
  assetPaths: string[];
  edges: DependencyEdge[];
  /** Source understood by the existing TS resolver, retaining the original file identity. */
  virtualSources: Array<{ path: string; source: string }>;
  testFiles: string[];
  testPackages: Record<string, string>;
  /** Cargo target roots; a lib/bin root represents the crate's unit tests. */
  rustTestTargets?: Record<string, { name: string; kind: "lib" | "bin" | "test" | "bench" | "example"; requiredFeatures?: string[] }>;
  /** Rust files that may read documentation: workspace build scripts, and sources naming a
   * documentation path in a string literal. */
  rustDocumentationReaders?: string[];
  /** Directories of the workspace's Cargo packages ("" for a root package), for confining blockers on
   * non-Rust files to the crate that owns them. */
  rustCrateDirectories?: string[];
  /** Directories of every tracked Cargo.toml but the root one, set for a virtual workspace only. Files
   * outside them (and outside hidden top-level directories) are routed to the sources naming them (#463). */
  rustManifestDirectories?: string[];
  /** Workspace members by Cargo.lock key (`name version`) to their manifests, for the lockfile diff (#445). */
  rustLockPackages?: Record<string, string>;
  /** Rust sources that may read the root Cargo.lock or Cargo.toml as data, keyed by that file (#445). */
  rustRootFileReaders?: Record<string, string[]>;
  /** Rust files compiled only into test targets, with those targets and the crates that read the owning
   * crate's files without depending on it. A change to one selects only these (Storytold, 2026-12-07). */
  rustTestOnlyFiles?: Record<string, { tests: string[]; readers: string[]; readerTests?: string[] }>;
  /** Cargo's default workspace members cover every member (so `--workspace`/`--all` is equivalent to
   * plain `cargo test`). Missing evidence is deliberately false. */
  rustAllMembersTested?: boolean;
  /** Packages whose Cargo features change when a tested crate runs without the rest of the full invocation. */
  rustFeatureCoverage?: { deficits: Record<string, string[]>; units: Array<{ crates: string[]; covers: string[] }> };
  /** Zig test roots to the commands that run their test compilation (adapters/zig.ts). */
  zigTestTargets?: Record<string, Array<{ package: string; step?: string; file?: string }>>;
  /** Blood files with tests to the package directory `blood test` runs, "" for the root (adapters/blood.ts). */
  bloodTestTargets?: Record<string, string>;
  executionEnv?: Record<string, string>;
  /** Gradle: whether the repository commits the wrapper script `gradlew` at its root. */
  gradleWrapper?: boolean;
  /** Gradle: see the RepositoryProfile fields of the same names (#586). */
  gradleTestTasks?: Record<string, string[]>;
  instrumentedTests?: string[];
  androidResourceRoots?: Record<string, string>;
  /** Gradle and Maven: see the RepositoryProfile field of the same name. */
  jvmProjects?: Record<string, string>;
  goModuleDependencies?: RepositoryProfile["goModuleDependencies"];
  goTestModules?: RepositoryProfile["goTestModules"];
  goTestTagSets?: RepositoryProfile["goTestTagSets"];
  /** The interpreter the adapter analysed with and its runner should use, such as ["python3"]. */
  interpreter?: string[];
  /** Django project roots ("" for the repository root) where a pytest command would be incomplete (#87). */
  djangoProjectDirectories?: string[];
  djangoSettings?: RepositoryProfile["djangoSettings"];
  djangoTestLabels?: RepositoryProfile["djangoTestLabels"];
  djangoRequestFiles?: string[];
  /** Source files with a computed runtime module load. The shared impact analyzer selects the tests
   * that can run one, rather than treating an unreachable load as a repository-wide blocker. */
  computedImportPaths?: string[];
  /** Global blockers: missing edges cannot be dismissed using graph reachability. */
  blockers: string[];
  fileBlockers?: Array<{ path: string; reason: string }>;
  /** Blockers (also listed in `blockers`) whose missing edges start at `path`, for package-directory scoping. */
  subjectBlockers?: Array<{ path: string; reason: string }>;
  /** Blockers confined to a directory the adapter cannot model (a nested module root): a change that
   * reaches the directory falls back, and changes elsewhere are planned without the adapter. */
  directoryBlockers?: Array<{ directory: string; reason: string; /** Files outside the directory whose own change reaches it (see ScopedAdapterBlocker.files). */ files?: string[] }>;
  /** The adapter models nothing and only reports `directoryBlockers`; it is not an active adapter. */
  confinedOnly?: boolean;
  performance?: { phasesMs: Record<string, number>; counts: Record<string, number> };
}

export interface RepositoryAdapter {
  id: string;
  version: string;
  kind: "language" | "framework";
  detect(context: AdapterContext): boolean;
  analyze(context: AdapterContext): AdapterContribution;
}

/** Whether build text names a path inside `directory`, by its last segment (`../gwt/src-super`). A build file of
 * another module that does may compile files from there, so a blocker on them can't be confined to that module. */
export function namesPathInside(text: string, directory: string): boolean {
  const name = directory.slice(directory.lastIndexOf("/") + 1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\w.-])${name}[/\\\\]`).test(text);
}

export function contribution(adapter: Pick<RepositoryAdapter, "id" | "version">): AdapterContribution {
  return { id: adapter.id, version: adapter.version, sourcePaths: [], assetPaths: [], edges: [], virtualSources: [], testFiles: [], testPackages: {}, blockers: [] };
}
