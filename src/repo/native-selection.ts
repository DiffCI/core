// SPDX-License-Identifier: MIT
/**
 * Detects a repository whose own tooling already narrows tests by change. For such a repository DiffCI
 * does not compete at the test layer: the planner hands test selection to the repository's tool (see
 * `ExecutionPlan.testSelection`) and keeps the checks, result reuse and red-build decisions.
 *
 * Orchestrators (Nx, Turborepo, Lerna) select and cache by design, so declaring one is enough: a
 * dependency, a root config file, or a package script that calls it. A test runner (Vitest, Jest) only
 * narrows when asked, and a plain `vitest run` or `jest` runs everything, so it counts only when a gating
 * script passes a change-based flag (`--changed`, `related`, `--onlyChanged`, `--changedSince`,
 * `--findRelatedTests`). Otherwise nobody narrows and DiffCI's own selection applies. Static read only.
 */

export type NativeSelectionTool = "nx" | "turbo" | "lerna" | "vitest" | "jest" | "repository";

export interface NativeTestSelection {
  tool: NativeSelectionTool;
  /** Why the tool counts, e.g. `nx.json`, `devDependency turbo`, `script test: vitest --changed`. */
  evidence: string;
}

export interface NativeSelectionInput {
  scripts: Readonly<Record<string, string>>;
  dependencies: readonly string[];
  devDependencies: readonly string[];
  /** Repo-root files that exist, by name (`nx.json`, `turbo.json`, `lerna.json`). */
  rootFiles?: readonly string[];
}

const ORCHESTRATORS: ReadonlyArray<{ tool: NativeSelectionTool; packages: readonly string[]; files: readonly string[]; command: RegExp }> = [
  { tool: "nx", packages: ["nx", "@nrwl/workspace", "@nx/workspace"], files: ["nx.json"], command: /(?:^|[\s&|;(])nx\s/ },
  { tool: "turbo", packages: ["turbo"], files: ["turbo.json"], command: /(?:^|[\s&|;(])turbo\b/ },
  { tool: "lerna", packages: ["lerna"], files: ["lerna.json"], command: /(?:^|[\s&|;(])lerna\s/ },
];

const RUNNER_SELECTORS: ReadonlyArray<{ tool: NativeSelectionTool; pattern: RegExp }> = [
  { tool: "vitest", pattern: /\bvitest\b[^&|;]*(?:--changed\b|\brelated\b)/ },
  { tool: "jest", pattern: /\bjest\b[^&|;]*(?:--onlyChanged\b|--changedSince\b|--findRelatedTests\b)/ },
];

/** Scripts that gate or run tests; a selector in `dev` or `start` gates nothing. */
const GATING_SCRIPT = /^(?:pre|post)?(?:test|ci|check|verify|validate|lint|build|prepush|prepublish)(?:$|[:._-])/i;

export function detectNativeTestSelection(input: NativeSelectionInput): NativeTestSelection | undefined {
  for (const { tool, packages, files, command } of ORCHESTRATORS) {
    const file = files.find((name) => input.rootFiles?.includes(name));
    if (file) return { tool, evidence: file };
    const dependency = packages.find((name) => input.devDependencies.includes(name));
    if (dependency) return { tool, evidence: `devDependency ${dependency}` };
    const runtime = packages.find((name) => input.dependencies.includes(name));
    if (runtime) return { tool, evidence: `dependency ${runtime}` };
    for (const [script, body] of Object.entries(input.scripts)) {
      if (command.test(body)) return { tool, evidence: `script ${script}: ${body.trim().slice(0, 120)}` };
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
