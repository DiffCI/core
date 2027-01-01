// SPDX-License-Identifier: MIT
// Vercel AI's release commits bump packages/ai/package.json, whose version that package's Vitest configuration
// passes to its tests. Only that package's tests can behave differently, so they run instead of the repository.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { planCommit, test } from "./component-fixture.js";

const SCRIPTS = { test: "pnpm test:node && pnpm test:edge", "test:node": "vitest --config vitest.node.config.js --run", "test:edge": "vitest --config vitest.edge.config.js --run" };
const manifest = (name: string, version: string, more: object = {}) => JSON.stringify({ name: `@x/${name}`, version, type: "module", scripts: SCRIPTS, devDependencies: { vitest: "4.1.11" }, ...more });
const factory = (include = "['**/*.test.ts{,x}']", read = "./package.json") => `import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
const version = JSON.parse(readFileSync(new URL('${read}', import.meta.url), 'utf-8')).version;
export function createVitestConfig(environment) {
  return defineConfig({ define: { __V__: JSON.stringify(version) }, test: { environment, include: ${include}, exclude: ['**/node_modules/**'] } });
}
`;
const named = (environment: string) => `import { createVitestConfig } from './vitest.config.js';\nexport default createVitestConfig('${environment}');\n`;
const plain = "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['**/*.test.ts'] } });\n";
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "root", private: true, scripts: { test: "turbo test" }, devDependencies: { vitest: "4.1.11", turbo: "2.0.0" } }),
  "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "turbo.json": JSON.stringify({ tasks: { test: {} } }),
  "diffci.json": JSON.stringify({ testSelection: "diffci" }),
  "packages/ai/package.json": manifest("ai", "1.0.0"),
  "packages/ai/vitest.config.js": factory(),
  "packages/ai/vitest.node.config.js": named("node"),
  "packages/ai/vitest.edge.config.js": named("edge-runtime"),
  "packages/other/package.json": manifest("other", "1.0.0"),
  "packages/other/vitest.node.config.js": plain,
  "packages/other/vitest.edge.config.js": plain,
  ...Object.fromEntries(["ai", "other"].flatMap((name) => ["a", "b"].flatMap((file) => [
    [`packages/${name}/src/${file}.ts`, "export const value = 1;\n"], [`packages/${name}/src/${file}.test.ts`, test(`./${file}`)],
  ]))),
};
const AI = ["packages/ai/src/a.test.ts", "packages/ai/src/b.test.ts"];

describe("A package's Vitest configuration that reads a changed file", () => {
  it("runs that package's tests when its version is bumped", async () => {
    const plan = await planCommit(FILES, { "packages/ai/package.json": manifest("ai", "1.0.1") });
    assert.deepEqual(plan, { mode: "SELECTIVE", tests: AI, reasons: [] });
  });

  it("does the same for a package with one configuration of its own", async () => {
    const own = { ...FILES, "packages/ai/package.json": manifest("ai", "1.0.0", { scripts: { test: "vitest run" } }),
      "packages/ai/vitest.config.js": `import { readFileSync } from 'node:fs';\nimport { defineConfig } from 'vitest/config';\nconst version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')).version;\nexport default defineConfig({ define: { __V__: JSON.stringify(version) }, test: { include: ['**/*.test.ts'] } });\n` };
    delete (own as Record<string, string>)["packages/ai/vitest.node.config.js"];
    delete (own as Record<string, string>)["packages/ai/vitest.edge.config.js"];
    const plan = await planCommit(own, { "packages/ai/package.json": manifest("ai", "1.0.1", { scripts: { test: "vitest run" } }) });
    assert.deepEqual(plan, { mode: "SELECTIVE", tests: AI, reasons: [] });
  });

  it("selects the package's tests when its configuration imports the changed file", async () => {
    const config = "import { defineConfig } from 'vitest/config';\nimport { value } from './build/v.js';\nexport default defineConfig({ define: value, test: { include: ['**/*.test.ts'] } });\n";
    const own: Record<string, string | undefined> = { ...FILES, "packages/ai/package.json": manifest("ai", "1.0.0", { scripts: { test: "vitest run" } }), "packages/ai/vitest.config.js": config, "packages/ai/build/v.js": "export const value = {};\n" };
    delete own["packages/ai/vitest.node.config.js"];
    delete own["packages/ai/vitest.edge.config.js"];
    const plan = await planCommit(own as Record<string, string>, { "packages/ai/build/v.js": "export const value = { __A__: '1' };\n" });
    assert.deepEqual(plan, { mode: "SELECTIVE", tests: AI, reasons: [] });
  });

  it("selects the tests of a repository without packages", async () => {
    const own = { "package.json": manifest("one", "1.0.0", { scripts: { test: "vitest run" } }), "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: {} }),
      "vitest.config.js": "import { defineConfig } from 'vitest/config';\nimport pkg from './package.json' with { type: 'json' };\nexport default defineConfig({ define: { __V__: JSON.stringify(pkg.version) }, test: { include: ['**/*.test.ts'] } });\n",
      "src/a.ts": "export const value = 1;\n", "src/a.test.ts": test("./a") };
    const plan = await planCommit(own, { "package.json": manifest("one", "1.0.1", { scripts: { test: "vitest run" } }) });
    assert.deepEqual(plan, { mode: "SELECTIVE", tests: ["src/a.test.ts"], reasons: [] });
  });

  it("keeps the full run when the shared configuration itself changes", async () => {
    const plan = await planCommit(FILES, { "packages/ai/vitest.config.js": factory("['src/a.test.ts']") });
    assert.equal(plan.mode, "FULL");
  });

  it("keeps the full run when the manifest changes more than its version", async () => {
    const plan = await planCommit(FILES, { "packages/ai/package.json": manifest("ai", "1.0.1", { devDependencies: { vitest: "4.1.12" } }) });
    assert.equal(plan.mode, "FULL");
  });

  it("keeps the full run when the configuration can run tests outside its package", async () => {
    const plan = await planCommit({ ...FILES, "packages/ai/vitest.config.js": factory("['../other/src/*.test.ts', 'src/*.test.ts']") }, { "packages/ai/package.json": manifest("ai", "1.0.1") });
    assert.equal(plan.mode, "FULL");
  });

  it("keeps the full run when which tests it runs could not be read", async () => {
    const plan = await planCommit({ ...FILES, "packages/ai/vitest.config.js": factory("version.startsWith('1') ? ['src/a.test.ts'] : ['src/b.test.ts']") }, { "packages/ai/package.json": manifest("ai", "1.0.1") });
    assert.equal(plan.mode, "FULL");
  });
});
