import type { OutcomeRecord } from "./outcome-log.js";

/**
 * A commit range whose earlier part already passed (2026-12-11).
 *
 * WHY. Reuse needed the exact tree, so a range re-ran tests that had already passed on its own commits. Core's
 * releases showed it: the release commit passed in the pre-push hook, then the v0 tag push verified
 * old-v0..release, which named the same commits, and ran the whole suite again (15-30 minutes each, three times
 * a release). Any push of several commits that were each verified hit the same thing.
 *
 * WHAT. In base..head, the newest commit C (not head itself) whose tree has a passing run in the outcome log.
 * The current analysis of base..head and of C..head says which tests only base..C reaches: those are the ones
 * whose result cannot have changed since C. When that run on C's exact tree passed each of them, by per-file
 * results, by its selected tests, or as a full run of today's full command when base..head needs the full suite,
 * only C..head's tests run. Gate checks still run for the whole range. The analysis is the current CLI's, so the
 * earlier run's own selection and DiffCI version do not matter: it is evidence of which tests passed on which tree.
 */
export interface CoveredRange {
  /** The range's own base, and the commit whose earlier pass covers base..covered_to. */
  base_sha: string;
  covered_to: string;
  /** That pass: when it ran, and the DiffCI version that ran it. */
  by: string;
  diffci_version?: string;
  /** Tests base..head reaches that ran earlier on covered_to and are not run again. */
  tests_covered: number;
}

export interface RangeCommit {
  sha: string;
  tree: string;
}

/** The newest commit of the range (head excluded) with passing runs of its exact tree under this Node version. */
export function coveringCandidate(records: readonly OutcomeRecord[], commits: readonly RangeCommit[], nodeVersion: string): { commit: RangeCommit; runs: OutcomeRecord[] } | undefined {
  const passes = records.filter((run) => run.verification === "passed" && !run.reused_from && run.node_version === nodeVersion);
  for (const commit of commits) {
    const runs = passes.filter((run) => run.tree_sha === commit.tree);
    if (runs.length) return { commit, runs: runs.reverse() };
  }
  return undefined;
}

/** Test files a passing run is known to have passed, or "full" when it ran a full command. */
function passedTests(run: OutcomeRecord): Set<string> {
  const passed = new Set<string>([...(run.selected_tests ?? []), ...(run.outside_suite_tests ?? [])]);
  for (const result of run.test_results ?? []) if (result.status === "passed") passed.add(result.file);
  return passed;
}

/**
 * Whether one earlier pass covers `need`: "all" when base..head needs the full suite (then only a full run of
 * `fullCommand` will do), or the test files only base..C reaches.
 */
export function coversNeed(run: OutcomeRecord, need: readonly string[] | "all", fullCommand: string | undefined): boolean {
  if (need === "all") {
    return run.selection === "full" && run.command !== undefined && fullCommand !== undefined && fullCommand !== ""
      && ` && ${run.command} && `.includes(` && ${fullCommand} && `);
  }
  const passed = passedTests(run);
  return need.every((test) => passed.has(test));
}

/** Tests base..head selects that C..head does not: they changed in base..C only. */
export function testsOnlyBefore(fullSelected: readonly string[], tailSelected: readonly string[]): string[] {
  const tail = new Set(tailSelected);
  return fullSelected.filter((test) => !tail.has(test));
}

/** The clause verify adds to its reason. */
export function coveredRangeNote(covered: CoveredRange): string {
  return `${covered.tests_covered} test file(s) only ${covered.base_sha.slice(0, 12)}..${covered.covered_to.slice(0, 12)} reaches passed on ${covered.covered_to.slice(0, 12)}'s exact tree at ${covered.by}${covered.diffci_version ? ` (DiffCI ${covered.diffci_version})` : ""} and were not run again (--no-reuse runs them)`;
}
