import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { buildDependencyGraph, graphToJson } from "../../src/repo/graph.js";
import { importRefCacheIdentity } from "../../src/repo/import-ref-extraction.js";
import {
  exportedLocals,
  extractFromSourceFile,
  extractImportRefs,
  extractPathLiterals,
} from "../../src/repo/import-refs.js";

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

function parseFile(fileName: string, text: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, { languageVersion: ts.ScriptTarget.ES2022 });
}

test("linked worktrees share their repository's cache file; a submodule and a plain folder keep their own", async () => {
  const { root, repo } = fixture();
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@diffci.local", "-c", "core.autocrlf=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
  try {
    assert.equal(importRefCacheIdentity(repo), realpathSync.native(repo));
    git(repo, "init", "--quiet"); git(repo, "add", "-A"); git(repo, "commit", "--quiet", "-m", "initial");
    const tree = join(root, "tree"), cache = join(root, "cache");
    git(repo, "worktree", "add", "--quiet", "--detach", tree);
    assert.equal(importRefCacheIdentity(repo), realpathSync.native(join(repo, ".git")));
    assert.equal(importRefCacheIdentity(tree), importRefCacheIdentity(repo));

    const options = (repoPath: string, directory = cache) => ({ repoPath, importRefCache: { directory, version: "1" } });
    const first = await buildDependencyGraph(options(repo));
    const files = first.performance.importExtraction!.files;
    const second = await buildDependencyGraph(options(tree));
    assert.equal(second.performance.importExtraction!.cacheHits, files);
    assert.equal(readdirSync(cache).length, 1);
    assert.equal(identity(second), identity(await buildDependencyGraph({ repoPath: tree })));

    // The same path with other text in the worktree is parsed, not answered from the main checkout's file.
    writeFileSync(join(tree, "src/b.ts"), 'export const b = 2; import "./alias";');
    const edited = await buildDependencyGraph(options(tree));
    assert.equal(edited.performance.importExtraction!.cacheMisses, 1);
    assert.equal(identity(edited), identity(await buildDependencyGraph({ repoPath: tree })));

    // A cache in the main checkout would change files Git reports there.
    await buildDependencyGraph(options(tree, join(repo, "cache")));
    assert.equal(existsSync(join(repo, "cache")), false);

    const submodule = join(root, "submodule");
    mkdirSync(join(root, "modules")); mkdirSync(submodule);
    writeFileSync(join(submodule, ".git"), "gitdir: ../modules\n");
    assert.equal(importRefCacheIdentity(submodule), realpathSync.native(submodule));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("extractFromSourceFile handles require shadowing, createRequire, and Unicode escapes", () => {
  const source = [
    'import { createRequire } from "node:module";',
    'const loader = require("./top.ts");',
    'function shadowedParam(require: (id: string) => unknown) { return require("./param-shadow.ts"); }',
    'function shadowedLocal() {',
    '  const require = (id: string) => id;',
    '  return require("./local-shadow.ts");',
    '}',
    'function shadowedFn() {',
    '  function require(id: string) { return id; }',
    '  return require("./fn-shadow.ts");',
    '}',
    'function realCreateRequire() {',
    '  const require = createRequire(import.meta.url);',
    '  return require("./from-create-require.ts");',
    '}',
    'const after = require("./after.ts");',
    'const escaped = r\\u0065quire("./unicode-require.ts");',
    'export { loader, shadowedParam, shadowedLocal, shadowedFn, realCreateRequire, after, escaped };',
  ].join("\n");
  const sf = parseFile("sample.ts", source);
  const extracted = extractFromSourceFile(sf);
  const requireSpecs = extracted.refs.filter((ref) => ref.kind === "require").map((ref) => ref.specifier);
  assert.deepEqual(requireSpecs, ["./top.ts", "./from-create-require.ts", "./after.ts", "./unicode-require.ts"]);
  // Even shadowed require() calls exclude their direct literal argument from pathLiterals.
  assert.deepEqual(extracted.pathLiterals, []);
  assert.equal(extracted.opaque, false);
  assert.deepEqual(extracted.refs, extractImportRefs(sf));
  assert.deepEqual({ locals: extracted.locals, opaque: extracted.opaque }, exportedLocals(sf));
  assert.deepEqual(extracted.pathLiterals, extractPathLiterals(sf));
});

test("extractFromSourceFile preserves CommonJS opaqueness, const folding, IIFE atLoad, and type-node boundaries", () => {
  const cjsUnicode = parseFile("cjs.js", 'const v = 1; module.e\\u0078ports = v;\n');
  assert.equal(extractFromSourceFile(cjsUnicode).opaque, true);
  assert.equal(exportedLocals(cjsUnicode).opaque, true);

  const nonCjs = parseFile("esm.ts", 'export const required = 1; export const myexports = 2;\n');
  assert.equal(extractFromSourceFile(nonCjs).opaque, false);
  assert.deepEqual(extractFromSourceFile(nonCjs).locals, ["myexports", "required"]);

  const mixed = parseFile("mixed.ts", [
    'const base = "./mod" + ".ts";',
    'const shadowed = "./a.ts";',
    'export const loadFolded = () => import(base);',
    'export function loadShadowed(shadowed: string) { return import(shadowed); }',
    'export const eager = (() => import(globalThis.name))();',
    'export const litWithQuery = () => import("./direct.ts?raw");',
    'type Ignored = "./type-only.ts";',
    'class Derived extends require("./base-class.ts") {}',
    'type ComputedKey = { [require("./computed-key.ts")]: "./type-val.ts" };',
    'vi.mock("./mocked.ts", () => { const cfg = "./nested-path.ts"; vi.mock("./inner-mock.ts"); return cfg; });',
    'import eq = require("./import-equals.ts");',
    'export { Derived, eq }; export type { Ignored, ComputedKey };',
  ].join("\n"));
  const out = extractFromSourceFile(mixed);
  // Plain non-specifier path strings (`./mod`, `./a.ts`, `./nested-path.ts`) are kept;
  // type-position strings and direct import/require/mock specifiers are excluded.
  assert.deepEqual(out.pathLiterals, ["./mod", "./a.ts", "./nested-path.ts"]);
  const folded = out.refs.find((ref) => ref.specifier === "./mod.ts");
  assert.equal(folded?.computed, false);
  const shadowedRef = out.refs.find((ref) => ref.specifier === "shadowed");
  assert.equal(shadowedRef?.computed, true);
  assert.equal(shadowedRef?.atLoad, undefined);
  const eagerRef = out.refs.find((ref) => ref.specifier === "globalThis.name");
  assert.equal(eagerRef?.computed, true);
  assert.equal(eagerRef?.atLoad, true);
  const queryRef = out.refs.find((ref) => ref.specifier === "./direct.ts?raw");
  assert.equal(queryRef?.computed, false);
  assert.equal(queryRef?.dynamic, true);
  assert.ok(out.refs.some((ref) => ref.specifier === "./base-class.ts" && ref.kind === "require"));
  assert.ok(out.refs.some((ref) => ref.specifier === "./computed-key.ts" && ref.kind === "require"));
  assert.ok(out.refs.some((ref) => ref.specifier === "./mocked.ts" && ref.mock === true));
  assert.ok(out.refs.some((ref) => ref.specifier === "./inner-mock.ts" && ref.mock === true));
  assert.ok(out.refs.some((ref) => ref.specifier === "./import-equals.ts" && ref.kind === "require"));
});
