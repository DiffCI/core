// SPDX-License-Identifier: MIT
/**
 * Angular CLI projects declare test setup files in `angular.json` (`setupFiles`, `providersFile`,
 * `polyfills`, `main`, `styles`, plus `runnerConfig` and `karmaConfig`), rather than in a standalone
 * Vitest or Jest config (issue #592). Changing one used to produce a SELECTIVE plan with zero tests.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { runnerSetupFiles } from "../../src/repo/runner-setup-files.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

const TESTS = ["src/math.spec.ts", "src/text.spec.ts"];

function angularProject(angularJson: object | string, extraFiles: Record<string, string> = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "angular-fixture",
      private: true,
      scripts: { test: "ng test" },
      dependencies: { "@angular/core": "^21.2.0", "zone.js": "~0.15.0" },
      devDependencies: { "@angular/build": "^21.2.0", "@angular/cli": "^21.2.0", vitest: "^3.0.0" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ES2022", moduleResolution: "bundler", strict: true },
    }),
    "angular.json": typeof angularJson === "string" ? angularJson : JSON.stringify(angularJson, null, 2),
    "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
    "src/math.spec.ts": "import { add } from './math';\ndescribe('math', () => { it('adds', () => { expect(add(1, 2)).toBe(3); }); });\n",
    "src/text.ts": "export const shout = (s: string) => s.toUpperCase();\n",
    "src/text.spec.ts": "import { shout } from './text';\ndescribe('text', () => { it('shouts', () => { expect(shout('a')).toBe('A'); }); });\n",
    ...extraFiles,
  };
}

function singleProjectAngularJson(builder: string, options: object, configurations?: object, key: "architect" | "targets" = "architect") {
  return {
    version: 1,
    projects: {
      app: {
        projectType: "application",
        root: "",
        sourceRoot: "src",
        [key]: {
          test: {
            builder,
            options,
            ...(configurations ? { configurations } : {}),
          },
        },
      },
    },
  };
}

async function planForChange(files: Record<string, string>, changedPath: string, changedContent: string) {
  const root = mkdtempSync(join(tmpdir(), "diffci-angular-setup-"));
  try {
    initGitRepository(root, { autocrlf: "false" });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const base = commitAll(root, "base");
    mkdirSync(dirname(join(root, changedPath)), { recursive: true });
    writeFileSync(join(root, changedPath), changedContent);
    const head = commitAll(root, "change");
    return (await analyzeCheckout({ repoPath: root, base, head })).plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertFullRun(plan: Awaited<ReturnType<typeof planForChange>>, expectedSubstring: string, expectedTests = TESTS) {
  assert.equal(plan.mode, "FULL", `expected FULL, got ${plan.mode}; reasons: ${plan.fallbackReasons.join("; ")}`);
  assert.equal(plan.safety.fallbackRequired, true);
  assert.deepEqual([...plan.selectedTests].sort(), [...expectedTests].sort());
  assert.deepEqual(plan.skippedTests, []);
  assert.ok(
    plan.fallbackReasons.some((reason) => reason.includes(expectedSubstring)),
    `expected fallback reason mentioning "${expectedSubstring}", got: ${plan.fallbackReasons.join("; ")}`,
  );
}

// --- Row 1: @angular/build:unit-test setupFiles ---

test("@angular/build:unit-test setupFiles change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { setupFiles: ["src/test-setup.ts"] }),
    { "src/test-setup.ts": "export const ready = true;\n" },
  );
  const plan = await planForChange(files, "src/test-setup.ts", "throw new Error('broken setup');\n");
  assertFullRun(plan, "src/test-setup.ts");
});

test("@angular/build:unit-test setupFiles transitive import change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { setupFiles: ["src/test-setup.ts"] }),
    {
      "src/test-setup.ts": "import { initEnv } from './setup-helper';\ninitEnv();\n",
      "src/setup-helper.ts": "export const initEnv = () => {};\n",
    },
  );
  const plan = await planForChange(files, "src/setup-helper.ts", "export const initEnv = () => { throw new Error('boom'); };\n");
  assertFullRun(plan, "src/setup-helper.ts");
});

// --- Row 2: @angular/build:unit-test providersFile ---

test("@angular/build:unit-test providersFile change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { providersFile: "src/test-providers.ts" }),
    { "src/test-providers.ts": "export default [];\n" },
  );
  const plan = await planForChange(files, "src/test-providers.ts", "export default [{ provide: 'A', useValue: 1 }];\n");
  assertFullRun(plan, "src/test-providers.ts");
});

test("@angular/build:unit-test module imported by providersFile runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { providersFile: "src/test-providers.ts" }),
    {
      "src/test-providers.ts": "import { mockProvider } from './mock-provider';\nexport default [mockProvider];\n",
      "src/mock-provider.ts": "export const mockProvider = { provide: 'API', useValue: 'v1' };\n",
    },
  );
  const plan = await planForChange(files, "src/mock-provider.ts", "export const mockProvider = { provide: 'API', useValue: 'v2' };\n");
  assertFullRun(plan, "src/mock-provider.ts");
});

// --- Row 3: @angular/build:karma polyfills ---

test("@angular/build:karma local polyfills entry change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", { polyfills: ["zone.js", "zone.js/testing", "src/test-polyfills.ts"] }),
    { "src/test-polyfills.ts": "(globalThis as any).polyfill = 1;\n" },
  );
  const plan = await planForChange(files, "src/test-polyfills.ts", "(globalThis as any).polyfill = 2;\n");
  assertFullRun(plan, "src/test-polyfills.ts");
});

test("@angular/build:karma string polyfills entry change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular-devkit/build-angular:karma", { polyfills: "src/polyfills.ts" }),
    { "src/polyfills.ts": "import 'zone.js';\n" },
  );
  const plan = await planForChange(files, "src/polyfills.ts", "import 'zone.js';\nthrow new Error('bad polyfill');\n");
  assertFullRun(plan, "src/polyfills.ts");
});

// --- Row 4: @angular/build:karma main ---

test("@angular/build:karma main (src/test.ts) change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", { main: "src/test.ts" }),
    { "src/test.ts": "export const booted = true;\n" },
  );
  const plan = await planForChange(files, "src/test.ts", "throw new Error('broken test entry');\n");
  assertFullRun(plan, "src/test.ts");
});

// --- Row 5: @angular/build:karma styles ---

test("@angular/build:karma styles (src/styles.scss) change runs every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", { styles: ["src/styles.scss"] }),
    { "src/styles.scss": "body { color: black; }\n" },
  );
  const plan = await planForChange(files, "src/styles.scss", "body { color: red; }\n");
  assertFullRun(plan, "src/styles.scss");
  assert.ok(plan.fallbackReasons.some((reason) => reason.includes("Test setup file") && reason.includes("angular.json")), plan.fallbackReasons.join("; "));
});

test("@angular/build:karma styles object entry and imported Sass partial run every test (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", {
      styles: [
        "@angular/material/prebuilt-themes/indigo-pink.css",
        { input: "src/styles.scss", bundleName: "styles" },
      ],
      stylePreprocessorOptions: { includePaths: ["src/theme"] },
    }),
    {
      "src/styles.scss": "@use 'tokens';\nbody { color: tokens.$fg; }\n",
      "src/theme/_tokens.scss": "$fg: black;\n",
    },
  );
  const plan = await planForChange(files, "src/theme/_tokens.scss", "$fg: blue;\n");
  assertFullRun(plan, "src/theme/_tokens.scss");
  assert.ok(plan.fallbackReasons.some((reason) => reason.includes("Test setup file") && reason.includes("angular.json")), plan.fallbackReasons.join("; "));
});

// --- Configurations & targets alias ---

test("options inside test target configurations are read (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson(
      "@angular/build:unit-test",
      { setupFiles: ["src/test-setup.ts"] },
      { ci: { setupFiles: ["src/ci-setup.ts"], providersFile: "src/ci-providers.ts" } },
      "targets",
    ),
    {
      "src/test-setup.ts": "export const base = true;\n",
      "src/ci-setup.ts": "export const ci = true;\n",
      "src/ci-providers.ts": "export default [];\n",
    },
  );
  assertFullRun(await planForChange(files, "src/ci-setup.ts", "throw new Error('ci');\n"), "src/ci-setup.ts");
  assertFullRun(await planForChange(files, "src/ci-providers.ts", "export default [1];\n"), "src/ci-providers.ts");
});

// --- Unrelated source change stays SELECTIVE ---

test("unrelated source change in Angular project with package polyfills and external styles stays SELECTIVE (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", {
      main: "src/test.ts",
      polyfills: ["zone.js", "zone.js/testing", "@angular/localize/init", "src/test-polyfills.ts"],
      styles: ["node_modules/bootstrap/dist/css/bootstrap.min.css", "@angular/material/prebuilt-themes/azure-blue.css", "src/styles.scss"],
    }),
    {
      "src/test.ts": "export const booted = true;\n",
      "src/test-polyfills.ts": "export const p = true;\n",
      "src/styles.scss": "body { margin: 0; }\n",
    },
  );
  const plan = await planForChange(files, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n");
  assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
  assert.deepEqual([...plan.selectedTests], ["src/math.spec.ts"]);
});

// --- runnerConfig and karmaConfig ---

test("follows runnerConfig to custom Vitest config and its setupFiles (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { runnerConfig: "config/vitest-unit.ts" }),
    {
      "config/vitest-unit.ts": "import { helper } from './vitest-helper';\nexport default { test: { setupFiles: ['../src/from-runner-config.ts'], globals: helper } };\n",
      "config/vitest-helper.ts": "export const helper = true;\n",
      "src/from-runner-config.ts": "(globalThis as any).cfg = 1;\n",
    },
  );
  assertFullRun(await planForChange(files, "config/vitest-unit.ts", "export default { test: { globals: false } };\n"), "config/vitest-unit.ts");
  assertFullRun(await planForChange(files, "config/vitest-helper.ts", "export const helper = false;\n"), "config/vitest-helper.ts");
  assertFullRun(await planForChange(files, "src/from-runner-config.ts", "(globalThis as any).cfg = 2;\n"), "src/from-runner-config.ts");
});

test("follows runnerConfig: true to vitest-base.config.ts and its setupFiles (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { runnerConfig: true }),
    {
      "vitest-base.config.ts": "export default { test: { setupFiles: ['./src/base-setup.ts'] } };\n",
      "src/base-setup.ts": "(globalThis as any).base = 1;\n",
    },
  );
  assertFullRun(await planForChange(files, "vitest-base.config.ts", "export default { test: { globals: true } };\n"), "vitest-base.config.ts");
  assertFullRun(await planForChange(files, "src/base-setup.ts", "(globalThis as any).base = 2;\n"), "src/base-setup.ts");
});

test("follows karmaConfig to custom Karma config, its required helpers, and its files entries (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", { karmaConfig: "config/karma-ci.js" }),
    {
      "config/karma-ci.js": "const base = require('./karma-shared');\nmodule.exports = function (config) { config.set({ ...base, files: ['../src/karma-preload.js'] }); };\n",
      "config/karma-shared.js": "module.exports = { singleRun: true };\n",
      "src/karma-preload.js": "globalThis.__karmaPreload = 1;\n",
    },
  );
  assertFullRun(await planForChange(files, "config/karma-ci.js", "module.exports = function (config) { config.set({ singleRun: false }); };\n"), "config/karma-ci.js");
  assertFullRun(await planForChange(files, "config/karma-shared.js", "module.exports = { singleRun: false };\n"), "config/karma-shared.js");
  assertFullRun(await planForChange(files, "src/karma-preload.js", "globalThis.__karmaPreload = 2;\n"), "src/karma-preload.js");
});

// --- Multi-project Angular workspace scoping ---

function multiProjectWorkspace(extraFiles: Record<string, string> = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({
      name: "angular-workspace",
      private: true,
      scripts: { test: "ng test" },
      devDependencies: { "@angular/build": "^21.2.0", "@angular/cli": "^21.2.0", vitest: "^3.0.0" },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { target: "ES2022", module: "ES2022", moduleResolution: "bundler", strict: true },
    }),
    "angular.json": JSON.stringify({
      version: 1,
      projects: {
        "app-a": {
          root: "projects/app-a",
          sourceRoot: "projects/app-a/src",
          architect: {
            test: {
              builder: "@angular/build:unit-test",
              options: {
                setupFiles: ["projects/app-a/src/test-setup.ts", "libs/shared/common-setup.ts"],
                styles: ["projects/app-a/src/styles.scss"],
                karmaConfig: "projects/app-a/karma.conf.js",
              },
            },
          },
        },
        "app-b": {
          root: "projects/app-b",
          sourceRoot: "projects/app-b/src",
          architect: {
            test: {
              builder: "@angular/build:unit-test",
              options: {
                setupFiles: ["projects/app-b/src/test-setup.ts", "libs/shared/common-setup.ts"],
              },
            },
          },
        },
        "app-c": {
          root: "projects/app-c",
          sourceRoot: "projects/app-c/src",
          architect: {
            test: {
              builder: "@angular/build:unit-test",
              options: {},
            },
          },
        },
      },
    }, null, 2),
    "libs/shared/common-setup.ts": "export const common = 1;\n",
    "projects/app-a/karma.conf.js": "module.exports = function (c) { c.set({}); };\n",
    "projects/app-a/src/test-setup.ts": "export const aSetup = 1;\n",
    "projects/app-a/src/styles.scss": "@use './vars';\nbody { color: vars.$c; }\n",
    "projects/app-a/src/_vars.scss": "$c: black;\n",
    "projects/app-a/src/a.ts": "export const a = 1;\n",
    "projects/app-a/src/a.spec.ts": "import { a } from './a';\nit('a', () => expect(a).toBe(1));\n",
    "projects/app-a/src/a2.spec.ts": "it('a2', () => expect(true).toBe(true));\n",
    "projects/app-b/src/test-setup.ts": "export const bSetup = 1;\n",
    "projects/app-b/src/b.ts": "export const b = 1;\n",
    "projects/app-b/src/b.spec.ts": "import { b } from './b';\nit('b', () => expect(b).toBe(1));\n",
    "projects/app-c/src/c.ts": "export const c = 1;\n",
    "projects/app-c/src/c.spec.ts": "import { c } from './c';\nit('c', () => expect(c).toBe(1));\n",
    ...extraFiles,
  };
}

test("multi-project workspace: changing one project's setup file runs only that project's tests (#592)", async () => {
  const plan = await planForChange(multiProjectWorkspace(), "projects/app-a/src/test-setup.ts", "export const aSetup = 2;\n");
  assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
  assert.deepEqual([...plan.selectedTests].sort(), ["projects/app-a/src/a.spec.ts", "projects/app-a/src/a2.spec.ts"]);
  assert.deepEqual([...plan.skippedTests].sort(), ["projects/app-b/src/b.spec.ts", "projects/app-c/src/c.spec.ts"]);
});

test("multi-project workspace: changing one project's style partial or karmaConfig runs only that project's tests (#592)", async () => {
  for (const [changed, content] of [
    ["projects/app-a/src/_vars.scss", "$c: red;\n"],
    ["projects/app-a/karma.conf.js", "module.exports = function (c) { c.set({ singleRun: true }); };\n"],
  ] as const) {
    const plan = await planForChange(multiProjectWorkspace(), changed, content);
    assert.equal(plan.mode, "SELECTIVE", `${changed}: ${plan.fallbackReasons.join("; ")}`);
    assert.deepEqual([...plan.selectedTests].sort(), ["projects/app-a/src/a.spec.ts", "projects/app-a/src/a2.spec.ts"]);
    assert.deepEqual([...plan.skippedTests].sort(), ["projects/app-b/src/b.spec.ts", "projects/app-c/src/c.spec.ts"]);
  }
});

test("multi-project workspace: changing a shared setup file runs every project that uses it (#592)", async () => {
  const plan = await planForChange(multiProjectWorkspace(), "libs/shared/common-setup.ts", "export const common = 2;\n");
  assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
  assert.deepEqual([...plan.selectedTests].sort(), [
    "projects/app-a/src/a.spec.ts",
    "projects/app-a/src/a2.spec.ts",
    "projects/app-b/src/b.spec.ts",
  ]);
  assert.deepEqual([...plan.skippedTests].sort(), ["projects/app-c/src/c.spec.ts"]);
});

// --- Unreadable angular.json and unresolvable paths plan FULL with a reason ---

test("unparseable angular.json plans FULL with a reason (#592)", async () => {
  const files = angularProject("{ not valid json");
  const plan = await planForChange(files, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n");
  assertFullRun(plan, "angular.json");
});

for (const [label, options, missing] of [
  ["setupFiles", { setupFiles: ["src/missing-setup.ts"] }, "src/missing-setup.ts"],
  ["providersFile", { providersFile: "src/missing-providers.ts" }, "src/missing-providers.ts"],
  ["polyfills", { polyfills: ["zone.js", "src/missing-polyfills.ts"] }, "src/missing-polyfills.ts"],
  ["main", { main: "src/missing-test.ts" }, "src/missing-test.ts"],
  ["styles", { styles: ["src/missing.scss"] }, "src/missing.scss"],
  ["runnerConfig", { runnerConfig: "config/missing-vitest.ts" }, "config/missing-vitest.ts"],
  ["karmaConfig", { karmaConfig: "config/missing-karma.js" }, "config/missing-karma.js"],
  ["escaping path", { setupFiles: ["../outside-repo.ts"] }, "../outside-repo.ts"],
] as const) {
  test(`unresolvable ${label} path in angular.json plans FULL with a reason (#592)`, async () => {
    const files = angularProject(singleProjectAngularJson("@angular/build:unit-test", options));
    const plan = await planForChange(files, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n");
    assertFullRun(plan, "angular.json");
    assert.ok(plan.fallbackReasons.some((reason) => reason.includes(missing)), plan.fallbackReasons.join("; "));
  });
}

test("angular.json itself changing plans FULL (#592)", async () => {
  const baseJson = singleProjectAngularJson("@angular/build:unit-test", { setupFiles: ["src/test-setup.ts"] });
  const files = angularProject(baseJson, { "src/test-setup.ts": "export const ready = true;\n" });
  const nextJson = singleProjectAngularJson("@angular/build:unit-test", { setupFiles: ["src/test-setup.ts"], watch: false });
  const plan = await planForChange(files, "angular.json", JSON.stringify(nextJson, null, 2));
  assert.equal(plan.mode, "FULL");
  assert.deepEqual([...plan.selectedTests].sort(), TESTS);
});

test("unreadable setupFiles in runnerConfig or files in karmaConfig plans FULL (#592)", async () => {
  const vitestFiles = angularProject(
    singleProjectAngularJson("@angular/build:unit-test", { runnerConfig: "config/vitest-unit.ts" }),
    {
      "config/vitest-unit.ts": "const dynamic = ['./src/a.ts'];\nexport default { test: { setupFiles: dynamic } };\n",
    },
  );
  assertFullRun(await planForChange(vitestFiles, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n"), "config/vitest-unit.ts");

  const karmaFiles = angularProject(
    singleProjectAngularJson("@angular/build:karma", { karmaConfig: "config/karma-ci.js" }),
    {
      "config/karma-ci.js": "const dynamic = [];\nmodule.exports = function (c) { c.set({ files: dynamic }); };\n",
    },
  );
  assertFullRun(await planForChange(karmaFiles, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n"), "config/karma-ci.js");
});

test("invalid option types in angular.json plan FULL with a reason (#592)", async () => {
  for (const options of [{ setupFiles: 123 }, { styles: [{ bundleName: "no-input" }] }]) {
    const files = angularProject(singleProjectAngularJson("@angular/build:unit-test", options));
    assertFullRun(await planForChange(files, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n"), "angular.json");
  }
});

test("multi-project workspace: a runnerConfig that widens scope falls back to FULL (#592)", async () => {
  const files = multiProjectWorkspace({
    "angular.json": JSON.stringify({
      version: 1,
      projects: {
        "app-a": {
          root: "projects/app-a",
          architect: {
            test: {
              builder: "@angular/build:unit-test",
              options: { runnerConfig: "projects/app-a/vitest-unit.ts" },
            },
          },
        },
      },
    }),
    "projects/app-a/vitest-unit.ts": "export default { test: { include: ['../**/*.spec.ts'], setupFiles: ['./src/test-setup.ts'] } };\n",
  });
  const plan = await planForChange(files, "projects/app-a/src/test-setup.ts", "export const aSetup = 2;\n");
  assert.equal(plan.mode, "FULL");
  assert.ok(plan.fallbackReasons.some((reason) => reason.includes("projects/app-a/src/test-setup.ts")), plan.fallbackReasons.join("; "));
});

test("runnerSetupFiles reports unreadable angular.json when file cannot be read (#592)", () => {
  const result = runnerSetupFiles(["angular.json", "src/math.ts"], () => undefined);
  assert.deepEqual(result.unreadable, ["angular.json"]);
  assert.ok(result.errors.some((error) => error.includes("angular.json")), result.errors.join("; "));
});

// --- Review #1: shared stylesheet with per-project stylePreprocessorOptions.includePaths ---

for (const order of [["app-a", "app-b", "app-c"], ["app-b", "app-a", "app-c"]] as const) {
  test(`shared stylesheet with per-project includePaths selects B and C in order ${order.join(",")} (#592)`, async () => {
    const projectDefs: Record<string, object> = {
      "app-a": {
        root: "projects/app-a",
        sourceRoot: "projects/app-a/src",
        architect: {
          test: {
            builder: "@angular/build:karma",
            options: {
              styles: ["shared/styles.scss"],
              stylePreprocessorOptions: { includePaths: ["themes/light"] },
            },
          },
        },
      },
      "app-b": {
        root: "projects/app-b",
        sourceRoot: "projects/app-b/src",
        architect: {
          test: {
            builder: "@angular/build:karma",
            options: {
              styles: ["shared/styles.scss"],
              stylePreprocessorOptions: { includePaths: ["themes/dark"] },
            },
          },
        },
      },
      "app-c": {
        root: "projects/app-c",
        sourceRoot: "projects/app-c/src",
        architect: {
          test: {
            builder: "@angular/build:karma",
            options: {},
          },
        },
      },
    };
    const orderedProjects = Object.fromEntries(order.map((name) => [name, projectDefs[name]]));
    const files: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "angular-themes",
        private: true,
        scripts: { test: "ng test" },
        devDependencies: { "@angular/build": "^21.2.0", "@angular/cli": "^21.2.0", vitest: "^3.0.0" },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ES2022", moduleResolution: "bundler", strict: true },
      }),
      "angular.json": JSON.stringify({ version: 1, projects: orderedProjects }, null, 2),
      "shared/styles.scss": "@use 'vars';\nbody { background: vars.$bg; }\n",
      "themes/light/_vars.scss": "$bg: white;\n",
      "themes/dark/_vars.scss": "$bg: black;\n",
      "projects/app-a/src/a.spec.ts": "it('a', () => expect(true).toBe(true));\n",
      "projects/app-b/src/b.spec.ts": "it('b', () => expect(true).toBe(true));\n",
      "projects/app-c/src/c.scss": "@use '../../../themes/dark/vars';\n.c { background: vars.$bg; }\n",
      "projects/app-c/src/c.ts": "import './c.scss';\nexport const c = 1;\n",
      "projects/app-c/src/c.spec.ts": "import { c } from './c';\nit('c', () => expect(c).toBe(1));\n",
    };

    const plan = await planForChange(files, "themes/dark/_vars.scss", "$bg: #111;\n");
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests].sort(), ["projects/app-b/src/b.spec.ts", "projects/app-c/src/c.spec.ts"]);
    assert.deepEqual([...plan.skippedTests].sort(), ["projects/app-a/src/a.spec.ts"]);
  });
}

test("configurations with different stylePreprocessorOptions.includePaths both resolve (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson(
      "@angular/build:karma",
      { styles: ["src/styles.scss"], stylePreprocessorOptions: { includePaths: ["themes/light"] } },
      { dark: { stylePreprocessorOptions: { includePaths: ["themes/dark"] } } },
    ),
    {
      "src/styles.scss": "@use 'vars';\nbody { color: vars.$fg; }\n",
      "themes/light/_vars.scss": "$fg: black;\n",
      "themes/dark/_vars.scss": "$fg: white;\n",
    },
  );
  assertFullRun(await planForChange(files, "themes/light/_vars.scss", "$fg: #111;\n"), "themes/light/_vars.scss");
  assertFullRun(await planForChange(files, "themes/dark/_vars.scss", "$fg: #eee;\n"), "themes/dark/_vars.scss");
});

// --- Review #2: globs in Karma `files` ---

test("globs in Karma files match repository setup files and keep unrelated changes selective (#592)", async () => {
  const files = angularProject(
    singleProjectAngularJson("@angular/build:karma", { karmaConfig: "karma.conf.js" }),
    {
      "karma.conf.js": "module.exports = function (config) { config.set({ files: ['src/setup/*.js', { pattern: 'src/preload/**/*.js' }] }); };\n",
      "src/setup/init.js": "const helper = require('./helper');\nglobalThis.__init = helper;\n",
      "src/setup/helper.js": "module.exports = 1;\n",
      "src/preload/sub/extra.js": "globalThis.__extra = 1;\n",
    },
  );
  assertFullRun(await planForChange(files, "src/setup/init.js", "globalThis.__init = 2;\n"), "src/setup/init.js");
  assertFullRun(await planForChange(files, "src/setup/helper.js", "module.exports = 2;\n"), "src/setup/helper.js");
  assertFullRun(await planForChange(files, "src/preload/sub/extra.js", "globalThis.__extra = 2;\n"), "src/preload/sub/extra.js");

  const selective = await planForChange(files, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n");
  assert.equal(selective.mode, "SELECTIVE", selective.fallbackReasons.join("; "));
  assert.deepEqual([...selective.selectedTests], ["src/math.spec.ts"]);
});

test("multi-project workspace: globs in Karma files scope to that project's tests (#592)", async () => {
  const files = multiProjectWorkspace({
    "projects/app-a/karma.conf.js": "module.exports = function (c) { c.set({ files: ['src/setup/*.js'] }); };\n",
    "projects/app-a/src/setup/preload.js": "globalThis.__a = 1;\n",
  });
  const plan = await planForChange(files, "projects/app-a/src/setup/preload.js", "globalThis.__a = 2;\n");
  assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
  assert.deepEqual([...plan.selectedTests].sort(), ["projects/app-a/src/a.spec.ts", "projects/app-a/src/a2.spec.ts"]);
  assert.deepEqual([...plan.skippedTests].sort(), ["projects/app-b/src/b.spec.ts", "projects/app-c/src/c.spec.ts"]);
});

test("unmatched or escaping glob in Karma files plans FULL with a reason (#592)", async () => {
  for (const pattern of ["src/missing/*.js", "../outside/*.js"]) {
    const files = angularProject(
      singleProjectAngularJson("@angular/build:karma", { karmaConfig: "karma.conf.js" }),
      {
        "karma.conf.js": `module.exports = function (config) { config.set({ files: ['${pattern}'] }); };\n`,
      },
    );
    const plan = await planForChange(files, "src/math.ts", "export const add = (a: number, b: number) => b + a;\n");
    assertFullRun(plan, "karma.conf.js");
    assert.ok(plan.fallbackReasons.some((reason) => reason.includes(pattern)), plan.fallbackReasons.join("; "));
  }
});

test("adversarial polyfill specifier does not backtrack (#592)", () => {
  const pathological = `${"-/".repeat(50)}!`;
  const angularJson = JSON.stringify(singleProjectAngularJson("@angular/build:karma", { polyfills: [pathological] }));
  const result = runnerSetupFiles(["angular.json", "src/math.ts"], (path) => path === "angular.json" ? angularJson : undefined);
  assert.deepEqual(result.unreadable, ["angular.json"]);
  assert.ok(result.errors.some((error) => error.includes(pathological)), result.errors.join("; "));
});
