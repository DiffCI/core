/** Runs Core's legacy advisory-plan analysis outside the CLI heap. */
import { parentPort, workerData } from "node:worker_threads";

export interface PlanAnalysisWorkerInput {
  repoPath: string;
  base: string;
  head: string;
}

export type PlanAnalysisWorkerMessage =
  | { type: "stage"; stage: "analysis" }
  | { type: "result"; json: string }
  | { type: "error"; message: string };

const port = parentPort;
const input = workerData as PlanAnalysisWorkerInput;

async function main(): Promise<void> {
  try {
    port?.postMessage({ type: "stage", stage: "analysis" } satisfies PlanAnalysisWorkerMessage);
    const { analyzeCheckout } = await import("@diffci.com/core/analyze");
    const result = await analyzeCheckout(input);
    // The CLI prints JSON, so this is both its wire format and a guard against an accidental non-portable
    // value escaping the worker heap.
    port?.postMessage({ type: "result", json: JSON.stringify(result) } satisfies PlanAnalysisWorkerMessage);
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message.split("\n")[0]}` : String(error);
    port?.postMessage({ type: "error", message } satisfies PlanAnalysisWorkerMessage);
  }
}

void main();
