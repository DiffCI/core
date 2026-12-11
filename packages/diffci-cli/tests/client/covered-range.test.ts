import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { coveredRangeNote, coveringCandidate, coversNeed, testsOnlyBefore } from "../../src/client/covered-range.js";
import type { OutcomeRecord } from "../../src/client/outcome-log.js";

function run(fields: Partial<OutcomeRecord>): OutcomeRecord {
  return {
    schema: "diffci.outcome.v1", produced_at: "2026-12-11T10:00:00.000Z", diffci_version: "0.3.88", node_version: "24.0.0",
    scope: "commit-range", base_sha: "b", tree_sha: "t-c", verification: "passed", selection: "selected", tests_selected: 2, tests_available: 10,
    selected_tests: ["a.test.ts", "b.test.ts"], fallback_reasons: [], ...fields,
  };
}

// Newest first, head excluded, as `git log base..head` minus head.
const commits = [{ sha: "c2", tree: "t-c2" }, { sha: "c", tree: "t-c" }];

describe("coveringCandidate", () => {
  it("takes the newest commit of the range with a pass of its exact tree", () => {
    const found = coveringCandidate([run({}), run({ tree_sha: "t-c2", produced_at: "2026-12-11T11:00:00.000Z" })], commits, "24.0.0");
    assert.equal(found?.commit.sha, "c2");
  });

  it("ignores failures, reused runs and other Node versions, but not other DiffCI versions", () => {
    assert.equal(coveringCandidate([run({ verification: "failed" })], commits, "24.0.0"), undefined);
    assert.equal(coveringCandidate([run({ reused_from: "2026-12-10T00:00:00.000Z" })], commits, "24.0.0"), undefined);
    assert.equal(coveringCandidate([run({ node_version: "22.0.0" })], commits, "24.0.0"), undefined);
    assert.equal(coveringCandidate([run({ diffci_version: "0.3.70" })], commits, "24.0.0")?.commit.sha, "c");
  });
});

describe("coversNeed", () => {
  it("covers tests the earlier run selected or reported passing", () => {
    assert.ok(coversNeed(run({}), ["a.test.ts"], "npm test"));
    assert.ok(coversNeed(run({ selected_tests: [], test_results: [{ file: "c.test.ts", status: "passed" }] }), ["c.test.ts"], "npm test"));
    assert.equal(coversNeed(run({}), ["a.test.ts", "z.test.ts"], "npm test"), false, "one test it never ran");
    assert.equal(coversNeed(run({ selected_tests: [], test_results: [{ file: "c.test.ts", status: "failed" }] }), ["c.test.ts"], "npm test"), false);
  });

  it("needs a full run of today's full command when the range needs the full suite", () => {
    assert.ok(coversNeed(run({ selection: "full", command: "node --test a.test.ts && npm test" }), "all", "npm test"));
    assert.equal(coversNeed(run({ selection: "full", command: "npm run test:all" }), "all", "npm test"), false);
    assert.equal(coversNeed(run({}), "all", "npm test"), false, "a selection never covers the full suite");
  });
});

describe("testsOnlyBefore", () => {
  it("is what base..head selects and C..head does not", () => {
    assert.deepEqual(testsOnlyBefore(["a.test.ts", "b.test.ts", "c.test.ts"], ["c.test.ts"]), ["a.test.ts", "b.test.ts"]);
  });
});

describe("coveredRangeNote", () => {
  it("says what was not rerun, where it passed, and how to run it anyway", () => {
    const note = coveredRangeNote({ base_sha: "1".repeat(40), covered_to: "2".repeat(40), by: "2026-12-11T10:00:00.000Z", diffci_version: "0.3.88", tests_covered: 108 });
    assert.match(note, /^108 test file\(s\) only 111111111111\.\.222222222222 reaches passed on 222222222222's exact tree at 2026-12-11T10:00:00\.000Z \(DiffCI 0\.3\.88\) and were not run again \(--no-reuse runs them\)$/);
  });
});
