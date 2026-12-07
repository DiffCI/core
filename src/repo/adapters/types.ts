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
  /** Whether any workspace Rust source starts an external program other than Cargo, rustc or the
   * package's own binaries. Such a program could read any file, so nothing can be confined to a crate. */
  rustRunsPrograms?: boolean;
  /** Python and C files some workspace Rust string names (file name, stem, or a path ending at a folder
   * holding the file). When Rust runs programs, only these stay global; the rest are confined to their folder (#415). */
  rustNamedFiles?: string[];
  /** For each of `rustNamedFiles`, the directories of the crates whose Rust strings name it ("" for a root
   * package). A named file is confined to its own folder and these (#415, decided with the maintainer). */
  rustNamingDirectories?: Record<string, string[]>;
  /** Cargo's default workspace members cover every member (so `--workspace`/`--all` is equivalent to
   * plain `cargo test`). Missing evidence is deliberately false. */
  rustAllMembersTested?: boolean;
  /** Packages whose Cargo features change when a tested crate runs without the rest of the full invocation. */
  rustFeatureCoverage?: { deficits: Record<string, string[]>; units: Array<{ crates: string[]; covers: string[] }> };
  executionEnv?: Record<string, string>;
  /** The interpreter the adapter analysed with and its runner should use, such as ["python3"]. */
  interpreter?: string[];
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
  directoryBlockers?: Array<{ directory: string; reason: string }>;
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

export function contribution(adapter: Pick<RepositoryAdapter, "id" | "version">): AdapterContribution {
  return { id: adapter.id, version: adapter.version, sourcePaths: [], assetPaths: [], edges: [], virtualSources: [], testFiles: [], testPackages: {}, blockers: [] };
}
