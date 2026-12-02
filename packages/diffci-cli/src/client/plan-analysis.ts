import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { analysisHeapLimitMb } from "./observe.js";
import type { PlanAnalysisWorkerInput, PlanAnalysisWorkerMessage } from "./plan-analysis-worker.js";

const DEFAULT_PLAN_ANALYSIS_TIMEOUT_MS = 30 * 60 * 1000;

/** The JSON-safe portion of Core's advisory-plan response that the CLI consumes. */
export interface AdvisoryPlanResult {
  advisoryOnly: true;
  base: string;
  head: string;
  plan: { mode: string; selectedTests: string[]; skippedTests: string[]; [key: string]: unknown };
  impact: unknown;
}

export interface PlanAnalysisFailure {
  stage: "analysis";
  heapLimitMb: number;
  timedOut?: true;
}

/** A typed failure lets the CLI print a receipt-shaped error without exposing a worker stack trace. */
export class PlanAnalysisError extends Error {
  constructor(message: string, readonly failure: PlanAnalysisFailure) {
    super(message);
    this.name = "PlanAnalysisError";
  }
}

export function planAnalysisFailure(error: unknown): PlanAnalysisFailure | undefined {
  return error instanceof PlanAnalysisError ? error.failure : undefined;
}

function workerUrl(): URL {
  const compiled = new URL("./plan-analysis-worker.js", import.meta.url);
  return existsSync(fileURLToPath(compiled)) ? compiled : new URL("./plan-analysis-worker.ts", import.meta.url);
}

// A source-mode CLI can be invoked from an isolated worktree that has no dependencies of its own.
function tsxPreload(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
}

function isAdvisoryPlan(value: unknown): value is AdvisoryPlanResult {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const plan = record.plan as Record<string, unknown> | undefined;
  return record.advisoryOnly === true && typeof record.base === "string" && typeof record.head === "string"
    && plan !== undefined && typeof plan.mode === "string" && Array.isArray(plan.selectedTests) && Array.isArray(plan.skippedTests);
}

/**
 * The legacy `plan` command used Core's all-in-one analyzer in the CLI process. Run it in the same capped
 * worker model as observation so a huge graph, impact walk, or V8 OOM cannot erase the CLI's error JSON.
 */
export async function analyzePlanIsolated(
  input: PlanAnalysisWorkerInput,
  options: { timeoutMs?: number; heapLimitMb?: number } = {},
): Promise<AdvisoryPlanResult> {
  const heapLimitMb = Math.max(16, Math.floor(options.heapLimitMb ?? analysisHeapLimitMb()));
  const timeoutMs = options.timeoutMs ?? DEFAULT_PLAN_ANALYSIS_TIMEOUT_MS;
  return new Promise<AdvisoryPlanResult>((resolvePlan, rejectPlan) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const fail = (message: string, extra: Omit<PlanAnalysisFailure, "stage" | "heapLimitMb"> = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      rejectPlan(new PlanAnalysisError(message, { stage: "analysis", heapLimitMb, ...extra }));
    };
    const succeed = (plan: AdvisoryPlanResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePlan(plan);
    };
    const url = workerUrl();
    let worker: Worker;
    try {
      worker = new Worker(url, {
        workerData: input,
        execArgv: url.pathname.endsWith(".ts") ? ["--import", tsxPreload()] : [],
        resourceLimits: { maxOldGenerationSizeMb: heapLimitMb },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`could not start the plan analysis worker: ${message}`);
      return;
    }
    worker.on("message", (message: PlanAnalysisWorkerMessage) => {
      if (message.type === "stage") return;
      if (message.type === "error") {
        fail(`plan analysis worker failed during analysis: ${message.message}`);
        return;
      }
      try {
        const result: unknown = JSON.parse(message.json);
        if (!isAdvisoryPlan(result)) return fail("plan analysis worker returned an invalid advisory plan");
        succeed(result);
      } catch {
        fail("plan analysis worker returned invalid JSON");
      }
    });
    worker.once("error", (error) => fail(`plan analysis worker stopped during analysis: ${error.message}`));
    worker.once("exit", (code) => {
      if (code !== 0) fail(`plan analysis worker exited with code ${code} during analysis; it may have exceeded its ${heapLimitMb} MiB heap limit`);
    });
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(`plan analysis timed out after ${timeoutMs}ms`, { timedOut: true });
        void worker.terminate();
      }, timeoutMs);
      timer.unref();
    }
  });
}
