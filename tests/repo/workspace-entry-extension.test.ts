// SPDX-License-Identifier: MIT
/**
 * Workspace packages whose entry is written the way Node allows but without a file extension, planned
 * before an install. With node_modules in place TypeScript follows the workspace link; without it the
 * import was left unresolved, and a change to the package skipped the tests of every package that uses it.
 */
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeGitDelta } from "../../src/git/git-diff.js";
import { repositoryFileReader } from "../../src/repo/file-references.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

type Files = Record<string, string>;

const OWN = "packages/money/src/index.test.js";
const SHOP = "packages/shop/src/total.test.js";

function repository(manifest: object, files: Files, specifier = "@x/money"): Files {
  return {
    "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
    "packages/money/package.json": JSON.stringify({ name: "@x/money", version: "1.0.0", ...manifest }),
    [OWN]: "const m = require('./index');\ntest('own', () => expect(m.add(1, 2)).toBe(3));\n",
    "packages/shop/package.json": JSON.stringify({ name: "@x/shop", version: "1.0.0", dependencies: { "@x/money": "*" } }),
    "packages/shop/src/total.js": `const { add } = require('${specifier}');\nexports.total = (x) => x.reduce(add, 0);\n`,
    [SHOP]: "const { total } = require('./total');\ntest('total', () => expect(total([1, 2])).toBe(3));\n",
    "packages/other/package.json": JSON.stringify({ name: "@x/other", version: "1.0.0" }),
    "packages/other/src/n.js": "exports.n = 1;\n",
    "packages/other/src/n.test.js": "const { n } = require('./n');\ntest('n', () => expect(n).toBe(1));\n",
    ...files,
  };
}

/** The tests a change to `changed` selects, and the imports left unresolved. */
async function plan(files: Files, changed: string): Promise<{ tests: string[]; unresolved: string[] }> {
  const root = join(tmpdir(), `diffci-ws-entry-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  try {
    initGitRepository(root, { autocrlf: "false" });
    for (const [rel, content] of Object.entries(files)) write(rel, content);
    const base = commitAll(root, "base");
    write(changed, `${files[changed]}// changed\n`);
    const head = commitAll(root, "change");
    const delta = await analyzeGitDelta({ repoPath: root, baseSha: base, headSha: head });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules", ".git"] });
    const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(root) });
    return { tests: impact.affectedTests.map((entry) => entry.path).sort(), unresolved: graph.unresolved.map((entry) => entry.specifier) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const js = "exports.add = (a, b) => a + b;\n";
const ts = "export const add = (a: number, b: number) => a + b;\n";
const JS = "packages/money/src/index.js";

const cases: Array<[string, Files, string]> = [
  ["main without an extension", repository({ main: "src/index" }, { [JS]: js }), JS],
  ["main starting with ./ and without an extension", repository({ main: "./src/index" }, { [JS]: js }), JS],
  ["main without an extension naming TypeScript", repository({ main: "src/index" }, { "packages/money/src/index.ts": ts }), "packages/money/src/index.ts"],
  ["main naming a directory, beside another index file", repository({ main: "./src" }, { [JS]: js, "packages/money/index.js": "module.exports = {};\n" }), JS],
  ["no main, a root index file", repository({}, { [JS]: js, "packages/money/index.js": "module.exports = require('./src/index');\n" }), JS],
  ["a deep import without an extension", repository({ main: "src/index.js" }, { [JS]: js }, "@x/money/src/index"), JS],
  ["main without an extension in a build directory", repository({ main: "dist/index" }, {
    "packages/money/src/index.ts": ts,
    "packages/money/tsconfig.json": JSON.stringify({ compilerOptions: { rootDir: "src", outDir: "dist" }, include: ["src"] }),
  }), "packages/money/src/index.ts"],
];

for (const [name, files, changed] of cases) {
  test(`${name}: a change to the package selects the tests of the packages that use it`, async () => {
    assert.deepEqual(await plan(files, changed), { tests: [OWN, SHOP], unresolved: [] });
  });
}

test("two files a runner could load for the entry stay unresolved instead of being guessed", async () => {
  const result = await plan(repository({ main: "src/index" }, { [JS]: js, "packages/money/src/index.ts": ts }), JS);
  assert.deepEqual(result.unresolved, ["@x/money"]);
});

test("a deep import that `exports` does not list is not looked up on disk", async () => {
  const result = await plan(repository({ exports: { ".": "./src/index.js" } }, { [JS]: js }, "@x/money/src/index"), JS);
  assert.deepEqual(result.unresolved, ["@x/money/src/index"]);
});
