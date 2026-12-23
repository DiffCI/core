import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "src", "client", "cli.ts");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function write(root: string, path: string, contents: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-verify-changed-"));
  git(dir, "init", "--quiet");
  git(dir, "config", "user.email", "test@diffci.local");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
  write(dir, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }));
  write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test"] }));
  write(dir, "src/alpha.js", "export const alpha = () => 1;\n");
  write(dir, "src/beta.js", "export const beta = () => 2;\n");
  write(dir, "test/alpha.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('alpha', () => assert.equal(alpha(), 1));\n");
  write(dir, "test/beta.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {beta} from '../src/beta.js'; test('beta', () => assert.equal(beta(), 2));\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "initial");
  return dir;
}

function localTestEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_TEST_CONTEXT" && !name.startsWith("GITHUB_"))),
    DO_NOT_TRACK: "1",
  };
}

function runVerify(dir: string) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", CLI, "verify", "--changed", "--repo", dir, "--json"],
    { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: localTestEnv() },
  );
}

function runVerifyRange(dir: string, args: string[] = []) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", CLI, "verify", "--repo", dir, "--json", ...args],
    { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: localTestEnv() },
  );
}

function commitAlphaChange(dir: string): { base: string; head: string } {
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, "src/alpha.js", "export const alpha = () => 3;\n");
  write(dir, "test/alpha.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('alpha', () => assert.equal(alpha(), 3));\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "change alpha");
  return { base, head: git(dir, "rev-parse", "HEAD") };
}

describe("verify --changed", () => {
  it("passes without executing a command when the working tree has no changes", () => {
    const dir = fixture();
    try {
      const run = runVerify(dir);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verification, "passed");
      assert.equal(report.safe_to_continue, true);
      assert.equal(report.selection, "none");
      assert.equal(report.changed_files, 0);
      assert.equal(report.command, undefined);
      assert.equal(report.snapshot.unchanged, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies the current uncommitted snapshot with a selected command", () => {
    const dir = fixture();
    try {
      write(dir, "src/alpha.js", "export const alpha = () => 3;\n");
      write(dir, "test/alpha.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('alpha', () => assert.equal(alpha(), 3));\n");
      const beforeStatus = git(dir, "status", "--porcelain=v1");

      const run = runVerify(dir);

      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.schema, "diffci.verification.v1");
      assert.equal(report.scope, "working-tree");
      assert.equal(report.commit_range, undefined);
      assert.equal(report.verification, "passed");
      assert.equal(report.safe_to_continue, true);
      assert.equal(report.selection, "selected");
      assert.equal(report.reason, "dependency impact");
      assert.equal(report.changed_files, 2);
      assert.equal(report.tests_available, 2);
      assert.equal(report.tests_selected, 1);
      assert.equal(report.snapshot.unchanged, true);
      assert.match(report.snapshot.before_tree_sha, /^[a-f0-9]{40}$/);
      assert.equal(report.snapshot.before_tree_sha, report.snapshot.after_tree_sha);
      assert.match(report.command, /node --test/);
      // Every selected test says which changed file selected it, and how.
      assert.deepEqual(Object.keys(report.selection_reasons), report.selected_tests);
      // `source` comes from Core's evidence (#409): absent until the CLI's pinned Core has it, then "static".
      const { source, ...alpha } = report.selection_reasons["test/alpha.test.js"];
      assert.deepEqual(alpha, { reason: "DEPENDENCY", changed_file: "src/alpha.js" });
      assert.ok(source === undefined || source === "static", String(source));
      // The run is in the outcome log inside .git, which leaves the working tree untouched.
      assert.equal(git(dir, "status", "--porcelain=v1"), beforeStatus);
      const outcomes = spawnSync(process.execPath, ["--import", "tsx", CLI, "outcomes", "--repo", dir, "--json"], { cwd: ROOT, encoding: "utf8", env: localTestEnv() });
      const summary = JSON.parse(outcomes.stdout);
      assert.equal(summary.runs, 1);
      assert.equal(summary.selected, 1);
      assert.equal(summary.passed, 1);
      // Each test file's result and duration, from the node:test probe (2026-11-06).
      const record = JSON.parse(readFileSync(join(dir, ".git", "diffci", "outcomes.jsonl"), "utf8").trim());
      assert.deepEqual(record.test_results.map(({ file, status }: { file: string; status: string }) => ({ file, status })), [{ file: "test/alpha.test.js", status: "passed" }]);
      assert.equal(typeof record.test_results[0].ms, "number");
      assert.equal(record.node_version, process.versions.node);
      assert.match(record.command, /node --test/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses an earlier pass of the same tree and runs nothing, unless --no-reuse", () => {
    const dir = fixture();
    try {
      write(dir, "src/alpha.js", "export const alpha = () => 3;\n");
      write(dir, "test/alpha.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('alpha', () => assert.equal(alpha(), 3));\n");
      const first = JSON.parse(runVerify(dir).stdout);
      assert.equal(first.verification, "passed");
      assert.equal(first.reused_from, undefined);

      const second = runVerify(dir);
      assert.equal(second.status, 0, second.stdout + second.stderr);
      const reused = JSON.parse(second.stdout);
      assert.equal(reused.verification, "passed");
      assert.equal(reused.reused_from.produced_at, first.produced_at);
      assert.equal(reused.execution, undefined, "nothing ran");
      assert.match(reused.reason, /reused the passing selected run/);

      const again = spawnSync(process.execPath, ["--import", "tsx", CLI, "verify", "--changed", "--repo", dir, "--json", "--no-reuse"], { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: localTestEnv() });
      const rerun = JSON.parse(again.stdout);
      assert.equal(rerun.reused_from, undefined);
      assert.equal(rerun.execution.exitCode, 0);

      // A different tree is never covered.
      write(dir, "src/beta.js", "export const beta = () => 2; // touched\n");
      assert.equal(JSON.parse(runVerify(dir).stdout).reused_from, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses a pass that also ran an affected test outside the full suite (2026-11-26)", () => {
    const dir = fixture();
    try {
      // `npm test` runs only test/, so tools/x.test.js is affected but outside the full suite.
      write(dir, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test test/" } }));
      write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test", "tools"] }));
      write(dir, "tools/x.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('x', () => assert.equal(typeof alpha(), 'number'));\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "outside-suite test");
      write(dir, "src/alpha.js", "export const alpha = () => 1; // touched\n");

      const first = JSON.parse(runVerify(dir).stdout);
      assert.equal(first.verification, "passed", first.reason);
      assert.deepEqual(first.outside_suite_tests, ["tools/x.test.js"]);
      const record = JSON.parse(readFileSync(join(dir, ".git", "diffci", "outcomes.jsonl"), "utf8").trim());
      assert.deepEqual(record.outside_suite_tests, ["tools/x.test.js"]);

      const reused = JSON.parse(runVerify(dir).stdout);
      assert.equal(reused.reused_from?.produced_at, first.produced_at, reused.reason);
      assert.equal(reused.execution, undefined, "nothing ran");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses a full pass whose outside-suite tests differ from this run's (2026-12-23)", () => {
    const dir = fixture();
    try {
      // A glob, not `test/`: this test runs the full suite, and Node 24 reads a directory as a module.
      write(dir, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test test/*.test.js" } }));
      write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test", "tools"] }));
      const outside = (name: string) => write(dir, `tools/${name}.test.js`, `import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('${name}', () => assert.equal(typeof alpha(), 'number'));\n`);
      outside("x");
      outside("y");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "outside-suite tests");
      write(dir, "src/alpha.js", "export const alpha = () => 1; // touched\n");
      write(dir, "unknown.cfg", "forces the full suite\n");

      const first = JSON.parse(runVerify(dir).stdout);
      assert.equal(first.verification, "passed", first.reason);
      assert.equal(first.selection, "full");
      assert.deepEqual([...first.outside_suite_tests].sort(), ["tools/x.test.js", "tools/y.test.js"]);
      const log = join(dir, ".git", "diffci", "outcomes.jsonl");
      const record = JSON.parse(readFileSync(log, "utf8").trim());

      // As Core's hook found it: the earlier pass of this tree ran one outside-suite test more than this run
      // selects, so its command, which lists those files, is not this run's command.
      const ran = [...record.outside_suite_tests, "tools/z.test.js"];
      writeFileSync(log, `${JSON.stringify({ ...record, outside_suite_tests: ran, command: `${record.command} tools/z.test.js` })}\n`);
      const reused = JSON.parse(runVerify(dir).stdout);
      assert.equal(reused.reused_from?.produced_at, first.produced_at, reused.reason);
      assert.equal(reused.execution, undefined, "nothing ran");

      // One test fewer: the suite is covered, and only the test that pass did not run is run.
      writeFileSync(log, `${JSON.stringify({ ...record, outside_suite_tests: ["tools/x.test.js"], command: record.command.replace(/ ["']?tools\/y\.test\.js["']?/, "") })}\n`);
      const partial = JSON.parse(runVerify(dir).stdout);
      assert.equal(partial.verification, "passed", partial.reason);
      assert.equal(partial.tree_covered_by?.produced_at, first.produced_at, partial.reason);
      assert.deepEqual(partial.outside_suite_tests, ["tools/y.test.js"]);

      // A pass of another suite command still covers nothing.
      writeFileSync(log, `${JSON.stringify({ ...record, command: "npm run other" })}\n`);
      const other = JSON.parse(runVerify(dir).stdout);
      assert.equal(other.reused_from, undefined);
      assert.equal(other.tree_covered_by, undefined);
      assert.equal(other.selection, "full");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs only the outside-suite tests no pass of the tree ran (2026-12-12)", () => {
    const dir = fixture();
    try {
      write(dir, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test test/" } }));
      write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test", "tools"] }));
      write(dir, "tools/x.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {alpha} from '../src/alpha.js'; test('x', () => assert.equal(typeof alpha(), 'number'));\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "outside-suite test");
      write(dir, "src/alpha.js", "export const alpha = () => 1; // touched\n");

      const first = JSON.parse(runVerify(dir).stdout);
      assert.equal(first.verification, "passed", first.reason);
      // As Core's v0 push found it: a pass of this tree that ran the suite's tests but not the outside one.
      const log = join(dir, ".git", "diffci", "outcomes.jsonl");
      const record = JSON.parse(readFileSync(log, "utf8").trim());
      delete record.outside_suite_tests;
      writeFileSync(log, `${JSON.stringify(record)}\n`);

      const partial = JSON.parse(runVerify(dir).stdout);
      assert.equal(partial.verification, "passed", partial.reason);
      assert.equal(partial.reused_from, undefined);
      assert.equal(partial.tree_covered_by?.produced_at, first.produced_at);
      assert.equal(partial.tree_covered_by?.outside_tests_run, 1);
      assert.deepEqual(partial.outside_suite_tests, ["tools/x.test.js"]);
      assert.equal(partial.selected_tests?.length ?? 0, 0, "the covered tests are not run again");
      assert.match(partial.command, /tools\/x\.test\.js/);
      assert.doesNotMatch(partial.command, /alpha\.test\.js/);
      assert.match(partial.reason, /ran only the 1 affected test file\(s\) outside the full test command/);

      // Together the two passes cover everything: nothing runs.
      const reused = JSON.parse(runVerify(dir).stdout);
      assert.equal(reused.reused_from?.produced_at, first.produced_at, reused.reason);
      assert.equal(reused.execution, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs a test that failed before first, and --fail-fast stops after it", () => {
    const dir = fixture();
    try {
      write(dir, "src/alpha.js", "export const alpha = () => 1; // touched\n");
      write(dir, "src/beta.js", "export const beta = () => 5;\n");
      const first = JSON.parse(runVerify(dir).stdout);
      assert.equal(first.verification, "failed");
      assert.match(first.command, /alpha\.test\.js.*beta\.test\.js/, "no history yet: the selection's own order");

      const fast = spawnSync(process.execPath, ["--import", "tsx", CLI, "verify", "--changed", "--repo", dir, "--json", "--fail-fast"], { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: localTestEnv() });
      const stopped = JSON.parse(fast.stdout);
      assert.equal(stopped.verification, "failed");
      assert.equal(stopped.commands.length, 2);
      assert.match(stopped.commands[0], /beta\.test\.js$/);
      assert.equal(stopped.execution.partsNotRun, 1);
      assert.match(stopped.reason, /--fail-fast stopped at the first failing part/);

      write(dir, "src/beta.js", "export const beta = () => 2; // fixed\n");
      const fixed = JSON.parse(runVerify(dir).stdout);
      assert.equal(fixed.verification, "passed");
      assert.match(fixed.command, /beta\.test\.js.*alpha\.test\.js/, "beta failed before, so it runs first");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs the affected tests before a full fallback and stops there when one fails", () => {
    // LobeHub catch study (2026-11-06): a fallback's full suite reached the time limit before the failing test.
    const dir = fixture();
    try {
      write(dir, "src/gamma.js", "export const gamma = () => 3;\n");
      write(dir, "test/gamma.test.js", "import test from 'node:test'; import assert from 'node:assert/strict'; import {gamma} from '../src/gamma.js'; test('gamma', () => assert.equal(gamma(), 3));\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "gamma");
      write(dir, "src/beta.js", "export const beta = () => 5;\n");
      write(dir, "settings.custom", "unknown to DiffCI\n");
      const report = JSON.parse(runVerify(dir).stdout);
      assert.equal(report.selection, "full", report.reason);
      assert.equal(report.verification, "failed");
      assert.equal(report.first_pass?.tests, 1);
      assert.equal(report.first_pass?.stopped_full_suite, true);
      assert.match(report.commands[0], /beta\.test\.js$/);
      assert.equal(report.execution.partsNotRun, 1);
      assert.match(report.reason, /ran before the full suite and failed, so the full suite was not run/);

      write(dir, "src/beta.js", "export const beta = () => 2; // fixed\n");
      const fixed = JSON.parse(runVerify(dir).stdout);
      assert.equal(fixed.verification, "passed", fixed.reason);
      assert.equal(fixed.first_pass?.stopped_full_suite, false);
      assert.equal(fixed.commands.length, 2, "the first pass, then the full suite");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("splits a selection across shards, each test in exactly one, and runs the full suite in shard 1 only", () => {
    const dir = fixture();
    try {
      write(dir, "src/alpha.js", "export const alpha = () => 1; // touched\n");
      write(dir, "src/beta.js", "export const beta = () => 2; // touched\n");
      const verifyShard = (shard: string) => JSON.parse(spawnSync(process.execPath, ["--import", "tsx", CLI, "verify", "--changed", "--repo", dir, "--json", "--no-log", "--shard", shard], { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: localTestEnv() }).stdout);
      const shards = [verifyShard("1/2"), verifyShard("2/2")];
      for (const report of shards) {
        assert.equal(report.verification, "passed", report.reason);
        assert.equal(report.selection, "selected");
        assert.equal(report.selected_tests.length, 1);
        assert.ok(report.command.endsWith(report.selected_tests[0]), report.command);
      }
      assert.deepEqual(shards.map((report) => report.selected_tests[0]).sort(), ["test/alpha.test.js", "test/beta.test.js"]);
      assert.deepEqual(shards[1].shard, { index: 2, total: 2, timings: "equal" });

      // An unknown file falls back to the full suite, which only shard 1 runs.
      write(dir, "data.bin", "x");
      const second = verifyShard("2/2");
      assert.equal(second.verification, "passed");
      assert.equal(second.selection, "none");
      assert.match(second.reason, /the full suite runs in shard 1\/2/);
      assert.equal(verifyShard("1/2").selection, "full");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds the tests the coverage map connects to a changed file, unless --no-coverage", () => {
    const dir = fixture();
    try {
      // The map says beta's test also loads alpha (as a framework or a computed path would); the graph cannot see it.
      write(dir, ".git/diffci/coverage-map.json", JSON.stringify({ schema: "diffci.coverage-map.v1", produced_at: "", command: "npm test", tests: {
        "test/alpha.test.js": ["src/alpha.js"], "test/beta.test.js": ["src/alpha.js", "src/beta.js"],
      } }));
      write(dir, "src/alpha.js", "export const alpha = () => 1; // touched\n");
      const report = JSON.parse(runVerify(dir).stdout);
      assert.equal(report.verification, "passed", report.reason);
      assert.deepEqual(report.selected_tests, ["test/alpha.test.js", "test/beta.test.js"]);
      assert.deepEqual(report.coverage_added, ["test/beta.test.js"]);
      assert.deepEqual(report.selection_reasons["test/beta.test.js"], { reason: "COVERAGE", changed_file: "src/alpha.js", source: "inferred" });
      assert.match(report.command, /alpha\.test\.js.*beta\.test\.js/);
      assert.match(report.reason, /the coverage map added 1 test file/);

      const off = JSON.parse(spawnSync(process.execPath, ["--import", "tsx", CLI, "verify", "--changed", "--repo", dir, "--json", "--no-coverage", "--no-reuse"], { cwd: ROOT, encoding: "utf8", timeout: 600_000, env: localTestEnv() }).stdout);
      assert.deepEqual(off.selected_tests, ["test/alpha.test.js"]);
      assert.equal(off.coverage_added, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when selected verification fails", () => {
    const dir = fixture();
    try {
      write(dir, "src/alpha.js", "export const alpha = () => 99;\n");
      const run = runVerify(dir);
      assert.equal(run.status, 1, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verification, "failed");
      assert.equal(report.safe_to_continue, false);
      assert.equal(report.selection, "selected");
      assert.equal(report.execution.exitCode, 1);
      assert.equal(report.snapshot.unchanged, true);
      assert.equal(report.required_actions.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verify commit range", () => {
  it("verifies an explicit range and binds the receipt to checked-out HEAD", () => {
    const dir = fixture();
    try {
      const { base, head } = commitAlphaChange(dir);
      const run = runVerifyRange(dir, ["--base", base, "--head", head]);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.scope, "commit-range");
      assert.equal(report.verification, "passed");
      assert.equal(report.safe_to_continue, true);
      assert.equal(report.selection, "selected");
      assert.equal(report.commit_range.base_sha, base);
      assert.equal(report.commit_range.head_sha, head);
      assert.equal(report.snapshot.base_sha, head);
      assert.equal(report.snapshot.after_base_sha, head);
      assert.equal(report.snapshot.unchanged, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves HEAD parent automatically outside CI", () => {
    const dir = fixture();
    try {
      const { base, head } = commitAlphaChange(dir);
      const run = runVerifyRange(dir);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.commit_range.base_sha, base);
      assert.equal(report.commit_range.head_sha, head);
      assert.equal(report.commit_range.source, "head-parent");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies the commits of a dirty checkout in a temporary worktree, leaving its changes alone", () => {
    const dir = fixture();
    try {
      const { base, head } = commitAlphaChange(dir);
      // An uncommitted edit that would fail the tests, and an untracked file: neither is part of the range.
      write(dir, "src/beta.js", "export const beta = () => 4;\n");
      write(dir, "notes/draft.md", "untracked\n");
      const run = runVerifyRange(dir);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verification, "passed");
      assert.equal(report.commit_range.base_sha, base);
      assert.equal(report.commit_range.head_sha, head);
      assert.match(report.reason, /verified in a clean temporary worktree of [0-9a-f]{12}; this checkout's uncommitted changes were not part of it/);
      assert.equal(readFileSync(join(dir, "src/beta.js"), "utf8"), "export const beta = () => 4;\n");
      assert.equal(readFileSync(join(dir, "notes/draft.md"), "utf8"), "untracked\n");
      const worktrees = spawnSync("git", ["worktree", "list", "--porcelain"], { cwd: dir, encoding: "utf8" }).stdout;
      assert.equal(worktrees.match(/^worktree /gm)?.length, 1, worktrees);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still cannot verify a dirty checkout whose lockfile differs from the head commit's", () => {
    const dir = fixture();
    try {
      commitAlphaChange(dir);
      write(dir, "package-lock.json", "{\"lockfileVersion\": 3}\n");
      const run = runVerifyRange(dir);
      assert.equal(run.status, 2, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verification, "blocked");
      assert.match(report.reason, /uncommitted changes, and verifying [0-9a-f]{12} apart from them failed: package-lock\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies a commit range when the checkout differs from HEAD only by CRLF line endings", () => {
    const dir = fixture();
    try {
      commitAlphaChange(dir);
      // The state a system-wide core.autocrlf=true checkout leaves behind once the repository sets it to false.
      write(dir, "src/beta.js", "export const beta = () => 2;\r\n");
      const run = runVerifyRange(dir);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verification, "passed");
      assert.deepEqual(report.snapshot.line_ending_only_changes, ["src/beta.js"]);

      const summary = spawnSync(process.execPath, ["--import", "tsx", CLI, "verify", "--repo", dir], { cwd: ROOT, encoding: "utf8", env: localTestEnv() });
      assert.match(summary.stdout, /line endings only: 1 checked-out file\(s\) differ from HEAD only by CRLF \(src\/beta\.js\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies apart from the checkout when a CRLF-only file comes with a real change", () => {
    const dir = fixture();
    try {
      commitAlphaChange(dir);
      write(dir, "src/beta.js", "export const beta = () => 2;\r\n");
      write(dir, "README.md", "not committed\n");
      const run = runVerifyRange(dir);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.match(report.reason, /verified in a clean temporary worktree/);
      // The worktree is a clean checkout of the head: no line-ending differences there.
      assert.equal(report.snapshot.line_ending_only_changes, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves CRLF-only checkouts out of an uncommitted snapshot that has real changes", () => {
    const dir = fixture();
    try {
      // diffci.com, 2026-11-15: 968 CRLF checkouts next to 52 real changes made every file "changed".
      write(dir, "src/beta.js", "export const beta = () => 2;\r\n");
      write(dir, "src/alpha.js", "export const alpha = () => 1; // edited\n");
      const run = runVerify(dir);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.changed_files, 1);
      assert.deepEqual(report.selected_tests, ["test/alpha.test.js"]);
      assert.deepEqual(report.snapshot.line_ending_only_changes, ["src/beta.js"]);

      // A file whose content changed as well as its line endings is a real change.
      write(dir, "src/beta.js", "export const beta = () => 2; // edited\r\n");
      const both = JSON.parse(runVerify(dir).stdout);
      assert.equal(both.changed_files, 2);
      assert.equal(both.snapshot.line_ending_only_changes, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a checkout that differs only by CRLF line endings as unchanged", () => {
    const dir = fixture();
    try {
      write(dir, "src/beta.js", "export const beta = () => 2;\r\n");
      const report = JSON.parse(runVerify(dir).stdout);
      assert.equal(report.verification, "passed");
      assert.equal(report.changed_files, 0);
      assert.deepEqual(report.snapshot.line_ending_only_changes, ["src/beta.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks when the analyzed head is not the commit being executed", () => {
    const dir = fixture();
    try {
      const { base, head } = commitAlphaChange(dir);
      write(dir, "README.md", "later checkout\n");
      git(dir, "add", "-A");
      git(dir, "commit", "--quiet", "-m", "later checkout");
      const checkedOutHead = git(dir, "rev-parse", "HEAD");

      const run = runVerifyRange(dir, ["--base", base, "--head", head]);
      assert.equal(run.status, 2, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.verification, "blocked");
      assert.equal(report.commit_range.head_sha, head);
      assert.equal(report.snapshot.base_sha, checkedOutHead);
      assert.match(report.reason, /is not the checked-out HEAD/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

