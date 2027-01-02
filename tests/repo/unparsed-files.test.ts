// SPDX-License-Identifier: MIT
/** A file with a syntax error, such as a fixture broken on purpose, affects only the tests that load it (#621). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { planChanges, planCommit, test } from "./component-fixture.js";

const BROKEN = "const value = {;\nmodule.exports = value;\n";
const loads = (path: string) => `import { expect, test } from "vitest";\nimport { join } from "node:path";\ntest("fails", () => expect(() => require(join(__dirname, "${path}"))).toThrow());\n`;
const repo = (extra: Record<string, string>): Record<string, string> => ({
  "package.json": JSON.stringify({ name: "shop", private: true, scripts: { test: "vitest run" }, devDependencies: { vitest: "3.0.0" } }),
  "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler" }, include: ["src/**/*.ts"] }),
  "src/a.ts": "export const a = 1;\n",
  "src/a.test.ts": test("./a"),
  "src/b.ts": "export const b = 1;\n",
  "src/b.test.ts": test("./b"),
  ...extra,
});
const A = "src/a.ts", LOADER = "src/broken.test.ts";
const narrowed = (...tests: string[]) => ({ mode: "SELECTIVE", tests, reasons: [] });

describe("a followed file with a syntax error (#621)", () => {
  const cases: Record<string, Record<string, string>> = {
    "loaded by a path string": { [LOADER]: loads("fixtures/bad.js"), "src/fixtures/bad.js": BROKEN },
    "under a fixture's node_modules": { [LOADER]: loads("fixtures/node_modules/esm-syntax-error/index.js"), "src/fixtures/node_modules/esm-syntax-error/index.js": "export {\n" },
    "imported through a module": { [LOADER]: test("./wrapper"), "src/wrapper.ts": 'export * from "./bad.mjs";\n', "src/bad.mjs": "export const value = {;\n" },
  };
  for (const [name, files] of Object.entries(cases)) {
    it(`narrows an unrelated change, keeping the tests that load it: ${name}`, async () => {
      const bad = Object.keys(files).find((path) => path !== LOADER && path !== "src/wrapper.ts")!;
      const [unrelated, itself] = await planChanges(repo(files), A, bad);
      assert.deepEqual(unrelated, narrowed("src/a.test.ts", LOADER));
      assert.ok(itself!.mode === "FULL" || itself!.tests.includes(LOADER), JSON.stringify(itself));
    });
  }

  it("narrows a real commit", async () => {
    const result = await planCommit(repo(cases["loaded by a path string"]!), { [A]: "export const a = 2;\n" });
    assert.deepEqual(result, narrowed("src/a.test.ts", LOADER));
  });

  it("selects its tests for a file only the broken text names, whether or not the import was recovered", async () => {
    for (const source of ['import { b } from "../b";\nconst value = {;\n', 'const value = {;\n}}} import { b } from "../b"\n', "const { = require('../' + name);\n"]) {
      const [result] = await planChanges(repo({ [LOADER]: loads("fixtures/bad.js"), "src/fixtures/bad.js": source }), "src/b.ts");
      assert.ok(result!.mode === "FULL" || (result!.tests.includes(LOADER) && result!.tests.includes("src/b.test.ts")), `${source}: ${JSON.stringify(result)}`);
    }
  });

  it("does not run everything for an import in the broken text that names no file", async () => {
    const [result] = await planChanges(repo({ [LOADER]: loads("fixtures/bad.js"), "src/fixtures/bad.js": 'import { gone } from "./gone";\nconst value = {;\n' }), A);
    assert.deepEqual(result, narrowed("src/a.test.ts", LOADER));
  });

  it("is not covered by computedImports: follow-path-literals", async () => {
    const files = repo({ [LOADER]: loads("fixtures/bad.js"), "src/fixtures/bad.js": BROKEN, "diffci.json": JSON.stringify({ computedImports: "follow-path-literals" }) });
    const [result] = await planChanges(files, A);
    assert.deepEqual(result, narrowed("src/a.test.ts", LOADER));
  });

  it("still runs everything for a followed file over the size limit", async () => {
    const [result] = await planChanges(repo({ [LOADER]: loads("fixtures/big.js"), "src/fixtures/big.js": `// ${"x".repeat(5 * 1024 * 1024)}\n` }), A);
    assert.equal(result!.mode, "FULL");
    assert.match(result!.reasons.join("\n"), /cannot be included in the scoped source inventory: src\/fixtures\/big\.js/);
  });
});
