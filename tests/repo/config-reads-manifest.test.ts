// SPDX-License-Identifier: MIT
// Vercel AI's release commits bump packages/ai/package.json, whose version that package's Vitest configuration
// passes to its tests. Only that package's tests can behave differently, so they run instead of the repository.
import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { planChanges, planCommit, test } from "./component-fixture.js";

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

// 2027-01-02 LobeHub replay k113: the root Vitest configuration is in tsconfig.json and aliases source files, so a
// change to anything behind an alias target counted as read by the configuration and selected all 3,643 tests.
describe("A Vitest configuration that names source files", () => {
  const files = (config: string, more: Record<string, string> = {}) => ({
    "package.json": JSON.stringify({ name: "one", private: true, type: "module", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.11" } }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022" }, include: ["src", "build", "*.mts"] }),
    "vitest.config.mts": `import { resolve } from 'node:path';\nimport { defineConfig } from 'vitest/config';\n${config}`,
    "src/server.ts": "import { dep } from './dep';\nexport const server = dep;\n", "src/server.test.ts": test("./server"),
    "src/dep.ts": "export const dep = 1;\n", "src/other.ts": "export const other = 1;\n", "src/other.test.ts": test("./other"),
    ...more,
  });
  const ONE = { mode: "SELECTIVE", tests: ["src/server.test.ts"], reasons: [] };
  const ALL = { mode: "SELECTIVE", tests: ["src/other.test.ts", "src/server.test.ts"], reasons: [] };
  const target = "resolve(__dirname, './src/server')";

  for (const [name, config] of [
    ["an alias", `export default defineConfig({ resolve: { alias: { '@/server': ${target} } } });\n`],
    ["an alias with its extension", "export default defineConfig({ resolve: { alias: { '@/server': resolve(__dirname, './src/server.ts') } } });\n"],
    ["a shared alias variable", `const alias = { '@/server': ${target} };\nexport default defineConfig({ resolve: { alias }, test: { alias } });\n`],
    ["aliases spread from a variable", `const shared = { '@/server': ${target} };\nexport default defineConfig({ resolve: { alias: { ...shared } } });\n`],
    ["an alias list", `export default defineConfig({ resolve: { alias: [{ find: '@/server', replacement: ${target} }] } });\n`],
  ] as const) {
    it(`selects only the tests behind the target of ${name}`, async () => {
      const [dep, direct] = await planChanges(files(config), "src/dep.ts", "src/server.ts");
      assert.deepEqual(dep, ONE);
      assert.deepEqual(direct, ALL, "the alias target itself changed");
    });
  }

  // vuejs/core: since CLI 0.3.112 every change behind a file its configuration keeps out of coverage ran all 198 tests.
  const HELPER = "import { readdirSync, statSync } from 'node:fs';\nimport path from 'node:path';\nimport { fileURLToPath } from 'node:url';\nconst entry = (p) => path.resolve(fileURLToPath(import.meta.url), `../../packages/${p}/src/index.ts`);\nconst entries = { one: entry('one') };\nfor (const dir of readdirSync(new URL('../packages', import.meta.url))) {\n  if (statSync(new URL(`../packages/${dir}`, import.meta.url)).isDirectory()) entries[`@x/${dir}`] = entry(dir);\n}\nexport { entries };\n";
  for (const [name, config, more] of [
    ["a coverage list", "export default defineConfig({ test: { coverage: { include: ['src/**'], exclude: ['src/server.ts'] } } });\n", {}],
    ["a project's test list", "export default defineConfig({ test: { projects: [{ test: { exclude: ['src/server.test.ts'] } }, { test: { include: ['src/server.test.ts'] } }] } });\n", {}],
    ["an alias helper that lists the packages", "import { entries } from './scripts/aliases.js';\nexport default defineConfig({ resolve: { alias: entries }, test: { coverage: { exclude: ['src/server.ts'] } } });\n", { "scripts/aliases.js": HELPER, "packages/one/src/index.ts": "export const one = 1;\n" }],
  ] as const) {
    it(`selects only the tests behind a file named in ${name}`, async () => {
      const [dep] = await planChanges(files(config, more), "src/dep.ts");
      assert.deepEqual(dep, ONE);
    });
  }

  it("selects only the tests behind a package whose directory an alias helper lists", async () => {
    const [index] = await planChanges(files("import { entries } from './scripts/aliases.js';\nexport default defineConfig({ resolve: { alias: entries } });\n",
      { "scripts/aliases.js": HELPER, "packages/one/src/index.ts": "import { inner } from './inner';\nexport const one = inner;\n", "packages/one/src/inner.ts": "export const inner = 1;\n", "packages/one/src/one.test.ts": test("./index") }), "packages/one/src/inner.ts");
    assert.deepEqual(index, { mode: "SELECTIVE", tests: ["packages/one/src/one.test.ts"], reasons: [] });
  });

  it("selects only the tests behind a module its setup file replaces with a mock", async () => {
    const [dep] = await planChanges(files("export default defineConfig({ test: { setupFiles: [resolve(__dirname, './src/setup.ts')] } });\n",
      { "src/setup.ts": "import { vi } from 'vitest';\nvi.mock('./server', () => ({ server: 1 }));\n" }), "src/dep.ts");
    assert.deepEqual(dep, ONE);
  });

  it("does not count a type-only import of the configuration", async () => {
    const [dep] = await planChanges(files("import type { server } from './src/server';\nexport default defineConfig({ define: {} as Record<string, typeof server> });\n"), "src/dep.ts");
    assert.deepEqual(dep, ONE);
  });

  for (const [name, config, more] of [
    ["imports", "import { server } from './src/server';\nexport default defineConfig({ define: { __S__: server } });\n", {}],
    ["imports and aliases", `import { server } from './src/server';\nexport default defineConfig({ define: { __S__: server }, resolve: { alias: { '@/server': ${target} } } });\n`, {}],
    ["names outside an alias", "export default defineConfig({ plugins: [load('./src/server.ts')] });\n", {}],
    ["names in a plugin's own include", "export default defineConfig({ plugins: [load({ include: ['./src/server.ts'] })] });\n", {}],
    ["names both in a coverage list and elsewhere", "export default defineConfig({ plugins: [load('src/server.ts')], test: { coverage: { exclude: ['src/server.ts'] } } });\n", {}],
    ["names both in an alias and elsewhere", "export default defineConfig({ plugins: [load('./src/server.ts')], resolve: { alias: { '@/server': resolve(__dirname, './src/server.ts') } } });\n", {}],
    ["reaches through a helper it imports", "import { server } from './build/helper';\nexport default defineConfig({ define: { __S__: server } });\n", { "build/helper.ts": "export { server } from '../src/server';\n" }],
  ] as const) {
    it(`still selects every test when a module it ${name} depends on the change`, async () => {
      const [dep] = await planChanges(files(config, more), "src/dep.ts");
      assert.deepEqual(dep, ALL);
    });
  }
});
