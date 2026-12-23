// SPDX-License-Identifier: MIT
/** One batched read must answer exactly what a `git show` per file does (commit-files.ts). */
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { CommitFiles, resolveObjects } from "../../src/git/commit-files.js";

let repo = "";
let base = "";
let head = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const commit = (message: string) => {
  git("add", "-A");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", message);
  return git("rev-parse", "HEAD");
};
const show = (sha: string, path: string) => {
  const result = spawnSync("git", ["show", `${sha}:${path}`], { cwd: repo, encoding: "utf8" });
  return result.status === 0 ? result.stdout : undefined;
};

before(() => {
  repo = mkdtempSync(join(tmpdir(), "diffci-commit-files-"));
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  mkdirSync(join(repo, "dir with space"));
  writeFileSync(join(repo, "package.json"), "{}\n");
  writeFileSync(join(repo, "empty.txt"), "");
  writeFileSync(join(repo, "no-newline.txt"), "one\ntwo");
  writeFileSync(join(repo, "crlf.txt"), "one\r\ntwo\r\n");
  writeFileSync(join(repo, "looks-like-a-header.txt"), `${"a".repeat(40)} blob 3\nxyz\nHEAD:x missing\n`);
  writeFileSync(join(repo, "binary.dat"), Buffer.from([0, 255, 10, 13, 10, 0, 200, 10]));
  writeFileSync(join(repo, "dir with space", "é ü.txt"), "\ufeffaccents é\n");
  writeFileSync(join(repo, "gone.txt"), "here\n");
  base = commit("base");
  rmSync(join(repo, "gone.txt"));
  writeFileSync(join(repo, "package.json"), "{ \"private\": true }\n");
  writeFileSync(join(repo, "new.txt"), "new\n");
  head = commit("head");
});
after(() => rmSync(repo, { recursive: true, force: true }));

const PATHS = ["package.json", "missing.json", "empty.txt", "no-newline.txt", "crlf.txt", "looks-like-a-header.txt", "binary.dat", "dir with space/é ü.txt", "dir with space", "gone.txt", "new.txt", "missing with space.txt", "a\nb"];

describe("files at a commit", () => {
  it("reads the same content in a batch as git show does one by one", () => {
    const files = new CommitFiles(repo);
    files.prefetch([base, head], PATHS);
    for (const sha of [base, head]) for (const path of PATHS) assert.equal(files.read(sha, path), show(sha, path), `${sha.slice(0, 7)}:${path}`);
    assert.equal(files.read(head, "gone.txt"), undefined);
    assert.equal(files.read(base, "gone.txt"), "here\n");
  });

  it("answers prefetched paths, present or missing, without another process", () => {
    const files = new CommitFiles(repo);
    files.prefetch([base, head], ["package.json", "missing.json", "empty.txt"]);
    const listing = files.list(head);
    renameSync(join(repo, ".git"), join(repo, "moved"));
    try {
      assert.equal(files.read(head, "package.json"), "{ \"private\": true }\n");
      assert.equal(files.read(base, "package.json"), "{}\n");
      assert.equal(files.read(base, "empty.txt"), "");
      assert.equal(files.read(head, "missing.json"), undefined);
      assert.equal(files.list(head), listing);
    } finally {
      renameSync(join(repo, "moved"), join(repo, ".git"));
    }
  });

  it("leaves everything to git show when the batch fails", () => {
    const files = new CommitFiles(repo);
    renameSync(join(repo, ".git"), join(repo, "moved"));
    try { files.prefetch([base, head], ["package.json"]); } finally { renameSync(join(repo, "moved"), join(repo, ".git")); }
    assert.equal(files.read(base, "package.json"), "{}\n");
  });

  it("resolves several revisions at once, and none when one is unknown", () => {
    assert.deepEqual(resolveObjects(repo, ["HEAD~1^{commit}", `${head.slice(0, 10)}^{commit}`, "HEAD:package.json"]), [
      { sha: base, type: "commit" }, { sha: head, type: "commit" }, { sha: git("rev-parse", "HEAD:package.json"), type: "blob" },
    ]);
    for (const bad of ["nope^{commit}", "--help", "", "HEAD\nHEAD"]) assert.equal(resolveObjects(repo, ["HEAD", bad]), undefined, JSON.stringify(bad));
  });
});
