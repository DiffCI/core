import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { appendOutcome, outcomeLogPath, outcomeRecord, readOutcomes, reusablePass, treeCover, summarizeOutcomes, verifyStreak, type OutcomeRecord, type ReuseQuery } from "../../src/client/outcome-log.js";
import type { VerificationReport } from "../../src/client/verify.js";

function report(fields: Partial<VerificationReport> & { tree: string; failing?: string[]; wallMs?: number }): VerificationReport {
  const { tree, failing, wallMs = 1000, ...rest } = fields;
  return {
    schema: "diffci.verification.v1", schema_version: "1", produced_at: new Date().toISOString(), diffci_version: "test",
    scope: "working-tree", verification: "passed", safe_to_continue: true, reason: "", changed_files: 1,
    tests_available: 4, tests_selected: 1, selection: "selected",
    execution: { command: "node --test", exitCode: rest.verification === "failed" ? 1 : 0, signal: null, timedOut: false, startedAt: "", finishedAt: "", wallMs, stdoutTail: "", stderrTail: "", ...(failing ? { failingTests: failing } : {}) },
    snapshot: { base_sha: "b".repeat(40), before_tree_sha: tree, unchanged: true },
    analysis: { status: "OBSERVED", fallback_reasons: [] }, required_actions: [],
    ...rest,
  };
}

test("verify runs are appended inside .git and summarised, with possible misses", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-outcomes-"));
  try {
    execFileSync("git", ["init", "--quiet"], { cwd: dir });
    const path = outcomeLogPath(dir)!;
    assert.match(path.replaceAll("\\", "/"), /\/\.git\/diffci\/outcomes\.jsonl$/);

    assert.equal(appendOutcome(dir, report({ tree: "t1" }), { DIFFCI_OUTCOME_LOG: "0" }), undefined, "opting out writes nothing");
    assert.equal(existsSync(path), false);

    appendOutcome(dir, report({ tree: "t1", selected_tests: ["a.test.js"], selection_reasons: { "a.test.js": { reason: "DEPENDENCY", changed_file: "a.js" } }, wallMs: 2000 }), { CLAUDECODE: "1" });
    appendFileSync(path, "not json\n");
    appendOutcome(dir, report({ tree: "t1", selection: "full", tests_selected: 4, verification: "failed", safe_to_continue: false, failing: ["b fails"], wallMs: 9000,
      analysis: { status: "OBSERVED", fallback_reasons: ["Unknown changed file: x.cfg"] } }), {});
    appendOutcome(dir, report({ tree: "t2", selection: "full", tests_selected: 4, verification: "failed", safe_to_continue: false }), {});

    const records = readOutcomes(path);
    assert.equal(records.length, 3, "the malformed line is skipped");
    assert.deepEqual(records[0]!.selection_reasons, { "a.test.js": { reason: "DEPENDENCY", changed_file: "a.js" } });
    assert.equal(records[0]!.agent, "claude");

    const summary = summarizeOutcomes(records);
    assert.equal(summary.runs, 3);
    assert.equal(summary.selected, 1);
    assert.equal(summary.full, 2);
    assert.equal(summary.median_selected_ms, 2000);
    assert.deepEqual(summary.top_fallback_reasons, [{ reason: "Unknown changed file: x.cfg", runs: 1 }]);
    // Only t1 had a passing selected run before its failing full run; t2 never ran selected.
    assert.equal(summary.possible_misses.length, 1);
    assert.equal(summary.possible_misses[0]!.tree_sha, "t1");
    assert.deepEqual(summary.possible_misses[0]!.failing_tests, ["b fails"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reuses only a covering pass of the same tree under the same Node version", () => {
  const run = (fields: Partial<OutcomeRecord>): OutcomeRecord => ({
    schema: "diffci.outcome.v1", produced_at: "2026-11-06T00:00:00.000Z", diffci_version: "1.0.0", node_version: "24.0.0",
    scope: "working-tree", base_sha: "b", tree_sha: "t1", verification: "passed", selection: "full", tests_selected: 3, tests_available: 3,
    fallback_reasons: [], command: "npm test", ...fields,
  });
  const query: ReuseQuery = {
    tree_sha: "t1", diffci_version: "1.0.0", node_version: "24.0.0", selection: "selected", selected_tests: ["a.test.js"],
    command: "node --test a.test.js", full_command: "npm test", checks: [],
  };
  assert.equal(reusablePass([run({})], query)?.command, "npm test", "a full pass covers any selection");
  assert.equal(reusablePass([run({ tree_sha: "t2" })], query), undefined, "another tree");
  assert.equal(reusablePass([run({ verification: "failed" })], query), undefined, "failures are never reused");
  assert.equal(reusablePass([run({ node_version: "22.0.0" })], query), undefined, "another Node version");
  assert.ok(reusablePass([run({ diffci_version: "0.9.0" })], query), "another DiffCI version: this run decided what must run");
  assert.equal(reusablePass([run({ command: "npm run test:all" })], query), undefined, "another full command");
  assert.equal(reusablePass([run({ reused_from: "2026-11-05T00:00:00.000Z" })], query), undefined, "a reused run is not a source");

  const selected = (tests: string[]) => run({ selection: "selected", selected_tests: tests, command: `node --test ${tests.join(" ")}` });
  assert.ok(reusablePass([selected(["a.test.js", "b.test.js"])], query), "a selected pass covering every selected test");
  assert.equal(reusablePass([selected(["b.test.js"])], query), undefined, "a selected pass missing one");
  assert.equal(reusablePass([selected(["a.test.js"])], { ...query, selection: "full", command: "npm test" }), undefined, "a selection never covers a full run");

  const lint = { id: "lint", command: "eslint src/a.js" };
  const withChecks = { ...query, checks: [lint] };
  assert.equal(reusablePass([run({})], withChecks), undefined, "a check this run would execute must have passed");
  assert.equal(reusablePass([run({ checks: [{ id: "lint", decision: "NARROWED", status: "passed", command: "eslint src/b.js" }] })], withChecks), undefined, "narrowed to other files");
  assert.ok(reusablePass([run({ checks: [{ id: "lint", decision: "NARROWED", status: "passed", command: "eslint src/a.js" }] })], withChecks));
  assert.equal(reusablePass([run({}), run({ produced_at: "2026-11-06T01:00:00.000Z" })], query)?.produced_at, "2026-11-06T01:00:00.000Z", "the newest pass");

  // 2026-11-26: a selection with an affected test outside the full suite was never reused, so the pre-push
  // hook reran a whole selection the agent had passed on the same tree a few minutes earlier.
  const withOutside = { ...query, outside_tests: ["tools/x.test.ts"] };
  assert.ok(reusablePass([run({ ...selected(["a.test.js"]), outside_suite_tests: ["tools/x.test.ts"] })], withOutside), "a selected pass that also ran the outside-suite test");
  assert.equal(reusablePass([selected(["a.test.js"])], withOutside), undefined, "a pass that did not run it");
  assert.equal(reusablePass([run({})], withOutside), undefined, "a full run never runs tests outside the full suite");

  // 2026-12-12: the passes of one tree count together. Core's v0 push reran all 142 files after a full pass
  // of the same tree, because four CLI tests outside the full command had run in a different pass or none.
  const outsidePass = run({ ...selected([]), produced_at: "2026-11-06T02:00:00.000Z", outside_suite_tests: ["tools/x.test.ts"] });
  assert.equal(reusablePass([run({}), outsidePass], withOutside)?.command, "npm test", "the suite from one pass, the outside test from another");
  const lintPass = run({ ...selected([]), checks: [{ id: "lint", decision: "RUN", status: "passed", command: "eslint src/a.js" }] });
  assert.ok(reusablePass([run({}), lintPass], withChecks), "a check another pass of the tree passed");
  assert.equal(reusablePass([run({ tree_sha: "t2", outside_suite_tests: ["tools/x.test.ts"] }), run({})], withOutside), undefined, "another tree's pass covers nothing");
  const partial = treeCover([run({})], { ...withOutside, outside_tests: ["tools/x.test.ts", "tools/y.test.ts"], checks: [lint] });
  assert.equal(partial?.main.command, "npm test");
  assert.deepEqual(partial?.uncoveredOutside, ["tools/x.test.ts", "tools/y.test.ts"], "what is left to run");
  assert.deepEqual(partial?.uncoveredChecks, [lint]);
  assert.equal(treeCover([selected(["b.test.js"]), outsidePass], withOutside), undefined, "no pass covers the suite: nothing is covered");

  // 2026-11-27: a full run records its first pass before the suite; the next run asks about the suite alone.
  const firstPass = run({ command: "node --test a.test.js && npm test" });
  assert.ok(reusablePass([firstPass], { ...query, selection: "full", command: "npm test" }), "a full pass that ran a first pass first");
  assert.ok(reusablePass([firstPass], query), "covers a selection through the full command it ran");
  assert.equal(reusablePass([run({ command: "npm test:all" })], { ...query, selection: "full", command: "npm test" }), undefined, "a longer command is not the same command");
  assert.equal(reusablePass([run({ command: "npm test && npm run e2e" })], { ...query, selection: "full", command: "npm run e2e && npm test" }), undefined, "parts in another order");
});

test("outside a Git repository there is no log and nothing is written", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-outcomes-nogit-"));
  try {
    assert.equal(outcomeLogPath(dir), undefined);
    assert.equal(appendOutcome(dir, report({ tree: "t" }), {}), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyStreak counts failed runs on the same base since its last pass, within a day", () => {
  const run = (base: string, verification: OutcomeRecord["verification"], at: string) =>
    ({ base_sha: base, verification, produced_at: at }) as OutcomeRecord;
  const now = { base_sha: "b", produced_at: "2026-11-23T12:00:00.000Z" };
  assert.deepEqual(verifyStreak([], now), { failedBefore: 0 });
  // An older pass ends the streak; blocked runs and other bases are passed over.
  assert.deepEqual(verifyStreak([
    run("b", "failed", "2026-11-23T09:00:00.000Z"),
    run("b", "passed", "2026-11-23T10:00:00.000Z"),
    run("b", "failed", "2026-11-23T11:00:00.000Z"),
    run("other", "failed", "2026-11-23T11:10:00.000Z"),
    run("b", "blocked", "2026-11-23T11:20:00.000Z"),
    run("b", "failed", "2026-11-23T11:50:00.000Z"),
  ], now), { failedBefore: 2, sinceFirstFailureSeconds: 3600 });
  // Failures older than a day are not this change.
  assert.deepEqual(verifyStreak([run("b", "failed", "2026-11-22T11:59:59.000Z")], now), { failedBefore: 0 });
  // A pass straight after a pass is no recovery.
  assert.deepEqual(verifyStreak([run("b", "passed", "2026-11-23T11:00:00.000Z")], now), { failedBefore: 0 });
});

test("a blocked run records why, and other runs do not", () => {
  const report = (verification: VerificationReport["verification"]) => ({
    produced_at: "2026-11-23T12:00:00.000Z", scope: "commit-range", verification, reason: "HEAD moved while verification was running",
    selection: "none", tests_selected: 0, tests_available: 0, snapshot: { base_sha: "b", before_tree_sha: "t" },
    analysis: { status: "not_needed", fallback_reasons: [] },
  }) as unknown as VerificationReport;
  assert.equal(outcomeRecord(report("blocked")).reason, "HEAD moved while verification was running");
  assert.equal(outcomeRecord(report("passed")).reason, undefined);
  assert.equal(outcomeRecord(report("failed")).reason, undefined);
});
