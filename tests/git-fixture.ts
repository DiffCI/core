// SPDX-License-Identifier: MIT
/**
 * Git repositories for tests, in as few processes as possible (2026-12-23). A full test run creates hundreds of
 * them, and starting git is what those tests spend most of their time on under Windows: about 30 ms a time, and
 * no faster in parallel.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * `git init` with an identity to commit as. Settings go straight into the repository's config, not through one
 * `git config` each. `maintenance.auto` off: every commit otherwise starts another git to look for upkeep. No
 * template: it only copies sample hooks.
 */
export function initGitRepository(dir: string, core: Record<string, string> = {}): void {
  git(dir, "init", "--quiet", "--template=");
  const settings = Object.entries(core).map(([name, value]) => `\t${name} = ${value}\n`).join("");
  appendFileSync(join(dir, ".git", "config"), `[user]\n\tname = Core Test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n${settings ? `[core]\n${settings}` : ""}`);
}

/** Commit everything in the working tree of an initGitRepository repository and return the commit's id. */
export function commitAll(dir: string, message: string): string {
  git(dir, "add", "--all");
  git(dir, "commit", "--quiet", "--message", message);
  const head = readFileSync(join(dir, ".git", "HEAD"), "utf8").trim();
  const sha = head.startsWith("ref: ") ? readFileSync(join(dir, ".git", head.slice(5)), "utf8").trim() : head;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Unexpected HEAD in ${dir}: ${sha}`);
  return sha;
}
