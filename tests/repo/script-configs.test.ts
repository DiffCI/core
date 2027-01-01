// SPDX-License-Identifier: MIT
/**
 * Jest configs DiffCI did not recognise by name: `jest.config.json`, and any file a script passes to
 * `jest --config`, such as NestJS's `test/jest-e2e.json`. The tests they name were not known to be tests,
 * so an affected one was left out of a SELECTIVE plan with no warning. `vitest --config` had the same gap, and
 * `test.dir`, which moves a Vitest include, was ignored.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { scriptConfigs } from "../../src/repo/script-configs.js";
import { runnerSetupFiles } from "../../src/repo/runner-setup-files.js";
import { discoverTestRunnerConfigs, testDiscoveryErrors } from "../../src/repo/test-discovery.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

const NEST = JSON.stringify({ moduleFileExtensions: ["js", "json", "ts"], rootDir: ".", testEnvironment: "node", testRegex: ".e2e-spec.ts$", setupFiles: ["<rootDir>/env.ts"], transform: { "^.+\\.(t|j)s$": "ts-jest" } });
const NEST_JEST = { moduleFileExtensions: ["js", "json", "ts"], rootDir: "src", testRegex: ".*\\.spec\\.ts$", transform: { "^.+\\.(t|j)s$": "ts-jest" } };

function withFiles<T>(files: Record<string, string>, run: (root: string, write: (path: string, content: string) => void) => T): T {
  const root = mkdtempSync(join(tmpdir(), "diffci-jest-script-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const clean = () => rmSync(root, { recursive: true, force: true });
  for (const [path, content] of Object.entries(files)) write(path, content);
  let result: T;
  try { result = run(root, write); } catch (error) { clean(); throw error; }
  if (result instanceof Promise) return result.finally(clean) as T;
  clean();
  return result;
}

function plan(scripts: Record<string, string>, files: Record<string, string>, jest?: object, changed = "src/a.ts", runner = "jest") {
  return withFiles({
    "package.json": JSON.stringify({ name: "x", private: true, scripts, devDependencies: { [runner]: runner === "jest" ? "30.5.2" : "5.1.2" }, ...(jest ? { jest } : {}) }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true }, include: ["src", "test"] }),
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
    "src/a.spec.ts": "import { a } from './a';\ntest('a', () => { expect(a).toBe(1); });\n",
    "src/b.spec.ts": "import { b } from './b';\ntest('b', () => { expect(b).toBe(1); });\n",
    ...files,
  }, async (root, write) => {
    initGitRepository(root, { autocrlf: "false" });
    const base = commitAll(root, "base");
    write(changed, changed.endsWith(".json") ? `${files[changed]}\n` : "export const a = 2;\n");
    return (await analyzeCheckout({ repoPath: root, base, head: commitAll(root, "change") })).plan;
  });
}

const importsA = "import { a } from '../src/a';\ntest('a', () => { expect(a).toBe(1); });\n";
const importsB = "import { b } from '../src/b';\ntest('b', () => { expect(b).toBe(1); });\n";

describe("plans with Jest configs only a script or a .json name shows", () => {
  const nestScripts = { test: "jest", "test:e2e": "jest --config ./test/jest-e2e.json" };
  const nestFiles = { "test/jest-e2e.json": NEST, "test/env.ts": "process.env.A = '1';\n", "test/app.e2e-spec.ts": importsA, "test/other.e2e-spec.ts": importsB };

  it("NestJS's template: selects the affected end-to-end test, run with its own config", async () => {
    const result = await plan(nestScripts, nestFiles, NEST_JEST);
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual([...result.selectedTests].sort(), ["src/a.spec.ts", "test/app.e2e-spec.ts"]);
  });

  it("a change to such a config, or to its setup file, runs everything", async () => {
    for (const changed of ["test/jest-e2e.json", "test/env.ts"]) {
      const result = await plan(nestScripts, nestFiles, NEST_JEST, changed);
      assert.equal(result.mode, "FULL", changed);
      assert.ok(result.fallbackReasons.some((reason) => reason.includes(changed)), result.fallbackReasons.join("; "));
    }
  });

  it("reads jest.config.json", async () => {
    const result = await plan({ test: "jest" }, { "jest.config.json": JSON.stringify({ testRegex: "Check\\.ts$" }), "test/ACheck.ts": importsA, "test/BCheck.ts": importsB });
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual([...result.selectedTests], ["test/ACheck.ts"]);
  });

  it("runs everything when a config a script names cannot be read", async () => {
    const result = await plan({ test: "jest", "test:it": "jest -c test/it.js" }, { "test/it.js": "module.exports = { ...require('../base'), testRegex: process.env.RE };\n" });
    assert.equal(result.mode, "FULL");
    assert.ok(result.fallbackReasons.some((reason) => reason.startsWith("test/it.js: ")), result.fallbackReasons.join("; "));
  });
});

describe("finding and reading them", () => {
  it("lists the configs scripts name", () => {
    const found = scriptConfigs({
      a: "cross-env CI=1 jest --runInBand --config ./test/e2e.json", b: "node --inspect node_modules/.bin/jest --config=test/e2e.json && echo done",
      c: "jest -c \"cfg/unit.ts\"", d: "jest && vitest --config vitest.x.ts", e: "jest --config $CFG", f: "jest --config '{\"testRegex\":\"x\"}'",
      g: "jest --config ../shared/jest.js", h: "tsc -c tsconfig.json; jest", i: "jest --config",
    }, "jest");
    assert.deepEqual([...found], [["test/e2e.json", ["a", "b"]], ["cfg/unit.ts", ["c"]]]);
  });

  const discover = (scripts: Record<string, string>, files: Record<string, string>) => withFiles(files, (root) => discoverTestRunnerConfigs(root, scripts).configs);

  it("resolves patterns against the config's own folder and rootDir", () => {
    const includes = (config: object) => discover({ t: "jest -c cfg/it.json" }, { "cfg/it.json": JSON.stringify(config) })[0]?.includes;
    assert.deepEqual(includes({ testMatch: ["<rootDir>/x/*.ts"] }), ["cfg/x/*.ts"]);
    assert.deepEqual(includes({ rootDir: "..", testMatch: ["<rootDir>/x/*.ts", "**/*.it.ts"] }), ["x/*.ts", "**/*.it.ts"]);
    assert.deepEqual(includes({ rootDir: "..", roots: ["<rootDir>/lib"], testRegex: "/it/.*\\.ts$" }), ["lib/**/*/it/**/*.ts", "lib/it/**/*.ts"]);
    assert.equal(includes({ setupFiles: ["./a.ts"] }), undefined, "names no tests");
  });

  it("does not read one file twice, or one that is missing", () => {
    const files = { "jest.config.js": "module.exports = { testMatch: ['a/*.ts'] }", "jest.it.config.js": "module.exports = { testMatch: ['b/*.ts'] }" };
    const configs = discover({ test: "jest --config jest.config.js", it: "jest --config ./jest.it.config.js", gone: "jest --config nowhere.js" }, files);
    assert.deepEqual(configs.map((config) => config.file), ["jest.config.js", "jest.it.config.js"]);
  });

  it("keeps the scripts and family of a script's config, and reports a change to it", () => {
    const configs = discover({ "test:e2e": "jest --config ./test/jest-e2e.json" }, { "test/jest-e2e.json": NEST });
    assert.deepEqual([configs[0]!.scripts, configs[0]!.family, configs[0]!.isDefault], [["test:e2e"], "e2e", false]);
    assert.equal(testDiscoveryErrors({ testRunnerConfigs: configs }, ["test/jest-e2e.json"]).length, 1);
  });

  it("finds setup files under package.json's rootDir and in a script's config", () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ scripts: { e2e: "jest --config test/jest-e2e.json" }, jest: { rootDir: "src", setupFiles: ["<rootDir>/setup.ts"] } }),
      "test/jest-e2e.json": NEST, "src/setup.ts": "", "test/env.ts": "",
    };
    assert.deepEqual([...runnerSetupFiles(Object.keys(files), (path) => files[path]).named], [["src/setup.ts", "package.json#jest"], ["test/jest-e2e.json", "package.json#scripts"], ["test/env.ts", "test/jest-e2e.json"]]);
  });
});

describe("Vitest configs only a script names", () => {
  const vitest = (text: string) => `import { test, expect } from "vitest";\n${text}`;
  const CONFIG = "export default { test: { include: ['test/**/*Check.ts'], setupFiles: ['./test/env.ts'] } };\n";
  const scripts = { test: "vitest run", "test:unit": "vitest run --config ./cfg/unit.mts" };
  const files = {
    "cfg/unit.mts": CONFIG, "test/env.ts": "process.env.A = '1';\n",
    "test/ACheck.ts": vitest(importsA), "test/BCheck.ts": vitest(importsB),
    "src/a.spec.ts": vitest("import { a } from './a';\ntest('a', () => { expect(a).toBe(1); });\n"),
    "src/b.spec.ts": vitest("import { b } from './b';\ntest('b', () => { expect(b).toBe(1); });\n"),
  };

  it("selects the affected tests of both suites", async () => {
    const result = await plan(scripts, files, undefined, "src/a.ts", "vitest");
    assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
    assert.deepEqual([...result.selectedTests].sort(), ["src/a.spec.ts", "test/ACheck.ts"]);
  });

  it("a change to the config, or to its setup file, runs everything", async () => {
    for (const changed of ["cfg/unit.mts", "test/env.ts"]) {
      const result = await plan(scripts, files, undefined, changed, "vitest");
      assert.equal(result.mode, "FULL", changed);
      assert.ok(result.fallbackReasons.some((reason) => reason.includes(changed)), result.fallbackReasons.join("; "));
    }
  });

  it("a change to a config the script's one extends runs everything", async () => {
    const extended = { ...files, "cfg/unit.mts": `import base from "./shared";\nexport default { ...base, test: { include: ['test/**/*Check.ts'] } };\n`, "cfg/shared.ts": "export default {};\n" };
    const result = await plan(scripts, extended, undefined, "cfg/shared.ts", "vitest");
    assert.equal(result.mode, "FULL");
    assert.ok(result.fallbackReasons.some((reason) => reason.includes("cfg/shared.ts")), result.fallbackReasons.join("; "));
  });

  const discover = (config: string, file = "cfg/unit.mts") => withFiles({ [file]: config }, (root) => discoverTestRunnerConfigs(root, file.startsWith("vitest.config") ? {} : { t: `vitest --config ${file}` }).configs[0]);

  it("reads include from the package's folder, not the config's", () => {
    assert.deepEqual(discover(CONFIG)!.includes, ["test/**/*Check.ts"]);
    assert.deepEqual(discover("export default { root: '.', test: { include: ['x/*.ts'] } }")!.includes, ["x/*.ts"]);
    for (const root of ["__dirname", "import.meta.dirname", "'..'"]) {
      assert.match(discover(`export default { root: ${root}, test: { include: ['x/*.ts'] } }`)!.discoveryError ?? "", /Unsupported vitest root/, root);
    }
    assert.match(discover("export default { test: { include: [`${process.env.X}/*.ts`] } }")!.discoveryError ?? "", /^Vitest test\.include is not/);
    assert.equal(discover("export default { test: { testTimeout: 5, coverage: { include: ['src/**'] } } }"), undefined, "names no tests");
  });

  // LobeHub (2027-01-01, CLI 0.3.109): one such config, run only by `stylex:verify:test`, made 40 of 40 commits FULL.
  it("accepts a root that climbs back to the package from the config's folder", () => {
    const imports = "import { fileURLToPath } from 'node:url'; import path, { dirname, resolve } from 'node:path';";
    const root = (expression: string, file = "scripts/a/b/vitest.config.ts", before = "") =>
      discover(`${imports} ${before} export default { root: ${expression}, test: { include: ['scripts/a/b/**/*.test.ts'] } }`, file)!;
    for (const expression of [
      "fileURLToPath(new URL('../../../', import.meta.url))", "fileURLToPath(new URL('../../..', import.meta.url))",
      "resolve(__dirname, '../../..')", "resolve(import.meta.dirname, '..', '../..')", "path.resolve(dirname(fileURLToPath(import.meta.url)), '../../../')",
    ]) {
      const config = discover(`${imports} export default { root: ${expression}, test: { include: ['scripts/a/b/**/*.test.ts'] } }`, "scripts/a/b/vitest.config.ts")!;
      assert.deepEqual([config.discoveryError, config.includes, config.authoritative], [undefined, ["scripts/a/b/**/*.test.ts"], true], expression);
    }
    assert.equal(root("repo", undefined, "const repo = fileURLToPath(new URL('../../../', import.meta.url));").discoveryError, undefined);
    for (const expression of [
      // One folder short, one too far, and into a sibling.
      "fileURLToPath(new URL('../../', import.meta.url))", "resolve(__dirname, '../../../..')", "resolve(__dirname, '../../../src')",
      // The file itself, another base, a path relative to where Vitest starts, an argument only known at run time.
      "fileURLToPath(new URL('', import.meta.url))", "fileURLToPath(new URL('../../../', base))", "resolve('.', '../../..')", "resolve(__dirname, process.env.UP)",
    ]) assert.match(root(expression).discoveryError ?? "", /^Unsupported vitest root/, expression);
    // The same expression in a config at the package root leaves the package.
    assert.match(root("fileURLToPath(new URL('../', import.meta.url))", "vitest.config.ts").discoveryError ?? "", /^Unsupported vitest root/);
  });

  it("narrows beside such a config and still selects its own tests", async () => {
    const files = {
      "vitest.config.ts": "export default { test: { include: ['src/**/*.spec.ts'] } };\n",
      "test/tools/vitest.config.ts": "import { fileURLToPath } from 'node:url';\nexport default { root: fileURLToPath(new URL('../../', import.meta.url)), test: { include: ['test/tools/**/*.check.ts'] } };\n",
      "test/tools/a.check.ts": vitest(importsA.replace("../src", "../../src")), "test/tools/b.check.ts": vitest(importsB.replace("../src", "../../src")),
      "src/a.spec.ts": vitest("import { a } from './a';\ntest('a', () => { expect(a).toBe(1); });\n"),
      "src/b.spec.ts": vitest("import { b } from './b';\ntest('b', () => { expect(b).toBe(1); });\n"),
    };
    const result = await plan({ test: "vitest run", "test:tools": "vitest run --config test/tools/vitest.config.ts" }, files, undefined, "src/a.ts", "vitest");
    assert.deepEqual([result.mode, [...result.selectedTests].sort()], ["SELECTIVE", ["src/a.spec.ts", "test/tools/a.check.ts"]], result.fallbackReasons.join("; "));
  });

  it("applies a literal test.dir to include and exclude", () => {
    for (const file of ["vitest.config.ts", "unit.mts"]) {
      const config = discover("export default { test: { dir: './tests/', include: ['unit/**/*.ts'], exclude: ['unit/fixtures/**'] } }", file)!;
      assert.deepEqual([config.includes, config.excludeGlobs, config.discoveryError], [["tests/unit/**/*.ts"], ["tests/unit/fixtures/**"], undefined]);
      assert.match(discover("export default { test: { dir: process.env.DIR, include: ['unit/**/*.ts'] } }", file)!.discoveryError ?? "", /^Vitest test\.include is not/);
      const callback = discover("import { defineConfig } from 'vitest/config'; export default defineConfig(() => ({ test: { dir: 'tests', include: ['unit/*.ts'] } }))", file)!;
      assert.ok(callback.includes.includes("tests/unit/*.ts"), callback.includes.join(" "));
    }
  });
});
