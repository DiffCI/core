import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nothingToTest, verifyRange } from "../../src/client/verify.js";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

/** A repository whose only test always fails, so any run of it shows up as a failed verification. */
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "diffci-verify-docs-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@diffci.local");
  git(repo, "config", "user.name", "DiffCI test");
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "test"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test test/" } }));
  writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { allowJs: true, noEmit: true, module: "esnext", target: "es2022" }, include: ["src", "test"] }));
  writeFileSync(join(repo, "README.md"), "# Fixture\n");
  writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
  writeFileSync(join(repo, "test", "a.test.js"), `import { test } from "node:test";\nimport { a } from "../src/a.js";\ntest("a", () => { throw new Error("ran " + a); });\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  return { repo, base: git(repo, "rev-parse", "HEAD") };
}

function verify(repo: string, base: string) {
  return verifyRange({ repoPath: repo, env: {}, version: "test", timeoutMs: 600_000, tailBytes: 4_000, baseOverride: base, headOverride: git(repo, "rev-parse", "HEAD"), skipChecks: true, reuse: false });
}

test("a README-only change runs no tests", async () => {
  const { repo, base } = fixture();
  try {
    writeFileSync(join(repo, "README.md"), "# Fixture\n\nMore words.\n");
    git(repo, "commit", "-q", "-am", "docs");
    const report = await verify(repo, base);
    assert.equal(report.verification, "passed", report.reason);
    assert.equal(report.selection, "none");
    assert.equal(report.tests_selected, 0);
    assert.match(report.reason, /only documentation changed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a .gitignore-only change runs no tests", async () => {
  const { repo, base } = fixture();
  try {
    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore");
    const report = await verify(repo, base);
    assert.equal(report.verification, "passed", report.reason);
    assert.equal(report.selection, "none");
    assert.equal(report.tests_selected, 0);
    assert.match(report.reason, /only \.gitignore changed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a .gitignore changed with source still runs the tests", async () => {
  const { repo, base } = fixture();
  try {
    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    writeFileSync(join(repo, "src", "a.js"), "export const a = 2;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ignore and source");
    const report = await verify(repo, base);
    assert.equal(report.verification, "failed", report.reason);
    assert.notEqual(report.selection, "none");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("documentation changed with source still runs the tests", async () => {
  const { repo, base } = fixture();
  try {
    writeFileSync(join(repo, "README.md"), "# Fixture\n\nMore words.\n");
    writeFileSync(join(repo, "src", "a.js"), "export const a = 2;\n");
    git(repo, "commit", "-q", "-am", "docs and source");
    const report = await verify(repo, base);
    assert.equal(report.verification, "failed", report.reason);
    assert.notEqual(report.selection, "none");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an empty selection is nothing to run only when every changed file is documentation or a .gitignore", () => {
  const result = { mode: "SELECTIVE", selectedTests: [], fallbackReasons: [], changedFiles: ["README.md", "docs/setup.txt"] } as unknown as Parameters<typeof nothingToTest>[0];
  assert.equal(nothingToTest(result), true);
  assert.equal(nothingToTest({ ...result, changedFiles: ["README.md", "src/a.js"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: [".gitignore", "packages/a/.gitignore", "README.md"] }), true);
  assert.equal(nothingToTest({ ...result, changedFiles: [".gitignore", "src/a.js"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: ["LICENSE"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: [".gitignore"], selectedTests: ["test/a.test.js"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: [] }), false);
  assert.equal(nothingToTest({ ...result, mode: "FULL" }), false);
  assert.equal(nothingToTest({ ...result, selectedTests: ["test/docs.test.js"] }), false);
  assert.equal(nothingToTest({ ...result, testPhases: ["node scripts/check-docs.mjs"] }), false);
  assert.equal(nothingToTest({ ...result, fallbackReasons: ["unknown"] }), false);
});
