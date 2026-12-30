import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeSpawns, formatSlowTests, runSlowTests, slowTestsHint, type SpawnRecord } from "../../src/client/slow-tests.js";

const RUN = { command: "npm test", exit_code: 0, wall_ms: 10_000 };
const spawned = (test: string, command: string, start: number, end: number, from = test): SpawnRecord => ({ scope: test, files: from === test ? [test] : [from, test], command, start, end });

test("times every way a test starts a program, once, and names the file that started it", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-slow-tests-"));
  const write = (path: string, contents: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), contents); };
  try {
    write("package.json", JSON.stringify({ type: "module" }));
    write("child.js", "import { execFileSync } from 'node:child_process'; execFileSync(process.execPath, ['--version']);\n");
    write("test/helper.js", "import { execFileSync } from 'node:child_process'; export const version = () => execFileSync('git', ['-c', 'a.b=secret', 'version', '--build-options']);\n");
    write("test/a.test.js", [
      "import test from 'node:test'; import assert from 'node:assert/strict'; import cp, { exec, execFile, execSync, spawn, spawnSync } from 'node:child_process';",
      "import { promisify } from 'node:util'; import { version } from './helper.js';",
      "test('sync', () => { version(); execSync('git version'); assert.equal(spawnSync(process.execPath, ['child.js']).status, 0); assert.throws(() => execSync('git no-such-command', { stdio: 'pipe' })); });",
      "test('async', async () => {",
      "  assert.match((await promisify(execFile)('git', ['version'])).stdout, /git/);",
      "  assert.match((await promisify(exec)('git version')).stdout, /git/);",
      "  assert.equal(await new Promise((resolve) => spawn('git', ['version']).on('close', resolve)), 0);",
      "});",
      "test('mocks', (t) => { t.mock.method(cp, 'execFileSync', () => 'fake'); assert.equal(cp.execFileSync('git'), 'fake'); });",
    ].join("\n"));
    write("test/b.test.js", "import test from 'node:test'; test('b', () => {});\n");
    const { report, error, execution } = runSlowTests(dir, "node --test test/a.test.js test/b.test.js", { timeoutMs: 120_000, nodeOptions: "" });
    assert.equal(error, undefined);
    assert.equal(execution.exitCode, 0, execution.stdoutTail + execution.stderrTail);
    const a = report!.files.find(({ file }) => file === "test/a.test.js")!;
    assert.deepEqual(Object.fromEntries(a.commands.map(({ command, count }) => [command, count])), { "git version": 5, "git no-such-command": 1, "node child.js": 1 });
    assert.ok(a.process_ms > 0 && a.process_ms <= a.ms!, `${a.process_ms} of ${a.ms}`);
    assert.equal(report!.files.find(({ file }) => file === "test/b.test.js")!.processes, 0);
    assert.deepEqual(report!.commands.find(({ command }) => command === "git version")!.started_from, ["test/a.test.js", "test/helper.js"]);
    assert.doesNotMatch(JSON.stringify(report), /secret|build-options/, "arguments are not recorded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attributes by call stack when a runner shares processes, and leaves out the runner's own programs", () => {
  const report = analyzeSpawns([
    { scope: "1", files: ["pkg/tests/git.ts", "pkg/src/a.test.ts"], command: "git init", start: 0, end: 100 },
    { scope: "1", files: ["scripts/run-tests.mjs"], command: "node vitest.mjs", start: 0, end: 9000 },
    { scope: "1", files: [], command: "node", start: 0, end: 9000 },
  ], [{ file: "src/a.test.ts", status: "passed", ms: 200 }, { file: "src/b.test.ts", status: "passed", ms: 50 }], RUN);
  assert.deepEqual(report.files.map(({ file, ms, process_ms }) => [file, ms, process_ms]), [["pkg/src/a.test.ts", 200, 100], ["src/b.test.ts", 50, 0]]);
  assert.equal(report.processes, 1);
  assert.equal(report.process_share, 100 / 250);
});

test("counts programs that run in parallel once", () => {
  const report = analyzeSpawns([spawned("a.test.ts", "git log", 0, 100), spawned("a.test.ts", "git log", 50, 150), spawned("a.test.ts", "git log", 300, 400)], [], RUN);
  assert.equal(report.files[0]!.process_ms, 250);
  assert.equal(report.process_share, undefined);
});

test("points out copied setup, the helper that already exists, and repeated git config", () => {
  const tests = ["a.test.ts", "b.test.ts", "c.test.ts"];
  const records = tests.flatMap((file, index) => [
    ...["git init", "git commit"].map((command, step) => spawned(file, command, step * 1000, step * 1000 + 900, index === 2 ? "tests/git-fixture.ts" : file)),
    ...Array.from({ length: 6 }, (_, step) => spawned(file, "git config", 2000 + step * 100, 2090 + step * 100, "tests/git-fixture.ts")),
  ]);
  const report = analyzeSpawns(records, tests.map((file) => ({ file, status: "passed", ms: 3000 })), RUN);
  assert.equal(report.suggestions.length, 2);
  assert.match(report.suggestions[0]!, /^git commit, git init: started from 3 different files .*tests\/git-fixture\.ts already starts it/);
  assert.match(report.suggestions[1]!, /^git config x18 \(1\.6s\): write the settings into \.git\/config/);
  assert.match(formatSlowTests({ report, execution: {} as never }), /worth changing:/);
});

test("programs the code under test starts are named as such, not as setup to share", () => {
  const files = ["a.test.ts", "b.test.ts", "c.test.ts"];
  const records = files.flatMap((file, index) => Array.from({ length: 9 }, (_, step) => spawned(file, "git diff", step * 100, step * 100 + 90, `src/git-${index}.ts`)));
  const { suggestions } = analyzeSpawns(records, [], RUN);
  assert.equal(suggestions.length, 1);
  assert.match(suggestions[0]!, /^100% of program time is started by the code under test \(src\/git-0\.ts/);
});

test("suggests nothing when started programs are a small part of the time", () => {
  const records = ["a.test.ts", "b.test.ts", "c.test.ts"].map((file) => spawned(file, "git init", 0, 900));
  assert.deepEqual(analyzeSpawns(records, records.map(({ scope }) => ({ file: scope, status: "passed", ms: 60_000 })), RUN).suggestions, []);
});

test("hints after a slow run only, and not when a report is recent", () => {
  const testResults = [{ file: "a.test.ts", status: "passed" as const, ms: 50_000 }];
  assert.match(slowTestsHint({ wallMs: 61_000, testResults }, undefined)!, /a\.test\.ts 50\.0s.*slow-tests/);
  assert.equal(slowTestsHint({ wallMs: 59_000, testResults }, undefined), undefined);
  assert.equal(slowTestsHint({ wallMs: 61_000, testResults: [{ file: "a_test.py", status: "passed", ms: 1 }] }, undefined), undefined);
  const dir = mkdtempSync(join(tmpdir(), "diffci-slow-hint-"));
  try {
    const path = join(dir, "slow-tests.json");
    writeFileSync(path, "{}");
    assert.equal(slowTestsHint({ wallMs: 61_000, testResults }, path), undefined);
    utimesSync(path, 0, 0);
    assert.ok(slowTestsHint({ wallMs: 61_000, testResults }, path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
