// SPDX-License-Identifier: MIT
// The gate that replays real commits (scripts/selection-regression.mjs). The replay itself runs in its own workflow;
// these tests cover what counts as a regression and that the baseline cannot be loosened without a reason.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
// @ts-expect-error plain ESM script without type declarations
import { acceptResults, comparePlan, packTests, planOf, shardMatrix, workspaceLinks } from "../scripts/selection-regression.mjs";

interface Commit { sha: string; base: string; edit?: { path: string; start: number; before: string; after: string }; mustRun?: string[]; tests?: string; mode: string; selected: number; total: number; because?: string }
const baseline: { repositories: { repo: string; branch: string; prepare?: string[]; commits: Commit[] }[] } = JSON.parse(readFileSync("scripts/selection-baseline.json", "utf8"));
const plan = (mode: string, selected: number, total = 100) => ({ mode, selected, total, tests: [] as string[], reasons: [] });
const counted = (mode: string, selected: number) => ({ mode, selected, total: 100 });
const selects = (...tests: string[]) => ({ ...plan("SELECTIVE", tests.length), tests });
const recordedAs = (...tests: string[]) => ({ mode: "SELECTIVE", selected: tests.length, total: 100, tests: packTests(tests) });

test("a commit that stops narrowing is a regression", () => {
  assert.equal(comparePlan(plan("SELECTIVE", 4), plan("FULL", 100)).verdict, "worse");
  assert.equal(comparePlan(plan("FULL", 100), plan("FULL", 120)).verdict, "same");
  assert.equal(comparePlan(plan("FULL", 100), plan("SELECTIVE", 4)).verdict, "narrower");
});

test("a few more tests are allowed, clearly more are a regression", () => {
  assert.equal(comparePlan(counted("SELECTIVE", 4), plan("SELECTIVE", 9)).verdict, "same");
  assert.equal(comparePlan(counted("SELECTIVE", 4), plan("SELECTIVE", 10)).verdict, "worse");
  assert.equal(comparePlan(counted("SELECTIVE", 1000), plan("SELECTIVE", 1100)).verdict, "same");
  assert.equal(comparePlan(counted("SELECTIVE", 1000), plan("SELECTIVE", 1101)).verdict, "worse");
  assert.equal(comparePlan(counted("SELECTIVE", 1000), plan("SELECTIVE", 999)).verdict, "narrower");
});

test("an observation that fails is a regression, never a pass", () => {
  for (const report of [undefined, { status: "ERROR", reason: "crashed" }, { status: "REFUSED", reason: "no project" }]) {
    assert.equal(comparePlan(plan("FULL", 100), planOf(report)).verdict, "worse");
  }
});

test("a full plan counts every test and keeps its reasons", () => {
  const result = { mode: "FULL", selectedTests: ["a.test.ts"], totalTestCount: 7, fallbackReasons: ["unresolved import"] };
  assert.deepEqual(planOf({ status: "OBSERVED", result }), { mode: "FULL", selected: 7, total: 7, tests: [], reasons: ["unresolved import"] });
});

test("a worse plan enters the baseline only with a reason", () => {
  const recorded = { repositories: [{ repo: "o/r", branch: "main", commits: [{ sha: "a".repeat(40), base: "b".repeat(40), mode: "SELECTIVE", selected: 4, total: 100 }] }] };
  const results = [{ repo: "o/r", sha: "a".repeat(40), plan: plan("FULL", 100) }];
  assert.throws(() => acceptResults(recorded, results), /was narrowed, now runs everything/);
  const [commit] = acceptResults(recorded, results, "the old plan missed a test").repositories[0].commits;
  assert.equal(commit.mode, "FULL");
  assert.equal(commit.because, "the old plan missed a test");
  assert.throws(() => acceptResults(recorded, [{ ...results[0], plan: plan("FAILED", 0) }], "any"), /cannot be a baseline/);
});

test("a dropped test fails the check, even when as many others are selected", () => {
  const recorded = recordedAs("a.test.ts", "b.test.ts");
  assert.equal(comparePlan(recorded, selects("a.test.ts", "b.test.ts")).verdict, "same");
  assert.equal(comparePlan(recorded, selects("a.test.ts", "b.test.ts", "c.test.ts")).verdict, "same");
  assert.equal(comparePlan(recorded, selects("a.test.ts", "c.test.ts")).verdict, "narrower");
  assert.match(comparePlan(recorded, selects("a.test.ts", "c.test.ts")).why, /leaves out 1 tests it used to select/);
});

test("dropped tests enter the baseline only with a reason", () => {
  const sha = "a".repeat(40), target = { repo: "o/r", branch: "main", commits: [{ sha, base: "b".repeat(40), ...recordedAs("a.test.ts", "b.test.ts") }] };
  const results = [{ repo: "o/r", sha, plan: selects("a.test.ts") }];
  assert.throws(() => acceptResults({ repositories: [target] }, results), /leaves out 1 tests/);
  const [commit] = acceptResults({ repositories: [target] }, results, "b only reads a type").repositories[0].commits;
  assert.equal(commit.because, "b only reads a type");
  assert.equal(commit.tests, packTests(["a.test.ts"]));
});

test("a test that fails on a known bug can never be left out", () => {
  const sha = "a".repeat(40), edit = { path: "src/a.ts", start: 0, before: "x", after: "y" };
  const bug = { sha, base: sha, edit, mustRun: ["a.test.ts"], ...recordedAs("a.test.ts", "b.test.ts") };
  assert.equal(comparePlan(bug, selects("b.test.ts")).verdict, "missed");
  assert.equal(comparePlan({ ...bug, mode: "FULL" }, selects("b.test.ts")).verdict, "missed");
  assert.equal(comparePlan(bug, selects("a.test.ts", "b.test.ts")).verdict, "same");
  const other = { ...bug, edit: { ...edit, path: "src/b.ts" }, mustRun: ["b.test.ts"] };
  const baselineOf = { repositories: [{ repo: "o/r", branch: "main", commits: [bug, other] }] };
  assert.throws(() => acceptResults(baselineOf, [{ repo: "o/r", sha, edit, plan: selects("b.test.ts") }], "any reason"), /cannot be a baseline/);
  // Two bugs on one commit keep their own plans.
  const [first, second] = acceptResults(baselineOf, [{ repo: "o/r", sha, edit, plan: selects("a.test.ts") }], "checked").repositories[0].commits;
  assert.deepEqual([first.selected, second.selected], [1, 2]);
  assert.deepEqual(first.mustRun, ["a.test.ts"]);
});

test("every narrowed plan records its tests, and every known bug names what it breaks", () => {
  for (const { repo, commits } of baseline.repositories) for (const { sha, mode, selected, tests, edit, mustRun } of commits) {
    if (mode === "SELECTIVE") assert.equal(tests?.length, selected * 8, `${repo} ${sha}`);
    if (edit) assert.ok(mustRun?.length, `${repo} ${edit.path}`);
  }
});

test("every recorded full run says why it is right", () => {
  const silent = baseline.repositories.flatMap(({ repo, commits }) => commits.filter(({ mode, because }) => mode === "FULL" && !because).map(({ sha }) => `${repo} ${sha}`));
  assert.deepEqual(silent, []);
});

test("only the root's workspace packages are linked", () => {
  const manifests = [{ name: "root", folder: "" }, { name: "@o/shell", folder: "packages/shell" }, { name: "@o/unused", folder: "packages/unused" }];
  const root = { dependencies: { "@o/shell": "workspace:*", "@o/gone": "workspace:*", react: "^19.0.0" } };
  assert.deepEqual(workspaceLinks(root, manifests), [{ name: "@o/shell", folder: "packages/shell" }]);
});

test("preparing a target only downloads modules", () => {
  const allowed = ["go mod download", "cargo fetch"];
  for (const { repo, prepare } of baseline.repositories) if (prepare) assert.ok(allowed.includes(prepare.join(" ")), repo);
});

test("the publishing workflow needs the selection check", () => {
  assert.match(readFileSync(".github/workflows/release-cli.yml", "utf8"), /publish:\r?\n(?:.*\r?\n)*?\s+needs: \[[^\]]*require-selection-check/);
});

test("the shards cover every pinned commit", () => {
  const matrix: { repo: string; shard: string }[] = shardMatrix(baseline);
  for (const { repo, commits } of baseline.repositories) {
    const shards = matrix.filter((entry) => entry.repo === repo);
    assert.ok(shards.length >= 1 && commits.length <= shards.length * 4, repo);
    for (const { sha, base } of commits) assert.match(`${sha} ${base}`, /^[0-9a-f]{40} [0-9a-f]{40}$/);
  }
});
