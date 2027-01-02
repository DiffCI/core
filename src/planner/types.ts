import type { GitDelta } from "../git/types.js";
import type { ImpactEvidence, ImpactResult } from "../repo/impact-types.js";
import type { RepositoryProfile } from "../repo/types.js";
import type { RustTestSelection } from "./test-command.js";

export type PlanMode = "FULL" | "SELECTIVE";

export type TaskStatus =
  | "ALWAYS_RUN"
  | "RUN"
  | "SKIP_CANDIDATE"
  | "FULL_FALLBACK";

export type TaskCategory =
  | "typecheck"
  | "lint"
  | "test"
  | "build"
  | "security"
  | "infrastructure"
  | "validation"
  | "deploy";

export interface CommandSpec {
  executable: string;
  args: string[];
  env?: Record<string, string>;
}

export interface TaskDecision {
  id: string;
  command: string;
  category: TaskCategory;
  status: TaskStatus;
  reason: string;
  alwaysRun: boolean;
  commandSpec?: CommandSpec;
  triggeredBy: string[];
  /** Stage 2C (2026-08-21) measurement-pipeline repair - see src/research/baseline/test-activity.ts.
   * Purely additive/optional, carried through unchanged from CITaskDefinition; never read by any
   * planning/selection/fallback logic in this file or elsewhere in src/planner|repo|git - only by
   * evidence-collector.ts's filterToTestCategoryTaskIds at reconciliation time, after this plan has been
   * serialized and read back from storage (reconciliation has no repo access to recompute it). */
  hasTestCommand?: boolean;
}

export interface PlanEvidence {
  reason: string;
  source: "impact" | "registry" | "policy" | "fallback";
  file?: string;
  impactEvidence?: ImpactEvidence;
}

export interface PlanSafety {
  graphConfidence: string;
  impactStatus: string;
  fallbackRequired: boolean;
}

export interface ExecutionPlan {
  version: string;
  mode: PlanMode;
  tasks: TaskDecision[];
  selectedTests: string[];
  skippedTests: string[];
  /** Affected tests the full test command never runs, such as Android instrumented tests: neither selected nor
   * skipped, and no command here covers them. In FULL mode, every instrumented test. */
  testsOutsideFullSuite?: string[];
  alwaysRunTasks: string[];
  fallbackReasons: string[];
  evidence: PlanEvidence[];
  safety: PlanSafety;
  commandSpecs: CommandSpec[];
  /** For inspection only. Full validation remains required and no group goes into commandSpecs. */
  djangoAdvisory?: {
    groups: Array<{ cwd: string; paths: string[]; executable: string; args: string[] }>;
    refusalReason?: string;
  };
  /** Whether DiffCI could construct commands that would actually run `selectedTests` in THIS
   * repository (Phase 01, 2026-08-26). An empty `commandSpecs` with status `UNAVAILABLE` means
   * DiffCI cannot run the subset here - it never means there is nothing to run. */
  commandSynthesis?: {
    status: "OK" | "UNAVAILABLE" | "NOT_APPLICABLE";
    reason?: string;
    groups?: Array<{ runnerId: string; label: string; paths: string[] }>;
  };
  /** Present when the repository's own tooling already narrows tests by change (Nx, Turbo, Lerna, or Vitest or
   * Jest with a change-based flag). DiffCI then does not narrow them: `selectedTests` is the whole suite, `skippedTests`
   * is empty and no test command is synthesised. Checks, result reuse and red-build decisions still apply. */
  testSelection?: { owner: "REPOSITORY"; tool: string; evidence: string; reason: string };
  /** The selected Rust packages and targets for a repository's own test wrapper, set even when
   * `commandSynthesis` is UNAVAILABLE because DiffCI cannot reproduce that wrapper. Absent in FULL mode
   * and whenever any other Rust check refused: a wrapper must then run everything. */
  rustSelection?: RustTestSelection;
}

export interface CIPlannerInput {
  delta: GitDelta;
  impact: ImpactResult;
  profile: RepositoryProfile;
  /** "diffci" makes DiffCI select tests even where the repository's own tooling narrows them
   * (profile.nativeTestSelection), for a caller the user explicitly opted into, such as the Vitest plugin
   * (#331, docs/design/vitest-plugin.md). It changes the plan only, never the graph, so graph caches stay valid. */
  testSelection?: "diffci";
}

export interface CIPlanner {
  plan(input: CIPlannerInput): ExecutionPlan;
}

export interface TestCommandOptions {
  sourceTestRunner?: string;
  conditions?: string[];
}

export { GitDelta, ImpactResult, RepositoryProfile };
