import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { contentClearedPaths, nothingToTest, verifyRange } from "../../src/client/verify.js";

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

const deploy = (step: string) => `on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: ${step}\n`;

/** Commits `before` on top of the fixture, then `after`, and verifies the second commit alone. */
async function verifyEdit(before: Record<string, string>, after: Record<string, string>) {
  const { repo } = fixture();
  const commit = (files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--allow-empty", "-m", "edit");
    return git(repo, "rev-parse", "HEAD");
  };
  try {
    const base = commit(before);
    commit(after);
    return await verify(repo, base);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("an environment template no test reads runs no tests", async () => {
  const report = await verifyEdit({ ".env.example": "A=1\n" }, { ".env.example": "A=1\nB=2\n" });
  assert.equal(report.selection, "none", report.reason);
  assert.equal(report.verification, "passed");
  assert.match(report.reason, /only environment templates changed/);
});

test("an environment template a test reads still runs that test", async () => {
  const reader = `import { test } from "node:test";\nimport { readFileSync } from "node:fs";\ntest("env", () => { throw new Error(readFileSync(".env.example", "utf8")); });\n`;
  const report = await verifyEdit({ ".env.example": "A=1\n", "test/env.test.js": reader }, { ".env.example": "A=1\nB=2\n" });
  assert.notEqual(report.selection, "none");
  assert.equal(report.verification, "failed", report.reason);
});

test("a workflow that runs no tests runs no tests", async () => {
  const report = await verifyEdit({ ".github/workflows/deploy.yml": deploy("echo one") }, { ".github/workflows/deploy.yml": deploy("echo two"), "README.md": "# New\n" });
  assert.equal(report.selection, "none", report.reason);
  assert.equal(report.verification, "passed");
  assert.match(report.reason, /documentation/);
  assert.match(report.reason, /workflows that run no tests/);
});

test("a workflow that runs the tests is still verified, even for a comment", async () => {
  const report = await verifyEdit({ ".github/workflows/ci.yml": deploy("npm test") }, { ".github/workflows/ci.yml": `# note\n${deploy("npm test")}` });
  assert.notEqual(report.selection, "none");
  assert.equal(report.verification, "failed", report.reason);
});

test("a source file no test imports still runs the full suite", async () => {
  const report = await verifyEdit({ "src/untested.js": "export const b = 1;\n" }, { "src/untested.js": "export const b = 2;\n" });
  assert.equal(report.selection, "full", report.reason);
  assert.equal(report.verification, "failed", report.reason);
});

test("content clears a deno.json edit of only the version, when the bundled Core can compare it (#615)", async () => {
  const { repo } = fixture();
  const commit = (config: object) => { writeFileSync(join(repo, "deno.json"), JSON.stringify(config)); git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "edit"); return git(repo, "rev-parse", "HEAD"); };
  try {
    const first = commit({ name: "@me/pkg", version: "1.0.0" });
    const bumped = commit({ name: "@me/pkg", version: "1.0.1" });
    const mapped = commit({ name: "@me/pkg", version: "1.0.2", imports: { x: "./x.ts" } });
    const supported = "denoConfigVersionOnly" in await import("@diffci.com/core/git/git-diff");
    assert.deepEqual([...await contentClearedPaths(repo, first, bumped, ["deno.json"])], supported ? [["deno.json", "manifest"]] : []);
    assert.equal((await contentClearedPaths(repo, bumped, mapped, ["deno.json"])).size, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("content clears only workflows without tests and descriptive package.json edits", async () => {
  const { repo } = fixture();
  const write = (path: string, content: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
  const commit = () => { git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "edit"); return git(repo, "rev-parse", "HEAD"); };
  const manifest = (extra: object) => JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test test/", ship: "npm test" }, ...extra });
  const workflow = ".github/workflows/x.yml";
  try {
    write("package.json", manifest({ description: "a", version: "1.0.0" }));
    write(workflow, deploy("echo one"));
    const start = commit();
    write("package.json", manifest({ description: "b", version: "1.0.0" }));
    write(workflow, deploy("echo two"));
    const described = commit();
    assert.deepEqual([...await contentClearedPaths(repo, start, described, ["package.json", workflow, "src/a.js"])].sort(),
      [[workflow, "workflow"], ["package.json", "manifest"]].sort());
    write("package.json", manifest({ description: "b", version: "1.0.1" }));
    // The step runs the tests through a package script.
    write(workflow, deploy("npm run ship"));
    const released = commit();
    assert.equal((await contentClearedPaths(repo, described, released, ["package.json", workflow])).size, 0);
    // Replacing the test workflow by a renamed one that runs none removes the tests.
    renameSync(join(repo, workflow), join(repo, ".github/workflows/y.yml"));
    write(".github/workflows/y.yml", deploy("echo three"));
    const renamed = commit();
    assert.equal((await contentClearedPaths(repo, released, renamed, [".github/workflows/y.yml"])).size, 0);
    assert.equal((await contentClearedPaths(repo, "0".repeat(40), renamed, ["package.json", workflow])).size, 0);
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
  assert.equal(nothingToTest({ ...result, changedFiles: [".env.example", "packages/a/.env.local.sample"] }), true);
  assert.equal(nothingToTest({ ...result, changedFiles: [".env"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: ["package.json"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: ["package.json"] }, new Map([["package.json", "manifest"]])), true);
  assert.equal(nothingToTest({ ...result, changedFiles: ["package.json", "src/a.js"] }, new Map([["package.json", "manifest"]])), false);
  assert.equal(nothingToTest({ ...result, workflowTestCommands: [{ workflow: ".github/workflows/ci.yml", job: "test", command: "npm test" }] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: [".gitignore"], selectedTests: ["test/a.test.js"] }), false);
  assert.equal(nothingToTest({ ...result, changedFiles: [] }), false);
  assert.equal(nothingToTest({ ...result, mode: "FULL" }), false);
  assert.equal(nothingToTest({ ...result, selectedTests: ["test/docs.test.js"] }), false);
  assert.equal(nothingToTest({ ...result, testPhases: ["node scripts/check-docs.mjs"] }), false);
  assert.equal(nothingToTest({ ...result, fallbackReasons: ["unknown"] }), false);
});
