// SPDX-License-Identifier: MIT
/**
 * `diffci plan --format rust-selection` (DiffCI/core#412): the Rust packages and targets a change
 * reaches, for a repository that runs its tests through its own wrapper (`cargo xtask ci`, cargo-make,
 * nextest archives). DiffCI cannot reproduce such a wrapper, so it emits no command; it vouches for
 * WHAT to test, and the wrapper decides HOW.
 *
 * The contract a wrapper must keep:
 * - `mode: "FULL"` means run everything, exactly as without DiffCI. Any field it does not understand,
 *   a missing file, a non-zero exit or an unknown `schema` means FULL too.
 * - `mode: "SELECTIVE"` means run the tests of `groups` (or `nextestFilter`) with the wrapper's own
 *   flags, features and environment, unchanged. An empty `packages` list means no test target is
 *   reached.
 * - nextest does not run doctests: a nextest-based wrapper runs `cargo test --doc -p <name>` for each
 *   of `doctestPackages`.
 */
import type { AdvisoryPlanResult } from "./plan-analysis.js";

export const RUST_SELECTION_SCHEMA = "diffci.rust-selection.v1";

export interface RustSelectionGroup {
  label: string;
  packages: string[];
  cargoTestArgs: string[];
  nextestFilter?: string;
  paths: string[];
}

export type RustSelectionHandoff =
  | { schema: typeof RUST_SELECTION_SCHEMA; mode: "FULL"; reason: string }
  | {
    schema: typeof RUST_SELECTION_SCHEMA;
    mode: "SELECTIVE";
    selectedTests: string[];
    packages: string[];
    groups: RustSelectionGroup[];
    nextestFilter?: string;
    doctestPackages: string[];
  };

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";

function group(value: unknown): RustSelectionGroup | undefined {
  if (!record(value) || typeof value.label !== "string" || !strings(value.packages) || !strings(value.cargoTestArgs)
    || !strings(value.paths) || !optionalString(value.nextestFilter)) return undefined;
  return {
    label: value.label, packages: value.packages, cargoTestArgs: value.cargoTestArgs,
    ...(value.nextestFilter !== undefined ? { nextestFilter: value.nextestFilter } : {}), paths: value.paths,
  };
}

/** Reads the plan's `rustSelection` field without trusting its shape: a Core that predates it, or any
 * malformed value, makes the handoff FULL, never an empty selection. */
export function rustSelectionHandoff(plan: AdvisoryPlanResult["plan"]): RustSelectionHandoff {
  const full = (reason: string): RustSelectionHandoff => ({ schema: RUST_SELECTION_SCHEMA, mode: "FULL", reason });
  if (plan.mode !== "SELECTIVE") {
    const reasons = strings(plan.fallbackReasons) ? plan.fallbackReasons : [];
    return full(reasons.length ? reasons.join("; ") : "DiffCI planned the full suite");
  }
  const selection = plan.rustSelection;
  if (selection === undefined) {
    const synthesis = record(plan.commandSynthesis) && typeof plan.commandSynthesis.reason === "string" ? `: ${plan.commandSynthesis.reason}` : "";
    return full(`No Rust selection for this change${synthesis}`);
  }
  const groups = record(selection) && Array.isArray(selection.groups) ? selection.groups.map(group) : undefined;
  if (!record(selection) || !strings(selection.packages) || !strings(selection.doctestPackages) || !optionalString(selection.nextestFilter)
    || !groups || groups.some((item) => item === undefined)) {
    return full("The plan's Rust selection is malformed");
  }
  return {
    schema: RUST_SELECTION_SCHEMA,
    mode: "SELECTIVE",
    selectedTests: plan.selectedTests,
    packages: selection.packages,
    groups: groups as RustSelectionGroup[],
    ...(selection.nextestFilter !== undefined ? { nextestFilter: selection.nextestFilter } : {}),
    doctestPackages: selection.doctestPackages,
  };
}
