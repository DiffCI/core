// SPDX-License-Identifier: MIT
/**
 * Sentry's SvelteKit integration imports a user project's svelte.config.js through a file URL. That
 * target is intentionally computed, but its 15 package-local tests must not be selected for an unrelated
 * package change in the SDK monorepo (#368).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import type { GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph, graphToJson } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function fixture(crossPackageConsumer = false): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-computed-workspace-"));
  write(root, "package.json", JSON.stringify({ name: "fixture", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "node --test" } }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["packages"] }));
  write(root, "packages/sveltekit/package.json", JSON.stringify({ name: "@fixture/sveltekit", type: "module", scripts: { test: "node --test" } }));
  write(root, "packages/sveltekit/src/svelteConfig.ts", [
    "import * as url from 'node:url';",
    "import { upstream } from '../../other/src/upstream.js';",
    "export const source = upstream;",
    "export async function loadSvelteConfig(configFile: string) {",
    "  return import(`${url.pathToFileURL(configFile).href}`);",
    "}",
  ].join("\n"));
  write(root, "packages/sveltekit/src/changed.ts", "export const changed = true;\n");
  write(root, "packages/sveltekit/test/svelteConfig.test.ts", "import { loadSvelteConfig } from '../src/svelteConfig.js'; export const loaded = loadSvelteConfig;\n");
  write(root, "packages/other/package.json", JSON.stringify({ name: "@fixture/other", type: "module", scripts: { test: "node --test" } }));
  write(root, "packages/other/src/upstream.ts", "export const upstream = 'upstream';\n");
  write(root, "packages/other/src/other.ts", "export const other = true;\n");
  write(root, "packages/other/test/other.test.ts", "import { other } from '../src/other.js'; export const tested = other;\n");
  if (crossPackageConsumer) {
    write(root, "packages/other/test/svelteConfig.consumer.test.ts", "import { loadSvelteConfig } from '../../sveltekit/src/svelteConfig.js'; export const loaded = loadSvelteConfig;\n");
  }
  return root;
}

function rootLoaderFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-computed-root-"));
  write(root, "package.json", JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" } }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true }, include: ["src", "test"] }));
  write(root, "src/rootLoader.ts", "export async function load(name: string) { return import(name); }\n");
  write(root, "src/changed.ts", "export const changed = true;\n");
  write(root, "test/rootLoader.test.ts", "import { load } from '../src/rootLoader.js'; export const loaded = load;\n");
  return root;
}

function delta(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

async function analyze(root: string, path: string) {
  const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules"] });
  const impact = new ImpactAnalyzer().analyze(delta(path), graph, graph.profile);
  return { graph, impact, tests: impact.affectedTests.map((test) => test.path).sort() };
}

describe("workspace-owned computed imports", () => {
  it("confines a SvelteKit-style computed config load to its workspace", async () => {
    const root = fixture();
    try {
      const { graph, tests } = await analyze(root, "packages/other/src/other.ts");
      assert.ok(graph.unresolved.some((ref) => ref.importer === "packages/sveltekit/src/svelteConfig.ts" && ref.computed && ref.workspaceRoot === "packages/sveltekit"), JSON.stringify(graph.unresolved));
      const portable = JSON.parse(graphToJson(graph)) as { unresolved: Array<{ importer: string; workspaceRoot?: string }> };
      assert.equal(portable.unresolved.find((ref) => ref.importer === "packages/sveltekit/src/svelteConfig.ts")?.workspaceRoot, "packages/sveltekit");
      assert.deepEqual(tests, ["packages/other/test/other.test.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("still selects it for changes inside or graph-reachable from the owning package", async () => {
    const root = fixture();
    try {
      const own = await analyze(root, "packages/sveltekit/src/changed.ts");
      assert.ok(own.tests.includes("packages/sveltekit/test/svelteConfig.test.ts"), JSON.stringify(own.tests));
      const upstream = await analyze(root, "packages/other/src/upstream.ts");
      assert.ok(upstream.tests.includes("packages/sveltekit/test/svelteConfig.test.ts"), JSON.stringify(upstream.tests));
      assert.ok(upstream.impact.evidence.some((item) => item.reason === "COMPUTED_IMPORT" && item.changedFile === "packages/sveltekit/src/svelteConfig.ts"), JSON.stringify(upstream.impact.evidence));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the computed load global when another workspace package consumes it", async () => {
    const root = fixture(true);
    try {
      const { tests } = await analyze(root, "packages/other/src/other.ts");
      assert.ok(tests.includes("packages/sveltekit/test/svelteConfig.test.ts"), JSON.stringify(tests));
      assert.ok(tests.includes("packages/other/test/svelteConfig.consumer.test.ts"), JSON.stringify(tests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a root or otherwise unowned computed load repository-wide", async () => {
    const root = rootLoaderFixture();
    try {
      const { graph, tests } = await analyze(root, "src/changed.ts");
      assert.equal(graph.unresolved.find((ref) => ref.importer === "src/rootLoader.ts")?.workspaceRoot, undefined);
      assert.ok(tests.includes("test/rootLoader.test.ts"), JSON.stringify(tests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
