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
  // A hand-written declaration beside the platform files, which is what TypeScript resolves the import to.
  "src/declared.d.ts": "export declare const declared: () => number;\n",
  "src/declared.native.js": "export const declared = () => 1;\n",
  "src/declared.web.js": "export const declared = () => 2;\n",
  "src/useDeclared.js": "import { declared } from './declared';\nexport const useDeclared = () => declared();\n",
  "src/declared.test.js": "import { useDeclared } from './useDeclared';\ntest('declared', () => expect(useDeclared()).toBe(1));\n",
  // Platform files in the repository root, which the directory map holds under ".".
  "App.js": "export const App = () => 1;\n",
  "App.native.js": "export const App = () => 1;\n",
  "useApp.js": "import { App } from './App';\nexport const useApp = () => App();\n",
  "app.test.js": "import { useApp } from './useApp';\ntest('app', () => expect(useApp()).toBe(1));\n",
  // A module whose only file is a platform file, beside a plain module to compare a deletion against.
  "src/lone.native.js": "export const lone = () => 1;\n",
  "src/useLone.js": "import { lone } from './lone';\nexport const useLone = () => lone();\n",
  "src/lone.test.js": "import { useLone } from './useLone';\ntest('lone', () => expect(useLone()).toBe(1));\n",
  "src/plainlone.js": "export const plainlone = () => 1;\n",
  "src/usePlainLone.js": "import { plainlone } from './plainlone';\nexport const usePlainLone = () => plainlone();\n",
  "src/plainlone.test.js": "import { usePlainLone } from './usePlainLone';\ntest('plainlone', () => expect(usePlainLone()).toBe(1));\n",
};

/** A workspace whose package entry file has a platform sibling beside it (#597). */
const workspace: Record<string, string> = {
  "package.json": JSON.stringify({ name: "rn-workspace", private: true, type: "module", workspaces: ["packages/*"], scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
  "jest.config.js": JEST_CONFIG,
  "packages/ui/package.json": JSON.stringify({ name: "@a/ui", version: "1.0.0", type: "module", exports: { ".": "./src/index.ts" } }),
  "packages/ui/src/index.ts": "export const ui = () => 1;\n",
  "packages/ui/src/index.native.ts": "export const ui = () => 2;\n",
  "packages/app/package.json": JSON.stringify({ name: "@a/app", private: true, type: "module", dependencies: { "@a/ui": "workspace:*" }, scripts: { test: "jest" } }),
  "packages/app/src/useUi.ts": "import { ui } from '@a/ui';\nexport const useUi = () => ui();\n",
  "packages/app/src/ui.test.ts": "import { useUi } from './useUi';\ntest('ui', () => expect(useUi()).toBe(1));\n",
};

/** Commits the fixture, then a change to it (null deletes a path), and plans the delta like analyzeCheckout. */
async function plan(head: Record<string, string | null>, base: Record<string, string> = fixture) {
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
    write(base);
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

test("a change to a platform file beside a declaration file selects the tests that load it", async () => {
  const result = await plan({ "src/declared.native.js": "export const declared = () => 3;\n" });
  assert.deepEqual(result, { tests: ["src/declared.test.js"], fallback: [] });
});

test("a change to a workspace package's platform entry file selects the importing package's tests", async () => {
  const result = await plan({ "packages/ui/src/index.native.ts": "export const ui = () => 3;\n" }, workspace);
  assert.deepEqual(result, { tests: ["packages/app/src/ui.test.ts"], fallback: [] });
});

test("deleting the only platform file for a module falls back exactly as deleting a lone plain file does", async () => {
  const platform = await plan({ "src/lone.native.js": null });
  const plain = await plan({ "src/plainlone.js": null });
  assert.deepEqual(platform.tests, plain.tests);
  assert.ok(platform.fallback.length > 0, "deleting the only platform file must fall back, not select nothing");
});

test("a stylesheet, data file or document beside a module's only platform file does not stand in for it", async () => {
  for (const beside of ["src/lone.css", "src/lone.json", "src/lone.md", "src/lone.native.css"]) {
    const result = await plan({ "src/lone.native.js": null }, { ...fixture, [beside]: beside.endsWith(".json") ? "{}\n" : "\n" });
    assert.ok(result.fallback.length > 0, `beside ${beside}: selected ${result.tests.join(", ") || "nothing"}`);
  }
});

test("deleting an implementation beside its declaration file selects the tests that loaded it", async () => {
  const declaration = (name: string) => `export declare const ${name}: () => number;\n`;
  const platform = await plan({ "src/lone.native.js": null }, { ...fixture, "src/lone.d.ts": declaration("lone") });
  assert.deepEqual(platform, { tests: ["src/lone.test.js"], fallback: [] });
  const plain = await plan({ "src/plainlone.js": null }, { ...fixture, "src/plainlone.d.ts": declaration("plainlone") });
  assert.deepEqual(plain, { tests: ["src/plainlone.test.js"], fallback: [] });
});

test("a change to a platform file in the repository root selects the tests that load it", async () => {
  const result = await plan({ "App.native.js": "export const App = () => 2;\n" });
  assert.deepEqual(result, { tests: ["app.test.js"], fallback: [] });
});

const tv: Record<string, string> = {
  ...fixture,
  "jest.config.js": `module.exports = { haste: { platforms: ["ios", "tizen"] } };\n`,
  "src/tv.js": "export const tv = () => 1;\n",
  "src/tv.tizen.js": "export const tv = () => 2;\n",
  "src/tv.tvos.js": "export const tv = () => 3;\n",
  "src/tv.config.js": "export const config = 1;\n",
  "src/tv.test.js": "import { tv } from './tv';\ntest('tv', () => expect(tv()).toBe(1));\n",
};

test("a platform that only haste.platforms names, or an out-of-tree one, selects the tests that load the module", async () => {
  for (const path of ["src/tv.tizen.js", "src/tv.tvos.js"]) {
    assert.deepEqual(await plan({ [path]: "export const tv = () => 4;\n" }, tv), { tests: ["src/tv.test.js"], fallback: [] }, path);
  }
});

test("a suffix no configuration names is not a platform", async () => {
  const { tests } = await plan({ "src/tv.config.js": "export const config = 2;\n" }, tv);
  assert.ok(!tests.includes("src/tv.test.js"), tests.join(", "));
});

test("deleting a file of a configured platform runs the tests that loaded it", async () => {
  assert.deepEqual(await plan({ "src/tv.tizen.js": null }, tv), { tests: ["src/tv.test.js"], fallback: [] });
  const { "src/tv.js": _plain, "src/tv.tvos.js": _tvos, ...lone } = tv;
  const only = await plan({ "src/tv.tizen.js": null }, lone);
  assert.ok(only.fallback.length > 0, `selected ${only.tests.join(", ") || "nothing"}`);
});
