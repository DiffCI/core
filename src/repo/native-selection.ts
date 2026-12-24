// SPDX-License-Identifier: MIT
/**
 * Detects a repository whose own tooling already narrows tests by change. For such a repository DiffCI
 * does not compete at the test layer: the planner hands test selection to the repository's tool (see
 * `ExecutionPlan.testSelection`) and keeps the checks, result reuse and red-build decisions.
 *
 * Orchestrators (Nx, Turborepo, Lerna) select and cache by design, but only count when a script that
 * gates or runs tests calls one (`test`, `ci`, `check`, `verify`, `validate`, `prepush`): a repository that
 * keeps `turbo.json` or `nx.json` for builds while its tests run plain `vitest run` has nobody narrowing them,
 * so DiffCI's own selection applies. moon (#449) counts only in a moon workspace (`.moon/workspace.yml`), from a
 * gating script or from a CI workflow step, since moon is often called only from CI. A test runner (Vitest, Jest) only
 * narrows when asked, and a plain `vitest run` or `jest` runs everything, so it counts only when a gating
 * script passes a change-based flag (`--changed`, `related`, `--onlyChanged`, `--changedSince`,
 * `--findRelatedTests`). Otherwise nobody narrows and DiffCI's own selection applies. Static read only.
 */

export type NativeSelectionTool = "nx" | "turbo" | "lerna" | "moon" | "vitest" | "jest" | "repository";

export interface NativeTestSelection {
  tool: NativeSelectionTool;
  /** Why the tool counts, e.g. `script test: turbo run test`, `script test: vitest --changed`. */
  evidence: string;
}

export interface NativeSelectionInput {
  scripts: Readonly<Record<string, string>>;
  dependencies: readonly string[];
  devDependencies: readonly string[];
  /** `.moon/workspace.yml` exists (#449). A moon command counts only in a moon workspace. */
  moonWorkspace?: boolean;
  /** `run:` commands of the repository's GitHub Actions workflows (workflow-test-steps.ts). moon is often
   * called only from CI, and moon workspaces are not always JavaScript. */
  workflowCommands?: ReadonlyArray<{ workflow: string; command: string }>;
}

const ORCHESTRATORS: ReadonlyArray<{ tool: NativeSelectionTool; command: RegExp }> = [
  { tool: "nx", command: /(?:^|[\s&|;(])nx\s/ },
  { tool: "turbo", command: /(?:^|[\s&|;(])turbo\b/ },
  { tool: "lerna", command: /(?:^|[\s&|;(])lerna\s/ },
  // `moon ci` runs the affected tasks, `moon check` a project's tasks through moon's cache, and `moon run`
  // narrows only with `--affected`. A plain `moon run app:build` selects nothing.
  { tool: "moon", command: /(?:^|[\s&|;(])moon\s+(?:ci\b|check\b|run\b[^&|;]*\s--affected\b)/ },
];

/** Whether one workflow command runs tests through moon: `moon ci`, `moon check`, or `moon run --affected` of
 * a test-like target (`:test`, `app:test-unit`, `web:ci`). A script's name says whether it gates tests; a
 * workflow step has no such name, so the command itself must. */
function moonWorkflowRunsTests(command: string): boolean {
  for (const segment of command.split(/&&|\|\||;|\|/)) {
    if (/(?:^|[\s(])moon\s+(?:ci|check)\b/.test(segment)) return true;
    if (/(?:^|[\s(])moon\s+run\b/.test(segment) && /\s--affected\b/.test(segment)
      && /(?:^|\s)[\w./-]*:(?:test|ci|check|verify|validate)(?=$|[\s:._-])/.test(segment)) return true;
  }
  return false;
}

const RUNNER_SELECTORS: ReadonlyArray<{ tool: NativeSelectionTool; pattern: RegExp }> = [
  { tool: "vitest", pattern: /\bvitest\b[^&|;]*(?:--changed\b|\brelated\b)/ },
  { tool: "jest", pattern: /\bjest\b[^&|;]*(?:--onlyChanged\b|--changedSince\b|--findRelatedTests\b)/ },
];

/** Scripts that gate or run tests; a selector in `dev` or `start` gates nothing. */
const GATING_SCRIPT = /^(?:pre|post)?(?:test|ci|check|verify|validate|lint|build|prepush|prepublish)(?:$|[:._-])/i;

/** Scripts that run or gate tests. Narrower than GATING_SCRIPT: a build or lint script that calls an orchestrator narrows no tests. */
const TEST_GATING_SCRIPT = /^(?:pre|post)?(?:test|ci|check|verify|validate|prepush|prepublish)(?:$|[:._-])/i;

export function detectNativeTestSelection(input: NativeSelectionInput): NativeTestSelection | undefined {
  for (const { tool, command } of ORCHESTRATORS) {
    // `.moon/workspace.yml` alone narrows nothing, and `moon` outside a moon workspace is some other tool.
    if (tool === "moon" && !input.moonWorkspace) continue;
    for (const [script, body] of Object.entries(input.scripts)) {
      if (typeof body === "string" && TEST_GATING_SCRIPT.test(script) && command.test(body)) return { tool, evidence: `script ${script}: ${body.trim().slice(0, 120)}` };
    }
    if (tool !== "moon") continue;
    for (const { workflow, command: run } of input.workflowCommands ?? []) {
      for (const line of run.split(/\r?\n/)) {
        if (moonWorkflowRunsTests(line)) return { tool, evidence: `workflow ${workflow}: ${line.trim().slice(0, 120)}` };
      }
    }
  }
  for (const [script, body] of Object.entries(input.scripts)) {
    // A malformed workspace script must not throw before a lockfile change can fall back.
    if (typeof body !== "string" || !GATING_SCRIPT.test(script)) continue;
    for (const segment of body.split(/&&|\|\||;|\|/)) {
      for (const { tool, pattern } of RUNNER_SELECTORS) {
        if (pattern.test(segment)) return { tool, evidence: `script ${script}: ${segment.trim().slice(0, 120)}` };
      }
    }
  }
  return undefined;
}
