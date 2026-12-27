// SPDX-License-Identifier: MIT
/**
 * Jest `testRegex`, and Jest settings kept in package.json.
 *
 * Neither was read: a suite named `ATest.ts` through either one was not known to be tests, so a change
 * planned SELECTIVE without them, at COMPLETE confidence and with no warning.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { jestTestRegexGlobs } from "../../src/repo/jest-test-regex.js";
import { createTestFileMatcher, discoverTestRunnerConfigs } from "../../src/repo/test-discovery.js";
import { commitAll, initGitRepository } from "../git-fixture.js";

const PATHS = [
  "test.ts", "a.test.ts", "tests.js", "src/a.ts", "src/a.test.ts", "src/a.test.tsx", "src/a.spec.js", "src/ATest.ts", "src/test.ts", "src/test/a.ts",
  "src/__tests__/a.ts", "__tests__/deep/b.jsx", "tests/unit/ATest.ts", "tests/unit/x/BTest.ts", "tests/helper.ts", "test/a.js", "e2e/login.e2e-spec.ts",
  "packages/api/test/a.it.ts", "src/latest.ts", "src/a.test.ts.snap", "src/a+b.test.ts", "src/[id].test.ts", "src/contest/x.ts", "a/b/c/d.test.mjs",
];

describe("jestTestRegexGlobs", () => {
  /** [regex, whether the globs match exactly what Jest matches] */
  const regexes: Array<[string, boolean]> = [
    [".*\\.spec\\.ts$", true],
    [".e2e-spec.ts$", true],
    ["(/__tests__/.*|(\\.|/)(test|spec))\\.(jsx?|tsx?)$", true],
    ["(/__tests__/.*|(\\.|/)(test|spec))\\.[jt]sx?$", true],
    ["tests/unit/.*Test\\.ts$", true],
    ["/tests/.*\\.(ts|js)$", true],
    ["^.+\\.test\\.tsx?$", true],
    ["\\.test\\.ts", true],
    ["test", true],
    [".test.ts$", true],
    ["(^|/)test\\.ts$", true],
    ["(?:Test|\\.test)\\.[tj]s$", true],
    ["(\\.test\\.ts$|/__tests__/)", true],
    ["src/.*\\.test\\.ts$", true],
    ["^(?!.*e2e).*\\.test\\.ts$", false],
    ["/(src|test)/[^/]+\\.ts$", false],
    ["[A-Z]\\w*Test\\.ts$", false],
    ["(foo)?/a\\.test\\.[a-z]{2,3}$", false],
  ];
  for (const directory of ["/app/", "/app/packages/api/", "/test/", "/tests/unit/"]) {
    it(`matches at least what Jest matches under ${directory}`, () => {
      for (const [regex, exact] of regexes) {
        const globs = jestTestRegexGlobs(regex, directory);
        assert.ok(globs, regex);
        const matches = createTestFileMatcher(globs);
        for (const path of PATHS) {
          const jest = new RegExp(regex).test(`${directory}${path}`);
          if (jest) assert.ok(matches(path), `${regex} must cover ${path} (${globs.join(" ")})`);
          else if (exact) assert.equal(matches(path), false, `${regex} must not take in ${path} (${globs.join(" ")})`);
        }
      }
    });
  }

  it("refuses what it cannot bound", () => {
    for (const regex of ["(a)\\1\\.ts$", "^/home/ci/app/.*\\.ts$", "\\u0061\\.ts$", "(", "^src/.*\\.ts$", "[ab][ab][ab][ab][ab][ab][ab][ab][ab][ab]\\.ts$"]) {
      assert.equal(jestTestRegexGlobs(regex, "/app/"), undefined, regex);
    }
  });
});

const AFFECTED = ["tests/unit/ATest.ts", "tests/unit/named.test.ts"];

async function plan(manifest: object, files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "diffci-jest-regex-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  try {
    initGitRepository(root, { autocrlf: "false" });
    write("package.json", JSON.stringify({ name: "x", private: true, scripts: { test: "jest" }, devDependencies: { jest: "30.5.2" }, ...manifest }));
    write("tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", strict: true }, include: ["src", "tests"] }));
    for (const [path, content] of Object.entries(files)) write(path, content);
    write("src/a.ts", "export const a = 1;\n");
    write("src/b.ts", "export const b = 1;\n");
    write("tests/unit/ATest.ts", "import { a } from '../../src/a';\ntest('a', () => { expect(a).toBe(1); });\n");
    write("tests/unit/named.test.ts", "import { a } from '../../src/a';\ntest('n', () => { expect(a).toBe(1); });\n");
    write("tests/unit/BTest.ts", "import { b } from '../../src/b';\ntest('b', () => { expect(b).toBe(1); });\n");
    const base = commitAll(root, "base");
    write("src/a.ts", "export const a = 2;\n");
    return (await analyzeCheckout({ repoPath: root, base, head: commitAll(root, "change") })).plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("plans for suites named by testRegex or package.json", () => {
  const regex = "tests/unit/.*[Tt]est\\.ts$";
  const readable: Array<[string, object, Record<string, string>?]> = [
    ["testRegex in jest.config.js", {}, { "jest.config.js": `module.exports = { testRegex: ${JSON.stringify(regex)} };\n` }],
    ["testRegex in package.json", { jest: { testRegex: regex } }],
    ["testMatch in package.json", { jest: { testMatch: ["<rootDir>/tests/unit/**/*.ts"] } }],
  ];
  for (const [label, manifest, files] of readable) {
    it(`${label}: selects every affected test and only those`, async () => {
      const result = await plan(manifest, files);
      assert.equal(result.mode, "SELECTIVE", result.fallbackReasons.join("; "));
      assert.deepEqual([...result.selectedTests].sort(), AFFECTED);
    });
  }

  it("runs everything and says why when a testRegex cannot be read", async () => {
    const result = await plan({ jest: { testRegex: "(a|b)\\1Test\\.ts$" } });
    assert.equal(result.mode, "FULL");
    assert.ok(result.fallbackReasons.some((reason) => reason === "package.json: Jest testRegex is not a pattern DiffCI can read; full validation required"), result.fallbackReasons.join("; "));
  });
});

function discover(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-jest-regex-"));
  try {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
    return discoverTestRunnerConfigs(root, { test: "jest" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const manifest = (jest: unknown) => JSON.stringify({ name: "x", jest });

describe("reading Jest settings", () => {
  it("reads every static way to write testRegex and refuses the rest", () => {
    const error = (source: string) => discover({ "jest.config.js": source }).configs[0]!.discoveryError;
    for (const source of [
      "module.exports = { testRegex: ['a\\\\.it\\\\.ts$', 'b\\\\.it\\\\.ts$'] }",
      "const testRegex = 'x\\\\.ts$'; module.exports = { testRegex }",
      "const all = ['x\\\\.ts$']; module.exports = { testRegex: all }",
      "module.exports = { 'testRegex': 'x\\\\.ts$' }",
      "module.exports = { testRegex: [] }",
    ]) assert.equal(error(source), undefined, source);
    for (const source of [
      "module.exports = { testRegex: process.env.RE }",
      "module.exports = { testRegex: ['x\\\\.ts$', ...more] }",
      "module.exports = { testRegex: '<rootDir>/x\\\\.ts$' }",
      "const c = {}; c.testRegex = 'x'; module.exports = c",
    ]) assert.match(error(source) ?? "", /^Jest testRegex is not a pattern/, source);
  });

  it("models NestJS's default package.json, whose rootDir is src", () => {
    const { configs, patterns } = discover({ "package.json": manifest({ moduleFileExtensions: ["js", "json", "ts"], rootDir: "src", testRegex: ".*\\.spec\\.ts$", transform: { "^.+\\.(t|j)s$": "ts-jest" }, testEnvironment: "node" }) });
    assert.equal(configs[0]!.discoveryError, undefined);
    assert.equal(configs[0]!.file, "package.json");
    assert.equal(configs[0]!.family, undefined);
    assert.deepEqual(configs[0]!.scripts, ["test"]);
    assert.deepEqual(patterns, ["src/**/*.spec.ts"]);
  });

  it("reads inline projects, and leaves out settings that name no tests", () => {
    const { configs } = discover({ "package.json": manifest({ projects: [{ displayName: "unit", testMatch: ["<rootDir>/unit/**/*.ts"] }, { "display-name": "it", testRegex: "/it/.*\\.ts$" }] }) });
    assert.equal(configs[0]!.discoveryError, undefined);
    assert.ok(configs[0]!.includes.includes("unit/**/*.ts") && configs[0]!.includes.includes("it/**/*.ts"), configs[0]!.includes.join(" "));
    assert.deepEqual(discover({ "package.json": manifest({ preset: "ts-jest", setupFiles: ["./a.ts"] }) }).configs, []);
    assert.deepEqual(discover({ "package.json": manifest(undefined) }).configs, []);
    assert.deepEqual(discover({ "package.json": "{" }).configs, []);
  });

  it("prefers a default Jest config file, which Jest reads instead", () => {
    const { configs } = discover({ "package.json": manifest({ testMatch: ["old/**/*.ts"] }), "jest.config.js": "module.exports = { testMatch: ['new/**/*.ts'] }" });
    assert.deepEqual(configs.map((config) => config.file), ["jest.config.js"]);
  });
});
