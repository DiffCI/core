/**
 * The client-side observation run (Phase 02, 2026-08-26).
 *
 * This is the whole product, executed on someone else's runner: resolve a commit range, build the real
 * dependency graph from the checkout that is already there, work out which tests DiffCI would have run,
 * work out what a simple path-rule CI would have run, and write a report. It runs nothing, changes
 * nothing, and cancels nothing. (In CI, a shallow clone may have history fetched into its object store
 * first; see resolveCommitRangeFetchingHistory. No ref, HEAD or file moves.)
 *
 * Two properties are load-bearing, and both are enforced here rather than promised:
 *
 * READ-ONLY CHECKOUT. Analysis does not modify source; Go metadata can populate tool caches outside
 * the checkout, with module edits and downloads disabled. This
 * function additionally records HEAD and `git status --porcelain` before and after itself, so a run that
 * DID dirty the tree says so in its own report instead of being discovered weeks later.
 *
 * NEVER THROWS. A crash inside an observer that a repository installed on trust must not take their CI
 * step down with it, and must not be silent either. Every failure becomes a report with status ERROR or
 * REFUSED and the stage it happened at. The distinction is deliberate and is preserved everywhere:
 * REFUSED is a limit DiffCI is stating (no TypeScript project, base commit not fetched), ERROR is a
 * defect in DiffCI. Counting them together would let a week of crashes read as a week of honest limits.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import type { ObservationAgent } from "./agent-identity.js";
import { economicsContext, evaluateEconomics, type EconomicsDecision } from "./economics.js";
import {
  readCiEnvironment,
  resolveCommitRangeFetchingHistory,
  type GitRunner,
  type ObservationEnvironment,
  type ResolvedCommitRange,
} from "./context.js";
import {
  OBSERVATION_SCHEMA,
  delegationReason,
  readTypeScriptProgramMetrics,
  redactPath,
  type NonInterferenceEvidence,
  type ObservationReport,
  type ObservationStage,
  type ObservationStatus,
  type SelectionReason,
} from "./report.js";
import { auditWorkflows } from "./workflow-guard.js";
import { parseCacheDirectory } from "./parse-cache.js";
import { deriveSharedGraphCacheKey, fromPortableGraph } from "./shared-graph-cache.js";
import type { AnalysisWorkerInput, AnalysisWorkerMessage } from "./analysis-worker.js";
import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

/** Build output and dependencies are never sources of truth about a repository's own structure. */
const EXCLUDE_DIRS = ["node_modules", ".next", "dist", "build"];
const MEBIBYTE = 1024 * 1024;
/** Large monorepos (Paperclip) need double-digit GiB heaps; leave the parent and OS 1.5 GiB first. */
const DEFAULT_ANALYSIS_HEAP_LIMIT_MB = 12 * 1024;
const ANALYSIS_MEMORY_RESERVE_MB = 1536;
const DEFAULT_ANALYSIS_TIMEOUT_MS = 30 * 60 * 1000;

export interface ObserveOptions {
  /** The checked-out repository to observe. Never written to. */
  repoPath: string;
  env: ObservationEnvironment;
  /** DiffCI's own version string, recorded in the report. */
  version: string;
  /** The DiffCI commit that produced this report, when it can be determined. */
  engineSha?: string;
  baseOverride?: string;
  headOverride?: string;
  /** Replace every path in the report with a stable 12-character digest. */
  redactPaths?: boolean;
  /** Where the report will be written, so the report can state whether that is inside the checkout. */
  reportPath?: string;
  /** Injected for tests. Defaults to a real git in `repoPath`. */
  git?: GitRunner;
  /** Optional external CI timing history. It can only bypass to full validation. */
  economicsHistory?: unknown;
  economicsJobKey?: string;
  forceAnalysis?: boolean;
  /** Optional cache outside the checkout; graph resolution and selection remain fresh. */
  vueAnalysisCacheDir?: string;
  /** Let the engine cover a file the test script runs directly by naming that phase
   * (`result.testPhases`) instead of falling back. Only for callers that execute the phases with the
   * selection - verification does; check, observe and enforce do not, so they keep the fallback. */
  selectTestPhases?: boolean;
  /**
   * Opt-in dependency-graph cache (local and/or DiffCI Cloud, src/client/shared-graph-cache.ts). Used only
   * for a clean checkout; any failure is a miss, and a hit yields the same graph a build would.
   */
  graphCache?: {
    load(key: string): Promise<{ result: DependencyGraphResult } | undefined>;
    save(key: string, result: DependencyGraphResult): void;
  };
  /** Opt-in agent identity (src/client/agent-identity.ts); absent means the report carries none. */
  agent?: ObservationAgent;
  /** Called with the dependency graph once built, for callers that read its edges (scoped verify). */
  onGraph?: (result: DependencyGraphResult) => void;
  /**
   * Bound the isolated dependency-graph worker. Verify supplies its remaining whole-run deadline; a
   * standalone observation gets the conservative default. Zero disables this guard for controlled runs.
   */
  analysisTimeoutMs?: number;
  /** Max old-space allocation, in MiB, for the isolated graph worker. */
  analysisHeapLimitMb?: number;
  /**
   * Analyse these repository-relative files as if each were modified, instead of the range's own diff
   * (`diffci impact`, #408): what an edit to them would reach, asked before the edit. Use with base and
   * head both at HEAD. Content-dependent signals (which dependency a manifest edit changes) are unknown
   * before the edit, so path rules decide them, as for any modified file.
   */
  impactPaths?: readonly string[];
}

type CoreGitDelta = Awaited<ReturnType<typeof import("@diffci.com/core/git/git-diff")["analyzeGitDelta"]>> extends infer R ? R extends { success: true; delta: infer D } ? D : never : never;

/** The range's delta with its files replaced by `paths`, each one modified (see `impactPaths`). */
function asIfModified(delta: CoreGitDelta, paths: readonly string[]): CoreGitDelta {
  const files = [...new Set(paths.map((path) => path.replace(/\\/g, "/").replace(/^\.\//, "")))].map((path) => ({ path, changeType: "modified" as const }));
  // As analyzeGitDelta's normalizeDirectories: parent directories, root files contributing none.
  const directories = [...new Set(files.flatMap(({ path }) => path.includes("/") ? [path.slice(0, path.lastIndexOf("/"))] : []))].sort((a, b) => a.localeCompare(b));
  return {
    ...delta,
    files,
    directories,
    summary: { added: 0, modified: files.length, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0, total: files.length },
  };
}

/** Counts of the Rust selection handed to a repository's own test wrapper. A bundled Core that predates `reached` has the selection itself only. */
export function rustHandoffCounts(selection: unknown): { rustHandoff?: NonNullable<ObservationReport["result"]>["rustHandoff"] } {
  const list = (value: unknown): unknown[] | undefined => Array.isArray(value) ? value : undefined;
  if (typeof selection !== "object" || selection === null) return {};
  const whole = selection as { packages?: unknown; targets?: unknown; reached?: { packages?: unknown; targets?: unknown } };
  const packages = list(whole.packages), targets = list(whole.targets);
  if (!packages || !targets) return {};
  return { rustHandoff: { packages: packages.length, reachedPackages: (list(whole.reached?.packages) ?? packages).length, targets: targets.length, reachedTargets: (list(whole.reached?.targets) ?? targets).length } };
}

export function makeGitRunner(repoPath: string): GitRunner {
  return (args) => {
    try {
      const stdout = execFileSync("git", args, {
        cwd: repoPath,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, stdout };
    } catch (error) {
      return { ok: false, error: (error as Error).message.split("\n")[0] ?? "git failed", stderr: String((error as { stderr?: unknown }).stderr ?? "") };
    }
  };
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

/** The first piece of engine evidence for each selected test: which changed file selected it, and how. */
function selectionReasons(
  affected: ReadonlyArray<{ path: string; reasons: readonly string[]; evidence: ReadonlyArray<{ reason: string; changedFile: string; source?: SelectionReason["source"] }> }>,
  selected: ReadonlySet<string>,
  hashPath: (path: string) => string,
): Record<string, SelectionReason> {
  const reasons: Record<string, SelectionReason> = {};
  for (const test of affected) {
    if (!selected.has(test.path)) continue;
    const first = test.evidence[0];
    reasons[hashPath(test.path)] = first
      ? { reason: first.reason, changed_file: hashPath(first.changedFile), ...(first.source ? { source: first.source } : {}) }
      : { reason: test.reasons[0] ?? "UNKNOWN", changed_file: "" };
  }
  return reasons;
}

/** A digest rather than the porcelain text itself: the point is only whether it changed. */
function worktreeDigest(git: GitRunner): string | undefined {
  const result = git(["status", "--porcelain"]);
  return result.ok ? sha256(result.stdout) : undefined;
}

function headSha(git: GitRunner): string | undefined {
  const result = git(["rev-parse", "HEAD"]);
  return result.ok ? result.stdout.trim() || undefined : undefined;
}

/**
 * True when the report would land inside the observed checkout. That is not a style preference: an
 * untracked file in the working tree changes `git status`, and CI jobs that assert a clean tree (a
 * generated-code check, a lockfile check, `git diff --exit-code`) would start failing because DiffCI
 * was installed. The report is written outside the repository by default for exactly that reason.
 */
export function isInsideRepository(repoPath: string, candidate: string): boolean {
  const rel = relative(resolve(repoPath), resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !/^[a-zA-Z]:/.test(rel);
}

/** A graph build must not spend the entire container: reserve room for the parent and operating system. */
export function analysisHeapLimitMb(constrainedBytes: number | undefined = (() => {
  try { return typeof process.constrainedMemory === "function" ? process.constrainedMemory() : undefined; }
  catch { return undefined; }
})(), physicalBytes = totalmem()): number {
  const bytes = constrainedBytes && constrainedBytes > 0 ? constrainedBytes : physicalBytes;
  if (!Number.isFinite(bytes) || bytes < MEBIBYTE) return DEFAULT_ANALYSIS_HEAP_LIMIT_MB;
  const availableMb = Math.floor(bytes / MEBIBYTE);
  // A tiny cgroup cannot honour a fixed 1.5 GiB reserve. Keep 20% for its parent/OS instead, and never
  // ask its worker for more old space than the cgroup actually has.
  const reserveMb = Math.min(ANALYSIS_MEMORY_RESERVE_MB, Math.floor(availableMb * 0.2));
  return Math.max(16, Math.min(DEFAULT_ANALYSIS_HEAP_LIMIT_MB, availableMb - reserveMb));
}

function analysisWorkerUrl(): URL {
  const compiled = new URL("./analysis-worker.js", import.meta.url);
  // `tsx` tests run the source tree, while published DiffCI runs the emitted .js worker.
  return existsSync(fileURLToPath(compiled)) ? compiled : new URL("./analysis-worker.ts", import.meta.url);
}

// Source-mode verification can run from a temporary worktree with no node_modules. Resolve tsx relative
// to this installed CLI module, not the worker's cwd, before starting a TypeScript worker there.
function tsxPreload(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
}

type IsolatedGraph =
  | { ok: true; result: DependencyGraphResult; heapLimitMb: number }
  | { ok: false; reason: string; heapLimitMb: number; timedOut?: boolean };

/**
 * Builds the memory-heavy graph in an isolate the parent can terminate. The portable representation is
 * intentional: V8 structured cloning does not preserve graph indexes, and the parent rehydrates them.
 */
async function buildGraphIsolated(input: AnalysisWorkerInput, options: { timeoutMs?: number; heapLimitMb?: number }): Promise<IsolatedGraph> {
  const heapLimitMb = Math.max(16, Math.floor(options.heapLimitMb ?? analysisHeapLimitMb()));
  const timeoutMs = options.timeoutMs ?? DEFAULT_ANALYSIS_TIMEOUT_MS;
  return new Promise<IsolatedGraph>((resolveResult) => {
    let settled = false;
    let stage = "starting analysis";
    const url = analysisWorkerUrl();
    let worker: Worker;
    try {
      worker = new Worker(url, {
        workerData: input,
        // Test runners append their own flags, many of which Node forbids in workers. A source-tree
        // worker needs only tsx; the emitted JavaScript worker needs no inherited flags at all.
        execArgv: url.pathname.endsWith(".ts") ? ["--import", tsxPreload()] : [],
        resourceLimits: { maxOldGenerationSizeMb: heapLimitMb },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      resolveResult({ ok: false, heapLimitMb, reason: `could not start the analysis worker: ${message}` });
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: IsolatedGraph) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveResult(result);
    };
    worker.on("message", (message: AnalysisWorkerMessage) => {
      if (message.type === "stage") {
        stage = message.stage === "graph" ? "building the dependency graph" : message.stage;
        return;
      }
      if (message.type === "error") {
        finish({ ok: false, heapLimitMb, reason: `analysis worker failed while ${stage}: ${message.message}` });
        return;
      }
      const result = fromPortableGraph(message.graph, input.repoPath);
      finish(result
        ? { ok: true, result, heapLimitMb }
        : { ok: false, heapLimitMb, reason: "analysis worker returned an invalid dependency graph" });
    });
    worker.once("error", (error) => {
      finish({ ok: false, heapLimitMb, reason: `analysis worker stopped while ${stage}: ${error.message}` });
    });
    worker.once("exit", (code) => {
      if (code !== 0) {
        finish({ ok: false, heapLimitMb, reason: `analysis worker exited with code ${code} while ${stage}; it may have exceeded its ${heapLimitMb} MiB heap limit` });
      }
    });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish({ ok: false, heapLimitMb, timedOut: true, reason: `analysis timed out after ${timeoutMs}ms while ${stage}` });
        void worker.terminate();
      }, timeoutMs);
      timer.unref();
    }
  });
}

export async function observe(options: ObserveOptions): Promise<ObservationReport> {
  const startedAt = Date.now();
  const preObserveMs = Math.round(process.uptime() * 1000);
  const phasesMs: Record<string, number> = {};
  let phaseStart = performance.now();
  const markPhase = (name: string) => { const now = performance.now(); phasesMs[name] = Math.round(now - phaseStart); phaseStart = now; };
  const repoPath = resolve(options.repoPath);
  const git = options.git ?? makeGitRunner(repoPath);
  const ci = readCiEnvironment(options.env);
  // GitLab's CI_PROJECT_PATH may name subgroups (group/sub/project): keep every segment, not the first two.
  const ownerName = ci.ownerName && /^[^/]+(?:\/[^/]+)+$/.test(ci.ownerName) ? ci.ownerName : undefined;

  const before = { head: headSha(git), worktree: worktreeDigest(git) };
  const hashPath = (path: string): string => (options.redactPaths ? redactPath(path, sha256) : path);

  // Declared before `finish` closes over it: the range is part of every report, including the reports
  // produced by failures that happen after it was resolved.
  let range: ResolvedCommitRange | undefined;
  let economics: EconomicsDecision | undefined;

  const finish = (
    status: ObservationStatus,
    stage: ObservationStage,
    extra: { reason?: string; result?: ObservationReport["result"]; timedOut?: boolean },
  ): ObservationReport => {
    const after = { head: headSha(git), worktree: worktreeDigest(git) };
    const nonInterference: NonInterferenceEvidence = {
      headShaBefore: before.head,
      headShaAfter: after.head,
      worktreeDigestBefore: before.worktree,
      worktreeDigestAfter: after.worktree,
      worktreeUnchanged:
        before.head !== undefined &&
        before.worktree !== undefined &&
        before.head === after.head &&
        before.worktree === after.worktree,
      reportWrittenOutsideRepository:
        options.reportPath === undefined ? true : !isInsideRepository(repoPath, options.reportPath),
      workflowFindings: safeAuditWorkflows(repoPath),
    };
    markPhase("finalization");
    return {
      schema: OBSERVATION_SCHEMA,
      producedAt: new Date().toISOString(),
      observer: {
        version: options.version,
        engineSha: options.engineSha,
        node: process.version,
        platform: process.platform,
      },
      repository: {
        provider: ci.provider === "github-actions" ? "github" : ci.provider === "gitlab-ci" ? "gitlab" : "unknown",
        ownerName,
        defaultBranch: ci.defaultBranch,
        providerRepositoryId: ci.providerRepositoryId,
      },
      ci: {
        provider: ci.provider,
        runId: ci.runId,
        runAttempt: ci.runAttempt,
        workflow: ci.workflow,
        job: ci.job,
        event: ci.event,
        ref: ci.ref,
        syntheticTrigger: ci.syntheticTrigger,
      },
      commitRange: range ? { ...range } : undefined,
      status,
      stage,
      reason: extra.reason,
      ...(extra.timedOut ? { timedOut: true } : {}),
      result: extra.result,
      economics,
      ...(options.agent ? { agent: options.agent } : {}),
      payload: {
        includesFilePaths: options.redactPaths !== true,
        includesFileContents: false,
        includesEnvironment: false,
        includesCredentials: false,
        pathRedaction: options.redactPaths ? "sha256-12" : undefined,
      },
      nonInterference,
      timings: { totalMs: Date.now() - startedAt, preObserveMs, phasesMs },
    };
  };

  try {
    const resolved = resolveCommitRangeFetchingHistory({
      env: options.env,
      git,
      baseOverride: options.baseOverride,
      headOverride: options.headOverride,
    });
    if (!resolved.ok) return finish("REFUSED", "context", { reason: resolved.reason });
    range = resolved.range;
    markPhase("context");

    if (options.economicsJobKey || options.economicsHistory) {
      const remote = git(["remote", "get-url", "origin"]);
      const repository = remote.ok ? /^(?:https:\/\/github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?$/.exec(remote.stdout.trim())?.[1] : undefined;
      economics = evaluateEconomics(options.economicsHistory, { repository, jobKey: options.economicsJobKey, contextKey: economicsContext(repoPath), observerVersion: options.version });
      if (economics.decision === "BYPASS_FULL") {
        const samples = (options.economicsHistory as { samples: { headSha: string }[] }).samples;
        if (options.forceAnalysis || samples.some(sample => !git(["merge-base", "--is-ancestor", sample.headSha, range!.baseSha]).ok)) economics = { ...economics, decision: "ANALYZE", reason: "Forced resampling or history is not ancestral to this change" };
      }
      markPhase("economics");
      if (economics.decision === "BYPASS_FULL") return finish("REFUSED", "eligibility", { reason: `ECONOMICS_FULL_BYPASS: ${economics.reason}. No selective command is authorized.` });
    }

    const [{ analyzeGitDelta }, graphEngine, { ImpactAnalyzer }, { runPathBaseline }, { commandSpecToString, planSelectiveTestCommands }, { repositoryFileReader }, importExtraction] = await Promise.all([
      import("@diffci.com/core/git/git-diff"), import("@diffci.com/core/repo/graph"), import("@diffci.com/core/repo/impact"), import("@diffci.com/core/planner/path-baseline"), import("@diffci.com/core/planner/test-command"), import("@diffci.com/core/repo/file-references"), import("@diffci.com/core/repo/import-ref-extraction"),
    ]);
    const { classifyRepositoryProject, hydrateDependencyGraph } = graphEngine;
    // Engines before 2026-11-06 do not explain their confidence; the report then omits the reasons.
    const explainGraphConfidence = (graphEngine as unknown as { explainGraphConfidence?: (result: DependencyGraphResult) => string[] }).explainGraphConfidence;
    markPhase("engineLoad");

    // The eligibility gate is asked of the graph builder itself (classifyRepositoryProject), not of a
    // separate list of conditions that can drift away from it. Phase 01 F3 is what that drift costs.
    const capability = classifyRepositoryProject(repoPath);
    markPhase("eligibility");
    if (!capability.capable) {
      return finish("REFUSED", "eligibility", {
        reason: `DiffCI supports TypeScript/JavaScript projects, Vue components, root Go modules or workspaces, and conventional Maven reactors: ${capability.reason}`,
      });
    }

    const deltaResult = await analyzeGitDelta({ baseSha: range.baseSha, headSha: range.headSha, repoPath });
    if (!deltaResult.success) {
      return finish("REFUSED", "delta", { reason: deltaResult.error });
    }
    const delta = options.impactPaths ? asIfModified(deltaResult.delta, options.impactPaths) : deltaResult.delta;
    markPhase("delta");

    const graphCacheKey = options.graphCache
      ? deriveSharedGraphCacheKey({ repoPath, git, version: options.version, engineSha: options.engineSha, excludeDirs: EXCLUDE_DIRS })
      : undefined;
    let cachedGraph: DependencyGraphResult | undefined;
    if (options.graphCache && graphCacheKey) {
      try {
        const hit = await options.graphCache.load(graphCacheKey);
        if (hit) cachedGraph = { ...hit.result, graph: hydrateDependencyGraph(hit.result.graph, repoPath, hit.result.profile?.testPatterns) };
      } catch { cachedGraph = undefined; }
    }
    let graphResult: DependencyGraphResult;
    let workerHeapLimitMb: number | undefined;
    if (cachedGraph) {
      graphResult = cachedGraph;
    } else {
      // Engines before 2026-12-31 name the parse cache after the checkout's own path, so a temporary worktree goes without.
      const cacheIdentity = (importExtraction as unknown as { importRefCacheIdentity?: (repoPath: string) => string }).importRefCacheIdentity;
      const parseCacheDir = parseCacheDirectory(cacheIdentity?.(repoPath) ?? repoPath, options.env);
      const built = await buildGraphIsolated({
        repoPath,
        excludeDirs: EXCLUDE_DIRS,
        ...(parseCacheDir ? { parseCacheDir } : {}),
        ...(options.vueAnalysisCacheDir ? { vueAnalysisCacheDir: options.vueAnalysisCacheDir, cacheVersion: `${options.version}:${options.engineSha ?? ""}` } : {}),
      }, { timeoutMs: options.analysisTimeoutMs, heapLimitMb: options.analysisHeapLimitMb });
      if (!built.ok) {
        const reason = built.timedOut
          ? built.reason
          : `${built.reason}; run the repository's full test command after increasing the available analysis memory`;
        return finish("ERROR", "graph", { reason, ...(built.timedOut ? { timedOut: true } : {}) });
      }
      workerHeapLimitMb = built.heapLimitMb;
      graphResult = { ...built.result, graph: hydrateDependencyGraph(built.result.graph, repoPath, built.result.profile?.testPatterns) };
      if (options.graphCache && graphCacheKey) {
        try { options.graphCache.save(graphCacheKey, graphResult); } catch { /* caching never fails an observation */ }
      }
    }
    markPhase(cachedGraph ? "graphCached" : "graph");
    try { options.onGraph?.(graphResult); } catch { /* a reader of the graph never fails an observation */ }
    if (graphResult.graph.nodes.length === 0) {
      return finish("REFUSED", "graph", {
        reason:
          "the dependency graph came back empty - DiffCI will not propose a selection from a graph that sees none of this repository" +
          (graphResult.adapterBlockers?.length ? `; ${graphResult.adapterBlockers.join("; ")}` : "") +
          // The graph is built from the working tree, not from the commits of the range: a checkout of
          // another commit (or one without its dependencies fetched) can show nothing of the head.
          (before.head !== undefined && range.headSha && !before.head.startsWith(range.headSha) && !range.headSha.startsWith(before.head)
            ? `; the working tree is at ${before.head.slice(0, 12)} but the range's head is ${range.headSha.slice(0, 12)} - check out the head commit and fetch its dependencies, then observe again`
            : "; observe from a checkout of the range's head with its dependencies fetched (cargo fetch, npm ci and the like)"),
      });
    }
    const profile = graphResult.profile;

    // `selectTestPhases` and `testPhases` are newer than some bundled engines; an engine without them
    // ignores the option and never returns phases, so it keeps falling back.
    const analyzeOptions: Parameters<InstanceType<typeof ImpactAnalyzer>["analyze"]>[3] & { selectTestPhases?: boolean } = {
      repositoryFiles: deltaResult.inventory?.files,
      readRepositoryFile: repositoryFileReader(repoPath),
      selectTestPhases: options.selectTestPhases === true,
    };
    const impact: ReturnType<InstanceType<typeof ImpactAnalyzer>["analyze"]> & { testPhases?: string[] } =
      new ImpactAnalyzer().analyze(delta, graphResult, profile, analyzeOptions);

    const baseline = runPathBaseline(profile.testFilePaths, delta.files, profile);

    const affected = impact.affectedTests.map((test) => test.path).sort();
    // The CLI intentionally remains source-compatible with an older bundled Core. Newer Core emits
    // this additive field for #365; absent data simply follows the ordinary command plan below.
    // Newer than some bundled engines, which never set it. The repository's own tool selects tests, so
    // DiffCI proposes none and verify runs the repository's test command (checks and reuse still apply).
    // DIFFCI_TEST_SELECTION=diffci makes DiffCI select tests even where the repository's own tool would
    // (#447), as diffci.json `testSelection: "diffci"` does, without editing the checkout: a replay of a
    // Turborepo or Nx repository then measures DiffCI's selection instead of reporting every plan as delegated.
    const nativeSelection = options.env.DIFFCI_TEST_SELECTION === "diffci"
      ? undefined
      : (profile as typeof profile & { nativeTestSelection?: { tool: string; evidence: string } }).nativeTestSelection;
    const workflowTestCommands = impact.fallbackRequired || nativeSelection ? [] : (impact as typeof impact & {
      workflowTestCommands?: Array<{ workflow: string; job: string; command: string }>;
    }).workflowTestCommands ?? [];
    // Like workflowTestCommands, this is additive to an older bundled Core. It tells a PR what its
    // green result cannot prove without changing the Core fallback decision (#361).
    const ciConfigFindings = (delta.analysis as typeof delta.analysis & {
      ciConfigFindings?: Array<{ workflow: string; job: string; trigger: string; message: string; dispatch_command?: string }>;
    }).ciConfigFindings ?? [];
    const reportedCiFindings = ciConfigFindings.map((finding) => {
      if (!options.redactPaths) return finding;
      const basename = finding.workflow.slice(finding.workflow.lastIndexOf("/") + 1);
      const hidden = hashPath(finding.workflow);
      const redactText = (text: string) => text.split(finding.workflow).join(hidden).split(basename).join(hidden);
      return { ...finding, workflow: hidden, message: redactText(finding.message), ...(finding.dispatch_command ? { dispatch_command: redactText(finding.dispatch_command) } : {}) };
    });
    // `outsideSuitePaths` is newer than some bundled engines, which never return it.
    const firstPlan: (ReturnType<typeof planSelectiveTestCommands> & { outsideSuitePaths?: string[] }) | undefined =
      impact.fallbackRequired || nativeSelection ? undefined : planSelectiveTestCommands(profile, affected);
    // Affected tests the plan finds the full test command never runs (every Vitest project that would
    // include them excludes them) move beside the selection, as impact.ts moves tests a node:test script
    // never runs (2026-11-04, LobeHub: `apps/desktop` tests refused every plan).
    const planOutside = new Set(firstPlan?.outsideSuitePaths ?? []);
    const selectedTests = nativeSelection ? [] : affected.filter((path) => !planOutside.has(path));
    const commandPlan = planOutside.size ? planSelectiveTestCommands(profile, selectedTests) : firstPlan;
    const outsideSuite = [...(impact.testsOutsideFullSuite ?? []).map((test) => test.path), ...planOutside].sort();
    // The comparator's own identities, sorted and redacted identically so the two arms of an economics
    // experiment are executed the same way rather than merely counted the same way. `fullSuiteTests` is
    // newer than some bundled engines; without it only the affected tests outside the suite are known.
    const comparatorSelectedTests = comparatorTestsInSuite(
      baseline.selectedTests, outsideSuite, (impact as typeof impact & { fullSuiteTests?: string[] }).fullSuiteTests,
    ).map(hashPath);
    const outsidePlan = outsideSuite.length ? planSelectiveTestCommands(profile, outsideSuite) : undefined;

    markPhase("impactAndCommands");
    // Newer than some bundled engines, which never return it.
    const fallbackDetails = (impact as { fallbackDetails?: Record<string, string[]> }).fallbackDetails;
    return finish("OBSERVED", "complete", {
      result: {
        mode: impact.fallbackRequired || nativeSelection ? "FULL" : "SELECTIVE",
        ...(nativeSelection ? { testSelection: { owner: "REPOSITORY" as const, tool: nativeSelection.tool, evidence: nativeSelection.evidence, reason: delegationReason(nativeSelection.tool, nativeSelection.evidence) } } : {}),
        changedFileCount: delta.files.length,
        changedFiles: delta.files.map((file) => hashPath(file.path)),
        affectedSourceFileCount: impact.affectedSourceFiles.length,
        selectedTests: selectedTests.map(hashPath),
        selectionReasons: selectionReasons(impact.affectedTests, new Set(selectedTests), hashPath),
        totalTestCount: impact.fullSuiteTestCount ?? profile.testFilePaths.length,
        discoveredTestCount: profile.testFilePaths.length,
        ...(outsideSuite.length ? {
          testsOutsideFullSuite: outsideSuite.map(hashPath),
          outsideSuiteCommands: outsidePlan?.refusalReason ? [] : (outsidePlan?.commands ?? []).map(commandSpecToString),
          ...(outsidePlan?.refusalReason ? { outsideSuiteRefusalReason: separateProjectReason(repoPath, outsideSuite, hashPath) ?? outsidePlan.refusalReason } : {}),
        } : {}),
        fallbackReasons: impact.fallbackReasons,
        ...(fallbackDetails ? { fallbackDetails } : {}),
        proposedCommands: workflowTestCommands.length
          ? workflowTestCommands.map(({ command }) => command)
          : (commandPlan?.commands ?? []).map(commandSpecToString),
        ...(workflowTestCommands.length ? {
          workflowTestCommands: workflowTestCommands.map(({ workflow, job, command }) => ({ workflow: hashPath(workflow), job, command })),
        } : {}),
        ...(reportedCiFindings.length ? { ciConfigFindings: reportedCiFindings } : {}),
        ...(impact.testPhases?.length ? { testPhases: [...impact.testPhases] } : {}),
        workspaceCommands: Boolean(profile.workspaceTestPackages?.length),
        goScope: profile.diffciConfig?.go?.scope,
        vueScope: profile.vueScope ? { packageRoot: hashPath(profile.vueScope.packageRoot), testConfig: hashPath(profile.vueScope.testConfig) } : undefined,
        scopedTestFiles: profile.vueScope ? profile.testFilePaths.map(hashPath) : undefined,
        commandRefusalReason: workflowTestCommands.length ? undefined : commandPlan?.refusalReason,
        ...(!workflowTestCommands.length && commandPlan?.refusalReason ? rustHandoffCounts(commandPlan.rustSelection) : {}),
        unroutedTestPaths: (commandPlan?.unroutedPaths ?? []).map(hashPath),
        blindSpot: profile.testUniverse?.blindSpot === true,
        riskSignals: impact.riskSignals.map((signal) => ({ level: signal.level, reason: signal.reason })),
        graph: {
          nodes: graphResult.graph.nodes.length,
          edges: graphResult.graph.edges.length,
          confidence: graphResult.confidence,
          effectiveConfidence: impact.effectiveGraphConfidence,
          ...(graphResult.confidence !== "COMPLETE" && explainGraphConfidence ? { confidenceReasons: explainGraphConfidence(graphResult) } : {}),
          durationMs: Math.round(graphResult.performance.durationMs),
          phasesMs: graphResult.performance.phasesMs,
          ...(graphResult.performance.heapUsedMb !== undefined ? { heapUsedMb: graphResult.performance.heapUsedMb } : {}),
          ...(graphResult.performance.heapAfterExtractionMb !== undefined ? { heapAfterExtractionMb: graphResult.performance.heapAfterExtractionMb } : {}),
          ...(workerHeapLimitMb !== undefined ? { workerHeapLimitMb } : {}),
          typescriptProgram: readTypeScriptProgramMetrics((graphResult.performance as unknown as Record<string, unknown>).typescriptProgram),
          adapterMetrics: graphResult.performance.adapterMetrics,
        },
        pathBaseline: {
          mode: baseline.fallbackRequired ? "FULL" : "SELECTIVE",
          // Count and list derived from ONE array, so they cannot disagree. Sorted and redacted exactly
          // like DiffCI's own `selectedTests` above, so a harness can execute either arm identically.
          selectedTestCount: comparatorSelectedTests.length,
          selectedTests: comparatorSelectedTests,
          matchedRules: baseline.matchedRules,
        },
        analysisStatus: impact.analysisStatus,
      },
    });
  } catch (error) {
    return finish("ERROR", "complete", {
      reason: `${(error as Error).name}: ${(error as Error).message.split("\n")[0]}`,
    });
  }
}

/** The path rule's tests that the full test command runs, sorted. A path-rule CI runs that same command, so
 * a test it never runs is not one DiffCI skipped; counting those overstated the saving (2027-01-02: 529
 * path-rule tests against a suite of 443). */
export function comparatorTestsInSuite(selected: readonly string[], outsideSuite: readonly string[], fullSuite?: readonly string[]): string[] {
  const outside = new Set(outsideSuite);
  const suite = fullSuite ? new Set(fullSuite) : undefined;
  return selected.filter((path) => !outside.has(path) && (!suite || suite.has(path))).sort();
}

/**
 * The workflow audit runs on every observation so the byte-identical claim is re-checked continuously,
 * not once at install. It is best-effort: a repository whose workflows cannot be read still gets its
 * observation, with the audit absent rather than the run lost.
 */
function safeAuditWorkflows(repoPath: string): NonInterferenceEvidence["workflowFindings"] {
  try {
    return auditWorkflows(repoPath).findings;
  } catch {
    return [];
  }
}

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"];

/** Why tests outside the full suite cannot run from the root, when they sit in a project with its own
 * lockfile: the root install does not install it (2026-11-06: LobeHub's apps/desktop, a separate pnpm
 * project, left 8 affected tests unrun with only "outside the default runner configuration" to say why). */
export function separateProjectReason(repoPath: string, tests: readonly string[], hashPath: (path: string) => string = (path) => path): string | undefined {
  const roots = new Set<string>();
  for (const test of tests) {
    let root: string | undefined;
    for (let dir = dirname(test); dir !== "." && dir !== "/" && dir !== ""; dir = dirname(dir)) {
      if (LOCKFILES.some((name) => existsSync(join(repoPath, dir, name)))) { root = dir; break; }
    }
    if (!root) return undefined;
    roots.add(root);
  }
  if (roots.size === 0) return undefined;
  const names = [...roots].sort().map(hashPath);
  return `${names.join(", ")} ${names.length === 1 ? "is a separate project with its own lockfile" : "are separate projects with their own lockfiles"}, which the root install does not install; run ${tests.length === 1 ? "that test" : `those ${tests.length} tests`} from there after installing it`;
}
