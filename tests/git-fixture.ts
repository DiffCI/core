// SPDX-License-Identifier: MIT
/**
 * Git repositories for tests, in as few processes as possible (2026-12-23). A full test run creates hundreds of
 * them, and starting git is what those tests spend most of their time on under Windows: about 30 ms a time, and
 * no faster in parallel.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const IDENTITY = "[user]\n\tname = Core Test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * `git init` with an identity to commit as. Settings go straight into the repository's config, not through one
 * `git config` each. `maintenance.auto` off: every commit otherwise starts another git to look for upkeep. No
 * template: it only copies sample hooks.
 */
export function initGitRepository(dir: string, core: Record<string, string> = {}): void {
  git(dir, "init", "--quiet", "--template=");
  const settings = Object.entries(core).map(([name, value]) => `\t${name} = ${value}\n`).join("");
  appendFileSync(join(dir, ".git", "config"), `${IDENTITY}${settings ? `[core]\n${settings}` : ""}`);
}

/** Commit everything in the working tree of an initGitRepository repository and return the commit's id. */
export function commitAll(dir: string, message: string): string {
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", message);
  return headCommit(dir);
}

/** The commit checked out in a repository made here, read without starting git. */
export function headCommit(dir: string): string {
  const head = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
  const sha = head.startsWith("ref: ") ? readFileSync(join(dir, ".git", head.slice(5)), "utf8").trim() : head;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Unexpected HEAD in ${dir}: ${sha}`);
  return sha;
}

/**
 * A new repository in `dir` with one commit per entry of `versions`, checked out at the last one, in two git
 * processes instead of the five that initGitRepository and two commitAll take. Each version is laid over the one
 * before it; `undefined` deletes a file. Returns the commit ids. Contents are stored byte for byte. As with `git add`,
 * a file the root `.gitignore` names is written but not committed; only `directory/` lines are supported there. The
 * repository can be committed to again with commitAll.
 */
export function createRepository(dir: string, ...versions: Record<string, string | undefined>[]): string[] {
  const gitDir = join(dir, ".git");
  for (const path of ["objects/info", "objects/pack", "refs/heads", "refs/tags"]) mkdirSync(join(gitDir, path), { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  const windows = process.platform === "win32";
  writeFileSync(join(gitDir, "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tautocrlf = false\n\tfilemode = ${!windows}\n${windows ? "\tsymlinks = false\n\tignorecase = true\n" : ""}${IDENTITY}`);
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  const files = new Map<string, string>();
  let ignored: string[] = [];
  let input = "";
  versions.forEach((version, index) => {
    if (".gitignore" in version) {
      const lines = (version[".gitignore"] ?? "").split("\n").filter(Boolean);
      if (index > 0 || lines.some((line) => !/^[\w-]+\/$/.test(line))) throw new Error("createRepository supports only `directory/` lines in the first version's .gitignore");
      ignored = lines.map((line) => line.slice(0, -1));
    }
    input += `commit refs/heads/main\nmark :${index + 1}\ncommitter Core Test <test@example.invalid> ${1_700_000_000 + index} +0000\n${data(`commit ${index + 1}`)}`;
    for (const [path, content] of Object.entries(version)) {
      if (/["\n\\]/.test(path)) throw new Error(`Unsupported path: ${path}`);
      const tracked = !path.split("/").slice(0, -1).some((directory) => ignored.includes(directory));
      if (content === undefined) files.delete(path);
      else files.set(path, content);
      if (tracked) input += content === undefined ? `D ${path}\n` : `M 100644 inline ${path}\n${data(content)}`;
    }
    input += `\nget-mark :${index + 1}\n`;
  });
  for (const [path, content] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const shas = execFileSync("git", ["fast-import", "--quiet", "--done"], { cwd: dir, encoding: "utf8", input: `${input}done\n` }).trim().split("\n");
  if (shas.length !== versions.length || shas.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) throw new Error(`Unexpected fast-import output: ${shas.join(" ")}`);
  git(dir, "read-tree", "HEAD");
  return shas;
}
