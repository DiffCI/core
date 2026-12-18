import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkAtBaseline } from "../../src/client/failure-baseline.js";
import { formatVerificationSummary, verifyRange } from "../../src/client/verify.js";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/**
 * A two-commit repository whose gate runs `scripts/check.js` before the tests. The test fails when
 * `a` is 2; the check fails when `checkFails` is true for the current `a`. The change sets `a` to `head`.
 */
function fixture(checkFails: string, head: number, checkSource = `import { a } from "../src/a.js";\nif (${checkFails}) process.exit(1);\n`) {
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-check-baseline-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@diffci.local");
  git(repo, "config", "user.name", "DiffCI test");
  for (const dir of ["src", "test", "scripts"]) mkdirSync(join(repo, dir));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { check: "node scripts/check.js", test: "node --test test/" } }));
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, module: "esnext", target: "es2022" }, include: ["src", "test"] }));
  writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
  writeFileSync(join(repo, "scripts", "check.js"), checkSource);
  writeFileSync(join(repo, "test", "a.test.js"), `import { test } from "node:test";\nimport { a } from "../src/a.js";\ntest("a", () => { if (a === 2) throw new Error("a"); });\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "a.js"), `export const a = ${head};\n`);
  git(repo, "commit", "-q", "-am", "change");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

/** A formatter is clean by itself, but an earlier type check leaves an ignored artifact that changes it. */
function orderSensitiveFixture() {
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-check-order-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@diffci.local");
  git(repo, "config", "user.name", "DiffCI test");
  for (const dir of ["src", "test", "scripts"]) mkdirSync(join(repo, dir));
  writeFileSync(join(repo, ".gitignore"), ".check-artifact\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({
    name: "fixture", private: true, type: "module",
    scripts: {
      typecheck: "node scripts/typecheck.js",
      lint: "node scripts/lint.js",
      "format:check": "node scripts/format.js",
      test: "node --test test/a.test.js",
    },
  }));
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, module: "esnext", target: "es2022" }, include: ["src", "test"] }));
  writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
  writeFileSync(join(repo, "scripts", "typecheck.js"), "import { readFileSync, writeFileSync } from 'node:fs';\nreadFileSync('src/a.js');\nwriteFileSync('.check-artifact', 'generated');\n");
  writeFileSync(join(repo, "scripts", "lint.js"), "import { readFileSync } from 'node:fs';\nreadFileSync('src/a.js');\n");
  writeFileSync(join(repo, "scripts", "format.js"), "import { existsSync, readFileSync } from 'node:fs';\nreadFileSync('src/a.js');\nif (existsSync('.check-artifact')) process.exit(1);\n");
  writeFileSync(join(repo, "test", "a.test.js"), "import { test } from 'node:test';\ntest('passes', () => {});\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "a.js"), "export const a = 2;\n");
  git(repo, "commit", "-q", "-am", "change");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

function verify(repo: string, base: string, head: string, baselineOnFailure: boolean) {
  return verifyRange({ repoPath: repo, env: {}, version: "test", timeoutMs: 600_000, tailBytes: 4_000, baseOverride: base, headOverride: head, baselineOnFailure });
}

test("runs format checks before artifact-producing checks so baseline comparison stays like-for-like (#379)", async () => {
  const { repo, base, head } = orderSensitiveFixture();
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.verification, "passed", report.reason);
    assert.deepEqual(report.checks?.map((check) => [check.id, check.status]), [
      ["format:check", "passed"],
      ["lint", "passed"],
      ["typecheck", "passed"],
    ]);
    assert.equal(report.checks?.some((check) => check.baseline?.status === "introduced"), false);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a base-tree preparation that exhausts the deadline does not launch the rerun command", () => {
  const { repo, base, head } = fixture("false", 4);
  const marker = join(repo, "base-command-ran");
  let deadlineReads = 0;
  try {
    // Export gets its budget, then the shared deadline expires before extraction, linking, or the rerun.
    const result = checkAtBaseline({
      repoPath: repo,
      baseSha: base,
      headSha: head,
      command: `node -e ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`)}`,
      timeoutMs: 600_000,
      remainingMs: () => ++deadlineReads <= 9 ? 60_000 : 0,
    });
    assert.deepEqual(result, { status: "unknown", base_sha: base, reason: "the time limit ran out while preparing the base run" });
    assert.equal(existsSync(marker), false, "the base command must not receive a fresh budget");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a recursive Make check must be confirmed again in the exported base", () => {
  const { repo, base, head } = fixture("false", 4);
  try {
    let inspected = false;
    const result = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command: "make check", timeoutMs: 600_000,
      recursiveMake: true, canRunSession(directory, command, recursiveMake) {
        inspected = directory !== repo && command === "make check" && recursiveMake === true;
        return false;
      },
    });
    assert.equal(inspected, true);
    assert.equal(result.status, "unknown");
    assert.equal(result.base_execution, undefined);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a session the exported base does not declare has no baseline execution", () => {
  const { repo, base, head } = fixture("false", 4);
  try {
    let inspected = false;
    const result = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command: "nox -s lint", timeoutMs: 600_000,
      canRunSession(directory, command) {
        assert.notEqual(directory, repo);
        assert.equal(command, "nox -s lint");
        inspected = existsSync(join(directory, "package.json"));
        return false;
      },
    });
    assert.equal(inspected, true);
    assert.equal(result.status, "unknown");
    assert.equal(result.base_execution, undefined);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a baseline check cannot rewrite the checkout's pnpm-style shims", () => {
  const { repo, base, head } = fixture("false", 4, `import { writeFileSync } from "node:fs";\nwriteFileSync("node_modules/.bin/turbo", "rewritten by the baseline\\n");\nwriteFileSync("node_modules/.bin/turbo.cmd", "rewritten by the baseline\\r\\n");\n`);
  try {
    const shim = join(repo, "node_modules", ".bin", "turbo");
    const windowsShim = join(repo, "node_modules", ".bin", "turbo.cmd");
    const original = "#!/usr/bin/env node\nconsole.log('checkout shim');\n";
    const originalWindows = "@echo off\r\nnode \"%~dp0\\..\\turbo\\bin\\turbo.js\" %*\r\n";
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(shim, original);
    writeFileSync(windowsShim, originalWindows);

    const baseline = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command: "node scripts/check.js", timeoutMs: 600_000 });

    assert.equal(baseline.status, "introduced", baseline.reason);
    assert.equal(readFileSync(shim, "utf8"), original, "the baseline must keep .bin private when a package manager rewrites a shim");
    assert.equal(readFileSync(windowsShim, "utf8"), originalWindows, "the baseline must keep Windows .cmd shims private too");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a check already failing at the base does not hide a test the change broke", async () => {
  const { repo, base, head } = fixture("true", 2);
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.verification, "failed", report.reason);
    assert.equal(report.safe_to_continue, false);
    assert.equal(report.checks?.[0]?.status, "failed");
    assert.equal(report.checks?.[0]?.baseline?.status, "preexisting");
    assert.match(report.reason, /verification command failed/);
    assert.match(report.reason, /also fail at the base commit/);
    assert.equal(report.failure_baseline?.status, "introduced");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("only a check already failing at the base still fails the verdict, and says nothing new broke", async () => {
  const { repo, base, head } = fixture("true", 4);
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.verification, "failed", report.reason);
    assert.equal(report.execution?.exitCode, 0);
    assert.match(report.reason, /nothing this change introduced failed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a check the change broke still runs the selected tests", async () => {
  const { repo, base, head } = fixture("a === 3", 3);
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.verification, "failed", report.reason);
    assert.equal(report.checks?.[0]?.baseline?.status, "introduced");
    assert.equal(report.execution?.exitCode, 0, report.reason);
    assert.match(report.reason, /gate check check failed.*selected tests passed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a check killed at the base (out of memory) is not read as already broken", async () => {
  // LobeHub, 2026-11-04: `type-check` was killed with exit 137 at the base while verify held its heap.
  const { repo, base, head } = fixture(`a === 1 ? process.exit(137) : a === 3`, 3);
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.checks?.[0]?.status, "failed");
    assert.equal(report.checks?.[0]?.baseline?.status, "unknown");
    assert.match(report.checks?.[0]?.baseline?.reason ?? "", /killed \(exit code 137/);
    assert.equal(report.execution?.exitCode, 0, report.reason);
    assert.match(report.reason, /gate check check failed.*selected tests passed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("without --baseline-on-failure a failing check still leaves the test result visible", async () => {
  const { repo, base, head } = fixture("true", 2);
  try {
    const report = await verify(repo, base, head, false);
    assert.equal(report.verification, "failed", report.reason);
    assert.equal(report.checks?.[0]?.baseline, undefined);
    assert.notEqual(report.execution?.exitCode, 0, report.reason);
    assert.match(report.reason, /gate check check failed.*selected tests also failed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an introduced check and a selected test failure both remain in the receipt", async () => {
  const { repo, base, head } = fixture("a === 2", 2, `import { a } from "../src/a.js";\nconsole.error("gate failure witness");\nif (a === 2) process.exit(1);\n`);
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.verification, "failed", report.reason);
    assert.equal(report.checks?.[0]?.baseline?.status, "introduced");
    assert.match(report.failed_gate_check?.execution.stderrTail ?? "", /gate failure witness/);
    assert.notEqual(report.execution?.exitCode, 0, report.reason);
    assert.ok(report.execution?.failingTests?.length, "selected test failure is retained");
    assert.match(report.reason, /gate check check failed.*selected tests also failed/);
    const summary = formatVerificationSummary(report);
    assert.match(summary, /gate check check output \(last lines\):[\s\S]*gate failure witness/);
    assert.match(summary, /failing tests:/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a failed CI-only check says the package gate does not run it", async () => {
  const { repo, base } = fixture("a === 3", 3);
  try {
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({
      name: "fixture", private: true, type: "module",
      scripts: { "validate:ci": "node scripts/check.js", test: "node --test" },
    }));
    writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "jobs:\n  verify:\n    steps:\n      - run: npm run validate:ci\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "workflow-only check");
    const report = await verify(repo, base, git(repo, "rev-parse", "HEAD"), false);
    assert.equal(report.failed_gate_check?.origin, "workflow-only");
    assert.equal(report.execution?.exitCode, 0, report.reason);
    assert.match(report.reason, /added from a CI workflow rather than the package check\/validate gate/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a check that needs a workspace package's own node_modules is rerun at the base with them", async () => {
  // LobeHub, 2026-11-03: `type-check` resolves dependencies installed under each pnpm workspace
  // package. With only the root node_modules in the base tree it failed there too, so a type error
  // the change introduced read as already broken and verify ran the tests instead.
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-check-baseline-ws-"));
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@diffci.local");
    git(repo, "config", "user.name", "DiffCI test");
    for (const dir of ["src", "test", "packages/p/node_modules/dep", "node_modules"]) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { check: "node packages/p/check.cjs", test: "node --test" } }));
    writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, module: "esnext", target: "es2022" }, include: ["src", "test"] }));
    writeFileSync(join(repo, "packages/p/package.json"), JSON.stringify({ name: "p", private: true, dependencies: { dep: "1.0.0" } }));
    writeFileSync(join(repo, "packages/p/node_modules/dep/index.js"), "module.exports = 1;\n");
    writeFileSync(join(repo, "packages/p/check.cjs"), `require("dep");\nconst a = require("fs").readFileSync(require("path").join(__dirname, "../../src/a.js"), "utf8");\nif (a.includes("= 3")) process.exit(1);\n`);
    writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
    writeFileSync(join(repo, "test", "a.test.js"), `import { test } from "node:test";\ntest("a", () => {});\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "src", "a.js"), "export const a = 3;\n");
    git(repo, "commit", "-q", "-am", "change");
    const report = await verify(repo, base, git(repo, "rev-parse", "HEAD"), true);
    assert.equal(report.checks?.[0]?.status, "failed");
    assert.equal(report.checks?.[0]?.baseline?.status, "introduced", report.checks?.[0]?.baseline?.reason);
    assert.equal(report.execution?.exitCode, 0, report.reason);
    assert.match(report.reason, /gate check check failed.*selected tests passed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a check rerun at the base resolves workspace packages from the base, not from head", async () => {
  // Package managers install a workspace's own packages as links in node_modules (`node_modules/w ->
  // packages/w`). Linking the repository's node_modules into the base tree kept those links pointing at
  // head, so an error the change introduced in a workspace package also showed at the base and read as
  // already broken (2026-11-05).
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-check-baseline-link-"));
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@diffci.local");
    git(repo, "config", "user.name", "DiffCI test");
    for (const dir of ["test", "packages/w", "node_modules/dep"]) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"], scripts: { check: "node check.cjs", test: "node --test test/" } }));
    writeFileSync(join(repo, "packages/w/package.json"), JSON.stringify({ name: "w", main: "index.js" }));
    writeFileSync(join(repo, "packages/w/index.js"), "module.exports = 1;\n");
    writeFileSync(join(repo, "node_modules/dep/index.js"), "module.exports = 0;\n");
    symlinkSync(join(repo, "packages/w"), join(repo, "node_modules/w"), "junction");
    writeFileSync(join(repo, "check.cjs"), `require("dep");\nif (require("w") === 3) process.exit(1);\n`);
    writeFileSync(join(repo, "test", "a.test.js"), `const { test } = require("node:test");\ntest("a", () => {});\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "packages/w/index.js"), "module.exports = 3;\n");
    git(repo, "commit", "-q", "-am", "change");
    const baseline = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: git(repo, "rev-parse", "HEAD"), command: "node check.cjs", timeoutMs: 600_000 });
    assert.equal(baseline.status, "introduced", baseline.reason);
    assert.equal(lstatSync(join(repo, "node_modules/w")).isSymbolicLink(), true, "the repository's own links are left alone");
    assert.equal(existsSync(join(repo, "node_modules/dep/index.js")), true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ov76 (DiffCI/core#407): the same exit code at base and head is not the same failure.
const LINT_SOURCE = "import { a } from \"../src/a.js\";\nconsole.error(`${process.cwd()}/src/a.js:${a * 10}:2 error no-unused-vars`);\nif (a === 5) console.error(\"src/c.js:1:1 error new-problem\");\nprocess.exit(1);\n";

test("a check failing the same way at the base is preexisting and keeps the head output", () => {
  const { repo, base, head } = fixture("true", 4, LINT_SOURCE);
  try {
    const headOutput = { stdoutTail: "", stderrTail: `${repo}/src/a.js:40:2 error no-unused-vars\n` };
    const result = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command: "node scripts/check.js", timeoutMs: 600_000, headOutput });
    assert.equal(result.status, "preexisting", result.reason);
    assert.match(result.reason, /with the same output/);
    assert.equal(result.output?.compared, true);
    assert.equal(result.output?.head_fingerprint, result.output?.base_fingerprint);
    assert.match(result.head_tail ?? "", /no-unused-vars/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a check whose head output has new lines is not waved through as preexisting", () => {
  const { repo, base, head } = fixture("true", 5, LINT_SOURCE);
  try {
    const headOutput = { stdoutTail: "", stderrTail: `${repo}/src/a.js:50:2 error no-unused-vars\nsrc/c.js:1:1 error new-problem\n` };
    const result = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command: "node scripts/check.js", timeoutMs: 600_000, headOutput });
    assert.equal(result.status, "unknown", result.reason);
    assert.match(result.reason, /1 line\(s\) of its output here do not appear in the base run/);
    assert.equal(result.output?.new_at_head, 1);
    assert.equal(result.head_tail, undefined);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("verify fails a check that added to an already failing check's output", async () => {
  const { repo, base, head } = fixture("true", 5, LINT_SOURCE);
  try {
    const report = await verify(repo, base, head, true);
    assert.equal(report.verification, "failed", report.reason);
    assert.equal(report.checks?.[0]?.baseline?.status, "unknown");
    assert.match(report.failed_gate_check?.execution.stderrTail ?? "", /new-problem/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a check whose working directory is missing at the base is not read as already failing (#330)", () => {
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-check-baseline-"));
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@diffci.local");
    git(repo, "config", "user.name", "DiffCI test");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    mkdirSync(join(repo, "mcp"));
    writeFileSync(join(repo, "mcp", "main.py"), "x: int = 'a'\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "head");
    const head = git(repo, "rev-parse", "HEAD");
    const baseline = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command: "cd mcp && exit 1", timeoutMs: 600_000 });
    assert.equal(baseline.status, "unknown");
    assert.match(baseline.reason, /working directory `mcp` is not a plain directory at the base commit/);
    // Present at both commits, the same command is compared as usual.
    const again = checkAtBaseline({ repoPath: repo, baseSha: head, headSha: head, command: "cd mcp && exit 1", timeoutMs: 600_000 });
    assert.equal(again.status, "preexisting", again.reason);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a pre-commit hook is not compared with a base commit whose configuration differs (#330)", () => {
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-check-baseline-"));
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.email", "test@diffci.local");
    git(repo, "config", "user.name", "DiffCI test");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const empty = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, ".pre-commit-config.yaml"), "repos:\n  - repo: https://github.com/pre-commit/pre-commit-hooks\n    rev: v4.6.0\n    hooks:\n      - id: check-yaml\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "config");
    const configured = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, ".pre-commit-config.yaml"), "repos:\n  - repo: https://github.com/pre-commit/pre-commit-hooks\n    rev: v5.0.0\n    hooks:\n      - id: check-yaml\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "bump");
    const head = git(repo, "rev-parse", "HEAD");
    const command = "pre-commit run check-yaml --all-files";
    for (const base of [empty, configured]) {
      const baseline = checkAtBaseline({ repoPath: repo, baseSha: base, headSha: head, command, timeoutMs: 600_000 });
      assert.equal(baseline.status, "unknown");
      assert.equal(baseline.reason, "the pre-commit configuration differs between the base and head");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
