/**
 * The dependency graph is deliberately built outside the long-lived CLI isolate. A large TypeScript
 * program can otherwise take the entire verify process down with it before it can write a receipt.
 */
import { parentPort, workerData } from "node:worker_threads";

import { buildDependencyGraph } from "@diffci.com/core/repo/graph";

import { PARSE_CACHE_VERSION, pruneParseCache } from "./parse-cache.js";
import { toPortableGraph } from "./shared-graph-cache.js";

export interface AnalysisWorkerInput {
  repoPath: string;
  excludeDirs: readonly string[];
  vueAnalysisCacheDir?: string;
  cacheVersion?: string;
  /** Parsed imports kept between runs (parse-cache.ts); absent parses every file. */
  parseCacheDir?: string;
}

export type AnalysisWorkerMessage =
  | { type: "stage"; stage: "graph" }
  | { type: "result"; graph: Record<string, unknown> }
  | { type: "error"; message: string };

const port = parentPort;
const input = workerData as AnalysisWorkerInput;

async function main(): Promise<void> {
  try {
    port?.postMessage({ type: "stage", stage: "graph" } satisfies AnalysisWorkerMessage);
    if (input.parseCacheDir) pruneParseCache(input.parseCacheDir);
    const graph = await buildDependencyGraph({
      repoPath: input.repoPath,
      excludeDirs: [...input.excludeDirs],
      ...(input.vueAnalysisCacheDir ? { vueAnalysisCache: { directory: input.vueAnalysisCacheDir, version: input.cacheVersion ?? "unknown" } } : {}),
      ...(input.parseCacheDir ? { importRefCache: { directory: input.parseCacheDir, version: PARSE_CACHE_VERSION } } : {}),
    });
    port?.postMessage({ type: "result", graph: toPortableGraph(graph, input.repoPath) } satisfies AnalysisWorkerMessage);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message.split("\n")[0]}` : String(error);
    port?.postMessage({ type: "error", message } satisfies AnalysisWorkerMessage);
  }
}

void main();
