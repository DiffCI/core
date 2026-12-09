import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { OUTCOME_SCHEMA, type OutcomeRecord } from "../../src/client/outcome-log.js";
import { estimateRunCost, formatRunCost, fullRunCost } from "../../src/client/run-cost.js";

function record(fields: Partial<OutcomeRecord>): OutcomeRecord {
  return {
    schema: OUTCOME_SCHEMA, produced_at: "2026-11-27T00:00:00.000Z", scope: "working-tree", base_sha: "a", tree_sha: "t",
    verification: "passed", selection: "full", tests_selected: 0, tests_available: 0, fallback_reasons: [], ...fields,
  };
}

// DentalPresence, 2026-11-27: the full suite takes 217s, a selection of heavy D1 files far longer.
const full = record({ tests_ms: 217_000, test_results: [{ file: "src/a.test.ts", status: "passed", ms: 100_000 }, { file: "src/b.test.ts", status: "passed", ms: 117_000 }] });
const heavy = record({ selection: "selected", tests_ms: 640_000, test_results: [{ file: "scripts/d1-x.test.ts", status: "passed", ms: 300_000 }, { file: "scripts/d1-y.test.ts", status: "passed", ms: 340_000 }] });

describe("estimateRunCost", () => {
  it("says a selection costs more than the full suite, and how much ran outside it", () => {
    const cost = estimateRunCost([full, heavy], ["src/a.test.ts"], ["scripts/d1-x.test.ts", "scripts/d1-y.test.ts"], 650_000)!;
    assert.deepEqual(cost, {
      selected_file_ms: 740_000, outside_suite_file_ms: 640_000, untimed_files: 0,
      full_file_ms: 217_000, full_wall_ms: 217_000, actual_wall_ms: 650_000, exceeds_full: true,
    });
    const line = formatRunCost(cost, 2)!;
    assert.match(line, /cost MORE than the full suite/);
    assert.match(line, /test time 740\.0s vs 217\.0s/);
    assert.match(line, /2 file\(s\) outside the full test command ran in addition to it \(640\.0s\)/);
  });

  it("reports a real saving without a warning", () => {
    const cost = estimateRunCost([full], ["src/a.test.ts"], [], 90_000)!;
    assert.equal(cost.exceeds_full, false);
    assert.equal(formatRunCost(cost, 0), "  cost: test time 100.0s vs 217.0s for the full suite; this run 90.0s vs 217.0s median full run");
  });

  it("counts untimed files instead of guessing them, as a lower bound", () => {
    const cost = estimateRunCost([full], ["src/a.test.ts", "src/new.test.ts"], [])!;
    assert.equal(cost.untimed_files, 1);
    assert.match(formatRunCost(cost, 0)!, /at least 100\.0s \(1 file\(s\) untimed\)/);
  });

  // DiffCI/core, 2026-11-29: passing full runs only from a 53-file suite (161s); the 127-file suite's full
  // runs took 716-896s but each had a failing test, so a 336s selection was flagged as costlier.
  it("compares against full runs of today's suite size, not a much smaller old suite", () => {
    const old = record({ tests_available: 53, tests_ms: 161_000 });
    assert.equal(estimateRunCost([old], [], [], 336_000, 127), undefined);
    const current = record({ tests_available: 125, tests_ms: 800_000 });
    const cost = estimateRunCost([old, current], [], [], 336_000, 127)!;
    assert.equal(cost.full_wall_ms, 800_000);
    assert.equal(cost.exceeds_full, false);
  });

  it("counts a failed full run that ran every suite file to completion", () => {
    const results = (n: number) => Array.from({ length: n }, (_, i) => ({ file: `tests/t${i}.test.ts`, status: i ? "passed" as const : "failed" as const, ms: 1 }));
    const fixture = { file: "../../Temp/diffci-ref-1/tests/runtime.test.js", status: "failed" as const, ms: 1 };
    const failedFull = record({ verification: "failed", exit_code: 1, tests_available: 126, tests_ms: 716_000, test_results: [...results(126), fixture] });
    const cost = estimateRunCost([failedFull], [], [], 336_000, 127)!;
    assert.equal(cost.full_wall_ms, 716_000);
    assert.equal(cost.full_file_ms, undefined, "summed file time stays with passing runs");
    assert.equal(cost.exceeds_full, false);
    // Stopped early (--fail-fast) or killed: too few suite results, or no exit code.
    const stopped = record({ verification: "failed", exit_code: 1, tests_available: 126, tests_ms: 30_000, test_results: [...results(10), fixture] });
    const killed = record({ verification: "failed", exit_code: null, tests_available: 126, tests_ms: 30_000, test_results: results(126) });
    assert.equal(estimateRunCost([stopped, killed], [], [], 336_000, 127), undefined);
  });

  it("ignores failed, reused and selected runs as the full baseline", () => {
    const records = [record({ verification: "failed", tests_ms: 5 }), record({ reused_from: "x", tests_ms: 5 }), heavy];
    assert.equal(estimateRunCost(records, ["src/a.test.ts"], [], 10), undefined);
  });

  // GitBook, 2026-12-03 (DiffCI/core#403): gate checks took ~55s, the whole full suite ~30s.
  it("says when analysis plus checks plus tests cost more than the full test command", () => {
    const quick = record({ tests_ms: 30_000, test_results: [{ file: "src/a.test.ts", status: "passed", ms: 5_000 }, { file: "src/b.test.ts", status: "passed", ms: 25_000 }] });
    const cost = estimateRunCost([quick], ["src/a.test.ts"], [], 5_000, undefined, { analysisMs: 1_000, checksMs: 55_000, testsMs: 5_000 })!;
    assert.equal(cost.exceeds_full, false);
    assert.equal(cost.verify_wall_ms, 61_000);
    assert.equal(cost.verify_exceeds_full, true);
    const line = formatRunCost(cost, 0)!;
    assert.match(line, /selection saved nothing overall/);
    assert.match(line, /verify total 61\.0s \(analysis 1\.0s, checks 55\.0s, tests 5\.0s\) vs 30\.0s for the full test command alone/);
  });

  it("reports verify's own time without a warning when it still beats the full command", () => {
    const slow = record({ tests_ms: 217_000, test_results: [{ file: "src/a.test.ts", status: "passed", ms: 100_000 }] });
    const cost = estimateRunCost([slow], ["src/a.test.ts"], [], 20_000, undefined, { checksMs: 10_000, testsMs: 20_000 })!;
    assert.equal(cost.verify_exceeds_full, false);
    assert.doesNotMatch(formatRunCost(cost, 0)!, /saved nothing/);
    assert.match(formatRunCost(cost, 0)!, /verify total 30\.0s \(checks 10\.0s, tests 20\.0s\) vs 217\.0s/);
  });

  // GitBook had no full run in its log: verify's own time must still be reported, with the baseline marked unknown.
  it("reports verify's own time when no full run is on record, and says the baseline is unknown", () => {
    const cost = estimateRunCost([], ["src/a.test.ts"], [], 5_000, 10, { analysisMs: 1_000, checksMs: 55_000, testsMs: 5_000 })!;
    assert.equal(cost.verify_wall_ms, 61_000);
    assert.equal(cost.full_wall_ms, undefined);
    assert.equal(cost.verify_exceeds_full, undefined);
    assert.equal(cost.exceeds_full, false);
    const line = formatRunCost(cost, 0)!;
    assert.match(line, /verify total 61\.0s \(analysis 1\.0s, checks 55\.0s, tests 5\.0s\)/);
    assert.match(line, /full test command's time is unknown/);
    assert.doesNotMatch(line, /MORE than|saved nothing/);
  });
});

// GitBook, 0.3.77 rerun (DiffCI/core#403): all 8 commits selected FULL, and the receipts had no cost block.
describe("fullRunCost", () => {
  it("compares analysis and checks against this FULL run's own tests, with an empty outcome log", () => {
    const cost = fullRunCost([], 10, { analysisMs: 2_000, checksMs: 51_000, testsMs: 28_000 }, 28_000);
    assert.equal(cost.full_wall_ms, 28_000);
    assert.equal(cost.full_from_this_run, true);
    assert.equal(cost.verify_wall_ms, 81_000);
    assert.equal(cost.verify_exceeds_full, true);
    assert.equal(cost.exceeds_full, false);
    assert.equal(formatRunCost(cost, 0), "  cost: selection was FULL and saved nothing; analysis and checks came on top of the full test command (checks still run: they catch what tests don't): "
      + "verify total 81.0s (analysis 2.0s, checks 51.0s, tests 28.0s) vs 28.0s for the full test command alone, which this FULL run ran (53.0s more)");
  });

  it("uses the outcome log's median when the FULL run stopped early", () => {
    const cost = fullRunCost([full], undefined, { checksMs: 4_000, testsMs: 1_000 }, undefined);
    assert.equal(cost.full_from_this_run, undefined);
    assert.equal(cost.full_wall_ms, 217_000);
    assert.equal(cost.verify_exceeds_full, false);
    assert.doesNotMatch(formatRunCost(cost, 0)!, /saved nothing/);
  });

  it("reports checks alone when no tests ran and no full run is known", () => {
    const cost = fullRunCost([], undefined, { analysisMs: 500, checksMs: 60_000, testsMs: 0 }, undefined);
    assert.equal(cost.verify_wall_ms, 60_500);
    assert.equal(cost.actual_wall_ms, undefined);
    assert.equal(cost.verify_exceeds_full, undefined);
    assert.ok(formatRunCost(cost, 0)!.includes("verify total 60.5s (analysis 0.5s, checks 60.0s); the full test command's time is unknown"));
  });
});
