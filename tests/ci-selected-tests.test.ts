import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
// @ts-expect-error plain ESM script without type declarations
import { decide, notSelected, shardArgs, testMatrix } from "../scripts/ci-selected-tests.mjs";

const always = () => true;
const tests = (files: unknown) => JSON.stringify(files);

describe("Core CI selected tests", () => {
  it("runs everything without a plan, on any fallback, and on a bad list", () => {
    assert.deepEqual(decide({}, always), { mode: "full", reason: "no DiffCI plan for this run" });
    assert.equal(decide({ DIFFCI_FULL: "true", DIFFCI_REASON: "CI configuration changed" }, always).reason, "CI configuration changed");
    assert.equal(decide({ DIFFCI_FULL: "False", DIFFCI_TESTS: tests([]) }, always).mode, "full");
    // impact.mjs leaves the list empty, not "[]", when it is too large or redacted.
    assert.equal(decide({ DIFFCI_FULL: "false", DIFFCI_TESTS: "" }, always).mode, "full");
    assert.equal(decide({ DIFFCI_FULL: "false", DIFFCI_TESTS: "{}" }, always).mode, "full");
    assert.equal(decide({ DIFFCI_FULL: "false", DIFFCI_TESTS: tests([1]) }, always).mode, "full");
  });

  it("runs everything when a selected path is unexpected or missing", () => {
    for (const file of ["src/analyze.ts", "tests/../src/x.test.ts", "/tests/a.test.ts", "tests\\a.test.ts", "tests/a.test.js"]) {
      assert.equal(decide({ DIFFCI_FULL: "false", DIFFCI_TESTS: tests([file]) }, always).mode, "full", file);
    }
    assert.equal(decide({ DIFFCI_FULL: "false", DIFFCI_TESTS: tests(["tests/gone.test.ts"]) }, () => false).mode, "full");
  });

  it("narrows to root test files and leaves CLI package tests to their own job", () => {
    const decision = decide(
      { DIFFCI_FULL: "false", DIFFCI_TESTS: tests(["tests/analyze.test.ts", "tests/repo/x.test.ts", "packages/diffci-cli/tests/y.test.ts"]) },
      always,
    );
    assert.deepEqual(decision, {
      mode: "selected",
      files: ["tests/analyze.test.ts", "tests/repo/x.test.ts"],
      skipped: ["packages/diffci-cli/tests/y.test.ts"],
    });
    assert.deepEqual(decide({ DIFFCI_FULL: "false", DIFFCI_TESTS: "[]" }, always), { mode: "selected", files: [], skipped: [] });
  });

  it("splits every test into the selected ones and the rest", () => {
    const listing = ["a.test.ts", "repo", "repo\\b.test.ts", "repo/c.test.ts", "repo/helper.ts"];
    assert.deepEqual(notSelected(["tests/a.test.ts"], listing), ["tests/repo/b.test.ts", "tests/repo/c.test.ts"]);
    assert.deepEqual(notSelected([], listing).length, 3);
  });

  it("keeps the full suite glob in step with npm test", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const script = readFileSync(new URL("../scripts/ci-selected-tests.mjs", import.meta.url), "utf8");
    assert.equal(pkg.scripts.test, 'tsx --test "tests/**/*.test.ts"');
    assert.match(script, /args = \['tests\/\*\*\/\*\.test\.ts'\]/);
  });

  it("is wired into Core CI with a nightly full run", () => {
    // Windows checkouts may use CRLF.
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    assert.match(ci, /run: node scripts\/ci-selected-tests\.mjs/);
    assert.match(ci, /CI_EVERY_TEST: \$\{\{ matrix\.os == 'ubuntu-26\.04' && '1' \|\| '' \}\}/, "Linux runs every test");
    assert.match(ci, /schedule:\n\s+- cron:/);
    assert.doesNotMatch(ci, /^\s+- run: npm test$/m);
  });
});

describe("Core CI test shards", () => {
  it("passes a valid shard to node and rejects a malformed one instead of skipping files", () => {
    assert.deepEqual(shardArgs({}), []);
    assert.deepEqual(shardArgs({ CI_TEST_SHARD: "" }), []);
    assert.deepEqual(shardArgs({ CI_TEST_SHARD: "2/3" }), ["--test-shard=2/3"]);
    for (const bad of ["0/3", "4/3", "2-3", "two/3", "1/3 "]) assert.throws(() => shardArgs({ CI_TEST_SHARD: bad }), /CI_TEST_SHARD/);
  });
});

describe("Core CI test jobs", () => {
  type Job = { os: string; node: number; shard: number; shards: number };
  type Decision = { mode: string; files?: string[]; skipped?: string[]; reason?: string };
  const matrix = (decision: Decision, total: number): Job[] => testMatrix(decision, total);
  const files = (count: number) => ({ mode: "selected", files: Array.from({ length: count }, (_, index) => `tests/${index}.test.ts`), skipped: [] });
  const windows = (decision: Decision) => matrix(decision, 210).filter((job) => job.os === "windows-latest");

  it("starts one Windows job per Node version for a small selection and three for a large one", () => {
    assert.deepEqual([0, 1, 70, 71, 140, 141, 210].map((count) => windows(files(count)).length), [2, 2, 2, 4, 4, 6, 6]);
    assert.equal(windows({ mode: "full", reason: "unsure" }).length, 6);
    assert.ok(matrix(files(1), 0).length === 10, "an unreadable listing keeps every job");
  });

  it("covers every shard of every entry, and always all of Linux", () => {
    for (const count of [0, 50, 100, 210]) {
      const jobs = matrix(files(count), 210);
      for (const [os, node] of [["ubuntu-26.04", 22], ["ubuntu-26.04", 24], ["windows-latest", 22], ["windows-latest", 26]]) {
        const entry = jobs.filter((job) => job.os === os && job.node === node);
        assert.deepEqual(entry.map((job) => job.shard), Array.from({ length: entry[0]!.shards }, (_, index) => index + 1));
        if (os === "ubuntu-26.04") assert.equal(entry.length, 2);
      }
    }
  });

  it("falls back to the full matrix in ci.yml", () => {
    const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    const fallback = /needs\.plan\.outputs\.matrix \|\| '([^']+)'/.exec(ci);
    assert.deepEqual(JSON.parse(fallback![1]!), matrix({ mode: "full", reason: "" }, 210));
  });
});
