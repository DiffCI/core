// SPDX-License-Identifier: MIT
export { analyzeGitDelta, EMPTY_TREE_SHA } from "./git/git-diff.js";
export { analyzeRepository } from "./repo/analyzer.js";
export { buildDependencyGraph, graphToJson } from "./repo/graph.js";
export { ImpactAnalyzer } from "./repo/impact.js";
export { DefaultCIPlanner } from "./planner/planner.js";
export { createTaskRegistry } from "./planner/task-registry.js";
export { planSelectiveTestCommands } from "./planner/test-command.js";
export { explain } from "./planner/explain.js";
export { collectEvidence } from "./ci-inference/evidence.js";
export { inferPipeline } from "./ci-inference/infer.js";
export { GraphCache, buildGraphCacheKey } from "./cache/graph-cache.js";
export { analyzeCheckout, analyzeWorkingTree } from "./analyze.js";
export { captureWorkingTreeSnapshot, snapshotChanges } from "./git/working-tree.js";
export type { WorkingTreeSnapshot, SnapshotChange } from "./git/working-tree.js";
export { measure, estimateImpact } from "./measurement.js";
export type { ExecutionPlan, CommandSpec, CIPlannerInput } from "./planner/types.js";
export type { ImpactResult, TestImpact, ImpactReason, ImpactEvidence } from "./repo/impact-types.js";
export type { DependencyGraphResult, RepositoryProfile } from "./repo/types.js";
