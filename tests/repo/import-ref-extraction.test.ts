import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildDependencyGraph, graphToJson } from "../../src/repo/graph.js";

// Every syntax extractImportRefs treats specially, so the worker and cache paths are compared on all of it.
const FILES: Record<string, string> = {
  "package.json": '{"devDependencies":{"vitest":"1"}}',
  "tsconfig.json": '{"compilerOptions":{"moduleResolution":"Bundler","module":"ESNext","allowJs":true,"paths":{"@/*":["./src/*"]}},"include":["src","tests"]}',
  "src/a.ts": 'import { b } from "./b"; import type { T } from "./types"; import { type U } from "./types"; export { type V } from "./types";\nexport const a = b;',
  "src/b.ts": 'export const b = 1; export * from "./c";',
  "src/c.tsx": 'export const C = () => <div />;',
  "src/types.ts": 'export type T = 1; export type U = 2; export type V = 3;',
  "src/dynamic.ts": 'const dir = "./locales/"; export const load = (n: string) => import(`${dir}${n}.json`);\nexport const page = () => import("./b?v=" + Date.now());\nexport const glob = import.meta.glob("./locales/*.json");',
  "src/locales/en.json": '{}',
  "src/legacy.cjs": 'const x = require("./b"); function f(require) { return require("not-a-module"); }\nconst { createRequire } = require("node:module");',
  "src/alias.ts": 'import { a } from "@/a"; export default a;',
  "src/cjs-out.cjs": "module.exports = { x: 1 };",
  "src/path-literal.ts": "export const target = \"./b.ts\"; export function f() {}; export default 1;",
  "tests/a.test.ts": 'import { a } from "../src/a"; vi.mock("../src/b"); jest.requireActual("../src/c");',
};

function fixture(): { root: string; repo: string } {
  const root = mkdtempSync(join(tmpdir(), "diffci-import-refs-"));
  const repo = join(root, "repo");
  for (const [path, text] of Object.entries(FILES)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return { root, repo };
}

const identity = (result: Awaited<ReturnType<typeof buildDependencyGraph>>) => {
  const value = JSON.parse(graphToJson(result));
  delete value.performance;
  return JSON.stringify(value);
};

test("worker-thread extraction builds the same graph as main-thread extraction", async () => {
  const { root, repo } = fixture();
  try {
    const inline = await buildDependencyGraph({ repoPath: repo, parseWorkers: 0 });
    const parallel = await buildDependencyGraph({ repoPath: repo, parseWorkers: 2 });
    assert.equal(parallel.performance.importExtraction?.workers, 2);
    assert.equal(parallel.performance.importExtraction?.workerFailures, 0);
    assert.ok(inline.graph.edges.length > 5);
    assert.equal(identity(parallel), identity(inline));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the import cache reuses unchanged files, reparses changed ones and survives corruption", async () => {
  const { root, repo } = fixture();
  const directory = join(root, "cache");
  const build = async () => {
    const clean = await buildDependencyGraph({ repoPath: repo, parseWorkers: 0 });
    const cached = await buildDependencyGraph({ repoPath: repo, parseWorkers: 0, importRefCache: { directory, version: "test" } });
    assert.equal(identity(cached), identity(clean));
    return cached.performance.importExtraction!;
  };
  try {
    const files = Object.keys(FILES).filter((path) => /\.[cm]?[jt]sx?$/.test(path)).length;
    assert.equal((await build()).cacheMisses, files);
    const warm = await build();
    assert.equal(warm.cacheHits, files); assert.equal(warm.cacheMisses, 0);
    writeFileSync(join(repo, "src/b.ts"), 'export const b = 2; export * from "./c"; import "./types";');
    const changed = await build();
    assert.equal(changed.cacheMisses, 1); assert.equal(changed.cacheHits, files - 1);
    for (const name of readdirSync(directory)) writeFileSync(join(directory, name), '{"broken":');
    assert.equal((await build()).cacheMisses, files);
    // A different engine version shares nothing.
    const other = await buildDependencyGraph({ repoPath: repo, importRefCache: { directory, version: "other" } });
    assert.equal(other.performance.importExtraction?.cacheMisses, files);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a cache directory inside the repository is not used", async () => {
  const { root, repo } = fixture();
  try {
    const result = await buildDependencyGraph({ repoPath: repo, importRefCache: { directory: join(repo, ".cache"), version: "test" } });
    assert.equal(result.performance.importExtraction?.cacheMisses, 0);
    assert.equal(result.performance.importExtraction?.cacheHits, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
