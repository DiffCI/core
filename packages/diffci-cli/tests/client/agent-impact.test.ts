import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { agentExplain, agentImpact } from "../../src/client/agent-selection.js";

/**
 * `diffci impact` / `diffci_impact` and `diffci explain` / `diffci_explain` (#408): what an edit to a file
 * would reach, asked before the edit, and why one test is or is not in the plan.
 */

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function write(root: string, path: string, contents: string): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "diffci-agent-impact-"));
  git(dir, "init", "--quiet", "-b", "main");
  git(dir, "config", "user.email", "test@diffci.local");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "core.autocrlf", "false");
  write(dir, ".gitignore", "node_modules\n");
  write(dir, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { test: "node --test" } }));
  write(dir, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test"] }));
  write(dir, "src/alpha.js", "export const alpha = () => 1;\n");
  write(dir, "src/beta.js", "export const beta = () => 2;\n");
  write(dir, "test/alpha.test.js", "import test from 'node:test'; import { alpha } from '../src/alpha.js'; test('alpha', () => alpha());\n");
  write(dir, "test/beta.test.js", "import test from 'node:test'; import { beta } from '../src/beta.js'; test('beta', () => beta());\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "initial");
  return dir;
}

describe("impact before editing (#408)", () => {
  it("names the test an edit to a source file would reach, and why, without changing anything", async () => {
    const dir = fixture();
    try {
      const head = git(dir, "rev-parse", "HEAD");
      const impact = await agentImpact(dir, ["src/alpha.js", "./src/new-file.js"]);
      assert.equal(impact.status, "observed", impact.reason);
      assert.equal(impact.tests_executed, false);
      assert.equal(impact.reach, "selected");
      assert.deepEqual(impact.tests, ["test/alpha.test.js"]);
      assert.deepEqual(impact.paths, ["src/alpha.js"]);
      assert.deepEqual(impact.missing_paths, ["src/new-file.js"]);
      const evidence = (impact.reasons as Record<string, { changed_file: string; reason: string }>)["test/alpha.test.js"];
      assert.equal(evidence?.changed_file, "src/alpha.js");
      assert.ok(evidence?.reason);
      // Read-only: no commit, no edit.
      assert.equal(git(dir, "rev-parse", "HEAD"), head);
      assert.equal(git(dir, "status", "--porcelain"), "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses paths outside the repository and reports nothing to reach for files that do not exist yet", async () => {
    const dir = fixture();
    try {
      assert.equal((await agentImpact(dir, ["../elsewhere.js"])).status, "blocked");
      const missing = await agentImpact(dir, ["src/gamma.js"]);
      assert.equal(missing.status, "blocked");
      assert.match(missing.reason, /none of the paths exists yet/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("explains a selected and an unselected test for a planned edit, and the current change", async () => {
    const dir = fixture();
    try {
      const selected = await agentExplain(dir, "test/alpha.test.js", ["src/alpha.js"]);
      assert.equal(selected.verdict, "SELECTED");
      assert.equal((selected.evidence as { changed_file?: string } | undefined)?.changed_file, "src/alpha.js");
      const other = await agentExplain(dir, "test/beta.test.js", ["src/alpha.js"]);
      assert.equal(other.verdict, "NOT_SELECTED");
      assert.equal(other.evidence, undefined);

      assert.equal((await agentExplain(dir, "test/beta.test.js")).verdict, "NOTHING_CHANGED");
      write(dir, "src/beta.js", "export const beta = () => 3;\n");
      const current = await agentExplain(dir, "test/beta.test.js");
      assert.equal(current.verdict, "SELECTED");
      assert.deepEqual(current.changed_files, ["src/beta.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
