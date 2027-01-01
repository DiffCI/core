// SPDX-License-Identifier: MIT
// Issue #405: Vitest configs that import a workspace `defineConfig` helper, spread a sibling config or
// register Chromatic's plugin still read statically, and anything the reader cannot prove does not.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { discoverTestRunnerConfigs } from "../../src/repo/test-discovery.js";
import { workspaceModuleReader } from "../../src/repo/vitest-module-reader.js";

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const HELPER = `import * as vitest from 'vitest/config'
import {configDefaults} from 'vitest/config'
export function defineConfig(config) {
  return vitest.defineConfig({
    ...config,
    test: {
      ...config?.test,
      env: {LANG: 'en_US.UTF-8', ...config?.test?.env},
      alias: {...config?.test?.alias},
      typecheck: {
        ...config?.test?.typecheck,
        exclude: [...(configDefaults.typecheck?.exclude || []), '.tmp/**', ...(config?.test?.typecheck?.exclude || [])],
      },
      exclude: [...configDefaults.exclude, '.tmp/**', ...(config?.test?.exclude || [])],
    },
  })
}
`;
const MAIN = `import {defineConfig} from '@repo/test-config/vitest'
import viteReact from '@vitejs/plugin-react'
export const FUZZ_TESTS = '**/*.fuzz.test.*'
const URL_TESTS = typeof URLPattern === 'undefined' ? ['./src/a.test.ts'] : []
export default defineConfig({
  test: {
    environment: 'jsdom',
    exclude: ['**/*.browser.test.*', FUZZ_TESTS, ...URL_TESTS],
    typecheck: {enabled: true, ignoreSourceErrors: true},
  },
  plugins: [...viteReact({})],
})
`;
const FUZZ = `import baseConfig, {FUZZ_TESTS} from './vitest.config.mts'
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    include: [FUZZ_TESTS],
    exclude: baseConfig.test?.exclude?.filter((pattern: string) => pattern !== FUZZ_TESTS),
    typecheck: {...baseConfig.test?.typecheck, enabled: false},
  },
}
`;
const BROWSER = `import {chromaticPlugin} from '@chromatic-com/vitest/plugin'
import viteReact from '@vitejs/plugin-react'
import {playwright} from '@vitest/browser-playwright'
import {defineConfig} from 'vite'
const ALL = ['chromium', 'firefox']
const selected = process.env.BROWSER
const browsers = selected ? ALL.filter((name) => name === selected) : ALL
if (selected && browsers.length === 0) { throw new Error('bad browser') }
export default defineConfig({
  plugins: [viteReact({}), chromaticPlugin({reporter: false})],
  test: {
    name: 'browser',
    include: ['./src/**/*.browser.test.{ts,tsx}'],
    browser: {enabled: true, provider: playwright({}), instances: browsers.map((browser) => ({browser}))},
    deps: {optimizer: {client: {include: ['@chromatic-com/vitest']}}},
    typecheck: {enabled: true},
  },
})
`;

function workspace(files: Record<string, string>, helper = HELPER): { root: string; pkg: string } {
  const root = mkdtempSync(join(tmpdir(), "diffci-vitest-modules-"));
  write(root, "package.json", JSON.stringify({ name: "root", private: true }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n  - packages/@repo/*\n");
  write(root, "packages/@repo/test-config/package.json", JSON.stringify({ name: "@repo/test-config", exports: { "./vitest": "./vitest/index.mjs" } }));
  write(root, "packages/@repo/test-config/vitest/index.mjs", helper);
  write(root, "packages/pkg/package.json", JSON.stringify({ name: "pkg" }));
  for (const [name, source] of Object.entries(files)) write(root, `packages/pkg/${name}`, source);
  return { root, pkg: join(root, "packages/pkg") };
}

function discover(files: Record<string, string>, helper?: string) {
  const { root, pkg } = workspace(files, helper);
  try {
    const found = discoverTestRunnerConfigs(pkg, {}, { moduleReader: workspaceModuleReader });
    return Object.fromEntries(found.configs.map((config) => [config.file, config]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Vitest configs read through imports (#405)", () => {
  const files = { "vitest.config.mts": MAIN, "vitest.browser.config.mts": BROWSER, "vitest.fuzz.config.mts": FUZZ };

  it("reads Sanity's three package configs as authoritative", () => {
    const configs = discover(files);
    for (const name of Object.keys(files)) {
      assert.equal(configs[name]?.authoritative, true, name);
      assert.equal(configs[name]?.discoveryError, undefined, name);
    }
    assert.deepEqual(configs["vitest.fuzz.config.mts"]!.includes, ["**/*.fuzz.test.*"]);
    assert.ok(configs["vitest.config.mts"]!.excludeGlobs.includes("**/*.browser.test.*"));
    assert.deepEqual(configs["vitest.browser.config.mts"]!.includes.filter((glob) => glob.includes("browser")), ["./src/**/*.browser.test.{ts,tsx}"]);
  });

  it("adds Vitest's typecheck files where typecheck is enabled, and not where the sibling turns it off", () => {
    const configs = discover(files);
    assert.ok(configs["vitest.config.mts"]!.includes.some((glob) => glob.includes("-d.")));
    assert.ok(configs["vitest.browser.config.mts"]!.includes.some((glob) => glob.includes("-d.")));
    assert.ok(!configs["vitest.fuzz.config.mts"]!.includes.some((glob) => glob.includes("-d.")));
  });

  it("does not read the helper without a module reader", () => {
    const { root, pkg } = workspace({ "vitest.config.mts": MAIN });
    try {
      assert.equal(discoverTestRunnerConfigs(pkg).configs[0]!.authoritative, false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps a helper that sets include, adds plugins or reads other keys conservative", () => {
    for (const helper of [
      HELPER.replace("env:", "include: ['x/**/*.ts'], env:"),
      HELPER.replace("...config,", "...config, plugins: [],"),
      HELPER.replace("exclude: [...configDefaults.exclude, '.tmp/**', ...(config?.test?.exclude || [])],", "exclude: ['.tmp/**'],"),
      HELPER.replace("return vitest.defineConfig({", "return somethingElse({"),
    ]) {
      assert.equal(discover({ "vitest.config.mts": MAIN }, helper)["vitest.config.mts"]!.authoritative, false);
    }
  });

  it("keeps a sibling base conservative when it sets options the spread does not override", () => {
    const base = MAIN.replace("exclude: ['**/*.browser.test.*'", "include: ['src/**/*.test.ts'], exclude: ['**/*.browser.test.*'");
    const noInclude = FUZZ.replace("include: [FUZZ_TESTS],", "");
    assert.equal(discover({ "vitest.config.mts": base, "vitest.fuzz.config.mts": noInclude })["vitest.fuzz.config.mts"]!.authoritative, false);
    const projects = MAIN.replace("environment: 'jsdom',", "environment: 'jsdom', projects: ['a'],");
    assert.equal(discover({ "vitest.config.mts": projects, "vitest.fuzz.config.mts": FUZZ })["vitest.fuzz.config.mts"]!.authoritative, false);
  });

  it("keeps a plugin from a Vitest or Storybook module conservative, but not Chromatic's", () => {
    const storybook = BROWSER.replace("import {chromaticPlugin} from '@chromatic-com/vitest/plugin'", "import {chromaticPlugin} from '@storybook/addon-vitest/vitest-plugin'");
    assert.equal(discover({ "vitest.config.mts": BROWSER })["vitest.config.mts"]!.authoritative, true);
    assert.equal(discover({ "vitest.config.mts": storybook })["vitest.config.mts"]!.authoritative, false);
  });

  it("reads a config with the bare @workflow/vitest plugin, and marks that its setup loads the whole package (#610)", () => {
    const config = (plugins: string, head = "import { workflow } from '@workflow/vitest';") =>
      discover({ "vitest.integration.config.mjs": `${head}\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ plugins: ${plugins}, test: { include: ['**/*.integration.test.ts'] } });\n` })["vitest.integration.config.mjs"]!;
    const read = config("[workflow()]");
    assert.deepEqual([read.authoritative, read.loadsWholePackage, read.includes], [true, true, ["**/*.integration.test.ts"]]);
    for (const [plugins, head] of [
      ["[workflow({ cwd: '../other' })]"], ["[wrap(workflow())]"], ["[workflow(), workflow(options)]"], ["workflow()"],
      ["[run()]", "import { workflow as run } from '@workflow/vitest';"],
      ["[workflow(), other()]", "import { workflow } from '@workflow/vitest';\nimport { other } from 'some-vitest-plugin';"],
      ["[workflow()]", "import { workflow } from './vitest-workflow';"],
    ] as [string, string?][]) assert.equal(config(plugins, head).authoritative, false, `${plugins} ${head ?? ""}`);
  });

  it("keeps an unreadable typecheck block conservative", () => {
    const unreadable = BROWSER.replace("typecheck: {enabled: true},", "typecheck: typecheckOptions,");
    assert.equal(discover({ "vitest.config.mts": unreadable })["vitest.config.mts"]!.authoritative, false);
  });
});
