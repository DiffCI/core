import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureWorkingTreeSnapshot } from "../../src/client/working-tree.js";
import { blockReason } from "../../src/client/usage-signal.js";

// 2026-12-08: a fresh scratch repository blocked with git's own "fatal: Needed a single revision".
test("a repository with no commit, or no repository, says so plainly and is counted as such", () => {
  const dir = mkdtempSync(join(tmpdir(), "diffci-head-"));
  try {
    const outside = join(dir, "plain");
    execFileSync("git", ["init", "-q", join(dir, "repo")]);
    writeFileSync(join(dir, "repo", "a.js"), "export const a = 1;\n");
    const messageOf = (path: string) => { try { captureWorkingTreeSnapshot(path); return ""; } catch (error) { return (error as Error).message; } };

    const empty = messageOf(join(dir, "repo"));
    assert.match(empty, /^the checked-out branch has no commit yet/);
    assert.equal(blockReason({ verification: "blocked", reason: empty, analysis: { status: "ERROR", stage: "context" } }), "no_commit");

    execFileSync("git", ["-C", join(dir, "repo"), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"]);
    assert.equal(captureWorkingTreeSnapshot(join(dir, "repo")).changed, true);

    // A new orphan branch has no commit either, although the repository does.
    execFileSync("git", ["-C", join(dir, "repo"), "checkout", "-q", "--orphan", "fresh"]);
    assert.match(messageOf(join(dir, "repo")), /^the checked-out branch has no commit yet/);

    // A folder outside any repository (GIT_CEILING_DIRECTORIES keeps git from finding one above the temp dir).
    mkdirSync(outside);
    const previous = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = dir;
    try {
      const none = messageOf(outside);
      assert.match(none, /^this folder is not inside a Git repository/);
      assert.equal(blockReason({ verification: "blocked", reason: none, analysis: { status: "ERROR", stage: "context" } }), "not_a_repository");
    } finally {
      if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = previous;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
