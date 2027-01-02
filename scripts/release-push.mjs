// SPDX-License-Identifier: MIT
// Pushes a CLI release commit without the local pre-push verify, then tags it (npm run release:tag).
//
// The release commit only bumps versions and the Core pin, yet the pin change makes the pre-push hook run every test
// on the dev PC (12-15 minutes). Core CI runs the same full suite on the commit, and release-cli.yml's
// require-green-ci holds publishing until it passes, so the local run only repeated it. The skip is narrow:
//   - HEAD must be a "Release CLI <version>" commit whose parent is origin/main, so no other commit rides along
//     unverified (push fixes first, with a normal verified push, then rebase the release commit on them);
//   - it may change only the files a version bump changes (RELEASE_BUMP_FILES);
//   - the agent packaging check (versions and pins agree) runs first;
//   - the engine being released must have a passing "Selection regression" run, so a release cannot narrow real
//     repositories less than the last one did. A tag cannot be moved, so this is checked before anything is pushed.
//
// Usage: npm run release:push   (from the committed release commit)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The files every release commit from 0.3.100 to 0.3.102 changed, and nothing else. */
export const RELEASE_BUMP_FILES = new Set([
  "README.md",
  "action.yml",
  "docs/agent-installation.md",
  "examples/github-actions-check-plan.yml",
  "examples/github-actions-step-plan.yml",
  "integrations/agent-plugin/.claude-plugin/plugin.json",
  "integrations/agent-plugin/.codex-plugin/plugin.json",
  "integrations/agent-plugin/.cursor-plugin/plugin.json",
  "integrations/agent-plugin/codex.mcp.json",
  "integrations/agent-plugin/mcp.json",
  "integrations/agent-plugin/plugin.json",
  "integrations/agent-plugin/scripts/launch-diffci-mcp.cjs",
  "integrations/azure-devops/DiffCIObserve/index.js",
  "integrations/azure-devops/DiffCIObserve/task.json",
  "integrations/azure-devops/vss-extension.json",
  "integrations/bitbucket/Dockerfile",
  "integrations/bitbucket/README.md",
  "integrations/bitbucket/pipe.yml",
  "integrations/circleci/README.md",
  "integrations/circleci/orb.yml",
  "integrations/gitlab/README.md",
  "integrations/gitlab/templates/observe/template.yml",
  "integrations/muse-plugin/.muse-plugin/plugin.json",
  "integrations/muse-plugin/scripts/launch-diffci-mcp.cjs",
  "marketplace.json",
  "packages/diffci-cli/package-lock.json",
  "packages/diffci-cli/package.json",
  "server.json",
]);

/**
 * Why this commit may not skip the local verify, or undefined when it may.
 * @param {{ subject: string, version: string, parent: string, originMain: string, files: string[] }} commit
 */
export function releasePushProblem({ subject, version, parent, originMain, files }) {
  if (subject !== `Release CLI ${version}`) return `HEAD is "${subject}", not "Release CLI ${version}": push it with a normal git push.`;
  if (parent !== originMain) return "HEAD's parent is not origin/main: push the other commits first with a normal git push, then rebase the release commit on origin/main.";
  if (!files.includes("packages/diffci-cli/package.json")) return "The release commit does not change packages/diffci-cli/package.json.";
  const extra = files.filter((file) => !RELEASE_BUMP_FILES.has(file));
  if (extra.length) return `The release commit changes files a version bump does not: ${extra.join(", ")}. Commit them separately and push them with a normal git push.`;
  return undefined;
}

/**
 * Why the engine may not be released, or undefined when a passing "Selection regression" run planned the same code.
 * @param {string[]} passedShas head commits of the passing runs
 * @param {(sha: string) => boolean} sameEngine whether that commit has the released engine, CLI source and baseline
 */
export function selectionGateProblem(passedShas, sameEngine) {
  if (passedShas.some(sameEngine)) return undefined;
  return "No passing Selection regression run has this engine. Wait for the run on main, or start one: gh workflow run selection-regression.yml --ref main. If it failed, the release would narrow real repositories less than before.";
}

/** Whether `sha` holds the engine the CLI pins, and the CLI source and baseline of HEAD. */
function hasReleasedEngine(sha) {
  const pin = /#([0-9a-f]{40})$/.exec(JSON.parse(readFileSync("packages/diffci-cli/package.json", "utf8")).dependencies["@diffci.com/core"])?.[1];
  if (!pin) throw new Error("packages/diffci-cli/package.json does not pin @diffci.com/core to a commit.");
  const same = (from, ...paths) => {
    try { execFileSync("git", ["diff", "--quiet", from, sha, "--", ...paths], { stdio: "ignore" }); return true; }
    catch { return false; } // also when this clone lacks the commit, such as a deleted branch's
  };
  return same(pin, "src") && same("HEAD", "packages/diffci-cli/src", "scripts/selection-baseline.json", "scripts/selection-regression.mjs", ".github/workflows/selection-regression.yml");
}

/** Throws unless a passing run planned the released engine. Also the publishing workflow's check (--check-selection). */
function requireSelectionRun() {
  // A run that replayed an older published CLI (workflow_dispatch with cli-version) is titled so, and does not count.
  const passed = execFileSync("gh", ["api", "repos/DiffCI/core/actions/workflows/selection-regression.yml/runs?status=success&per_page=100",
    "--jq", '.workflow_runs[] | select(.display_title | startswith("Published CLI") | not) | .head_sha'], { encoding: "utf8" }).split("\n").filter(Boolean);
  const gateProblem = selectionGateProblem(passed, hasReleasedEngine);
  if (gateProblem) throw new Error(gateProblem);
}

function main() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  if (git("status", "--porcelain", "--untracked-files=no")) throw new Error("Commit the release first: the working tree has changes.");
  git("fetch", "-q", "origin", "main");
  const { version } = JSON.parse(readFileSync("packages/diffci-cli/package.json", "utf8"));
  const problem = releasePushProblem({
    subject: git("log", "-1", "--format=%s", "HEAD"),
    version,
    parent: git("rev-parse", "HEAD^"),
    originMain: git("rev-parse", "origin/main"),
    files: git("diff", "--name-only", "HEAD^", "HEAD").split("\n").filter(Boolean),
  });
  if (problem) throw new Error(problem);
  execFileSync(process.execPath, ["scripts/check-agent-packaging.mjs"], { stdio: "inherit" });
  requireSelectionRun();
  console.log(`Pushing Release CLI ${version} without the local verify: Core CI runs the full suite and gates publishing.`);
  execFileSync("git", ["push", "--no-verify", "origin", "HEAD:refs/heads/main"], { stdio: "inherit" });
  execFileSync(process.execPath, ["scripts/release-tags.mjs"], { stdio: "inherit" });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check-selection")) requireSelectionRun();
  else main();
}
