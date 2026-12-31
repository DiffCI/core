// SPDX-License-Identifier: MIT
/**
 * An import of a workspace package DiffCI cannot map to one file leaves no edge, so a change to the package
 * selected none of the importer's tests and said nothing. The package is known, so those tests are selected.
 * Fixtures are planned without an install, with two possible entry files (`index.js` and `index.ts`).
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

const manifest = (name: string, dependencies: Files = {}) => JSON.stringify({ name: `@x/${name}`, version: "1.0.0", main: "src/index", dependencies });
/** A package whose entry could be either of two files. */
const ambiguous = (name: string, source: string, dependencies?: Files): Files => ({
  [`packages/${name}/package.json`]: manifest(name, dependencies),
  [`packages/${name}/src/index.js`]: source,
  [`packages/${name}/src/index.ts`]: source,
});
const uses = (path: string) => `import * as m from '${path}';\ntest('t', () => expect(m).toBeDefined());\n`;

const files: Files = {
  "package.json": JSON.stringify({ name: "root", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
  ...ambiguous("money", "import { base } from './base';\nexport const add = (a, b) => a + b + base;\n"),
  "packages/money/src/base.js": "export const base = 0;\n",
  "packages/money/README.md": "# Money\n",
  "packages/money/src/base.test.js": uses("./base"),
  // shop imports money, and pos imports shop: both imports are unmapped.
  ...ambiguous("shop", "export * from './total';\n", { "@x/money": "*" }),
  "packages/shop/src/total.js": "import { add } from '@x/money';\nexport const total = (x) => x.reduce(add, 0);\n",
  "packages/shop/src/total.test.js": uses("./total"),
  "packages/shop/src/label.js": "export const label = 'x';\n",
  "packages/shop/src/label.test.js": uses("./label"),
  "packages/pos/package.json": manifest("pos", { "@x/shop": "*" }),
  "packages/pos/src/till.js": "import { total } from '@x/shop';\nexport const till = () => total([1]);\n",
  "packages/pos/src/till.test.js": uses("./till"),
  "packages/other/package.json": manifest("other"),
  "packages/other/src/n.js": "export const n = 1;\n",
  "packages/other/src/n.test.js": uses("./n"),
};

async function plan(changed: string, base: Files = files): Promise<{ tests: string[]; fallback: string[]; roots: Array<string | undefined> }> {
  const root = join(tmpdir(), `diffci-unmapped-${randomUUID()}`);
  const write = (rel: string, content: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  };
  try {
    mkdirSync(root, { recursive: true });
    initGitRepository(root, { autocrlf: "false" });
    for (const [rel, content] of Object.entries(base)) write(rel, content);
    const baseSha = commitAll(root, "base");
    write(changed, `${base[changed]}\n`);
    const headSha = commitAll(root, "change");
    const delta = await analyzeGitDelta({ repoPath: root, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: root, excludeDirs: ["node_modules", ".git"] });
    const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(root) });
    return {
      tests: impact.affectedTests.map((entry) => entry.path).sort(),
      fallback: impact.fallbackReasons,
      roots: graph.unresolved.map((entry) => entry.targetRoot).sort(),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const POS = "packages/pos/src/till.test.js";
const TOTAL = "packages/shop/src/total.test.js";

test("a change to the package selects the tests that run the importer, through a chain of such imports", async () => {
  const result = await plan("packages/money/src/index.js");
  assert.deepEqual(result, { tests: [POS, TOTAL], fallback: [], roots: ["packages/money", "packages/shop"] });
});

test("a change to a file the package's entry depends on selects them too", async () => {
  const { tests, fallback } = await plan("packages/money/src/base.js");
  assert.deepEqual({ tests, fallback }, { tests: ["packages/money/src/base.test.js", POS, TOTAL], fallback: [] });
});

test("the package in the middle of the chain selects its own importers only", async () => {
  const { tests, fallback } = await plan("packages/shop/src/label.js");
  assert.deepEqual({ tests, fallback }, { tests: [POS, "packages/shop/src/label.test.js"], fallback: [] });
});

test("a change elsewhere, to the package's prose or to its own test adds nothing", async () => {
  assert.deepEqual((await plan("packages/other/src/n.js")).tests, ["packages/other/src/n.test.js"]);
  assert.deepEqual((await plan("packages/money/README.md")).tests, []);
  assert.deepEqual((await plan("packages/money/src/base.test.js")).tests, ["packages/money/src/base.test.js"]);
});

test("prose the package's own code imports does select them", async () => {
  const base = { ...files, "packages/money/src/base.js": "import help from './help.md';\nexport const base = help ? 0 : 0;\n", "packages/money/src/help.md": "# Help\n" };
  const { tests } = await plan("packages/money/src/help.md", base);
  assert.deepEqual(tests, ["packages/money/src/base.test.js", POS, TOTAL]);
});

test("a package whose directory name starts with the imported package's name is a different package", async () => {
  const base = { ...files, "packages/money-extra/package.json": manifest("money-extra"), "packages/money-extra/src/z.js": "export const z = 1;\n", "packages/money-extra/src/z.test.js": uses("./z") };
  assert.deepEqual((await plan("packages/money-extra/src/z.js", base)).tests, ["packages/money-extra/src/z.test.js"]);
});
