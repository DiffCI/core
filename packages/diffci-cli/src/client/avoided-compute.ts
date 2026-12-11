import { createRequire } from "node:module";
import { availableParallelism, totalmem } from "node:os";

import type { RunCost } from "./run-cost.js";

/**
 * Avoided CI compute on a verify receipt, with its modelled energy and emissions (2026-12-11).
 *
 * WHY. Teams see what DiffCI saved them where they already look, and DiffCI's green figures can grow beyond its own
 * two repositories. The rules are DiffCI's energy rules: net of DiffCI's own analysis and checks, negatives kept,
 * "modelled" never "saved", the method stated next to the number.
 *
 * WHAT. avoided_ms is the full test command's time minus this verify's whole time. The full time comes from the
 * outcome log (median of comparable full runs), from this run when it was FULL, or from a time the caller states
 * (`--full-test-ms`, for CI checkouts with no outcome log). Energy is modelled only on a hosted CI runner, with the
 * runner's own vCPU count and memory, through the coefficients of the Impact Framework plugin this package ships.
 * Developer machines get the time only: laptop power is not modelled.
 *
 * NOT HERE. The Action's fast check (DIFFCI_SURFACE=github-action) runs next to the repository's own full test job,
 * so it adds compute rather than avoiding it: no avoided figure is given there. It counts only where verify replaces
 * a full test run.
 */
export interface ModelledEnergy {
  /** The runner the model used: its platform preset and its own measured shape. */
  runner: { platform: "github" | "gitlab"; vcpu: number; memory_gb: number };
  /** Watt-hours: midpoint of the CPU coefficient range, and the range. Negative when verify cost more. */
  wh: { central: number; low: number; high: number };
  /** Location-based operational grams of CO2e, same shape. */
  g_co2e: { central: number; low: number; high: number };
  /** Share of runner hardware manufacturing emissions (SCI's M term), reported separately. */
  g_co2e_embodied: number;
  method: string;
}

interface ImpactFrameworkModel {
  resolveConfig(config: Record<string, unknown>): { platform: string; vcpu: number; memoryGb: number; pue: number; gridGramsPerKwh: number; utilisation: number };
  modelAvoidedCompute(runnerSeconds: number, resolved: ReturnType<ImpactFrameworkModel["resolveConfig"]>): Record<string, number>;
}

let model: ImpactFrameworkModel | undefined;
function impactModel(): ImpactFrameworkModel {
  // One source for the coefficients: the plugin this package already ships (impact-framework/index.cjs).
  return model ??= createRequire(import.meta.url)("@diffci.com/diffci/impact-framework") as ImpactFrameworkModel;
}

/** The hosted CI runner this process is on, with its own shape, or undefined for self-hosted runners and laptops. */
export function hostedRunner(
  env: Record<string, string | undefined>,
  cpus: number = availableParallelism(),
  memoryBytes: number = totalmem(),
): ModelledEnergy["runner"] | undefined {
  const shape = { vcpu: cpus, memory_gb: Math.round(memoryBytes / 2 ** 30) };
  if (env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted") return { platform: "github", ...shape };
  // GitLab.com's hosted runners carry saas-* tags; a self-managed runner on gitlab.com does not.
  if (env.GITLAB_CI === "true" && env.CI_SERVER_HOST === "gitlab.com" && /"saas-/.test(env.CI_RUNNER_TAGS ?? "")) return { platform: "gitlab", ...shape };
  return undefined;
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));

export function modelEnergy(avoidedMs: number, runner: ModelledEnergy["runner"]): ModelledEnergy {
  const { resolveConfig, modelAvoidedCompute } = impactModel();
  const resolved = resolveConfig({ platform: runner.platform, vcpu: runner.vcpu, "memory-gb": runner.memory_gb });
  const out = modelAvoidedCompute(avoidedMs / 1000, resolved);
  const wh = (kwh: number) => round(kwh * 1000, 3);
  const g = (grams: number) => round(grams, 3);
  return {
    runner,
    wh: { central: wh(out["energy"]!), low: wh(out["energy-low"]!), high: wh(out["energy-high"]!) },
    g_co2e: { central: g(out["carbon-operational"]!), low: g(out["carbon-operational-low"]!), high: g(out["carbon-operational-high"]!) },
    g_co2e_embodied: g(out["embodied-carbon"]!),
    method: `modelled, not measured: ${runner.vcpu} vCPU / ${runner.memory_gb} GB ${runner.platform} hosted runner at 50% CPU, PUE ${resolved.pue}, ` +
      `${resolved.gridGramsPerKwh} gCO2e/kWh location-based; coefficients and sources in @diffci.com/diffci/impact-framework`,
  };
}

/**
 * Adds avoided_ms (and, on a hosted CI runner, modelled_energy) to a cost block. A stated full test time fills in
 * only when the outcome log gave none, and is marked as stated.
 */
export function withAvoidedCompute(cost: RunCost, env: Record<string, string | undefined>, statedFullMs?: number, runner = hostedRunner(env)): RunCost {
  if (env.DIFFCI_SURFACE === "github-action") return cost;
  const stated = cost.full_wall_ms === undefined && statedFullMs !== undefined && statedFullMs > 0;
  const fullWallMs = stated ? statedFullMs : cost.full_wall_ms;
  if (fullWallMs === undefined || cost.verify_wall_ms === undefined) return cost;
  const avoidedMs = fullWallMs - cost.verify_wall_ms;
  return {
    ...cost,
    ...(stated ? { full_wall_ms: fullWallMs, full_wall_stated: true, verify_exceeds_full: cost.verify_wall_ms >= fullWallMs } : {}),
    avoided_ms: avoidedMs,
    ...(runner ? { modelled_energy: modelEnergy(avoidedMs, runner) } : {}),
  };
}

/** One summary line, or undefined when no avoided time is known. */
export function formatAvoidedCompute(cost: RunCost): string | undefined {
  if (cost.avoided_ms === undefined) return undefined;
  const seconds = `${(Math.abs(cost.avoided_ms) / 1000).toFixed(1)}s`;
  const against = cost.full_wall_stated ? "the stated full test time" : "the full test command";
  const time = cost.avoided_ms >= 0 ? `${seconds} of runner time avoided against ${against}` : `${seconds} MORE runner time than ${against}`;
  const energy = cost.modelled_energy;
  if (!energy) return `  avoided: ${time}`;
  const range = (r: { low: number; high: number }) => `${r.low.toFixed(2)}–${r.high.toFixed(2)}`;
  return `  avoided: ${time}; about ${energy.wh.central.toFixed(2)} Wh (${range(energy.wh)}) and ${energy.g_co2e.central.toFixed(2)} g CO2e ` +
    `(${range(energy.g_co2e)}) plus ${energy.g_co2e_embodied.toFixed(2)} g embodied, ${energy.method}`;
}

/** Markdown for the CI job summary, or undefined when there is no modelled energy to show. */
export function formatAvoidedComputeMarkdown(cost: RunCost): string | undefined {
  const energy = cost.modelled_energy;
  if (cost.avoided_ms === undefined || !energy) return undefined;
  const minutes = (Math.abs(cost.avoided_ms) / 60_000).toFixed(1);
  const against = cost.full_wall_stated ? "the stated full test time" : "the full test command";
  const headline = cost.avoided_ms >= 0
    ? `DiffCI avoided **${minutes} min** of runner time against ${against}: about **${energy.wh.central.toFixed(1)} Wh** and **${energy.g_co2e.central.toFixed(1)} g CO₂e** (modelled).`
    : `This run used **${minutes} min** more runner time than ${against} (about ${Math.abs(energy.wh.central).toFixed(1)} Wh, modelled).`;
  return `\n### DiffCI avoided compute\n\n${headline}\n\nRange ${energy.wh.low.toFixed(1)}–${energy.wh.high.toFixed(1)} Wh, ${energy.g_co2e.low.toFixed(1)}–${energy.g_co2e.high.toFixed(1)} g CO₂e operational, plus ${energy.g_co2e_embodied.toFixed(1)} g embodied. ${energy.method}. Net of DiffCI's own analysis and checks.\n`;
}
