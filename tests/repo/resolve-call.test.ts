// SPDX-License-Identifier: MIT
/** `require.resolve("plugin")` names a workspace package that whoever gets the path loads (#625): Jest finds its test
 * runner and its Babel plugin this way, and a change to either left out the tests that use them. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planChanges } from "./component-fixture.js";

const PLUGIN = "packages/plugin/src/index.ts", USER = "packages/preset/preset.test.js", OWN = "packages/plugin/src/own.test.ts", OTHER = "packages/preset/other.js";
const monorepo = (load: string, extra: Record<string, string> = {}): Record<string, string> => ({
  ".gitignore": "packages/*/build/\n",
  "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"], scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "preserve", moduleResolution: "bundler" } }),
  "packages/plugin/package.json": JSON.stringify({ name: "plugin", main: "./build/index.js", exports: { ".": "./build/index.js", "./runner": "./build/runner.js", "./package.json": "./package.json" } }),
  [PLUGIN]: "export const plugin = 1;\n",
  "packages/plugin/src/runner.ts": "export const runner = 1;\n",
  [OWN]: 'import { plugin } from "./index";\ntest("own", () => expect(plugin).toBe(1));\n',
  "packages/preset/package.json": JSON.stringify({ name: "preset", main: "./index.js" }),
  "packages/preset/index.js": `module.exports = { plugins: [${load}] };\n`,
  [USER]: 'const preset = require("./index.js");\ntest("p", () => expect(preset.plugins[0]).toBeDefined());\n',
  [OTHER]: "module.exports = 1;\n",
  "packages/preset/other.test.js": 'const o = require("./other.js");\ntest("o", () => expect(o).toBe(1));\n',
  ...extra,
});
const selective = (...tests: string[]) => ({ mode: "SELECTIVE", tests, reasons: [] });

describe("a path asked for by name (#625)", () => {
  for (const load of ['require.resolve("plugin")', 'require.resolve(`plugin`, { paths: [__dirname] })', 'import.meta.resolve("plugin")', 'require.resolve("../plugin")']) {
    it(`reaches the workspace package: ${load}`, async () => {
      const [plugin, other] = await planChanges(monorepo(load), PLUGIN, OTHER);
      assert.deepEqual(plugin, selective(OWN, USER));
      assert.deepEqual(other, selective("packages/preset/other.test.js"));
    });
  }

  it("selects what `require` of the same subpath selects", async () => {
    const changed = ["packages/plugin/src/runner.ts", PLUGIN, OTHER];
    const resolved = await planChanges(monorepo('require.resolve("plugin/runner")'), ...changed);
    assert.deepEqual(resolved[0], selective(USER));
    assert.deepEqual(resolved, await planChanges(monorepo('require("plugin/runner")'), ...changed));
  });

  it("leaves alone a manifest, an installed package, a missing name and a local `require`", async () => {
    const shadowed = '((require) => require.resolve("plugin"))({ resolve: (x) => x })';
    for (const load of ['require.resolve("plugin/package.json")', 'require.resolve("jest")', 'require.resolve("absent")', 'require.resolve("plugin/absent")', shadowed]) {
      const [plugin] = await planChanges(monorepo(load), PLUGIN);
      assert.deepEqual(plugin, selective(OWN), load);
    }
  });

  it("never drops the tests when the package maps to no source", async () => {
    const [plugin] = await planChanges(monorepo('require.resolve("plugin")', { "packages/plugin/package.json": JSON.stringify({ name: "plugin", main: "./build/bundle.js" }) }), PLUGIN);
    assert.ok(plugin!.mode === "FULL" || plugin!.tests.includes(USER), JSON.stringify(plugin));
  });
});
