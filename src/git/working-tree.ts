// SPDX-License-Identifier: MIT
// Copied from packages/diffci-cli/src/client/working-tree.ts (#331) so a caller without the CLI, such as the Vitest
// plugin, can plan uncommitted changes. The CLI keeps its copy until its Core pin includes this file; then it imports
// it from here. Keep the two identical until then.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface WorkingTreeSnapshot {
  /** The real checked-out commit this snapshot is relative to. */
  baseSha: string;
  /** Git tree identity covering tracked, staged, unstaged, and non-ignored untracked files. */
  treeSha: string;
  /** Unreachable commit used only so the existing commit-range analyzer can inspect the tree. */
  commitSha: string;
  changed: boolean;
  /** Files left out of the snapshot because they differ from HEAD only by a CRLF checkout of LF content (crlfCheckouts). */
  lineEndingOnly?: string[];
}

/** One path that differs between two snapshots. A rename is a deletion plus an addition. */
export interface SnapshotChange {
  path: string;
  status: "added" | "modified" | "deleted";
}

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runGit(repoPath: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): GitResult {
  const result = spawnSync("git", args, {
    cwd: repoPath,
    env: env ? { ...process.env, ...env } : process.env,
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function requireGit(repoPath: string, args: string[], context: string, env?: NodeJS.ProcessEnv, input?: string): string {
  const result = runGit(repoPath, args, env, input);
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `git exited with status ${String(result.status)}`;
    throw new Error(`${context}: ${detail.split("\n")[0]}`);
  }
  return result.stdout.trim();
}

/**
 * The checked-out commit, or a plain reason there is none (2026-12-08). Git's own words ("fatal: Needed a single
 * revision") told a user in a fresh scratch repository nothing, and the usage count filed them as "other".
 */
function resolveHead(repoPath: string): string {
  const head = runGit(repoPath, ["rev-parse", "--verify", "HEAD^{commit}"]);
  if (head.status === 0) return head.stdout.trim();
  if (runGit(repoPath, ["rev-parse", "--git-dir"]).status !== 0) {
    throw new Error("this folder is not inside a Git repository: DiffCI verifies a change against a commit, so run it inside a Git checkout");
  }
  // HEAD names a branch that does not exist yet: a new repository, or a new orphan branch.
  if (runGit(repoPath, ["symbolic-ref", "-q", "HEAD"]).status === 0) {
    throw new Error("the checked-out branch has no commit yet: DiffCI verifies a change against HEAD, so commit once (an empty commit is enough) and rerun");
  }
  const detail = head.stderr.trim() || head.stdout.trim() || `git exited with status ${String(head.status)}`;
  throw new Error(`could not resolve repository HEAD: ${detail.split("\n")[0]}`);
}

/**
 * Files staged in the temporary index that differ from the base tree only because the checkout has CRLF
 * where the commit has LF (2026-11-15). On diffci.com, 968 of 1,020 "changed" files were such checkouts
 * next to 52 real changes. The earlier rule (2026-11-06, DentalPresence's pre-push hook) cleared them only
 * when nothing else had changed, so the analysis
 * resolved readers for every one, chose the full suite, and verify took 15 minutes. `git status` calls
 * these files clean, and so does the snapshot now, whatever else changed; the receipt lists them.
 */
function crlfCheckouts(repoPath: string, baseTreeSha: string, indexEnvironment: NodeJS.ProcessEnv): string[] {
  const modified = requireGit(repoPath, ["diff-index", "--cached", "--no-renames", "--diff-filter=M", "--name-only", "-z", baseTreeSha], "could not compare the working tree with HEAD", indexEnvironment)
    .split("\0").filter(Boolean);
  const candidates: Array<{ path: string; normalized: Buffer }> = [];
  for (const path of modified) {
    let checkedOut: Buffer;
    try { checkedOut = readFileSync(join(repoPath, path)); } catch { continue; }
    if (!checkedOut.includes(13)) continue;
    candidates.push({ path, normalized: Buffer.from(checkedOut.toString("latin1").replace(/\r\n/g, "\n"), "latin1") });
  }
  if (candidates.length === 0) return [];
  // One batch read of the committed blobs: `--batch` prints "<sha> blob <size>\n<bytes>\n" per object.
  const batch = spawnSync("git", ["cat-file", "--batch"], {
    cwd: repoPath,
    input: candidates.map(({ path }) => `${baseTreeSha}:${path}\n`).join(""),
    maxBuffer: 1024 * 1024 * 1024,
    windowsHide: true,
  });
  if (batch.status !== 0) return [];
  const output = batch.stdout;
  const found: string[] = [];
  let offset = 0;
  for (const { path, normalized } of candidates) {
    const headerEnd = output.indexOf(10, offset);
    if (headerEnd < 0) break;
    const header = output.subarray(offset, headerEnd).toString("utf8").split(" ");
    if (header[1] !== "blob") { offset = headerEnd + 1; continue; }
    const size = Number(header[2]);
    const committed = output.subarray(headerEnd + 1, headerEnd + 1 + size);
    offset = headerEnd + 1 + size + 1;
    if (!committed.includes(13) && normalized.equals(committed)) found.push(path);
  }
  return found;
}

/**
 * Untracked `node_modules` symlinks staged in the temporary index (2026-12-29). They are installed
 * dependencies, never part of a change.
 *
 * WHY. The usual ignore rule, `node_modules/`, matches directories only, and to Git a symlink is not one.
 * DiffCI links the checkout's node_modules into its temporary worktrees, so on Linux and macOS the link
 * was captured as a new file: `verify --staged` and `--paths` always ended blocked ("did not reproduce the
 * verified files"), and a commit range could not be verified in one (core#502: Claude's GitHub Action
 * stopped on a correct change). Windows links are junctions, which Git reads as directories.
 *
 * A link that HEAD or the user's own index holds is a real change and stays in the snapshot.
 */
function untrackedModuleLinks(repoPath: string, baseTreeSha: string, indexEnvironment: NodeJS.ProcessEnv): string[] {
  const added = requireGit(repoPath, ["diff-index", "--cached", "--no-renames", "--diff-filter=A", "-z", baseTreeSha, "--", ":(glob)**/node_modules"], "could not compare the working tree with HEAD", indexEnvironment)
    .split("\0").filter(Boolean);
  const links: string[] = [];
  // Raw format: ":<old mode> <new mode> <old sha> <new sha> A", then the path.
  for (let i = 0; i + 1 < added.length; i += 2) if (added[i]!.split(" ")[1] === "120000") links.push(added[i + 1]!);
  if (links.length === 0) return [];
  const staged = new Set(requireGit(repoPath, ["--literal-pathspecs", "ls-files", "-z", "--", ...links], "could not inspect the repository index").split("\0").filter(Boolean));
  return links.filter((path) => !staged.has(path));
}

/**
 * Materialize the current worktree as a Git tree without changing the user's index or checkout.
 *
 * A temporary index begins at HEAD and stages the working tree into that isolated index. Git therefore
 * applies the repository's normal ignore rules, executable-bit handling, symlink handling, and clean
 * filters, while the real index and every source file stay untouched. The resulting tree SHA is a
 * content-addressed verification identity. The synthetic commit is intentionally unreachable and is
 * used only by DiffCI's existing commit-to-commit analyzer.
 */
export function captureWorkingTreeSnapshot(repoPathInput: string): WorkingTreeSnapshot {
  return captureTree(repoPathInput, { kind: "working-tree" });
}

/** What a scoped verification covers: HEAD plus the index (`--staged`), or HEAD plus these working-tree paths (`--paths`). */
export type VerificationTreeScope = { kind: "staged" } | { kind: "paths"; paths: readonly string[] };

/**
 * The tree a scoped verification checks (2026-11-17): HEAD plus only the staged content, or HEAD plus only
 * the named working-tree paths, built in a temporary index like the working-tree snapshot.
 *
 * WHY. Several agent sessions shared one DentalPresence checkout; `verify --changed` before a 3-file commit
 * verified another session's 30 uncommitted files too (341 of 638 test files, about 8 minutes, failed on
 * the other session's code). HEAD plus those 3 files alone selected 12 test files and passed in 12 s.
 *
 * `--staged` reads a copy of the real index, so another session staging at the same moment can never see a
 * half-written index of ours, and ours is never rewritten. `--paths` are literal pathspecs: Next.js route
 * folders such as `app/[slug]` are names, not globs. A path deleted in the working tree is a deletion.
 */
export function captureScopedTree(repoPathInput: string, scope: VerificationTreeScope): WorkingTreeSnapshot {
  return captureTree(repoPathInput, scope);
}

function captureTree(repoPathInput: string, scope: { kind: "working-tree" } | VerificationTreeScope): WorkingTreeSnapshot {
  const repoPath = resolve(repoPathInput);
  const baseSha = resolveHead(repoPath);
  const baseTreeSha = requireGit(repoPath, ["rev-parse", "--verify", "HEAD^{tree}"], "could not resolve repository HEAD tree");
  const unmerged = requireGit(repoPath, ["ls-files", "--unmerged"], "could not inspect the repository index");
  if (unmerged !== "") throw new Error("the repository index contains unresolved merge entries");

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "diffci-working-tree-"));
  const temporaryIndex = join(temporaryDirectory, "index");
  const indexEnvironment = { GIT_INDEX_FILE: temporaryIndex };
  try {
    let lineEndingOnly: string[] = [];
    if (scope.kind === "staged") {
      const indexPath = resolve(repoPath, requireGit(repoPath, ["rev-parse", "--git-path", "index"], "could not locate the repository index"));
      if (existsSync(indexPath)) copyFileSync(indexPath, temporaryIndex);
      else requireGit(repoPath, ["read-tree", baseSha], "could not initialize the verification snapshot", indexEnvironment);
    } else {
      requireGit(repoPath, ["read-tree", baseSha], "could not initialize the verification snapshot", indexEnvironment);
      if (scope.kind === "working-tree") {
        requireGit(repoPath, ["add", "-A", "--", "."], "could not capture the working tree", indexEnvironment);
        const links = untrackedModuleLinks(repoPath, baseTreeSha, indexEnvironment);
        if (links.length > 0) requireGit(repoPath, ["update-index", "--force-remove", "-z", "--stdin"], "could not leave linked dependencies out of the snapshot", indexEnvironment, `${links.join("\0")}\0`);
      } else {
        if (scope.paths.length === 0) throw new Error("--paths needs at least one path");
        requireGit(repoPath, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], "could not capture the given paths", indexEnvironment, `${scope.paths.join("\0")}\0`);
      }
      lineEndingOnly = crlfCheckouts(repoPath, baseTreeSha, indexEnvironment);
      if (lineEndingOnly.length > 0) {
        requireGit(repoPath, ["reset", "-q", baseSha, "--pathspec-from-file=-", "--pathspec-file-nul"], "could not leave line-ending-only files out of the snapshot", indexEnvironment, `${lineEndingOnly.join("\0")}\0`);
      }
    }
    const treeSha = requireGit(repoPath, ["write-tree"], "could not write the verification tree", indexEnvironment);
    const identityEnvironment = {
      GIT_AUTHOR_NAME: "DiffCI",
      GIT_AUTHOR_EMAIL: "snapshot@diffci.local",
      GIT_COMMITTER_NAME: "DiffCI",
      GIT_COMMITTER_EMAIL: "snapshot@diffci.local",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    };
    const commitSha = requireGit(
      repoPath,
      ["commit-tree", treeSha, "-p", baseSha],
      "could not create the verification snapshot",
      identityEnvironment,
      "DiffCI working tree snapshot\n",
    );
    return { baseSha, treeSha, commitSha, changed: treeSha !== baseTreeSha, ...(lineEndingOnly.length > 0 ? { lineEndingOnly } : {}) };
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

/** The tree of HEAD, for comparing a snapshot with the checked-out commit. */
export function headTree(repoPathInput: string): string {
  return requireGit(resolve(repoPathInput), ["rev-parse", "--verify", "HEAD^{tree}"], "could not resolve repository HEAD tree");
}

/** The paths that differ between two snapshot trees of the same repository. */
export function snapshotChanges(repoPathInput: string, beforeTreeSha: string, afterTreeSha: string): SnapshotChange[] {
  if (beforeTreeSha === afterTreeSha) return [];
  const fields = requireGit(
    resolve(repoPathInput),
    ["diff-tree", "-r", "--no-renames", "--name-status", "-z", beforeTreeSha, afterTreeSha],
    "could not compare verification snapshots",
  ).split("\0").filter(Boolean);
  const changes: SnapshotChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i]!;
    changes.push({ path: fields[i + 1]!, status: status === "A" ? "added" : status === "D" ? "deleted" : "modified" });
  }
  return changes;
}
