// SPDX-License-Identifier: MIT
/** createRepository writes a repository without `git add`, so it must match what git itself would commit. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";

import { commitAll, createRepository, headCommit, initGitRepository } from "./git-fixture.js";

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

it("createRepository makes the same trees as init, add and commit", () => {
  const root = mkdtempSync(join(tmpdir(), "diffci-git-fixture-"));
  const [fast, slow, refused] = ["fast", "slow", "refused"].map((name) => { mkdirSync(join(root, name)); return join(root, name); }) as [string, string, string];
  try {
    const versions: Record<string, string | undefined>[] = [
      { ".gitignore": "node_modules/\n", "a b/é.js": "x\r\ny", "src/x.js": "", "gone.txt": "1\n", "node_modules/p/i.js": "1", "p/node_modules/q.js": "2" },
      { "src/x.js": "új\n", "gone.txt": undefined, "new/deep/f.ts": "3\n" },
    ];
    const shas = createRepository(fast, ...versions);
    initGitRepository(slow, { autocrlf: "false" });
    const expected = versions.map((version) => {
      for (const [path, content] of Object.entries(version)) {
        const file = join(slow, path);
        if (content === undefined) { rmSync(file); continue; }
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content);
      }
      return commitAll(slow, "commit");
    });
    const trees = (dir: string, commits: string[]) => commits.map((sha) => git(dir, "rev-parse", `${sha}^{tree}`));
    assert.deepEqual(trees(fast, shas), trees(slow, expected));
    assert.equal(git(fast, "status", "--porcelain"), "");
    assert.equal(headCommit(fast), shas[1]);
    git(fast, "fsck", "--strict");

    writeFileSync(join(fast, "src/x.js"), "z");
    assert.equal(commitAll(fast, "again"), git(fast, "rev-parse", "HEAD"));
    assert.equal(git(fast, "rev-list", "--count", "HEAD"), "3");
    assert.throws(() => createRepository(refused, { ".gitignore": "*.log\n" }), /supports only/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
