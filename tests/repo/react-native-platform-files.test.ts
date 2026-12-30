// SPDX-License-Identifier: MIT
/**
 * React Native platform files (#597). A React Native project keeps one implementation per platform,
 * `index.native.js` and `index.web.js` beside each other, and imports the module by its plain name.
 * TypeScript's resolver does not try those suffixes, so the graph had no edge from the importer to the
 * file the runner loads: a change to a platform file selected no test at all.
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

// React Native's Jest preset sets the same haste options.
const JEST_CONFIG = `module.exports = { haste: { defaultPlatform: "ios", platforms: ["android", "ios", "native"] } };\n`;

const fixture: Record<string, string> = {
  "package.json": JSON.stringify({ name: "rn-fixture", scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
  "jest.config.js": JEST_CONFIG,
  // Only platform implementations exist.
  "src/size.native.js": "export const size = () => 1;\n",
  "src/size.web.js": "export const size = () => 2;\n",
  "src/useSize.js": "import { size } from './size';\nexport const useSize = () => size();\n",
  "src/size.test.js": "import { useSize } from './useSize';\ntest('size', () => expect(useSize()).toBe(1));\n",
  "src/screen.js": "import { useSize } from './useSize';\nexport const screen = () => useSize();\n",
  "src/screen.test.js": "import { screen } from './screen';\ntest('screen', () => expect(screen()).toBe(1));\n",
  // A folder whose only entry points are platform files.
  "src/only/index.native.js": "export const only = () => 1;\n",
  "src/only/index.web.js": "export const only = () => 2;\n",
  "src/useOnly.js": "import { only } from './only';\nexport const useOnly = () => only();\n",
  "src/only.test.js": "import { useOnly } from './useOnly';\ntest('only', () => expect(useOnly()).toBe(1));\n",
  // A folder with a plain entry point beside its platform files.
  "src/both/index.js": "export const both = () => 1;\n",
  "src/both/index.native.js": "export const both = () => 1;\n",
  "src/useBoth.js": "import { both } from './both';\nexport const useBoth = () => both();\n",
  "src/both.test.js": "import { useBoth } from './useBoth';\ntest('both', () => expect(useBoth()).toBe(1));\n",
  // A plain file beside a platform file of the same module.
  "src/plain.js": "export const plain = () => 1;\n",
  "src/plain.web.js": "export const plain = () => 2;\n",
  "src/usePlain.js": "import { plain } from './plain';\nexport const usePlain = () => plain();\n",
  "src/plain.test.js": "import { usePlain } from './usePlain';\ntest('plain', () => expect(usePlain()).toBe(1));\n",
  // An unrelated test that no platform file reaches.
  "src/other.js": "export const other = () => 1;\n",
  "src/other.test.js": "import { other } from './other';\ntest('other', () => expect(other()).toBe(1));\n",
};

/** Commits the fixture, then a change to it (null deletes a path), and plans the delta like analyzeCheckout. */
async function plan(head: Record<string, string | null>) {
  const dir = join(tmpdir(), `diffci-platform-${randomUUID()}`);
  const write = (entries: Record<string, string | null>) => {
    for (const [path, content] of Object.entries(entries)) {
      if (content === null) { rmSync(join(dir, path)); continue; }
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
  };
  try {
    mkdirSync(dir, { recursive: true });
    initGitRepository(dir, { autocrlf: "false" });
    write(fixture);
    const baseSha = commitAll(dir, "base");
    write(head);
    const headSha = commitAll(dir, "head");
    const delta = await analyzeGitDelta({ repoPath: dir, baseSha, headSha });
    assert.ok(delta.success);
    const graph = await buildDependencyGraph({ repoPath: dir, excludeDirs: ["node_modules", ".git"] });
    const impact = new ImpactAnalyzer().analyze(delta.delta, graph, graph.profile, { repositoryFiles: delta.inventory?.files, readRepositoryFile: repositoryFileReader(dir) });
    return { tests: impact.affectedTests.map((entry) => entry.path).sort(), fallback: impact.fallbackReasons };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a change to a platform file with no plain sibling selects the tests that load the module", async () => {
  const result = await plan({ "src/size.native.js": "export const size = () => 3;\n" });
  assert.deepEqual(result, { tests: ["src/screen.test.js", "src/size.test.js"], fallback: [] });
});

test("a change to a platform index file in a folder selects the tests that load the folder", async () => {
  const result = await plan({ "src/only/index.native.js": "export const only = () => 3;\n" });
  assert.deepEqual(result, { tests: ["src/only.test.js"], fallback: [] });
});

test("a change to a platform file beside a plain entry point selects the tests that load it", async () => {
  const result = await plan({ "src/both/index.native.js": "export const both = () => 3;\n" });
  assert.deepEqual(result, { tests: ["src/both.test.js"], fallback: [] });
});

test("a platform file added in the change selects the tests that load the module", async () => {
  const result = await plan({ "src/both/index.ios.js": "export const both = () => 4;\n" });
  assert.deepEqual(result, { tests: ["src/both.test.js"], fallback: [] });
});

test("a change to a platform file beside a plain file selects the tests that load either", async () => {
  const result = await plan({ "src/plain.web.js": "export const plain = () => 3;\n" });
  assert.deepEqual(result, { tests: ["src/plain.test.js"], fallback: [] });
});

test("a change above the importer no longer falls back on the unresolved platform import", async () => {
  const result = await plan({ "src/screen.js": "import { useSize } from './useSize';\nexport const screen = () => useSize() + 1;\n" });
  assert.deepEqual(result, { tests: ["src/screen.test.js"], fallback: [] });
});

test("a deleted platform file still runs the tests that loaded it", async () => {
  const result = await plan({ "src/only/index.native.js": null });
  assert.deepEqual(result, { tests: ["src/only.test.js"], fallback: [] });
});

test("a test file is not a platform variant of the module it tests", async () => {
  const result = await plan({ "src/size.test.js": "import { useSize } from './useSize';\ntest('size', () => expect(useSize()).toBe(2));\n" });
  assert.deepEqual(result, { tests: ["src/size.test.js"], fallback: [] });
});
