// SPDX-License-Identifier: MIT
// Issue #610: Vitest configs returned by a sibling's function (Vercel AI) or joined with mergeConfig are
// read like a plain object, and anything that cannot be proved stays unread.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { planSelectiveTestCommands } from "../../src/planner/test-command.js";
import { analyzeRepository } from "../../src/repo/analyzer.js";
import { discoverTestRunnerConfigs, testDiscoveryErrors } from "../../src/repo/test-discovery.js";
import { exportsNoConfig } from "../../src/repo/vitest-config-source.js";

function inRepository(files: Record<string, string>, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "diffci-config-source-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    run(dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// The three files of Vercel AI's packages/ai, shortened.
const FACTORY = `import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')).version;
export function createVitestConfig(environment) {
  return defineConfig({
    define: { __PACKAGE_VERSION__: JSON.stringify(version) },
    test: {
      environment,
      include: ['**/*.test.ts{,x}'],
      exclude: ['**/*.ui.test.ts{,x}', '**/node_modules/**'],
      typecheck: { enabled: true },
    },
  });
}
`;
const NODE = "import { createVitestConfig } from './vitest.config.js';\nexport default createVitestConfig('node');\n";
const EDGE = `import { mergeConfig } from 'vitest/config';
import { createVitestConfig } from './vitest.config.js';
export default mergeConfig(createVitestConfig('edge-runtime'), { test: { exclude: ['**/*.node.test.ts'] } });
`;
const AI = {
  "package.json": JSON.stringify({ name: "ai", scripts: { test: "vitest --config vitest.node.config.js --run" }, devDependencies: { vitest: "4.1.12" } }),
  "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
  "vitest.config.js": FACTORY, "vitest.node.config.js": NODE, "vitest.edge.config.js": EDGE,
};

describe("Vitest configs built by a sibling's function (#610)", () => {
  it("reads Vercel AI's node and edge configs, and leaves out the module they share", () => inRepository(AI, (dir) => {
    const { configs } = discoverTestRunnerConfigs(dir);
    assert.deepEqual(configs.map(({ file, includes, excludeGlobs, discoveryError, inputs }) => ({ file, includes, excludeGlobs, discoveryError, inputs })), [
      { file: "vitest.edge.config.js", includes: ["**/*.test.ts{,x}", "**/*.{test,spec}-d.?(c|m)[jt]s?(x)"], excludeGlobs: ["**/*.ui.test.ts{,x}", "**/node_modules/**", "**/*.node.test.ts"], discoveryError: undefined, inputs: ["vitest.config.js"] },
      { file: "vitest.node.config.js", includes: ["**/*.test.ts{,x}", "**/*.{test,spec}-d.?(c|m)[jt]s?(x)"], excludeGlobs: ["**/*.ui.test.ts{,x}", "**/node_modules/**"], discoveryError: undefined, inputs: ["vitest.config.js"] },
    ]);
  }));

  it("runs a node-only test under the node config alone", () => inRepository({ ...AI, "src/a.test.ts": "", "src/b.node.test.ts": "" }, (dir) => {
    const plan = planSelectiveTestCommands(analyzeRepository({ repoPath: dir }), ["src/a.test.ts", "src/b.node.test.ts"]);
    assert.equal(plan.refusalReason, undefined);
    assert.deepEqual(plan.groups.map(({ runnerId, paths }) => [runnerId, paths]), [
      ["vitest:vitest.edge.config.js", ["src/a.test.ts"]], ["vitest:vitest.node.config.js", ["src/a.test.ts", "src/b.node.test.ts"]],
    ]);
  }));

  it("treats a change to the shared module as a configuration change", () => inRepository({ ...AI, "vitest.config.js": "", "shared.js": FACTORY, "vitest.node.config.js": NODE.replace("vitest.config.js", "shared.js"), "vitest.edge.config.js": EDGE.replace("vitest.config.js", "shared.js") }, (dir) => {
    assert.match(testDiscoveryErrors({ testRunnerConfigs: discoverTestRunnerConfigs(dir).configs }, ["shared.js"]).join("\n"), /configuration shared\.js changed/);
  }));
});

describe("mergeConfig (#610)", () => {
  const read = (files: Record<string, string>, check: (config: ReturnType<typeof discoverTestRunnerConfigs>["configs"][number]) => void) =>
    inRepository(files, (dir) => check(discoverTestRunnerConfigs(dir).configs.find(({ file }) => file === "vitest.config.ts")!));
  const merged = (base: string, own: string, head = "") => ({
    "base.ts": base,
    "vitest.config.ts": `import { defineConfig, mergeConfig } from 'vitest/config'; import base from './base'; ${head}\nexport default mergeConfig(base, ${own});\n`,
  });

  it("appends lists, joins objects and lets the second value win", () => read(merged(
    "import { defineConfig } from 'vitest/config'; const SHARED = ['a/**/*.test.ts']; export default defineConfig({ test: { include: SHARED, environment: 'node', typecheck: { enabled: false } } });",
    "defineConfig({ test: { include: ['b/**/*.test.ts'], exclude: ['b/skip/**'], environment: 'jsdom', typecheck: { enabled: true, include: ['types/*.ts'] } } })",
  ), (config) => {
    assert.deepEqual(config.includes, ["a/**/*.test.ts", "b/**/*.test.ts", "types/*.ts"]);
    assert.deepEqual(config.excludeGlobs, ["b/skip/**"]);
    assert.equal(config.authoritative, true);
  }));

  it("keeps inline projects from either side", () => read(merged("export default { define: {} };", "{ test: { projects: [{ extends: true, test: { name: 'unit', include: ['src/**/*.test.ts'] } }] } }"),
    (config) => assert.deepEqual(config.projects?.map(({ name }) => name), ["unit"])));

  it("sees shared state set by either side", () => read(merged("export default { test: { isolate: false } };", "{ test: { include: ['src/**/*.test.ts'] } }"),
    (config) => assert.equal(config.runtimeSelectionUnsafe, true)));

  const own = "{ test: { exclude: ['x/**'] } }";
  const plain = "export default { test: { include: ['odd/*.ts'] } };";
  const cases: [string, Record<string, string>][] = [
    ["a base changed before it is merged", merged(plain, own, "base.test.include = ['other/*.ts'];")],
    ["a base changed in its own file", merged("const config = { test: { include: ['odd/*.ts'] } }; config.test.include.push('more/*.ts'); export default config;", own)],
    ["a base that is a function", merged("export default () => ({ test: {} });", own)],
    ["a base with a spread", merged("export default { ...other, test: {} };", own)],
    ["a computed value for a deciding option", merged("export default { test: { dir: 'src' } };", "{ test: { dir: where() } }")],
    ["a name that means two things", merged("const GLOBS = ['odd/*.ts']; export default { test: { include: GLOBS } };", "{ test: { exclude: GLOBS } }", "const GLOBS = ['x/**'];")],
    ["a package's base", { "vitest.config.ts": "import { mergeConfig } from 'vitest/config'; import base from 'some-preset'; export default mergeConfig(base, { test: {} });" }],
    ["another mergeConfig", { "vitest.config.ts": "import { mergeConfig } from './mine'; export default mergeConfig({ test: {} }, { test: {} });", "mine.ts": "export function mergeConfig(a, b) { a.test.include = ['odd/*.ts']; return a; }" }],
    ["a function that does more than return", { "vitest.config.ts": "import { make } from './make'; export default make('a');", "make.ts": "export function make(name) { const config = { test: { name } }; config.test.include = ['odd/*.ts']; return config; }" }],
    ["a computed argument", { "vitest.config.ts": "import { make } from './make'; export default make(process.env.GLOB);", "make.ts": "export const make = (glob) => ({ test: { include: [glob] } });" }],
    ["an argument left out", { "vitest.config.ts": "import { make } from './make'; export default make();", "make.ts": "export const make = (glob = 'odd/*.ts') => ({ test: { include: [glob] } });" }],
  ];
  for (const [label, files] of cases) it(`leaves ${label} unread`, () => read(files, (config) => assert.equal(config.authoritative, false)));
});

describe("modules that are not a config", () => {
  for (const [expected, source] of [
    [true, "export function make() {}"], [true, "const a = 1; export { a };"],
    [false, "export default {};"], [false, "const a = {}; export { a as default };"], [false, "export * from './base';"], [false, "export { default } from './base';"],
    [false, "export default function () {}"], [false, "module.exports = {};"], [false, "const a = 1;"], [false, "export type A = 1;"],
  ] as [boolean, string][]) it(`${expected ? "is not" : "may be"} a config: ${source}`, () => assert.equal(exportsNoConfig(source), expected));
});
