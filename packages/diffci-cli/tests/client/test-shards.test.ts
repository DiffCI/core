import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { subsetCommand } from "../../src/client/command-batches.js";
import type { OutcomeRecord } from "../../src/client/outcome-log.js";
import { assignShards, parseShard, planShards, readTimings, shardGithubOutput, TIMINGS_SCHEMA, timingsFromOutcomes } from "../../src/client/test-shards.js";

test("parses i/N and rejects anything else", () => {
  assert.deepEqual(parseShard("2/3"), { index: 2, total: 3 });
  for (const value of ["0/3", "4/3", "1/0", "a/b", "1-3", "1/"]) assert.equal(parseShard(value), undefined, value);
});

test("every test lands in exactly one shard, the same way every time", () => {
  const tests = Array.from({ length: 23 }, (_, index) => `t${String(index).padStart(2, "0")}.test.js`);
  const shards = assignShards(tests, 4);
  assert.deepEqual(shards.flat().sort(), tests);
  assert.deepEqual(assignShards([...tests].reverse(), 4).map((shard) => [...shard].sort()), shards.map((shard) => [...shard].sort()), "input order does not change the split");
  assert.ok(shards.every((shard) => shard.length === 5 || shard.length === 6), "equal weights split by count");
  assert.deepEqual(assignShards(["a.test.js"], 3), [["a.test.js"], [], []]);
});

test("balances by timings, longest first", () => {
  const timings = { schema: TIMINGS_SCHEMA, files: { "slow.test.js": 100, "a.test.js": 40, "b.test.js": 30, "c.test.js": 30 } };
  assert.deepEqual(assignShards(["a.test.js", "b.test.js", "c.test.js", "slow.test.js"], 2, timings), [["slow.test.js"], ["a.test.js", "b.test.js", "c.test.js"]]);
  // A file without a timing weighs the median known one.
  const partial = { schema: TIMINGS_SCHEMA, files: { "a.test.js": 10, "b.test.js": 50, "c.test.js": 90 } };
  assert.deepEqual(assignShards(["a.test.js", "b.test.js", "c.test.js", "new.test.js"], 2, partial), [["a.test.js", "c.test.js"], ["b.test.js", "new.test.js"]]);
});

test("timings are each file's median of its last five durations", () => {
  const run = (ms: number[]): OutcomeRecord => ({
    schema: "diffci.outcome.v1", produced_at: "", scope: "working-tree", base_sha: "b", tree_sha: "t", verification: "passed",
    selection: "full", tests_selected: 1, tests_available: 1, fallback_reasons: [],
    test_results: [{ file: "a.test.js", status: "passed", ms: ms[0] }, { file: "b.test.js", status: "passed", ...(ms[1] !== undefined ? { ms: ms[1] } : {}) }],
  });
  const timings = timingsFromOutcomes([run([1000]), run([10, 5]), run([20]), run([30]), run([40]), run([50, 7])]);
  assert.deepEqual(timings, { schema: TIMINGS_SCHEMA, files: { "a.test.js": 30, "b.test.js": 7 } });
});

test("reads only a valid timings file", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-timings-"));
  try {
    const path = join(dir, "timings.json");
    writeFileSync(path, JSON.stringify({ schema: TIMINGS_SCHEMA, files: { "a.test.js": 12 } }));
    assert.deepEqual(readTimings(path).files, { "a.test.js": 12 });
    writeFileSync(path, JSON.stringify({ files: { "a.test.js": "12" } }));
    assert.throws(() => readTimings(path), /not a diffci\.timings\.v1 file/);
    assert.throws(() => readTimings(join(dir, "missing.json")), /could not read timings file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cuts a command down to the shard's paths, or says it cannot", () => {
  const paths = ["a.test.js", "b.test.js", "c.test.js"];
  assert.equal(subsetCommand("node --test a.test.js b.test.js c.test.js", paths, new Set(["c.test.js", "a.test.js"])), "node --test a.test.js c.test.js");
  assert.equal(subsetCommand("node --test a.test.js b.test.js", paths, new Set(["c.test.js"])), null);
  assert.equal(subsetCommand("npm test", paths, new Set(["a.test.js"])), undefined);
});

const names = (count: number) => Array.from({ length: count }, (_, index) => `t${index}.test.js`);
const selected = (count: number, available = 60) => ({ selection: "selected" as const, reason: "", tests_available: available, splittable: names(count) });

test("plans jobs in proportion to the selection's share of the suite", () => {
  const counts = [0, 1, 2, 10, 11, 20, 21, 59, 60].map((count) => planShards(6, selected(count)).shards);
  assert.deepEqual(counts, [1, 1, 1, 1, 2, 2, 3, 6, 6]);
  assert.equal(planShards(6, selected(3, 3)).shards, 3, "never more jobs than files");
  assert.equal(planShards(1, selected(60)).shards, 1);
  assert.match(planShards(6, selected(11)).reason, /11 of 60 test files/);
});

test("no planned job gets more files than a job of the whole suite split the same way", () => {
  for (let max = 1; max <= 8; max += 1) for (let count = 1; count <= 60; count += 1) {
    const { shards } = planShards(max, selected(count));
    const split = assignShards(names(count), shards);
    assert.deepEqual(split.flat().sort(), names(count).sort(), "every file runs in exactly one job");
    assert.ok(Math.max(...split.map((files) => files.length)) <= Math.ceil(60 / max), `${count} files, ${max} jobs`);
  }
});

test("plans by time when timings are given", () => {
  const timings = { schema: TIMINGS_SCHEMA, files: { ...Object.fromEntries(names(10).map((name) => [name, 10])), "t0.test.js": 900, "t1.test.js": 10 } };
  assert.equal(planShards(4, { ...selected(2, 10), splittable: ["t2.test.js", "t3.test.js"] }, timings).shards, 1);
  assert.equal(planShards(4, { ...selected(2, 10), splittable: ["t0.test.js", "t3.test.js"] }, timings).shards, 2, "no more jobs than files, however slow one is");
  assert.equal(planShards(6, selected(20), { schema: TIMINGS_SCHEMA, files: { "other.test.js": 5 } }).shards, 2, "without a time for a selected file it counts files");
});

test("one job for what verify runs in shard 1 alone, every job for a change it cannot plan", () => {
  const base = { reason: "why", tests_available: 60 };
  assert.equal(planShards(6, { ...base, selection: "full" }).shards, 1);
  assert.equal(planShards(6, { ...base, selection: "selected" }).shards, 1);
  assert.deepEqual(planShards(6, { ...base, selection: "unavailable" }), { shards: 6, max: 6, reason: "the change could not be planned (why)" });
});

test("writes a matrix and a total that verify --shard accepts", () => {
  const output = shardGithubOutput({ shards: 3, max: 6, reason: "" });
  assert.equal(output, "shards=[1,2,3]\nshard_total=3\n");
  for (const index of [1, 2, 3]) assert.deepEqual(parseShard(`${index}/3`), { index, total: 3 });
});
