// SPDX-License-Identifier: MIT
/**
 * Files as they were at a commit, read for one analysis (2026-12-23).
 *
 * Each `git show <sha>:<path>` is a process. One analysis started about 13 of them, which is most of its time
 * where processes start slowly (Windows, antivirus). The paths an analysis is about to ask for are known up
 * front, so `prefetch` reads them all with one `git cat-file --batch`; any other path still gets its own
 * `git show`. Commits are immutable, so every answer is kept for the analysis.
 */
import { spawnSync } from "node:child_process";

const MAX_BATCH_BYTES = 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Object id and type of each revision, in order, from one `git cat-file --batch-check`. Undefined when git
 * could not answer for every one of them; the caller then asks for each on its own, for git's own error.
 * Revisions go through stdin, so none can be read as an option.
 */
export function resolveObjects(repoPath: string | undefined, revisions: readonly string[]): { sha: string; type: string }[] | undefined {
  if (revisions.some((revision) => !revision || /[\0\r\n]/.test(revision))) return undefined;
  const result = spawnSync("git", ["cat-file", "--batch-check"], { cwd: repoPath, encoding: "utf8", input: revisions.map((revision) => `${revision}\n`).join(""), windowsHide: true });
  if (result.status !== 0) return undefined;
  const lines = result.stdout.trimEnd().split("\n").map((line) => /^([0-9a-f]{40,64}) (commit|tree|blob|tag) \d+$/.exec(line.trimEnd()));
  if (lines.length !== revisions.length || lines.some((line) => !line)) return undefined;
  return lines.map((line) => ({ sha: line![1]!, type: line![2]! }));
}

export class CommitFiles {
  private readonly contents = new Map<string, string | undefined>();
  private readonly listings = new Map<string, readonly string[]>();

  constructor(private readonly repoPath: string | undefined) {}

  /** A file's content at a commit, without touching the working tree. Undefined when it does not exist there
   * (a file added since, or deleted), which is a common case and not an error. */
  read(sha: string, path: string): string | undefined {
    const key = `${sha}:${path}`;
    if (!this.contents.has(key)) {
      const result = spawnSync("git", ["show", key], { cwd: this.repoPath, encoding: "utf8", maxBuffer: MAX_FILE_BYTES });
      this.contents.set(key, result.status === 0 ? result.stdout ?? "" : undefined);
    }
    return this.contents.get(key);
  }

  /** Every file path at a commit. Empty when the listing fails. */
  list(sha: string): readonly string[] {
    let listing = this.listings.get(sha);
    if (!listing) {
      const result = spawnSync("git", ["ls-tree", "-r", "--full-tree", "--name-only", "-z", sha], { cwd: this.repoPath, encoding: "utf8", maxBuffer: MAX_FILE_BYTES });
      listing = result.status === 0 ? (result.stdout ?? "").split("\0").filter(Boolean) : [];
      this.listings.set(sha, listing);
    }
    return listing;
  }

  /**
   * Read `paths` at every one of `shas` in one process. Only what git answers plainly is kept: a blob, or a
   * path it says is missing. Anything else (a directory, an oversized file, a failed or cut-short batch) is
   * left for `read` to ask about on its own, so a prefetch never changes an answer.
   */
  prefetch(shas: readonly string[], paths: Iterable<string>): void {
    const keys = [...new Set([...paths].flatMap((path) => shas.map((sha) => `${sha}:${path}`)))]
      .filter((key) => !this.contents.has(key) && !/[\0\r\n]/.test(key));
    if (keys.length < 2) return;
    const result = spawnSync("git", ["cat-file", "--batch"], { cwd: this.repoPath, input: keys.map((key) => `${key}\n`).join(""), maxBuffer: MAX_BATCH_BYTES, windowsHide: true });
    if (result.status !== 0 || !result.stdout) return;
    // "<id> <type> <size>\n<bytes>\n" for an object, "<what was asked> missing\n" otherwise.
    const output = result.stdout;
    let offset = 0;
    for (const key of keys) {
      const headerEnd = output.indexOf(10, offset);
      if (headerEnd < 0) return;
      const header = output.toString("utf8", offset, headerEnd);
      offset = headerEnd + 1;
      if (header === `${key} missing`) {
        this.contents.set(key, undefined);
        continue;
      }
      const object = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(header);
      if (!object) return;
      const end = offset + Number(object[2]);
      if (end >= output.length || output[end] !== 10) return;
      if (object[1] === "blob" && end - offset <= MAX_FILE_BYTES) this.contents.set(key, output.toString("utf8", offset, end));
      offset = end + 1;
    }
  }
}
