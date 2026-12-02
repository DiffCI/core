// SPDX-License-Identifier: MIT
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { replayCheckReuse } from "../../scripts/check-reuse-replay.js";

function git(repo: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
}

function write(repo: string, path: string, contents: string): void {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, contents, "utf8");
}

function commit(repo: string, message: string): string {
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", message);
  return git(repo, "rev-parse", "HEAD^{tree}");
}

function fixture(): string {
  const repo = mkdtempSync(join(tmpdir(), "diffci-check-reuse-replay-"));
  git(repo, "init", "--quiet");
  git(repo, "config", "user.email", "test@diffci.local");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "core.autocrlf", "false");
  write(repo, "package.json", JSON.stringify({ name: "fixture", type: "module", scripts: { check: "node scripts/check.mjs" } }));
  write(repo, "scripts/check.mjs", "import { readFileSync } from 'node:fs';\nexport const rules = readFileSync('config/rules.json', 'utf8');\n");
  write(repo, "config/rules.json", "{\"version\":1}\n");
  write(repo, "docs/guide.md", "first\n");
  return repo;
}

function append(repo: string, tree: string, at: string, status: "passed" | "failed" = "passed", wallMs = 100): void {
  const path = join(repo, ".git", "diffci", "outcomes.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({
    schema: "diffci.outcome.v1", produced_at: at, tree_sha: tree, verification: status === "passed" ? "passed" : "failed",
    diffci_version: "0.3.75", node_version: "24.0.0", checks: [{ id: "check", decision: "RUN", status, command: "npm run check", wall_ms: wallMs }],
  })}\n`, "utf8");
}

describe("check-result reuse replay", () => {
  it("reuses a static script pass across an unrelated tree but not after its input changes", () => {
    const repo = fixture();
    try {
      const first = commit(repo, "initial");
      write(repo, "docs/guide.md", "unrelated\n");
      const unrelated = commit(repo, "docs");
      write(repo, "config/rules.json", "{\"version\":2}\n");
      const inputChanged = commit(repo, "rules");
      append(repo, first, "2026-12-01T00:00:00.000Z", "passed", 100);
      append(repo, unrelated, "2026-12-01T00:01:00.000Z", "passed", 200);
      append(repo, inputChanged, "2026-12-01T00:02:00.000Z", "passed", 300);

      const report = replayCheckReuse({ repoPath: repo });
      assert.deepEqual(report.trees, { records: 3, resolved: 3, unavailable: 0 });
      assert.equal(report.checks.passed, 3);
      assert.equal(report.checks.passed_wall_ms, 600);
      assert.equal(report.checks.modeled, 3);
      assert.equal(report.checks.reusable, 1);
      assert.equal(report.checks.reusable_wall_ms, 200);
      assert.equal(report.checks.reusable_percent_of_passed_wall, 33.33);
      assert.deepEqual(report.by_check, [{ id: "check", passed_checks: 3, passed_wall_ms: 600, modeled_checks: 3, reusable_checks: 1, reusable_wall_ms: 200 }]);
      assert.ok(report.reasons.some((reason) => reason.reason === "reusable" && reason.wall_ms === 200));
      assert.ok(report.reasons.some((reason) => reason.reason === "no_prior_matching_pass" && reason.wall_ms === 400));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not revive an older pass after the newest matching input result failed", () => {
    const repo = fixture();
    try {
      const first = commit(repo, "initial");
      write(repo, "docs/guide.md", "second\n");
      const failed = commit(repo, "docs failed");
      write(repo, "docs/guide.md", "third\n");
      const later = commit(repo, "docs later");
      append(repo, first, "2026-12-01T00:00:00.000Z", "passed", 100);
      append(repo, failed, "2026-12-01T00:01:00.000Z", "failed", 200);
      append(repo, later, "2026-12-01T00:02:00.000Z", "passed", 300);

      const report = replayCheckReuse({ repoPath: repo });
      assert.equal(report.checks.passed, 2);
      assert.equal(report.checks.reusable, 0);
      assert.ok(report.reasons.some((reason) => reason.reason === "newest_matching_result_not_passed" && reason.wall_ms === 300));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
