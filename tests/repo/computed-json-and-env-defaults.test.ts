// SPDX-License-Identifier: MIT
/**
 * rxap/packages (#482): two computed loads kept 180 of 181 selected tests on every change. One requires
 * a `package.json` path through a workspace resolver (data, so only a changed .json file can alter it),
 * the other imports `process.env.X || "playwright"` (a node_modules package unless the environment says
 * otherwise). A plain computed load must keep selecting its tests.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import type { GitDelta } from "../../src/git/types.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

const TEST_FILES = {
  jsonLoader: "test/jsonLoader.test.ts",
  envLoader: "test/envLoader.test.ts",
  plainLoader: "test/plainLoader.test.ts",
  shapeLoader: "test/shapeLoader.test.ts",
  other: "test/other.test.ts",
};

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "diffci-computed-json-env-"));
  write(root, "package.json", JSON.stringify({ name: "fixture", private: true, type: "module", scripts: { test: "node --test" } }));
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", noEmit: true, esModuleInterop: true }, include: ["src", "test"] }));
  write(root, "src/resolve.ts", "export function resolveFromWorkspace(path: string): string { return path; }\n");
  write(root, "src/jsonLoader.ts", [
    "import { join } from 'node:path';",
    "import { resolveFromWorkspace } from './resolve.js';",
    "import { createRequire } from 'node:module';",
    "const require = createRequire(import.meta.url);",
    "export function readManifest(name: string) {",
    "  let manifestPath = join(name, 'package.json');",
    "  manifestPath = resolveFromWorkspace(manifestPath);",
    "  return require(manifestPath);",
    "}",
  ].join("\n"));
  write(root, "src/envLoader.ts", [
    "const NAME = 'LOADER_PATH';",
    "export async function loadTool() {",
    "  const specifier = process.env[NAME] || 'playwright';",
    "  return import(specifier);",
    "}",
  ].join("\n"));
  write(root, "src/plainLoader.ts", "export async function load(name: string) { return import(name); }\n");
  // A path that is not JSON-built, and an env default that is a relative path, must stay computed.
  write(root, "src/shapeLoader.ts", [
    "export async function load(name: string) {",
    "  const specifier = process.env.TOOL || './tool.js';",
    "  return import(specifier);",
    "}",
    "import { createRequire } from 'node:module';",
    "const require = createRequire(import.meta.url);",
    "export function read(base: string) { return require(base + '/index.js'); }",
  ].join("\n"));
  write(root, "src/other.ts", "export const other = true;\n");
  write(root, TEST_FILES.jsonLoader, "import { readManifest } from '../src/jsonLoader.js'; export const used = readManifest;\n");
  write(root, TEST_FILES.envLoader, "import { loadTool } from '../src/envLoader.js'; export const used = loadTool;\n");
  write(root, TEST_FILES.plainLoader, "import { load } from '../src/plainLoader.js'; export const used = load;\n");
  write(root, TEST_FILES.shapeLoader, "import { load } from '../src/shapeLoader.js'; export const used = load;\n");
  write(root, TEST_FILES.other, "import { other } from '../src/other.js'; export const used = other;\n");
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

describe("computed loads that a source change cannot reach (#482)", () => {
  it("marks the JSON-path and env-default loads in the graph", async () => {
    const root = fixture();
    try {
      const { graph } = await analyze(root, "src/other.ts");
      const byImporter = (importer: string) => graph.unresolved.filter((ref) => ref.importer === importer && ref.computed);
      for (const importer of ["src/jsonLoader.ts", "src/envLoader.ts", "src/plainLoader.ts", "src/shapeLoader.ts"]) assert.ok(byImporter(importer).length > 0, `${importer}: ${JSON.stringify(graph.unresolved)}`);
      assert.ok(byImporter("src/jsonLoader.ts").every((ref) => ref.jsonOnly), JSON.stringify(graph.unresolved));
      assert.ok(byImporter("src/envLoader.ts").every((ref) => ref.bareDefault), JSON.stringify(graph.unresolved));
      assert.ok(byImporter("src/plainLoader.ts").every((ref) => !ref.jsonOnly && !ref.bareDefault));
      assert.ok(byImporter("src/shapeLoader.ts").every((ref) => !ref.jsonOnly && !ref.bareDefault), JSON.stringify(graph.unresolved));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not select those loaders' tests for a source change, but keeps plain computed loads", async () => {
    const root = fixture();
    try {
      const { tests } = await analyze(root, "src/other.ts");
      assert.ok(tests.includes(TEST_FILES.other), JSON.stringify(tests));
      assert.ok(!tests.includes(TEST_FILES.jsonLoader), JSON.stringify(tests));
      assert.ok(!tests.includes(TEST_FILES.envLoader), JSON.stringify(tests));
      assert.ok(tests.includes(TEST_FILES.plainLoader), JSON.stringify(tests));
      assert.ok(tests.includes(TEST_FILES.shapeLoader), JSON.stringify(tests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("selects the JSON-path loader again when a .json file changes", async () => {
    const root = fixture();
    try {
      write(root, "data/example.json", "{}\n");
      const { tests } = await analyze(root, "data/example.json");
      assert.ok(tests.includes(TEST_FILES.jsonLoader), JSON.stringify(tests));
      assert.ok(!tests.includes(TEST_FILES.envLoader), JSON.stringify(tests));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
