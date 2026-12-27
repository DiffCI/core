// SPDX-License-Identifier: MIT
/**
 * Test globs built from a constant, and globs that cannot be read at all.
 *
 * Expensify/App keeps its suite in `tests/unit/**\/*.${testFileExtension}`, where most files carry no
 * `.test.` in their name. The template was not read, the conventional `.test.`/`.spec.` globs stood in for
 * it, and about 2,850 of 3,300 test files were not known to be tests: a change planned SELECTIVE without
 * the tests it broke, at COMPLETE confidence and with no warning.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { discoverTestRunnerConfigs } from "../../src/repo/test-discovery.js";
import { extractTestPatterns } from "../../src/repo/runner-universe.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

type Runner = "jest" | "vitest";

async function plan(runner: Runner, config: string) {
  const root = mkdtempSync(join(tmpdir(), "diffci-computed-globs-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const imports = runner === "vitest" ? "import { test, expect } from 'vitest';\n" : "";
  try {
    initGitRepository(root, { autocrlf: "false" });
    write("package.json", JSON.stringify({ name: "x", private: true, scripts: { test: runner === "jest" ? "jest" : "vitest run" }, devDependencies: { [runner]: runner === "jest" ? "30.5.2" : "4.0.0" } }));
    write("tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true }, include: ["src", "tests"] }));
    write(`${runner}.config.ts`, config);
    write("src/a.ts", "export const a = 1;\n");
    write("src/b.ts", "export const b = 1;\n");
    write("tests/unit/ATest.ts", `${imports}import { a } from '../../src/a';\ntest('a', () => { expect(a).toBe(1); });\n`);
    write("tests/unit/named.test.ts", `${imports}import { a } from '../../src/a';\ntest('n', () => { expect(a).toBe(1); });\n`);
    write("tests/unit/BTest.ts", `${imports}import { b } from '../../src/b';\ntest('b', () => { expect(b).toBe(1); });\n`);
    const base = commitAll(root, "base");
    write("src/a.ts", "export const a = 2;\n");
    return (await analyzeCheckout({ repoPath: root, base, head: commitAll(root, "change") })).plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function discover(file: string, config: string) {
  const root = mkdtempSync(join(tmpdir(), "diffci-computed-globs-"));
  try {
    writeFileSync(join(root, file), config);
    return discoverTestRunnerConfigs(root).configs[0]!;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const AFFECTED = ["tests/unit/ATest.ts", "tests/unit/named.test.ts"];
const UNREAD = /is not a list of literal globs; full validation required/;

describe("test globs built from a constant", () => {
  const readable: Array<[string, Runner, string]> = [
    ["Expensify's Jest testMatch", "jest", "const ext = 'ts?(x)';\nexport default { testMatch: [`<rootDir>/tests/unit/**/*.${ext}`, `<rootDir>/?(*.)+(spec|test).${ext}`] };\n"],
    ["a Vitest include", "vitest", "import { defineConfig } from 'vitest/config';\nconst ext = 'ts';\nexport default defineConfig({ test: { include: [`tests/unit/**/*.${ext}`] } });\n"],
    ["a Vitest include inside a config DiffCI cannot read whole", "vitest", "import { defineConfig } from 'vitest/config';\nconst ext = 'ts';\nexport default defineConfig(() => ({ test: { include: [`tests/unit/**/*.${ext}`] } }));\n"],
  ];
  for (const [label, runner, config] of readable) {
    it(`${label}: selects every affected test and only those`, async () => {
      const result = await plan(runner, config);
      assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
      assert.deepEqual([...result.selectedTests].sort(), AFFECTED);
    });
  }

  const unreadable: Array<[string, Runner, string]> = [
    ["a Jest testMatch from the environment", "jest", "const ext = process.env.EXT;\nexport default { testMatch: [`<rootDir>/tests/unit/**/*.${ext}`] };\n"],
    ["a Vitest include from the environment", "vitest", "import { defineConfig } from 'vitest/config';\nconst ext = process.env.EXT;\nexport default defineConfig({ test: { include: [`tests/unit/**/*.${ext}`] } });\n"],
  ];
  for (const [label, runner, config] of unreadable) {
    it(`${label}: runs everything and says why`, async () => {
      const result = await plan(runner, config);
      assert.equal(result.mode, "FULL");
      assert.ok(result.fallbackReasons.some((reason) => UNREAD.test(reason)), result.fallbackReasons.join("; "));
    });
  }

  it("resolves only constants nothing else in the file can stand for", () => {
    const globs = (source: string) => { const read = extractTestPatterns(source); return [read.includes, read.complete]; };
    assert.deepEqual(globs("const a = 'x'; const b = 'ts'; module.exports = { testMatch: [`${a}/**/*.${ b }`] }"), [["x/**/*.ts"], true]);
    assert.deepEqual(globs("const e = 'ts'; module.exports = (e) => ({ testMatch: [`x/*.${e}`] })"), [[], false]);
    assert.deepEqual(globs("let e = 'ts'; module.exports = { testMatch: [`x/*.${e}`] }"), [[], false]);
    assert.deepEqual(globs("const e = 'ts'; module.exports = { testMatch: [`x/*.${e.trim()}`] }"), [[], false]);
    assert.deepEqual(globs("const e = 'ts'; module.exports = { testMatch: [`x/*.${e + `}`}`] }"), [[], false]);
  });

  it("blocks every other way of setting testMatch that it does not read", () => {
    for (const source of [
      "module.exports = { 'testMatch': ['x/*.ts'] }",
      "const testMatch = ['x/*.ts']; module.exports = { testMatch }",
      "module.exports = { testMatch: ['x/*.ts'].concat(more) }",
      "module.exports = { testMatch: process.env.CI ? ['x/*.ts'] : ['y/*.ts'] }",
      "const config = {}; config.testMatch = ['x/*.ts']; module.exports = config",
      "module.exports = { testMatch: ['x/*.ts', ...more] }",
    ]) assert.match(discover("jest.config.js", source).discoveryError ?? "", UNREAD, source);
  });

  it("leaves readable configs and configs without globs alone", () => {
    for (const source of ["module.exports = {}", "module.exports = { testMatch: ['x/*.ts'] }", "const globs = ['x/*.ts']; module.exports = { testMatch: globs }", "// testMatch: [...more]\nmodule.exports = {}"]) {
      assert.equal(discover("jest.config.js", source).discoveryError, undefined, source);
    }
    for (const source of [
      "export default { plugins: [react()], test: { coverage: { include: [`src/${x}`] } } }",
      "import { configDefaults, defineConfig } from 'vitest/config'; export default defineConfig(() => ({ test: { include: [...configDefaults.include, 'x/*.ts'] } }))",
    ]) assert.equal(discover("vitest.config.ts", source).discoveryError, undefined, source);
  });
});
