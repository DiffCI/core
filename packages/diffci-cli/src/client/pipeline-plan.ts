import { execFileSync } from "node:child_process";
import { join } from "node:path";

import { discoverBuilds, planBuilds, type BuildKind, type BuildPlan } from "@diffci.com/core/repo/build-closure";
import { parseImportRefs } from "@diffci.com/core/repo/import-refs";
import type { DependencyGraphResult } from "@diffci.com/core/repo/types";

import {
  deployTargetDeclarations, discoverDeployTargets, parseWranglerBuild, planDeployTargets, walkEntryImports, wranglerAssetsDirectory, wranglerEntry,
  type DeployEnvironment, type DeployTargetPlan, type EntryImports,
} from "./deploy-plan.js";

/**
 * Build and deploy decisions next to the checks and tests (DiffCI/core#346, #347; docs/design/pipeline-impact.md).
 *
 * WHY. The change plan (`diffci.gate-plan.v1`), `diffci plan --steps` and `diffci_select_tests` said what to check
 * and test, but not whether the application build or a deploy could be reused. `diffci deploy-plan` answered that
 * only on its own.
 *
 * WHAT. One pass over the analysed range gives:
 *   - `build`: per build target (Next.js, Vite, Wrangler, Dockerfile), `build` or `reuse` with the build key.
 *     Next.js and Vite use Core's build closure (src/repo/build-closure.ts). Wrangler and Dockerfile targets
 *     take the decision and key of the matching deploy target, so one artifact has one key: the key
 *     `deploy-plan` prints and `--previous-key` compares.
 *   - `deploy`: per deploy target, exactly what `diffci deploy-plan` decides (deploy-plan.ts).
 *
 * GROUND RULES. Anything not understood builds and deploys: a missing range, graph or analysis, a full-suite
 * fallback (Dockerfiles excepted, as in deploy-plan: their inputs need no graph), an unmodelled closure, an error
 * here. A fallback only because static files in a Worker's declared assets folder are unknown to the tests still
 * compares each deploy target's own inputs. The production path is never skipped, only reused; `skip` needs an explicit preview environment.
 */

export type BuildStepDecision = "build" | "reuse";

export interface BuildStepPlan {
  /** The build's config file (next.config.*, vite.config.*, a Wrangler config, a Dockerfile). */
  target: string;
  kind: BuildKind;
  decision: BuildStepDecision;
  reason: string;
  /** Hash of the build's input files at the head; absent when DiffCI cannot say what the build reads. */
  key?: string;
  /** Changed input files, at most five, or the unmodelled cause. */
  evidence: string[];
  input_files?: number;
}

export interface PipelinePlan {
  build: BuildStepPlan[];
  deploy: { environment: DeployEnvironment; targets: DeployTargetPlan[] };
}

export interface PipelinePlanOptions {
  repoPath: string;
  /** The analysed range; undefined when the change was not analysed. */
  range?: { baseSha: string; headSha: string };
  graph?: DependencyGraphResult;
  /** The analysis result's mode and fallback reasons; undefined when there is none. */
  result?: { mode: string; fallbackReasons?: readonly string[] };
  /** Why there is no analysis, when there is none. */
  analysisReason?: string;
  environment?: DeployEnvironment;
  /** Published build keys by target id (`--previous-key`). */
  previousKeys?: Readonly<Record<string, string>>;
}

function git(repoPath: string, args: string[]): string {
  return execFileSync("git", args, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
}

/** path -> blob id for every file of a commit. */
function blobs(repoPath: string, commit: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of git(repoPath, ["ls-tree", "-r", "-z", commit]).split("\0")) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(entry);
    if (match) map.set(match[2]!, match[1]!);
  }
  return map;
}

function showAt(repoPath: string, commit: string, path: string): string | undefined {
  try { return git(repoPath, ["show", `${commit}:${path}`]); } catch { return undefined; }
}

function trackedFiles(repoPath: string): string[] {
  try { return git(repoPath, ["ls-files", "-z"]).split("\0").filter(Boolean); } catch { return []; /* no repository: no targets */ }
}

/** A deploy target's decision as a build decision: one model and one key per artifact. */
function fromDeployTarget(target: DeployTargetPlan): BuildStepPlan {
  return {
    target: target.id, kind: target.kind, decision: target.decision === "deploy" ? "build" : "reuse", reason: target.reason,
    ...(target.build_key ? { key: target.build_key } : {}), evidence: target.evidence,
    ...(target.input_files !== undefined ? { input_files: target.input_files } : {}),
  };
}

function fromCoreBuild(plan: BuildPlan): BuildStepPlan {
  return {
    target: plan.id, kind: plan.kind, decision: plan.decision, reason: plan.reason,
    ...(plan.key ? { key: plan.key } : {}), evidence: plan.evidence, ...(plan.input_files !== undefined ? { input_files: plan.input_files } : {}),
  };
}

/** Core's build decisions, with Wrangler and Dockerfile builds taken from their deploy targets. */
export function buildSteps(builds: readonly BuildPlan[], deploys: readonly DeployTargetPlan[]): BuildStepPlan[] {
  const byId = new Map(deploys.map((target) => [target.id, target]));
  return builds.map((build) => {
    const deploy = byId.get(build.id);
    return deploy && (build.kind === "wrangler" || build.kind === "dockerfile") ? fromDeployTarget(deploy) : fromCoreBuild(build);
  });
}

/** Every build builds and every target deploys, for `reason`. */
export function unanalysedPipeline(files: readonly string[], reason: string, environment: DeployEnvironment = "production"): PipelinePlan {
  const targets = planDeployTargets({ files, readHead: () => undefined, blobAtHead: () => undefined, blobAtBase: () => undefined, unresolved: [], blanket: reason, environment });
  return {
    build: discoverBuilds(files).map((target) => ({ target: target.id, kind: target.kind, decision: "build" as const, reason, evidence: [] })),
    deploy: { environment, targets },
  };
}

const UNKNOWN_FILE = "Unknown changed file: ";

/**
 * Whether the full suite runs only because of static files in folders Wrangler configs declare as assets. Which
 * tests read such a file is unknown (#578), but which Worker serves it is not, and a Worker that imports one has
 * it in its closure. So the deploy targets can still be compared input by input.
 */
function onlyDeclaredAssets(reasons: readonly string[], files: readonly string[], readHead: (path: string) => string | undefined): boolean {
  if (!reasons.length || !reasons.every((reason) => reason.startsWith(UNKNOWN_FILE))) return false;
  const directories = discoverDeployTargets(files).filter((target) => target.kind === "wrangler").flatMap((target) => {
    const directory = wranglerAssetsDirectory(target.config, parseWranglerBuild(target.config, readHead(target.config) ?? ""));
    return directory ? [`${directory}/`] : [];
  });
  return reasons.every((reason) => directories.some((directory) => reason.startsWith(directory, UNKNOWN_FILE.length)));
}

/** Build and deploy decisions for the analysed range. Never throws: an error builds and deploys everything. */
export async function planPipeline(options: PipelinePlanOptions): Promise<PipelinePlan> {
  const { repoPath, range, graph, result } = options;
  const environment = options.environment ?? "production";
  try {
    const fallbackReasons = result?.fallbackReasons ?? [];
    const blanket = !range || !result || !graph
      ? `the change could not be analysed${options.analysisReason ? ` (${options.analysisReason})` : ""}`
      : result.mode !== "SELECTIVE"
        ? `DiffCI fell back to the full suite${fallbackReasons[0] ? ` (${fallbackReasons[0]})` : ""}, so every target deploys`
        : undefined;
    const base = range ? blobs(repoPath, range.baseSha) : new Map<string, string>();
    const head = range ? blobs(repoPath, range.headSha) : new Map<string, string>();
    // Without a range the checkout's files still name the targets, each of which then builds and deploys.
    const files = range ? [...head.keys()] : trackedFiles(repoPath);
    const readHead = (path: string) => (range ? showAt(repoPath, range.headSha, path) : undefined);
    const deployBlanket = blanket && range && graph && result && onlyDeclaredAssets(fallbackReasons, files, readHead) ? undefined : blanket;
    const nodes = new Set(graph?.graph.nodes.map((node) => node.path) ?? []);
    const dependenciesOf = (file: string) => (graph && nodes.has(file) ? graph.graph.transitiveDependenciesOf(file) : undefined);
    // A Worker entry the graph does not hold (nothing imports it) is walked through its own imports.
    const walked = new Map<string, EntryImports>();
    if (graph && range && !deployBlanket) {
      let localPackages: Set<string> | undefined;
      for (const target of discoverDeployTargets(files)) {
        if (target.kind !== "wrangler") continue;
        const entry = wranglerEntry(target.config, parseWranglerBuild(target.config, readHead(target.config) ?? ""));
        if (!entry || !head.has(entry) || nodes.has(entry) || walked.has(entry)) continue;
        localPackages ??= new Set(files.filter((file) => file === "package.json" || file.endsWith("/package.json")).flatMap((file) => {
          try { const name = (JSON.parse(readHead(file) ?? "{}") as { name?: unknown }).name; return typeof name === "string" ? [name] : []; } catch { return []; }
        }));
        walked.set(entry, await walkEntryImports(entry, {
          files, read: readHead, dependenciesOf, localPackages,
          importsOf: async (file, text) => parseImportRefs(join(repoPath, file), text, { languageVersion: 99 }).refs,
        }));
      }
    }
    const unresolved = graph?.unresolved ?? [];
    const deploys = planDeployTargets({
      files,
      ...(range ? { base: { files: [...base.keys()], read: (path: string) => showAt(repoPath, range.baseSha, path) } } : {}),
      readHead,
      blobAtHead: (path) => head.get(path),
      blobAtBase: (path) => base.get(path),
      ...(graph ? { graph: { dependenciesOf, entryImports: (entry: string) => walked.get(entry) } } : {}),
      unresolved,
      ...(deployBlanket ? { blanket: deployBlanket } : {}),
      environment,
      previousKeys: options.previousKeys ?? {},
    });
    const contexts: Record<string, string> = {};
    for (const [target, declaration] of deployTargetDeclarations(readHead("diffci.json"))) if (declaration.context !== undefined) contexts[target] = declaration.context || ".";
    const builds = planBuilds({
      files, read: readHead, dependenciesOf, unresolved, dockerContexts: contexts,
      blobAtHead: (path) => head.get(path), blobAtBase: (path) => base.get(path),
      ...(blanket ? { blanket: blanket.replace(/, so every target deploys$/, ", so every build runs") } : {}),
    });
    return { build: buildSteps(builds, deploys), deploy: { environment, targets: deploys } };
  } catch (error) {
    const reason = `the build and deploy plan failed (${error instanceof Error ? error.message : String(error)})`;
    return unanalysedPipeline(trackedFiles(repoPath), reason, environment);
  }
}

/** Human lines for a pipeline plan, indented under a heading. */
export function formatPipelinePlan(plan: Partial<PipelinePlan>): string[] {
  const lines: string[] = [];
  for (const build of plan.build ?? []) {
    lines.push(`  build ${build.target}: ${build.decision}${build.key ? ` (key ${build.key.slice(0, 16)})` : ""} - ${build.reason}`);
  }
  for (const target of plan.deploy?.targets ?? []) {
    lines.push(`  deploy ${target.id} (${plan.deploy!.environment}): ${target.decision} - ${target.reason}`);
  }
  return lines;
}
