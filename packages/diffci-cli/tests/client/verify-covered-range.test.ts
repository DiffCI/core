import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendOutcome } from "../../src/client/outcome-log.js";
import { formatVerificationSummary, verifyRange } from "../../src/client/verify.js";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/** Two modules with one test each; `change(name)` commits a change to one of them. */
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-covered-range-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@diffci.local");
  git(repo, "config", "user.name", "DiffCI test");
  for (const dir of ["src", "test"]) mkdirSync(join(repo, dir));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test test/" } }));
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, module: "esnext", target: "es2022" }, include: ["src", "test"] }));
  for (const name of ["a", "b"]) {
    writeFileSync(join(repo, "src", `${name}.js`), `export const ${name} = 1;\n`);
    writeFileSync(join(repo, "test", `${name}.test.js`), `import { test } from "node:test";\nimport { ${name} } from "../src/${name}.js";\ntest("${name}", () => { if (${name} < 1) throw new Error("${name}"); });\n`);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const change = (name: string, value: number) => {
    writeFileSync(join(repo, "src", `${name}.js`), `export const ${name} = ${value};\n`);
    git(repo, "commit", "-q", "-am", `change ${name}`);
    return git(repo, "rev-parse", "HEAD");
  };
  return { repo, base: git(repo, "rev-parse", "HEAD"), change };
}

const verify = (repo: string, base: string, head: string, reuse = true) =>
  verifyRange({ repoPath: repo, env: {}, version: "test", timeoutMs: 120_000, tailBytes: 4_000, baseOverride: base, headOverride: head, skipChecks: true, reuse });

test("a range runs only the tests its unverified commits reach when an earlier commit of it passed", async () => {
  const { repo, base, change } = fixture();
  try {
    const first = change("a", 2);
    const firstReport = await verify(repo, base, first);
    assert.equal(firstReport.verification, "passed", firstReport.reason);
    assert.deepEqual(firstReport.selected_tests, ["test/a.test.js"]);
    appendOutcome(repo, firstReport, {});

    const second = change("b", 2);
    const report = await verify(repo, base, second);
    assert.equal(report.verification, "passed", report.reason);
    assert.deepEqual(report.selected_tests, ["test/b.test.js"], "a.test.js passed on the first commit and is not run again");
    assert.equal(report.covered_range?.covered_to, first);
    assert.equal(report.covered_range?.base_sha, base);
    assert.equal(report.covered_range?.tests_covered, 1);
    assert.equal(report.commit_range?.base_sha, base, "the receipt still names the whole range");
    assert.match(formatVerificationSummary(report), /1 test file\(s\) only .* reaches passed on .* and were not run again/);

    const unreused = await verify(repo, base, second, false);
    assert.deepEqual(unreused.selected_tests?.slice().sort(), ["test/a.test.js", "test/b.test.js"], "--no-reuse runs the whole range");
    assert.equal(unreused.covered_range, undefined);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a pass that did not run a test the earlier commits reach does not cover the range", async () => {
  const { repo, base, change } = fixture();
  try {
    const first = change("a", 2);
    // The first commit's pass ran b.test.js only, so it says nothing about a.test.js on that tree.
    const firstReport = await verify(repo, base, first);
    const onlyB = { ...firstReport, selected_tests: ["test/b.test.js"], execution: firstReport.execution && { ...firstReport.execution, testResults: [] } };
    appendOutcome(repo, onlyB, {});
    const second = change("b", 2);
    const report = await verify(repo, base, second);
    assert.equal(report.covered_range, undefined);
    assert.deepEqual(report.selected_tests?.slice().sort(), ["test/a.test.js", "test/b.test.js"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
