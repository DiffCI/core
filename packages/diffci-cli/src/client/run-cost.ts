import type { ModelledEnergy } from "./avoided-compute.js";
import type { OutcomeRecord } from "./outcome-log.js";
import { timingsFromOutcomes } from "./test-shards.js";

/**
 * What a selected run cost next to the full suite (2026-11-28, DiffCI/core#355).
 *
 * WHY. On DentalPresence a change to a shared gateway module selected about 300 D1 integration files, each
 * booting a local workerd. The selected run took 638-675s where the full suite takes 217s, and the report
 * said "selected 299/647", which reads as a saving. A count says nothing about cost.
 *
 * WHAT. From the local outcome log: the summed typical duration of each file this run executes (the
 * selection plus the affected files outside the full test command), next to the summed per-file time of
 * the newest full run and the median wall time of recent full runs. Files without a recorded duration are
 * counted, not guessed, so the selected sum is a lower bound and "exceeds" can only be understated.
 */
export interface RunCost {
  /** Summed typical durations of the files this run executes, where the outcome log has one. */
  selected_file_ms: number;
  /** The part of selected_file_ms spent on files outside the full test command, which run in addition to it. */
  outside_suite_file_ms: number;
  /** Executed files with no recorded duration; the sums leave them out. */
  untimed_files: number;
  /** Summed per-file durations of the newest comparable passing full run that recorded them. */
  full_file_ms?: number;
  /** Median test wall time of the last five comparable full runs that ran to completion. */
  full_wall_ms?: number;
  /** This run's own test wall time. */
  actual_wall_ms?: number;
  /** True when the run cost at least as much as the full suite, by summed file time or by wall time. */
  exceeds_full: boolean;
  /** The whole verify's own time: analysis, gate checks and tests (DiffCI/core#403). Checks run either way,
   * but the agent should see when this total exceeds just running the full test command. */
  verify_wall_ms?: number;
  verify_analysis_ms?: number;
  verify_checks_ms?: number;
  /** True when verify_wall_ms is at least the median full test run: selection saved nothing overall. */
  verify_exceeds_full?: boolean;
  /** The selection was FULL and this run's tests ran the whole full test command to completion, so
   * full_wall_ms is this run's own test time rather than a median from the outcome log (#403). */
  full_from_this_run?: boolean;
  /** full_wall_ms was stated by the caller (`--full-test-ms`), not measured: CI checkouts have no outcome log. */
  full_wall_stated?: boolean;
  /** full_wall_ms minus verify_wall_ms: runner time avoided, net of DiffCI's own work. Negative when verify cost more. */
  avoided_ms?: number;
  /** Modelled energy and emissions of avoided_ms, on hosted CI runners only (avoided-compute.ts). */
  modelled_energy?: ModelledEnergy;
}

/** The parts of one verify's own time. Each may be absent (no analysis timing, checks skipped). */
export interface VerifyTime {
  analysisMs?: number;
  checksMs?: number;
  testsMs: number;
}

const FULL_RUNS = 5;
/** How far a full run's suite size may be from today's and still serve as the baseline. */
const SUITE_SIZE_TOLERANCE = 0.2;

/**
 * Full runs that measure today's full suite (2026-11-30). On DiffCI/core the only passing full runs were
 * from a 53-55 file suite; the suite had grown to 127 files, and every full run since had a failing test.
 * The baseline was 161s against real full runs of 716-896s, so a 336s selection was flagged as costing
 * more than the full suite. Two rules fix that:
 * - a run counts only when its suite was within 20% of today's size;
 * - a failed full run counts for wall time when it ran to completion: it exited with a code (no timeout
 *   or signal) and recorded a result for every test file in the suite, so --fail-fast or a crash that
 *   stopped it early cannot pose as a cheap full suite.
 */
function comparableFullRuns(records: readonly OutcomeRecord[], suiteSize: number | undefined): OutcomeRecord[] {
  return records.filter((record) => {
    if (record.selection !== "full" || record.reused_from || record.tests_ms === undefined) return false;
    if (suiteSize !== undefined && Math.abs(record.tests_available - suiteSize) > suiteSize * SUITE_SIZE_TOLERANCE) return false;
    if (record.verification === "passed") return true;
    if (record.verification !== "failed" || typeof record.exit_code !== "number") return false;
    // Results from tests' own temporary fixture repositories sit outside the checkout; count only the suite's.
    const suiteResults = new Set((record.test_results ?? []).filter((result) => !result.file.startsWith("../")).map((result) => result.file));
    return record.tests_available > 0 && suiteResults.size >= record.tests_available;
  });
}

export function estimateRunCost(
  records: readonly OutcomeRecord[],
  selectedTests: readonly string[],
  outsideTests: readonly string[],
  actualWallMs?: number,
  suiteSize?: number,
  verifyTime?: VerifyTime,
): RunCost | undefined {
  const timings = timingsFromOutcomes(records).files;
  const sum = (files: readonly string[]) => files.reduce((total, file) => total + (timings[file] ?? 0), 0);
  const executed = [...new Set([...selectedTests, ...outsideTests])];
  const untimed = executed.filter((file) => timings[file] === undefined).length;
  const fullRuns = comparableFullRuns(records, suiteSize);
  // Summed file time comes from passing runs only: a failed run's results also hold its tests' fixture repositories.
  const newestTimed = [...fullRuns].reverse().find((record) => record.verification === "passed" && record.test_results?.some((result) => result.ms !== undefined));
  const fullFileMs = newestTimed?.test_results?.reduce((total, result) => total + (result.ms ?? 0), 0);
  const fullWallMs = median(fullRuns.slice(-FULL_RUNS).map((record) => record.tests_ms!));
  // With verify's own time to report, a run still gets a cost block when no full run is on record (#403).
  if (untimed === executed.length && fullWallMs === undefined && !verifyTime) return undefined;
  const selectedFileMs = sum(executed);
  const exceeds = (fullFileMs !== undefined && untimed < executed.length && selectedFileMs >= fullFileMs)
    || (fullWallMs !== undefined && actualWallMs !== undefined && actualWallMs >= fullWallMs);
  const verifyWallMs = verifyTime ? (verifyTime.analysisMs ?? 0) + (verifyTime.checksMs ?? 0) + verifyTime.testsMs : undefined;
  return {
    selected_file_ms: selectedFileMs,
    outside_suite_file_ms: sum(outsideTests.filter((file) => !selectedTests.includes(file))),
    untimed_files: untimed,
    ...(fullFileMs !== undefined ? { full_file_ms: fullFileMs } : {}),
    ...(fullWallMs !== undefined ? { full_wall_ms: fullWallMs } : {}),
    ...(actualWallMs !== undefined ? { actual_wall_ms: actualWallMs } : {}),
    exceeds_full: exceeds,
    ...(verifyTime && verifyWallMs !== undefined ? {
      verify_wall_ms: verifyWallMs,
      ...(verifyTime.analysisMs !== undefined ? { verify_analysis_ms: verifyTime.analysisMs } : {}),
      ...(verifyTime.checksMs !== undefined ? { verify_checks_ms: verifyTime.checksMs } : {}),
      ...(fullWallMs !== undefined ? { verify_exceeds_full: verifyWallMs >= fullWallMs } : {}),
    } : {}),
  };
}

/**
 * The cost block for a FULL selection (#403). Its tests are the full test command, so when they ran to
 * completion this run measures the full command itself: verify's analysis and checks are pure overhead
 * on top of it. That holds in a fresh checkout or CI sandbox whose outcome log is empty. A FULL run that
 * stopped early (a failure with --fail-fast, a first pass that failed, a timeout, checks that used the
 * time) falls back to the outcome log's median full run, if any.
 */
export function fullRunCost(
  records: readonly OutcomeRecord[],
  suiteSize: number | undefined,
  verifyTime: VerifyTime,
  completedFullMs: number | undefined,
): RunCost {
  const fullWallMs = completedFullMs ?? median(comparableFullRuns(records, suiteSize).slice(-FULL_RUNS).map((record) => record.tests_ms!));
  const verifyWallMs = (verifyTime.analysisMs ?? 0) + (verifyTime.checksMs ?? 0) + verifyTime.testsMs;
  return {
    selected_file_ms: 0,
    outside_suite_file_ms: 0,
    untimed_files: 0,
    ...(fullWallMs !== undefined ? { full_wall_ms: fullWallMs } : {}),
    ...(verifyTime.testsMs > 0 ? { actual_wall_ms: verifyTime.testsMs } : {}),
    exceeds_full: false,
    verify_wall_ms: verifyWallMs,
    ...(verifyTime.analysisMs !== undefined ? { verify_analysis_ms: verifyTime.analysisMs } : {}),
    ...(verifyTime.checksMs !== undefined ? { verify_checks_ms: verifyTime.checksMs } : {}),
    ...(fullWallMs !== undefined ? { verify_exceeds_full: completedFullMs !== undefined ? verifyWallMs > fullWallMs : verifyWallMs >= fullWallMs } : {}),
    ...(completedFullMs !== undefined ? { full_from_this_run: true } : {}),
  };
}

/** One line for the verify summary, or undefined when there is nothing to compare against. */
export function formatRunCost(cost: RunCost, outsideCount: number): string | undefined {
  const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const parts: string[] = [];
  if (cost.full_file_ms !== undefined && cost.untimed_files === 0) parts.push(`test time ${s(cost.selected_file_ms)} vs ${s(cost.full_file_ms)} for the full suite`);
  else if (cost.full_file_ms !== undefined) parts.push(`test time at least ${s(cost.selected_file_ms)} (${cost.untimed_files} file(s) untimed) vs ${s(cost.full_file_ms)} for the full suite`);
  if (cost.actual_wall_ms !== undefined && cost.full_wall_ms !== undefined && !cost.full_from_this_run) parts.push(`this run ${s(cost.actual_wall_ms)} vs ${s(cost.full_wall_ms)} median full run`);
  if (cost.verify_wall_ms !== undefined) {
    const detail = [
      cost.verify_analysis_ms !== undefined ? `analysis ${s(cost.verify_analysis_ms)}` : undefined,
      cost.verify_checks_ms !== undefined ? `checks ${s(cost.verify_checks_ms)}` : undefined,
      cost.actual_wall_ms !== undefined ? `tests ${s(cost.actual_wall_ms)}` : undefined,
    ].filter(Boolean).join(", ");
    parts.push(cost.full_from_this_run && cost.full_wall_ms !== undefined
      ? `verify total ${s(cost.verify_wall_ms)}${detail ? ` (${detail})` : ""} vs ${s(cost.full_wall_ms)} for the full test command alone, which this FULL run ran (${s(Math.max(0, cost.verify_wall_ms - cost.full_wall_ms))} more)`
      : cost.full_wall_ms !== undefined
      ? `verify total ${s(cost.verify_wall_ms)}${detail ? ` (${detail})` : ""} vs ${s(cost.full_wall_ms)} for the full test command alone`
      : `verify total ${s(cost.verify_wall_ms)}${detail ? ` (${detail})` : ""}; the full test command's time is unknown (no comparable full run in the outcome log), so whether selection saved time cannot be told. Time the repository's own full test command once to compare`);
  }
  if (!parts.length) return undefined;
  const outside = outsideCount ? `; ${outsideCount} file(s) outside the full test command ran in addition to it (${s(cost.outside_suite_file_ms)})` : "";
  const note = cost.exceeds_full
    ? "this selection cost MORE than the full suite: "
    : cost.verify_exceeds_full && cost.full_from_this_run
      ? "selection was FULL and saved nothing; analysis and checks came on top of the full test command (checks still run: they catch what tests don't): "
    : cost.verify_exceeds_full
      ? "selection saved nothing overall, verify took at least as long as the full test command (checks still run: they catch what tests don't): "
      : "";
  return `  cost: ${note}${parts.join("; ")}${outside}`;
}

function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}
