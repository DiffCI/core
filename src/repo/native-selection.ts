// SPDX-License-Identifier: MIT
/**
 * Detects a repository whose own tooling already narrows tests by change. For such a repository DiffCI
 * does not compete at the test layer: the planner hands test selection to the repository's tool (see
 * `ExecutionPlan.testSelection`) and keeps the checks, result reuse and red-build decisions.
 *
 * Orchestrators (Nx, Turborepo, Lerna) select and cache by design, but only count when a script that
 * gates or runs tests calls one (`test`, `ci`, `check`, `verify`, `validate`, `prepush`): a repository that
 * keeps `turbo.json` or `nx.json` for builds while its tests run plain `vitest run` has nobody narrowing them,
 * so DiffCI's own selection applies. A test runner (Vitest, Jest) only
 * narrows when asked, and a plain `vitest run` or `jest` runs everything, so it counts only when a gating
 * script passes a change-based flag (`--changed`, `related`, `--onlyChanged`, `--changedSince`,
 * `--findRelatedTests`). Otherwise nobody narrows and DiffCI's own selection applies. Static read only.
 */

export type NativeSelectionTool = "nx" | "turbo" | "lerna" | "vitest" | "jest" | "repository";

export interface NativeTestSelection {
  tool: NativeSelectionTool;
  /** Why the tool counts, e.g. `script test: turbo run test`, `script test: vitest --changed`. */
  evidence: string;
}

export interface NativeSelectionInput {
  scripts: Readonly<Record<string, string>>;
  dependencies: readonly string[];
  devDependencies: readonly string[];
}

const ORCHESTRATORS: ReadonlyArray<{ tool: NativeSelectionTool; command: RegExp }> = [
  { tool: "nx", command: /(?:^|[\s&|;(])nx\s/ },
  { tool: "turbo", command: /(?:^|[\s&|;(])turbo\b/ },
  { tool: "lerna", command: /(?:^|[\s&|;(])lerna\s/ },
];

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
    for (const [script, body] of Object.entries(input.scripts)) {
      if (TEST_GATING_SCRIPT.test(script) && command.test(body)) return { tool, evidence: `script ${script}: ${body.trim().slice(0, 120)}` };
    }
  }
  for (const [script, body] of Object.entries(input.scripts)) {
    if (!GATING_SCRIPT.test(script)) continue;
    for (const segment of body.split(/&&|\|\||;|\|/)) {
      for (const { tool, pattern } of RUNNER_SELECTORS) {
        if (pattern.test(segment)) return { tool, evidence: `script ${script}: ${segment.trim().slice(0, 120)}` };
      }
    }
  }
  return undefined;
}
