// SPDX-License-Identifier: MIT
/** Plans for small synthetic Svelte, SvelteKit, Astro and MDX repositories (#585). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { analyzeCheckout } from "../../src/analyze.js";
import type { GitDelta } from "../../src/git/types.js";
import { DefaultCIPlanner } from "../../src/planner/planner.js";
import { createTaskRegistry } from "../../src/planner/task-registry.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { createRepository } from "../git-fixture.js";

/** A Vitest file that imports one module. */
export const test = (module: string) => `import { expect, test } from "vitest";\nimport * as subject from "${module}";\ntest("it", () => expect(subject).toBeDefined());\n`;

const writeAll = (root: string, entries: Record<string, string>) => {
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
};

/** One plan per changed file, from a single graph and without Git: many times faster than `planCommit`. */
export async function planChanges(files: Record<string, string>, ...changed: string[]) {
  const root = mkdtempSync(join(tmpdir(), "diffci-components-"));
  try {
    writeAll(root, files);
    const graph = await buildDependencyGraph({ repoPath: root });
    return changed.map((path) => {
      const delta: GitDelta = {
        baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
        summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
        analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
      };
      const impact = new ImpactAnalyzer().analyze(delta, graph, graph.profile, { repositoryFiles: new Set(Object.keys(files)), readRepositoryFile: (file) => files[file] });
      const plan = new DefaultCIPlanner(createTaskRegistry([])).plan({ delta, impact, profile: graph.profile });
      return { mode: plan.mode, tests: [...plan.selectedTests].sort(), reasons: impact.fallbackReasons };
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

/** The plan for a commit in a real repository, as `diffci` makes it. */
export async function planCommit(files: Record<string, string>, change: Record<string, string | undefined>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-components-"));
  try {
    const [base, head] = createRepository(root, files, change);
    const { plan } = await analyzeCheckout({ repoPath: root, base: base!, head: head! });
    return { mode: plan.mode, tests: [...plan.selectedTests].sort(), reasons: plan.fallbackReasons };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
