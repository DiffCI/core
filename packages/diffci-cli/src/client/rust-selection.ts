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

export interface RustSelectionTarget {
  package: string;
  kind: string;
  name: string;
  src: string;
  nextestBinaryId: string;
}

export interface RustSelectionReached {
  packages: string[];
  targets: RustSelectionTarget[];
  nextestFilter?: string;
  doctestPackages: string[];
}

export type RustSelectionHandoff =
  | { schema: typeof RUST_SELECTION_SCHEMA; mode: "FULL"; reason: string }
  | {
    schema: typeof RUST_SELECTION_SCHEMA;
    mode: "SELECTIVE";
    selectedTests: string[];
    packages: string[];
    groups: RustSelectionGroup[];
    /** Every test target the groups run; absent from a Core that predates it. */
    targets?: RustSelectionTarget[];
    nextestFilter?: string;
    doctestPackages: string[];
    /** The selection without crates added for the full run's features; absent from a Core that predates it. */
    reached?: RustSelectionReached;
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

function target(value: unknown): RustSelectionTarget | undefined {
  if (!record(value) || typeof value.package !== "string" || typeof value.kind !== "string" || typeof value.name !== "string"
    || typeof value.src !== "string" || typeof value.nextestBinaryId !== "string") return undefined;
  return { package: value.package, kind: value.kind, name: value.name, src: value.src, nextestBinaryId: value.nextestBinaryId };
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
  const targets = Array.isArray(selection.targets) ? selection.targets.map(target) : undefined;
  if (selection.targets !== undefined && (!targets || targets.some((item) => item === undefined))) return full("The plan's Rust selection is malformed");
  const reachedTargets = record(selection.reached) && Array.isArray(selection.reached.targets) ? selection.reached.targets.map(target) : undefined;
  const reached = selection.reached === undefined ? undefined : record(selection.reached) && strings(selection.reached.packages) && strings(selection.reached.doctestPackages)
    && optionalString(selection.reached.nextestFilter) && reachedTargets && reachedTargets.every((item) => item !== undefined)
    ? { packages: selection.reached.packages, targets: reachedTargets as RustSelectionTarget[], ...(selection.reached.nextestFilter !== undefined ? { nextestFilter: selection.reached.nextestFilter } : {}), doctestPackages: selection.reached.doctestPackages }
    : null;
  if (reached === null) return full("The plan's Rust selection is malformed");
  return {
    schema: RUST_SELECTION_SCHEMA,
    mode: "SELECTIVE",
    selectedTests: plan.selectedTests,
    packages: selection.packages,
    groups: groups as RustSelectionGroup[],
    ...(targets ? { targets: targets as RustSelectionTarget[] } : {}),
    ...(selection.nextestFilter !== undefined ? { nextestFilter: selection.nextestFilter } : {}),
    doctestPackages: selection.doctestPackages,
    ...(reached ? { reached } : {}),
  };
}

export const RUST_SELECTION_CHECK_SCHEMA = "diffci.rust-selection-check.v1";

export type RustSelectionCheck =
  | { schema: typeof RUST_SELECTION_CHECK_SCHEMA; status: "FULL" | "INVALID"; reason: string }
  | { schema: typeof RUST_SELECTION_CHECK_SCHEMA; status: "VERIFIED" | "RAN_MORE" | "MISSING"; expected: string[]; ran: string[]; missing: string[]; extra: string[] };

/** Compares what a wrapper's runner will run with what the selection names (DiffCI/core#412). `list` is
 * the JSON of `cargo nextest list --message-format json` (or of the same command on an archive,
 * `--archive-file`): its `rust-suites` are the test binaries the runner built and filtered. The runner
 * applied the selection when every selected target's binary id is in the list. Binaries beyond the
 * selection (RAN_MORE) cost time, not safety; a selected binary the runner will not run (MISSING) is a
 * test the selection promised and the runner skips, so the run must not be trusted. */
export function checkRustSelection(selection: unknown, list: unknown): RustSelectionCheck {
  const invalid = (reason: string): RustSelectionCheck => ({ schema: RUST_SELECTION_CHECK_SCHEMA, status: "INVALID", reason });
  if (!record(selection) || selection.schema !== RUST_SELECTION_SCHEMA) return invalid("not a diffci.rust-selection.v1 file");
  if (selection.mode === "FULL") return { schema: RUST_SELECTION_CHECK_SCHEMA, status: "FULL", reason: "the selection is FULL: the runner must run everything, which this check does not measure" };
  if (selection.mode !== "SELECTIVE" || !Array.isArray(selection.targets)) return invalid("the selection has no targets (generated by an older DiffCI)");
  const targets = selection.targets.map(target);
  if (targets.some((item) => item === undefined)) return invalid("the selection's targets are malformed");
  const suites = record(list) && record(list["rust-suites"]) ? list["rust-suites"] : undefined;
  if (!suites) return invalid("not the JSON of cargo nextest list --message-format json (no rust-suites)");
  const ran = Object.entries(suites).filter(([, suite]) => !(record(suite) && suite.status === "skipped")).map(([id]) => id).sort();
  const expected = [...new Set((targets as RustSelectionTarget[]).map((item) => item.nextestBinaryId))].sort();
  const missing = expected.filter((id) => !ran.includes(id));
  const extra = ran.filter((id) => !expected.includes(id));
  return { schema: RUST_SELECTION_CHECK_SCHEMA, status: missing.length ? "MISSING" : extra.length ? "RAN_MORE" : "VERIFIED", expected, ran, missing, extra };
}
