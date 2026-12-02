import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { analyzePlanIsolated, planAnalysisFailure } from "../../src/client/plan-analysis.js";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
}

function write(repo: string, path: string, contents: string): void {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function fixture(): { repo: string; base: string; head: string } {
  const repo = mkdtempSync(join(tmpdir(), "diffci-plan-analysis-"));
  git(repo, "init", "-q");
  git(repo, "config", "user.email", "test@diffci.local");
  git(repo, "config", "user.name", "DiffCI test");
  git(repo, "config", "core.autocrlf", "false");
  write(repo, "package.json", JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" } }));
  write(repo, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true }, include: ["src", "test"] }));
  write(repo, "src/a.js", "export const a = 1;\n");
  write(repo, "test/a.test.js", "import { a } from '../src/a.js'; export const check = () => a;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");
  write(repo, "src/a.js", "export const a = 2;\n");
  git(repo, "commit", "-q", "-am", "change");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

test("advisory plans run in the isolated analysis worker", async () => {
  const { repo, base, head } = fixture();
  try {
    const result = await analyzePlanIsolated({ repoPath: repo, base, head });
    assert.equal(result.advisoryOnly, true);
    assert.equal(result.base, base);
    assert.equal(result.head, head);
    assert.equal(result.plan.mode, "SELECTIVE");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("an advisory-plan timeout preserves its analysis stage and heap cap", async () => {
  const { repo, base, head } = fixture();
  try {
    await assert.rejects(
      analyzePlanIsolated({ repoPath: repo, base, head }, { timeoutMs: 1 }),
      (error: unknown) => {
        const failure = planAnalysisFailure(error);
        assert.equal(failure?.stage, "analysis");
        assert.equal(failure?.timedOut, true);
        assert.ok((failure?.heapLimitMb ?? 0) >= 256);
        assert.match(error instanceof Error ? error.message : String(error), /timed out after 1ms/);
        return true;
      },
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
