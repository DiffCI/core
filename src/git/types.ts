export type ChangeType =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "unmerged"
  | "unknown";

export interface GitCommitRange {
  baseSha: string;
  headSha: string;
}

export interface ChangedFile {
  path: string;
  changeType: ChangeType;
  oldPath?: string;
  isBinary?: boolean;
  similarityScore?: number;
}

export interface GitDeltaSummary {
  added: number;
  modified: number;
  deleted: number;
  renamed: number;
  copied: number;
  unmerged: number;
  unknown: number;
  total: number;
}

/** A statically-understood CI test job whose environment or invocation changed. */
export interface WorkflowTestCommand {
  workflow: string;
  job: string;
  /** A simple package-manager test command, never an arbitrary workflow shell program. */
  command: string;
}

/** A changed CI job which the current pull request cannot exercise (#361). Reporting this never changes
 * the selector's existing fallback decision: it names a limitation of PR evidence rather than claiming a
 * test failure. */
export interface CiConfigFinding {
  workflow: string;
  job: string;
  /** The non-PR trigger, or the job condition that excludes pull_request. */
  trigger: string;
  message: string;
  /** A suggested manual proof run; never executed by DiffCI. */
  dispatch_command?: string;
}

/** A newly changed GitHub Actions `uses:` reference. `inputs` contains input names only, never values. */
export interface CiUsesReference {
  file: string;
  job?: string;
  step?: number;
  uses: string;
  inputs?: string[];
}

export interface GitDeltaAnalysis {
  empty: boolean;
  configChanged: boolean;
  dependencyManifestChanged: boolean;
  lockfileChanged: boolean;
  /** First rejected field in the root package.json during Yarn attribution. Diagnostic only. */
  unsupportedYarnRootField?: string;
  workflowChanged: boolean;
  /** Test commands extracted from changed, fully-understood GitHub Actions jobs. Their workflow files
   * have been removed from the generic global-risk signals, but these job commands still have to run. */
  workflowTestCommands?: WorkflowTestCommand[];
  /** Why a changed workflow could not be narrowed. Kept separate from signalPaths so the fallback can
   * name the precise workflow/job rather than only saying that some CI configuration changed. */
  workflowFallbackReasons?: string[];
  /** CI jobs whose configured triggers/conditions do not exercise this change on a pull request. */
  ciConfigFindings?: CiConfigFinding[];
  /** Changed `uses:` references, for verify's resolution gate. */
  ciUsesReferences?: CiUsesReference[];
  infrastructureChanged: boolean;
  databaseChanged: boolean;
  /** Changed files whose content shows they cannot change how tests run - a workflow with no test
   * step, a package.json edit limited to fields outside the test script closure - and which therefore
   * did not set a global flag above. Tests may still read them, so ImpactAnalyzer resolves their
   * readers by reference and falls back to full validation when it cannot (2026-10-21). */
  referenceResolvedPaths?: string[];
  /** Config files whose edit provably does not change which tests are collected (a Vitest reporter swap
   * or a raised `testTimeout`, #350). They are also in referenceResolvedPaths; a file that tests read
   * as data still selects those tests, but having no reader is not a gap. */
  selectionNeutralPaths?: string[];
  /** Changed literal names or a reason they cannot be isolated. Only used in Django projects (#87). */
  pythonSettingsChanges?: Record<string, { assigned: string[]; changed?: string[]; reason?: string }>;
  /** Test files a package.json test-list edit added to the test script (2026-10-28). They are part of
   * the suite from this change on, so ImpactAnalyzer selects them. */
  testScriptAddedPaths?: string[];
  /** Direct dependencies potentially affected by a modeled manifest/lockfile change. npm uses its
   * installed tree and pnpm its snapshot edges; Classic Yarn includes all roots because its lockfile omits peer relationships.
   * ImpactAnalyzer selects their importers or falls back. Absent when no narrowing happened. */
  changedDependencies?: string[];
  /** npm only (2026-11-24): every package installed at the root node_modules whose installed tree (itself
   * and what it loads) differs between the two package-lock.json contents. An undeclared import of a
   * package outside this list resolves to the same files before and after. Absent when not computed. */
  npmChangedTrees?: string[];
  /** pnpm only (#439): installed package names that may load different files after the change
   * (pnpmChangedTrees). An undeclared import of any other name loads the same files before and after.
   * Absent when not computed. */
  pnpmChangedTrees?: string[];
  /** pnpm only (#504): packages no importer requests after the change that had no executable
   * (pnpmDroppedWithoutBin). Only a file that still names one, or a package that depends on it, can load
   * it after the change. Absent when not computed. */
  pnpmDroppedWithoutBin?: string[];
  /** Every package, direct or transitive, whose installed tree a modelled lockfile change moved, with its
   * executables (#564). ImpactAnalyzer selects the code that runs, resolves or reads one without importing
   * it. A changedDependencies name absent here has unknown executables. */
  movedPackages?: import("../repo/package-uses.js").MovedPackages;
  /** Workspace lockfiles (#505). An undeclared import of a moved tree requires full validation.
   * Inspect additional possible consumers when the lockfile omits relationships such as peers. */
  workspaceTrees?: { moved: string[]; inspect: string[] };
  /** A modeled lockfile whose raw readers must still be resolved, including for semantic no-ops.
   * Its dependency effects are covered by changedDependencies. */
  dependencyLockfile?: "yarn.lock" | "pnpm-lock.yaml" | "bun.lock";
  /** #445: a root Cargo.lock change was modelled. The local packages (`name version`) whose resolved
   * closure changed; ImpactAnalyzer routes each to its manifest, or keeps the full suite when one is not
   * a workspace member it knows. Absent when the change was not modelled. */
  cargoLockChangedPackages?: string[];
  /** Offline root Go build-list comparison; impact analysis also requires package dependency evidence. */
  goModuleChange?: import("../repo/go-module-diff.js").GoModuleChange;
  /** A version-only root module edit needs base build-list metadata unavailable in the offline cache. */
  goBaseModuleMetadataMissing?: true;
  /** With cargoLockChangedPackages: the root Cargo.toml changed only dependency pins, which the
   * lockfile diff covers (cargoManifestPinsOnly). */
  cargoManifestPinsOnly?: boolean;
  /** Workspace lockfiles: each importer directory ("." for the root) and every
   * name its package.json declares, workspace links included. ImpactAnalyzer accepts an import of a
   * package only when the importing file's own workspace package or an enclosing one declares it. */
  dependencyImporters?: Record<string, string[]>;
  /** npm packages below the root with their own package-lock.json whose dependency change was modelled:
   * the names each one's package.json declares, and the packages installed in its own node_modules whose
   * tree moved. Their direct dependencies are in changedDependencies. ImpactAnalyzer runs everything for a
   * nested lockfile that is not listed here and reaches a test. */
  nestedNpmPackages?: Record<string, { declared: string[]; moved: string[] }>;
  /** The root package.json edit only changed dependency requests that a modeled lockfile change
   * accounts for (2026-11-02). Its dependency effect is in changedDependencies, so ImpactAnalyzer
   * accepts no readers of the file itself. */
  packageJsonSpecifiersOnly?: boolean;
  /** Every package.json, root or workspace, whose edit only changed dependency requests that
   * changedDependencies accounts for (2026-11-05, lockfile-free repositories). Like
   * packageJsonSpecifiersOnly, ImpactAnalyzer accepts no readers of these files. */
  specifiersOnlyManifests?: string[];
  /** Every modified package.json, root or workspace, whose edit only touched descriptive fields such as
   * `description` or `author` (2026-12-31). No package manager, runner or bundler acts on them, so only a
   * test that reads the file can notice: ImpactAnalyzer selects those tests and accepts finding none. */
  metadataOnlyManifests?: string[];
  /** Modified deno.json or deno.jsonc files of which only `version` changed (#615). In a Deno project
   * ImpactAnalyzer selects their readers, unless something imports the package by version. */
  denoVersionOnlyConfigs?: string[];
  /** Workspace manifests whose only behavioral edit remaps `exports` subpaths, with the repository paths
   * those subpaths name before and after (exportsRemapTargets, 2026-11-06). ImpactAnalyzer treats each
   * target as changed. With `dataChanged` (a version bump alongside) the manifest's readers are resolved
   * like a data edit; without it the edit is fully modelled, so finding no reader is not a gap. */
  exportsRemaps?: Record<string, { targets: string[]; dataChanged: boolean }>;
  /** The changed paths behind each flag above, so a fallback reason can name its files (2026-10-21:
   * "Configuration file(s) changed" was the most frequent reason in both telemetry cohorts and never
   * said which file). Absent on analyses produced before this field existed. */
  signalPaths?: Partial<Record<"config" | "dependencyManifest" | "lockfile" | "workflow" | "infrastructure" | "database", string[]>>;
}

export interface GitDelta extends GitCommitRange {
  files: ChangedFile[];
  directories: string[];
  summary: GitDeltaSummary;
  analysis: GitDeltaAnalysis;
}

/**
 * Inventory of every path present in the analyzed HEAD tree (`git ls-tree -r --name-only <head>`).
 * Produced once by analyzeGitDelta - the single canonical source - and consumed by relationship-based
 * classification in ImpactAnalyzer (e.g. translated-documentation companions). Deliberately a sibling
 * of `delta`, NOT a field on it: GitDelta is persisted/serialized in shadow records and this set is
 * large and reconstructible. Absent (undefined) when the listing fails - consumers must then stay
 * conservative (the companion rule is inert without it).
 */
export interface RepositoryInventory {
  headSha: string;
  files: ReadonlySet<string>;
  source: "git-ls-tree";
}

export interface GitDeltaSuccess {
  success: true;
  delta: GitDelta;
  /** HEAD file inventory; undefined if `git ls-tree` failed (never throws the whole analysis). */
  inventory?: RepositoryInventory;
}

export interface GitDeltaFailure {
  success: false;
  error: string;
  partialDelta?: GitDelta;
}

export type GitDeltaResult = GitDeltaSuccess | GitDeltaFailure;
