// SPDX-License-Identifier: MIT
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { analyzeGitDelta } from "./git/git-diff.js";
import { resolveObjects } from "./git/commit-files.js";
import { captureWorkingTreeSnapshot } from "./git/working-tree.js";
import { buildDependencyGraph } from "./repo/graph.js";
import { ImpactAnalyzer } from "./repo/impact.js";
import { repositoryFileReader } from "./repo/file-references.js";
import { DefaultCIPlanner } from "./planner/planner.js";
import type { CIPlannerInput } from "./planner/types.js";
import { gitAncestryProbe, loadE2eCoverageMap, readE2eCoverageMapConfig, selectE2eSpecsFromCoverageMap, type E2eCoverageMapSelection } from "./planner/e2e-coverage-map.js";
import { buildGenericTaskRegistry } from "./research/baseline/registry.js";
import { parseRepositoryWorkflows } from "./research/baseline/workflow-parser.js";

function openRepository(repoPathInput: string) {
  const canonical = (path: string) => {
    const full = realpathSync.native(resolve(path));
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  const repoPath = realpathSync.native(resolve(repoPathInput));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  if (canonical(git("rev-parse", "--show-toplevel")) !== canonical(repoPath)) throw new Error("--repo must be the Git repository root");
  return { repoPath, git };
}

/** Plans base..head over the files on disk at repoPath, which must hold head's content. */
async function planRange(repoPath: string, base: string, head: string, testSelection: CIPlannerInput["testSelection"]) {
  const delta = await analyzeGitDelta({ repoPath, baseSha: base, headSha: head });
  if (!delta.success) throw new Error(JSON.stringify(delta.error));
  const graph = await buildDependencyGraph({ repoPath, excludeDirs: ["node_modules", ".git", "dist", "build", ".next", "coverage"] });
  const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(repoPath) });
  const registry = buildGenericTaskRegistry(graph.profile, "typescript", parseRepositoryWorkflows(graph.profile, repoPath));
  const plan = new DefaultCIPlanner(registry).plan({ delta: delta.delta, impact, profile: graph.profile, ...(testSelection ? { testSelection } : {}) });
  // #359, observe only: what an E2E coverage map would select, reported beside the plan. It never changes the plan.
  const e2eConfig = readE2eCoverageMapConfig(repoPath);
  let e2eCoverageMap: E2eCoverageMapSelection | undefined;
  if (e2eConfig) {
    const map = e2eConfig.ok ? loadE2eCoverageMap(repoPath, e2eConfig.config) : { ok: false as const, reason: e2eConfig.reason };
    const universe = new Set(map.ok ? map.map.specs : []);
    e2eCoverageMap = selectE2eSpecsFromCoverageMap({
      map,
      baseSha: base,
      changedFiles: delta.delta.files,
      probe: gitAncestryProbe(repoPath),
      limits: e2eConfig.ok ? e2eConfig.config : undefined,
      staticSelection: impact.fallbackRequired
        ? { decided: false, reason: impact.fallbackReasons[0] ?? "the dependency graph fell back to the full suite" }
        : { decided: true, specs: impact.affectedTests.map((test) => test.path).filter((path) => universe.has(path)) },
    });
  }
  return { plan, impact, ...(e2eCoverageMap ? { e2eCoverageMap } : {}) };
}

/** Analyze a clean checkout at head. Repository commands and configuration are never executed. */
export async function analyzeCheckout(options: { repoPath: string; base: string; head: string; testSelection?: CIPlannerInput["testSelection"] }) {
  const { repoPath, git } = openRepository(options.repoPath);
  // One process for all three; git is asked again for each only when one does not resolve, for its own error.
  const resolved = resolveObjects(repoPath, [`${options.base}^{commit}`, `${options.head}^{commit}`, "HEAD^{commit}"]);
  const base = resolved?.[0]!.sha ?? git("rev-parse", "--verify", "--end-of-options", `${options.base}^{commit}`);
  const head = resolved?.[1]!.sha ?? git("rev-parse", "--verify", "--end-of-options", `${options.head}^{commit}`);
  if ((resolved?.[2]!.sha ?? git("rev-parse", "HEAD")) !== head) throw new Error("Checkout must be at --head before analysis");
  if (git("status", "--porcelain", "--untracked-files=normal")) throw new Error("Checkout must be clean, including untracked files, before analysis");
  return { advisoryOnly: true, base, head, ...await planRange(repoPath, base, head, options.testSelection) };
}

/**
 * Analyze the working tree as it is, uncommitted changes included, against `base` (default HEAD) (#331). For a
 * caller without the CLI, such as the Vitest plugin (docs/design/vitest-plugin.md). The working tree, with
 * staged, unstaged and non-ignored untracked files, is snapshotted into an unreachable commit in a temporary
 * index; the user's index, checkout and refs are never changed. Repository commands are never executed.
 * `head` is the snapshot commit; `snapshot` says what it covers, including files left out because only their
 * line endings differ from HEAD.
 */
export async function analyzeWorkingTree(options: { repoPath: string; base?: string; testSelection?: CIPlannerInput["testSelection"] }) {
  const { repoPath, git } = openRepository(options.repoPath);
  const base = git("rev-parse", "--verify", "--end-of-options", `${options.base ?? "HEAD"}^{commit}`);
  const snapshot = captureWorkingTreeSnapshot(repoPath);
  return { advisoryOnly: true, base, head: snapshot.commitSha, snapshot, ...await planRange(repoPath, base, snapshot.commitSha, options.testSelection) };
}
