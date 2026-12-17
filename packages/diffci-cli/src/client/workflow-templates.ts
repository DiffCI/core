import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { detectPackageManager, type SupportedPackageManager } from "./install.js";

/** GitHub-hosted runner and Node 24 action pins shared by every workflow the CLI generates. */
export const RUNNER = "ubuntu-26.04";
export const CHECKOUT_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1"; // actions/checkout v7.0.1
export const SETUP_NODE_SHA = "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"; // actions/setup-node v7.2.0
export const UPLOAD_ARTIFACT_SHA = "cf430e030ddbb5b0abf93d22962f4752f3646cd9"; // actions/upload-artifact v7.0.2

export function diffciWorkflow(version: string): string {
  return `name: DiffCI observation
on: [push, pull_request]
permissions:
  contents: read
jobs:
  diffci:
    runs-on: ${RUNNER}
    continue-on-error: true
    steps:
      - uses: actions/checkout@${CHECKOUT_SHA} # immutable checkout pin
        with:
          fetch-depth: 0
      - uses: actions/setup-node@${SETUP_NODE_SHA} # immutable setup-node pin
        with:
          node-version: 22
      - run: npx "@diffci.com/diffci@${version}" observe --no-send
`;
}

/**
 * The commands that install a JavaScript repository's dependencies in CI, for the verification workflow:
 * verify runs the repository's tests, which a fresh checkout cannot run before its dependencies are
 * installed (every receipt then fails, 2026-11-18). Empty when the package manager is not known, or is
 * Bun, which needs a setup action this template does not pin.
 */
export function dependencyInstallCommands(manager: SupportedPackageManager | undefined, hasLockfile: boolean, yarnBerry = false): string[] {
  // pnpm and Yarn 2+ install frozen by default in CI, which fails without a lockfile; Yarn 2+ spells it --immutable.
  switch (manager) {
    case "npm": return [hasLockfile ? "npm ci" : "npm install"];
    case "pnpm": return ["corepack enable", hasLockfile ? "pnpm install --frozen-lockfile" : "pnpm install --no-frozen-lockfile"];
    case "yarn": return ["corepack enable", yarnBerry ? (hasLockfile ? "yarn install --immutable" : "yarn install --no-immutable") : hasLockfile ? "yarn install --frozen-lockfile" : "yarn install"];
    default: return [];
  }
}

/** How the verification workflow installs `repoPath`'s dependencies before verify runs its tests. */
export function verificationInstallCommands(repoPath: string): string[] {
  if (!existsSync(join(repoPath, "package.json"))) return [];
  let manager: SupportedPackageManager;
  try { manager = detectPackageManager(repoPath); } catch { return []; }
  const lockfiles = manager === "pnpm" ? ["pnpm-lock.yaml"] : manager === "yarn" ? ["yarn.lock"] : ["package-lock.json", "npm-shrinkwrap.json"];
  const hasLockfile = lockfiles.some((name) => existsSync(join(repoPath, name)));
  const yarnBerry = existsSync(join(repoPath, ".yarnrc.yml")) || /"packageManager"\s*:\s*"yarn@(?!1\.)/.test(readFileSync(join(repoPath, "package.json"), "utf8"));
  return dependencyInstallCommands(manager, hasLockfile, yarnBerry);
}

function installStep(commands: readonly string[]): string {
  if (commands.length === 0) {
    return "      # Install the repository's dependencies here: verify runs its tests.\n";
  }
  const run = commands.length === 1 ? ` ${commands[0]}` : ` |\n${commands.map((command) => `          ${command}`).join("\n")}`;
  return `      - name: Install dependencies\n        run:${run}\n`;
}

export function diffciVerificationWorkflow(version: string, installCommands: readonly string[] = []): string {
  return `name: DiffCI verification
on: [push, pull_request]
permissions:
  contents: read
jobs:
  diffci-verify:
    name: DiffCI verification
    runs-on: ${RUNNER}
    steps:
      - uses: actions/checkout@${CHECKOUT_SHA} # immutable checkout pin
        with:
          fetch-depth: 0
          ref: \${{ github.event.pull_request.head.sha || github.sha }}
      - uses: actions/setup-node@${SETUP_NODE_SHA} # immutable setup-node pin
        with:
          node-version: 22
${installStep(installCommands)}      - name: Verify changed code
        run: npx "@diffci.com/diffci@${version}" verify --json --out "$RUNNER_TEMP/diffci-verification.json"
      - name: Upload verification receipt
        if: always()
        uses: actions/upload-artifact@${UPLOAD_ARTIFACT_SHA} # immutable upload-artifact v7 pin
        with:
          name: diffci-verification-\${{ github.run_id }}-\${{ github.run_attempt }}
          path: \${{ runner.temp }}/diffci-verification.json
          if-no-files-found: warn
`;
}

/**
 * The pull request merge gate: DiffCI/core's Action runs the affected tests, names the coding agent that
 * wrote the change, and posts the "DiffCI merge gate" check that branch protection can require. The Action
 * is pinned to this release's tag (release tags are immutable); the other actions are pinned to SHAs.
 */
export function diffciMergeGateWorkflow(version: string, installCommands: readonly string[] = [], defaultBranch = "main"): string {
  const branch = /^[A-Za-z0-9._/-]+$/.test(defaultBranch) && !defaultBranch.startsWith("-") ? defaultBranch : "main";
  return `# A DiffCI job for every pull request, including pull requests written by coding agents. It runs the
# tests and checks the change affects, names the agent that wrote it, and posts a "DiffCI merge gate" check
# that branch protection can require. Keep your full test job and make it required as well: the check is
# neutral, which GitHub counts as passing, whenever DiffCI cannot narrow or verify a change.
#
# A direct push to ${branch} gets the same job: the check lands on the pushed commit, so a change that
# skipped review still shows whether the tests it affects pass. Nothing can block a push that already
# happened; the pre-push hook \`diffci init\` installs is what checks it before it reaches ${branch}.
#
# Pull requests opened with the built-in GITHUB_TOKEN wait for approval before any workflow runs; see
# https://github.com/DiffCI/core/blob/main/docs/agent-actions.md. To drop the star request from the check,
# add attribution: "minimal" under with:.
name: DiffCI merge gate
on:
  pull_request:
  push:
    branches: [${JSON.stringify(branch)}]
concurrency:
  # A pull request keeps only its newest run; every push to ${branch} gets its own.
  group: diffci-merge-gate-\${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}
permissions:
  contents: read
jobs:
  gate:
    name: Merge gate
    runs-on: ${RUNNER}
    permissions:
      contents: read
      checks: write
      pull-requests: write
    steps:
      - uses: actions/checkout@${CHECKOUT_SHA} # immutable checkout pin
        with:
          fetch-depth: 0
      - uses: actions/setup-node@${SETUP_NODE_SHA} # immutable setup-node pin
        with:
          node-version: 22
${installStep(installCommands)}      - uses: DiffCI/core@v${version} # immutable release tag
        with:
          node-version: "22"
          verify: "true"
          check-run: "true"
          comment: "true"
`;
}

export function buildPilotWorkflow(version: string): string {
  return `name: DiffCI pilot observation
on: [pull_request]
permissions:
  contents: read
jobs:
  diffci-pilot:
    name: DiffCI pilot (non-blocking)
    runs-on: ${RUNNER}
    continue-on-error: true
    steps:
      - uses: actions/checkout@${CHECKOUT_SHA} # immutable checkout pin
        with:
          fetch-depth: 0
      - uses: actions/setup-node@${SETUP_NODE_SHA} # immutable setup-node pin
        with:
          node-version: 22
      - name: Observe only
        run: npx "@diffci.com/diffci@${version}" observe --no-send --out "$RUNNER_TEMP/diffci-observe.json"
      - name: Upload local observation
        if: always()
        uses: actions/upload-artifact@${UPLOAD_ARTIFACT_SHA} # immutable upload-artifact v7 pin
        with:
          name: diffci-observation-\${{ github.run_id }}-\${{ github.run_attempt }}
          path: \${{ runner.temp }}/diffci-observe.json
          if-no-files-found: warn
`;
}
