// SPDX-License-Identifier: MIT
// Issue #610: one runner config that could not be read used to force the full suite for every change in a
// repository with several. Path projects, standalone inline projects and plain Jest configs are now read,
// and a project that cannot be read blocks only its own directory.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { buildDependencyGraph } from "../../src/repo/graph.js";
import { ImpactAnalyzer } from "../../src/repo/impact.js";
import { discoverTestRunnerConfigs, testDiscoveryErrors } from "../../src/repo/test-discovery.js";
import { workspaceModuleReader } from "../../src/repo/vitest-module-reader.js";
import { declaredWorkspaceRoots, sharingWorkspaces } from "../../src/repo/workspaces.js";
import type { GitDelta } from "../../src/git/types.js";

const MULTIPLE = /Multiple runner configurations/;
const E2E = "export default { test: { include: ['e2e/**/*.e2e.ts'] } };\n";
const UNREAD = "import { mergeConfig } from 'vitest/config'; import { preset } from 'some-preset'; export default mergeConfig(preset, { test: {} });\n";

function withRepository(files: Record<string, string>, run: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "diffci-runner-projects-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return Promise.resolve().then(() => run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function changed(path: string): GitDelta {
  return {
    baseSha: "base", headSha: "head", files: [{ path, changeType: "modified" }], directories: [],
    summary: { total: 1, added: 0, modified: 1, deleted: 0, renamed: 0, copied: 0, unmerged: 0, unknown: 0 },
    analysis: { empty: false, configChanged: false, dependencyManifestChanged: false, lockfileChanged: false, workflowChanged: false, infrastructureChanged: false, databaseChanged: false },
  };
}

const errors = (dir: string, paths?: string[]) => testDiscoveryErrors({ testRunnerConfigs: discoverTestRunnerConfigs(dir, {}, { moduleReader: workspaceModuleReader }).configs }, paths);

const source = (name: string) => `export const ${name} = 1;\n`;
const test = (name: string) => `import { ${name} } from './${name}'; import { test } from 'vitest'; test('${name}', () => { ${name}; });\n`;
function vitestRepository(projects: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "root", scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.12" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "vitest.config.ts": `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { projects: ${projects} } });\n`,
    "vitest.e2e.config.ts": E2E,
    "packages/a/package.json": JSON.stringify({ name: "@scope/a" }),
    "packages/a/vitest.config.ts": "export default { test: { environment: 'node' } };\n",
    "packages/a/src/alpha.ts": source("alpha"),
    "packages/a/src/alpha.test.ts": test("alpha"),
    // No config file: Vitest runs its defaults there, named after the folder.
    "packages/b/src/beta.ts": source("beta"),
    "packages/b/src/beta.test.ts": test("beta"),
    ...extra,
  };
}

describe("Vitest projects named by path (#610)", () => {
  for (const projects of ["['packages/*']", "['./packages/*/']", "['<rootDir>/packages/a', 'packages/b']", "['packages/**/vitest*.config.*', 'packages/b']"]) {
    it(`reads ${projects}`, () => withRepository(vitestRepository(projects), (dir) => {
      const config = discoverTestRunnerConfigs(dir).configs.find(({ file }) => file === "vitest.config.ts")!;
      assert.equal(config.discoveryError, undefined);
      assert.deepEqual(config.projects?.map(({ name, includes }) => [name, includes]), [
        ["@scope/a", ["packages/a/**/*.{test,spec}.?(c|m)[jt]s?(x)"]],
        ["b", ["packages/b/**/*.{test,spec}.?(c|m)[jt]s?(x)"]],
      ]);
    }));
  }

  it("selects one project's test and runs it under that project", () => withRepository(vitestRepository("['packages/*']"), async (dir) => {
    const graph = await buildDependencyGraph({ repoPath: dir });
    const impact = new ImpactAnalyzer().analyze(changed("packages/a/src/alpha.ts"), graph, graph.profile);
    assert.deepEqual(impact.fallbackReasons, []);
    assert.deepEqual(impact.affectedTests.map(({ path }) => path), ["packages/a/src/alpha.test.ts"]);
    const plan = planSelectiveTestCommands(graph.profile, ["packages/a/src/alpha.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.commands.map(({ args }) => args.slice(-6)), [["run", "--config", "vitest.config.ts", "--project", "@scope/a", "packages/a/src/alpha.test.ts"]]);
  }));

  it("confines a project it cannot read to that project's directory", () => withRepository(vitestRepository("['packages/*']", { "packages/c/vitest.config.ts": UNREAD, "packages/c/src/c.ts": source("c") }), async (dir) => {
    assert.deepEqual(errors(dir, ["packages/a/src/alpha.ts"]), []);
    assert.match(errors(dir, ["packages/c/src/c.ts"]).join("\n"), /Vitest project could not be statically read.*packages\/c\/vitest\.config\.ts/);
    const graph = await buildDependencyGraph({ repoPath: dir });
    assert.equal(new ImpactAnalyzer().analyze(changed("packages/a/src/alpha.ts"), graph, graph.profile).fallbackRequired, false);
    assert.equal(new ImpactAnalyzer().analyze(changed("packages/c/src/c.ts"), graph, graph.profile).fallbackRequired, true);
  }));

  it("still blocks only the project directories when none can be read (Strapi)", () => withRepository(vitestRepository("['packages/a']", { "packages/a/vitest.config.ts": UNREAD }), (dir) => {
    assert.deepEqual(errors(dir, ["scripts/x.ts"]), []);
    assert.equal(errors(dir, ["packages/a/src/alpha.ts"]).length, 1);
  }));

  it("reads paths beside inline projects, and leaves an excluded directory out", () => withRepository(vitestRepository("['packages/*', '!packages/b', { extends: true, test: { name: 'root', include: ['src/**/*.test.ts'] } }]"), (dir) => {
    const config = discoverTestRunnerConfigs(dir).configs.find(({ file }) => file === "vitest.config.ts")!;
    assert.deepEqual(config.projects?.map(({ name }) => name), ["@scope/a", "root"]);
  }));

  it("keeps the conventional suite, so a test in no project is seen and refused", () => withRepository(vitestRepository("['packages/a']"), (dir) => {
    const profile = analyzeRepository({ repoPath: dir });
    assert.ok(profile.testFilePaths.includes("packages/b/src/beta.test.ts"));
    assert.match(planSelectiveTestCommands(profile, ["packages/b/src/beta.test.ts"]).refusalReason ?? "", /no declared Vitest project/);
  }));

  it("runs a project in full when its options share state between files", () => withRepository(vitestRepository("['packages/*']", { "packages/a/vitest.config.ts": "export default { test: { isolate: false } };\n" }), (dir) => {
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["packages/a/src/alpha.test.ts"]);
    assert.deepEqual(plan.commands.map(({ args }) => args.slice(-2)), [["--project", "@scope/a"]]);
  }));

  it("treats a change to a project's config file as a discovery change", () => withRepository(vitestRepository("['packages/*/vitest.unit.config.ts']", { "packages/a/vitest.unit.config.ts": "export default { test: {} };\n" }), (dir) => {
    assert.match(errors(dir, ["packages/a/vitest.unit.config.ts"]).join("\n"), /configuration packages\/a\/vitest\.unit\.config\.ts changed/);
  }));

  it("does not run a root config twice when it is also a project", () => withRepository(vitestRepository("['./vitest.unit.config.ts']", { "vitest.unit.config.ts": "export default { test: { name: 'unit', include: ['src/**/*.test.ts'] } };\n", "src/gamma.ts": source("gamma"), "src/gamma.test.ts": test("gamma") }), (dir) => {
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["src/gamma.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.equal(plan.commands.length, 1);
  }));

  for (const [label, projects, extra] of [
    ["a path outside the repository", "['../other']", {}],
    ["a path that does not exist", "['packages/missing']", {}],
    ["a computed entry", "['packages/a', ...more]", {}],
    ["two projects with one name", "['packages/*']", { "packages/b/package.json": JSON.stringify({ name: "@scope/a" }) }],
    ["one name beside an unreadable project", "['packages/*']", { "packages/b/package.json": JSON.stringify({ name: "@scope/a" }), "packages/c/vitest.config.ts": UNREAD }],
    ["a project's test.dir, which Vitest resolves from the working directory", "['packages/*']", { "packages/a/vitest.config.ts": "export default { test: { dir: 'src' } };\n" }],
    ["includes that leave the project", "['packages/*']", { "packages/a/vitest.config.ts": "export default { test: { include: ['../shared/**/*.test.ts'] } };\n" }],
  ] as [string, string, Record<string, string>][]) {
    it(`keeps the full run for ${label}`, () => withRepository(vitestRepository(projects, extra), (dir) => {
      assert.match(errors(dir, ["docs/x.ts"]).join("\n"), MULTIPLE);
    }));
  }
});

describe("inline projects without extends (#610)", () => {
  const files = (projects: string): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"], scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.12" } }),
    "packages/lint/package.json": JSON.stringify({ name: "@acme/lint", exports: { "./fixture-dirs": "./fixture-dirs.mjs" } }),
    "packages/lint/fixture-dirs.mjs": "export const PREFIX = 'fixtures-';\nexport const FIXTURES = `**/${PREFIX}*/**`;\n",
    "vitest.config.ts": `import { defineConfig, configDefaults } from 'vitest/config'; import { FIXTURES } from '@acme/lint/fixture-dirs'; import paths from 'vite-tsconfig-paths'; import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
export default defineConfig({ test: { exclude: ['e2e/**', FIXTURES], projects: ${projects} } });\n`,
    "vitest.e2e.config.ts": E2E,
  });
  const read = (dir: string) => discoverTestRunnerConfigs(dir, {}, { moduleReader: workspaceModuleReader }).configs.find(({ file }) => file === "vitest.config.ts")!;

  it("gives such a project its own options only, and reads an imported exclude", () => withRepository(files("[{ extends: true, test: { name: 'unit', include: ['src/**/*.test.ts'] } }, { plugins: [paths()], test: { name: 'rsc', include: ['**/*.rsc.test.ts'], exclude: [...configDefaults.exclude, FIXTURES] } }]"), (dir) => {
    const config = read(dir);
    assert.equal(config.discoveryError, undefined);
    assert.deepEqual(config.projects?.map(({ name, excludes }) => [name, excludes]), [["unit", ["e2e/**", "**/fixtures-*/**"]], ["rsc", ["**/fixtures-*/**"]]]);
  }));

  for (const [label, project] of [
    ["a plugin that may set includes", "{ plugins: [storybookTest()], test: { name: 'x', include: ['a/*.test.ts'] } }"],
    ["its own root", "{ root: './web', test: { name: 'x', include: ['a/*.test.ts'] } }"],
    ["a test.dir", "{ test: { name: 'x', dir: 'web', include: ['a/*.test.ts'] } }"],
    ["an extended config file", "{ extends: './base.ts', test: { name: 'x', include: ['a/*.test.ts'] } }"],
  ]) it(`keeps the full run for a project with ${label}`, () => withRepository(files(`[${project}]`), (dir) => assert.ok(read(dir).discoveryError)));
});

describe("a Vite config whose plugins leave the tests alone (#610, Formbricks)", () => {
  const POOL = `import type { VitestPluginContext } from "vitest/node";
export const recycledForks = { name: "recycled-forks" };
export const isolateSingleWorker = {
  name: "isolate-single-worker",
  configureVitest: ({ project, vitest }: VitestPluginContext): void => {
    const byDefault = vitest.config.watch ? 1 : 2;
    const workers = project.config.maxWorkers || vitest.config.maxWorkers || byDefault;
    if (workers <= 1) project.config.isolate = true;
  },
};\n`;
  const files = (plugins = "[paths(), react() as PluginOption, isolateSingleWorker]", pool = POOL): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "root", private: true, scripts: { test: "pnpm -r test" }, devDependencies: { vitest: "4.1.12" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
    "packages/lint/package.json": JSON.stringify({ name: "@acme/lint", exports: { "./fixture-dirs": "./fixture-dirs.mjs" } }),
    "packages/lint/fixture-dirs.mjs": "export const PREFIX = 'fixtures-';\nexport const FIXTURES = `**/${PREFIX}*/**`;\n",
    "apps/web/package.json": JSON.stringify({ name: "@acme/web", scripts: { test: "dotenv -e ../../.env -- vitest run", "test:integration": "vitest run --config vitest.integration.config.mts" }, devDependencies: { vitest: "4.1.12", "@acme/lint": "workspace:*" } }),
    "apps/web/vite.config.mts": `import react from "@vitejs/plugin-react";
import { PluginOption, loadEnv } from "vite";
import paths from "vite-tsconfig-paths";
import { configDefaults, defineConfig } from "vitest/config";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { FIXTURES } from "@acme/lint/fixture-dirs";
import { isolateSingleWorker, recycledForks } from "./vitestPool.ts";
const OWN = ["modules/saml/**/*.test.ts"];
export default defineConfig({
  test: {
    exclude: ["playwright/**", "**/*.integration.test.ts", FIXTURES],
    env: loadEnv("", process.cwd(), ""), isolate: false, pool: recycledForks,
    projects: [
      { extends: true, test: { name: "unit", environment: "node", exclude: ["**/*.test.tsx", ...OWN] } },
      { extends: true, test: { name: "own-worker", environment: "node", include: OWN, isolate: true } },
      { plugins: [paths()], test: { name: "rsc", include: ["**/*.rsc.test.ts"], exclude: [...configDefaults.exclude, FIXTURES], env: loadEnv("", process.cwd(), "") } },
    ],
  },
  plugins: ${plugins},
});\n`,
    "apps/web/vitest.integration.config.mts": "export default { test: { include: ['**/*.integration.test.ts'] } };\n",
    "apps/web/vitestPool.ts": pool,
  });
  const read = (dir: string) => discoverTestRunnerConfigs(join(dir, "apps/web"), {}, { moduleReader: workspaceModuleReader }).configs.find(({ file }) => file === "vite.config.mts")!;

  it("reads its projects", () => withRepository(files(), (dir) => {
    const config = read(dir);
    assert.equal(config.discoveryError, undefined);
    assert.deepEqual(config.projects?.map(({ name, includes }) => [name, includes.length]), [["unit", 1], ["own-worker", 1], ["rsc", 1]]);
    assert.deepEqual(config.projects?.[0]?.excludes, ["playwright/**", "**/*.integration.test.ts", "**/fixtures-*/**", "**/*.test.tsx", "modules/saml/**/*.test.ts"]);
    // Plugins in a vite.config never let it replace the default test patterns.
    assert.equal(config.authoritative, false);
    // Files still share workers, so the planner keeps this suite whole.
    assert.equal(config.runtimeSelectionUnsafe, true);
  }));

  const hook = (body: string) => `export const isolateSingleWorker = { name: "x", configureVitest({ project, vitest }) { ${body} } };\n`;
  for (const [label, plugins, pool] of [
    ["a plugin DiffCI does not know", "[paths(), custom()]", POOL],
    ["Storybook's plugin", "[storybookTest()]", POOL],
    ["plugins that are not a list", "plugins()", POOL],
    ["a local plugin with a config hook", undefined, "export const isolateSingleWorker = { name: 'x', config: () => ({ test: { include: ['x/**'] } }) };\n"],
    ["a local plugin that assigns include", undefined, hook("project.config.include = ['x/**'];")],
    ["a local plugin that changes include in place", undefined, hook("project.config.include.push('x/**');")],
    ["a local plugin that passes the project on", undefined, hook("change(project);")],
    ["a local plugin that renames the config", undefined, hook("const config = project.config; config.include = [];")],
    ["a local plugin that adds projects", undefined, hook("vitest.injectTestProjects([{ test: { include: ['x/**'] } }]);")],
    ["a local plugin that reads its arguments whole", undefined, hook("change(arguments[0]);")],
    ["a local plugin changed after it is built", undefined, hook("project.config.isolate = true;") + "isolateSingleWorker.config = () => ({ test: { include: [] } });\n"],
    ["a local plugin spread from another object", undefined, "const base = {};\nexport const isolateSingleWorker = { ...base, name: 'x' };\n"],
  ] as [string, string | undefined, string][]) {
    it(`keeps the full run for ${label}`, () => withRepository(files(plugins, pool), (dir) => assert.match(read(dir).discoveryError ?? "", MULTIPLE)));
  }
});

describe("a plain Jest config beside others (#610)", () => {
  const files = (config: string, extra: Record<string, string> = {}): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "root", scripts: { test: "jest" }, devDependencies: { jest: "30.0.0" } }),
    "package-lock.json": JSON.stringify({ name: "root", lockfileVersion: 3, packages: {} }),
    "jest.config.js": config,
    "jest.e2e.config.js": "module.exports = { testMatch: ['**/e2e/**/*.e2e.js'] };\n",
    "src/a.js": "exports.a = 1;\n",
    "src/__tests__/a.js": "const { a } = require('../a'); test('a', () => a);\n",
    "src/b.js": "exports.b = 1;\n",
    "src/b.test.js": "const { b } = require('./b'); test('b', () => b);\n",
    "e2e/c.e2e.js": "const { b } = require('../src/b'); test('c', () => b);\n",
    ...extra,
  });

  it("claims Jest's default patterns, so each test runs under the config that owns it", () => withRepository(files("module.exports = { testEnvironment: 'node' };\n"), async (dir) => {
    const graph = await buildDependencyGraph({ repoPath: dir });
    const select = (path: string) => new ImpactAnalyzer().analyze(changed(path), graph, graph.profile);
    assert.deepEqual(select("src/a.js").fallbackReasons, []);
    assert.deepEqual(select("src/a.js").affectedTests.map(({ path }) => path), ["src/__tests__/a.js"]);
    const both = select("src/b.js").affectedTests.map(({ path }) => path).sort();
    assert.deepEqual(both, ["e2e/c.e2e.js", "src/b.test.js"]);
    const plan = planSelectiveTestCommands(graph.profile, both);
    assert.deepEqual(plan.groups.map(({ runnerId, paths }) => [runnerId, paths]), [["jest:jest.config.js", ["src/b.test.js"]], ["jest:jest.e2e.config.js", ["e2e/c.e2e.js"]]]);
  }));

  it("blocks only tests it may run when an ignore pattern is unread", () => withRepository(files("module.exports = { testPathIgnorePatterns: [process.env.SKIP] };\n"), (dir) => {
    assert.deepEqual(errors(dir, ["e2e/c.e2e.js"]), []);
    assert.match(errors(dir, ["src/b.test.js"]).join("\n"), MULTIPLE);
  }));

  for (const [label, config] of [
    ["a preset", "module.exports = { preset: 'jest-expo' };\n"],
    ["a spread base", "module.exports = { ...require('./base') };\n"],
    ["a wrapper", "module.exports = require('next/jest')()({});\n"],
    ["projects that do not exist", "module.exports = { projects: ['<rootDir>/packages/*'] };\n"],
    ["a project without <rootDir>", "module.exports = { projects: ['src'] };\n"],
    ["a computed project", "module.exports = { projects: ['<rootDir>', ...more] };\n"],
  ]) it(`keeps the full run for ${label}`, () => withRepository(files(config), (dir) => assert.match(errors(dir, ["docs/x.js"]).join("\n"), MULTIPLE)));

  it("keeps the full run beside Vitest, whose files the same patterns would claim", () => withRepository(files("module.exports = {};\n", { "vitest.config.js": "export default { test: {} };\n" }), (dir) => {
    assert.match(errors(dir, ["docs/x.js"]).join("\n"), MULTIPLE);
  }));
});

describe("Jest projects named by directory (#610)", () => {
  const ROOT = "module.exports = { projects: ['<rootDir>', '<rootDir>/examples/*/'], testPathIgnorePatterns: ['/examples/', ...(modern ? [] : ['/src/legacy.*/'])] };\n";
  const pass = (name: string) => `test('${name}', () => {});\n`;
  const files = (root = ROOT, extra: Record<string, string> = {}): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "root", scripts: { test: "jest", "test-ts": "jest --config jest.ts.config.js" }, devDependencies: { jest: "30.0.0" } }),
    "package-lock.json": JSON.stringify({ name: "root", lockfileVersion: 3, packages: {} }),
    "jest.config.js": root,
    "jest.ts.config.js": "module.exports = { testMatch: ['<rootDir>/types/*.js'] };\n",
    "src/a.js": "exports.a = 1;\n",
    "src/a.test.js": "const { a } = require('./a'); test('a', () => a);\n",
    "src/legacy/old.js": "exports.old = 1;\n",
    "src/legacy/old.test.js": "const { old } = require('./old'); test('old', () => old);\n",
    "types/t.js": pass("t"),
    "examples/README.md": "Examples\n",
    "examples/plain/package.json": JSON.stringify({ name: "plain" }),
    "examples/plain/__tests__/p.js": pass("p"),
    "examples/keyed/package.json": JSON.stringify({ name: "keyed", jest: { testMatch: ["<rootDir>/checks/*.js"] } }),
    "examples/keyed/checks/k.js": pass("k"),
    "examples/preset/package.json": JSON.stringify({ name: "preset" }),
    "examples/preset/jest.config.js": "module.exports = { preset: '@react-native/jest-preset' };\n",
    "examples/preset/r.js": "exports.r = 1;\n",
    ...extra,
  });
  const config = (dir: string) => discoverTestRunnerConfigs(dir).configs.find(({ file }) => file === "jest.config.js")!;

  it("reads the root and each example as its own project", () => withRepository(files(), (dir) => {
    assert.deepEqual(config(dir).suites?.map(({ includes, ignoreRegexSources }) => [includes[0], ignoreRegexSources]), [
      ["**/__tests__/**/*.?([mc])[jt]s?(x)", ["/examples/"]],
      ["examples/keyed/checks/*.js", []],
      ["examples/plain/**/__tests__/**/*.?([mc])[jt]s?(x)", []],
    ]);
  }));

  it("blocks only the unread project and the tests a conditional ignore may drop", () => withRepository(files(), (dir) => {
    for (const path of ["src/a.js", "src/a.test.js", "examples/plain/__tests__/p.js", "docs/x.js"]) assert.deepEqual(errors(dir, [path]), [], path);
    assert.match(errors(dir, ["src/legacy/old.test.js"]).join("\n"), MULTIPLE);
    assert.match(errors(dir, ["examples/preset/r.js"]).join("\n"), /Jest project could not be statically read.*examples\/preset\/jest\.config\.js/);
    assert.match(errors(dir, ["examples/preset/jest.config.js"]).join("\n"), /changed; full validation required/);
  }));

  it("selects a source's test and runs an example the root config ignores", () => withRepository(files(), async (dir) => {
    const graph = await buildDependencyGraph({ repoPath: dir });
    const select = (path: string) => new ImpactAnalyzer().analyze(changed(path), graph, graph.profile);
    assert.deepEqual(select("src/a.js").fallbackReasons, []);
    assert.deepEqual(select("src/a.js").affectedTests.map(({ path }) => path), ["src/a.test.js"]);
    assert.equal(select("src/legacy/old.js").fallbackRequired, true);
    const plan = planSelectiveTestCommands(graph.profile, ["examples/keyed/checks/k.js", "examples/plain/__tests__/p.js", "src/a.test.js", "types/t.js"]);
    assert.deepEqual(plan.groups.map(({ runnerId, paths }) => [runnerId, paths]), [
      ["jest:jest.config.js", ["examples/keyed/checks/k.js", "examples/plain/__tests__/p.js", "src/a.test.js"]],
      ["jest:jest.ts.config.js", ["types/t.js"]],
    ]);
  }));

  for (const [label, root, extra] of [
    ["a project folder with no config or package.json, where Jest climbs to the parent", ROOT, { "examples/bare/x.test.js": "" }],
    ["a project folder with two configs", ROOT, { "examples/plain/jest.config.js": "module.exports = {};\n", "examples/plain/jest.config.mjs": "export default {};\n" }],
    ["an unread project that sets rootDir", ROOT, { "examples/preset/jest.config.js": "module.exports = { ...base, rootDir: '../..' };\n" }],
    ["a jest key that names a file", ROOT, { "examples/plain/package.json": JSON.stringify({ name: "plain", jest: "./other.json" }) }],
  ] as [string, string, Record<string, string>][]) {
    it(`keeps the full run for ${label}`, () => withRepository(files(root, extra), (dir) => assert.match(errors(dir, ["docs/x.js"]).join("\n"), MULTIPLE)));
  }

  it("keeps every root test in doubt when an ignore pattern is computed", () => withRepository(files("module.exports = { projects: ['<rootDir>'], testPathIgnorePatterns: [process.env.SKIP] };\n"), (dir) => {
    assert.match(errors(dir, ["src/a.test.js"]).join("\n"), MULTIPLE);
  }));
});

describe("Path projects built on a workspace package's preset (#610, Strapi)", () => {
  const PRESET = "packages/utils/vitest-config/src/presets/unit.ts";
  const preset = (extra = "", before = "") => `import { defineConfig } from 'vitest/config';\n${before}export const unitPreset = defineConfig({ test: { globals: false, environment: 'node', include: ['**/*.vitest.test.ts'], exclude: ['**/dist/**'], testTimeout: 5000, watch: false${extra} } });\n`;
  const config = (test = "root: __dirname") => `import { defineConfig, mergeConfig } from 'vitest/config';\nimport { unitPreset } from 'vitest-config/presets/unit';\nexport default mergeConfig(unitPreset, defineConfig({ test: { ${test} } }));\n`;
  const strapi = (extra: Record<string, string> = {}): Record<string, string> => ({
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*", "packages/utils/*"], scripts: { test: "vitest run" }, devDependencies: { vitest: "4.1.12" } }),
    "package-lock.json": "{}",
    "vitest.config.ts": "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { projects: ['packages/**/vitest*.config.*'] } });\n",
    "vitest.e2e.config.ts": E2E,
    "packages/utils/vitest-config/package.json": JSON.stringify({ name: "vitest-config", exports: { "./presets/unit": { types: "./src/presets/unit.ts", default: "./src/presets/unit.ts" } } }),
    [PRESET]: preset(),
    "packages/a/package.json": JSON.stringify({ name: "@scope/a" }),
    "packages/a/vitest.config.ts": config(),
    "packages/a/src/alpha.ts": source("alpha"),
    "packages/a/src/alpha.vitest.test.ts": test("alpha"),
    "packages/b/package.json": JSON.stringify({ name: "@scope/b" }),
    "packages/b/vitest.config.ts": config("root: import.meta.dirname, setupFiles: ['./vitest.setup.ts'], exclude: ['src/skip/**']"),
    "packages/b/vitest.setup.ts": "export {};\n",
    "packages/b/src/beta.ts": source("beta"),
    "packages/b/src/beta.vitest.test.ts": test("beta"),
    ...extra,
  });

  it("reads each package's config with the preset's tests", () => withRepository(strapi(), (dir) => {
    const root = discoverTestRunnerConfigs(dir, {}, { moduleReader: workspaceModuleReader }).configs.find(({ file }) => file === "vitest.config.ts")!;
    assert.deepEqual(errors(dir), []);
    assert.deepEqual(root.projects, [
      { name: "@scope/a", includes: ["packages/a/**/*.vitest.test.ts"], excludes: ["packages/a/**/dist/**"], runtimeSelectionSafe: true },
      { name: "@scope/b", includes: ["packages/b/**/*.vitest.test.ts"], excludes: ["packages/b/**/dist/**", "packages/b/src/skip/**"], runtimeSelectionSafe: true },
    ]);
  }));

  it("selects one package's test, and everything when the preset changes", () => withRepository(strapi(), async (dir) => {
    const graph = await buildDependencyGraph({ repoPath: dir });
    const impact = (path: string) => new ImpactAnalyzer().analyze(changed(path), graph, graph.profile);
    assert.deepEqual(impact("packages/a/src/alpha.ts").fallbackReasons, []);
    assert.deepEqual(impact("packages/a/src/alpha.ts").affectedTests.map(({ path }) => path), ["packages/a/src/alpha.vitest.test.ts"]);
    assert.equal(impact(PRESET).fallbackRequired, true);
  }));

  // Each could make the tests something other than what the two files say.
  for (const [name, extra] of Object.entries<Record<string, string>>({
    "a preset that looks for tests in its own directory": { [PRESET]: preset(", root: __dirname") },
    "a preset with an include that is not literal": { [PRESET]: preset("").replace("['**/*.vitest.test.ts']", "[process.env.TESTS]") },
    "a preset that imports a file beside it": { [PRESET]: preset("", "import { more } from './more.ts';\n"), "packages/utils/vitest-config/src/presets/more.ts": "export const more = 1;\n" },
    "a preset changed after it is made": { [PRESET]: `${preset()}unitPreset.test.include = ['**/*.other.ts'];\n` },
    "a preset outside the workspace": { "packages/a/vitest.config.ts": config().replace("vitest-config/presets/unit", "published-preset/unit") },
  })) {
    it(`still blocks the package for ${name}`, () => withRepository(strapi(extra), (dir) => {
      assert.match(errors(dir, ["packages/a/src/alpha.vitest.test.ts"]).join("\n"), /could not be statically read|Multiple runner|require/);
    }));
  }

  it("requires the full suite when the preset sets test.dir", () => withRepository(strapi({ [PRESET]: preset(", dir: 'src'") }), (dir) => {
    assert.notDeepEqual(errors(dir, ["packages/a/src/alpha.vitest.test.ts"]), []);
  }));
});

describe("Workspace lookups shared within one analysis", () => {
  it("reads the workspaces again once the analysis is over", () => withRepository({ "package.json": JSON.stringify({ workspaces: ["packages/*"] }), "packages/a/package.json": "{}" }, (dir) => {
    const add = () => { mkdirSync(join(dir, "packages/b"), { recursive: true }); writeFileSync(join(dir, "packages/b/package.json"), "{}"); };
    sharingWorkspaces(() => {
      const first = declaredWorkspaceRoots(dir);
      add();
      first.push("changed by a caller");
      assert.deepEqual(declaredWorkspaceRoots(dir), ["packages/a"]);
    });
    assert.deepEqual(declaredWorkspaceRoots(dir), ["packages/a", "packages/b"]);
    assert.throws(() => sharingWorkspaces(() => { throw new Error("stop"); }), /stop/);
    rmSync(join(dir, "packages/b"), { recursive: true });
    assert.deepEqual(declaredWorkspaceRoots(dir), ["packages/a"]);
  }));
});
