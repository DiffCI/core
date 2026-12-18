// SPDX-License-Identifier: MIT
/**
 * Jest `rootDir` and path `projects` (#480).
 *
 * gaia-x gx-compliance keeps its suites in two configs at the repository root and reaches them from
 * `jest.config.js` through `rootDir: 'src'` and `projects: ['<rootDir>/../jest-unit.config.js', ...]`.
 * Every commit planned FULL on "Unsupported jest rootDir". The literal rootDir and the project files are
 * now read, so a source change selects its tests; a change to a project's setup file or to a project file
 * itself still runs everything, and every shape that is not fully understood keeps a precise blocker.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { analyzeCheckout } from "../../src/analyze.js";
import { runnerSetupFiles } from "../../src/repo/runner-setup-files.js";
import { discoverTestRunnerConfigs, testDiscoveryErrors } from "../../src/repo/test-discovery.js";

const ROOT_CONFIG = `module.exports = {
  projects: ['<rootDir>/../jest-unit.config.js', '<rootDir>/../jest-integration.config.js'],
  rootDir: 'src',
  maxWorkers: '50%',
  testTimeout: 80000
}
`;
const UNIT_CONFIG = String.raw`module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  setupFiles: ['<rootDir>/tests/setTestEnvVars.js'],
  transform: { '^.+\\.(t|j)s$': 'ts-jest' },
  collectCoverageFrom: ['**/*.(t|j)s'],
  coverageDirectory: '../coverage',
  testEnvironment: 'node'
}
`;
const INTEGRATION_CONFIG = String.raw`module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: 'src',
  testRegex: '.*\\.spec-integration\\.ts$',
  testEnvironment: '<rootDir>/tests/mongo-environment.js',
  globalTeardown: '<rootDir>/tests/teardown.js',
  transform: { '^.+\\.(t|j)s$': 'ts-jest' }
}
`;

function gxFiles(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "gx-fixture", private: true, scripts: { test: "cross-env NODE_ENV=test jest" }, devDependencies: { jest: "29.7.0", "ts-jest": "29.0.0" } }),
    "jest.config.js": ROOT_CONFIG,
    "jest-unit.config.js": UNIT_CONFIG,
    "jest-integration.config.js": INTEGRATION_CONFIG,
    "src/tests/setTestEnvVars.js": "process.env.A = '1';\n",
    "src/tests/mongo-environment.js": "module.exports = class {};\n",
    "src/tests/teardown.js": "module.exports = async () => {};\n",
    "src/math.ts": "export const add = (a: number, b: number) => a + b;\n",
    "src/math.spec.ts": "import { add } from './math';\ntest('add', () => expect(add(1, 2)).toBe(3));\n",
    "src/text.ts": "export const shout = (s: string) => s.toUpperCase();\n",
    "src/text.spec.ts": "import { shout } from './text';\ntest('shout', () => expect(shout('a')).toBe('A'));\n",
    "src/text.spec-integration.ts": "import { shout } from './text';\ntest('shout db', () => expect(shout('b')).toBe('B'));\n",
    ...overrides,
  };
}

function writeAll(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function discover(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "diffci-jest-rootdir-"));
  try {
    writeAll(root, files);
    return discoverTestRunnerConfigs(root, JSON.parse(files["package.json"] ?? "{}").scripts ?? {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function planForChange(files: Record<string, string>, changedPath: string, changedContent: string) {
  const root = mkdtempSync(join(tmpdir(), "diffci-jest-rootdir-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init"); git("config", "user.name", "Core Test"); git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false"); git("config", "core.autocrlf", "false");
    writeAll(root, files);
    git("add", "."); git("commit", "-m", "base"); const base = git("rev-parse", "HEAD");
    writeAll(root, { [changedPath]: changedContent });
    git("add", "."); git("commit", "-m", "change"); const head = git("rev-parse", "HEAD");
    return (await analyzeCheckout({ repoPath: root, base, head })).plan;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const ALL_TESTS = ["src/math.spec.ts", "src/text.spec-integration.ts", "src/text.spec.ts"];

describe("Jest rootDir with path projects (#480)", () => {
  it("reads gx-compliance's layout as the union of the projects' rebased patterns", () => {
    const discovery = discover(gxFiles());
    const [config] = discovery.configs;
    assert.equal(discovery.configs.length, 1);
    assert.equal(config!.discoveryError, undefined);
    assert.equal(config!.authoritative, true);
    assert.deepEqual(config!.includes, ["src/**/*.spec.ts", "src/**/*.spec-integration.ts"]);
    assert.deepEqual(config!.inputs, ["jest-unit.config.js", "jest-integration.config.js"]);
    assert.deepEqual(config!.roots, []);
    assert.deepEqual(config!.ignoreRegexSources, []);
    assert.equal(discovery.replacedDefaults, true);
    assert.deepEqual(discovery.patterns, ["src/**/*.spec.ts", "src/**/*.spec-integration.ts"]);
  });

  it("a change to a project config file is a discovery change", () => {
    const discovery = discover(gxFiles());
    const profile = { testRunnerConfigs: discovery.configs };
    assert.deepEqual(testDiscoveryErrors(profile, ["src/math.ts"]), []);
    assert.deepEqual(testDiscoveryErrors(profile, ["jest-unit.config.js"]), ["jest.config.js: Jest project configuration jest-unit.config.js changed; full validation required"]);
  });

  it("names the projects' setup files under their rootDir", () => {
    const files = gxFiles();
    const setup = runnerSetupFiles(Object.keys(files), (path) => files[path]);
    assert.equal(setup.named.get("src/tests/setTestEnvVars.js"), "jest-unit.config.js");
    assert.equal(setup.named.get("src/tests/mongo-environment.js"), "jest-integration.config.js");
    assert.equal(setup.named.get("src/tests/teardown.js"), "jest-integration.config.js");
    assert.deepEqual(setup.unreadable, []);
  });

  it("a source change selects only the tests that reach it", async () => {
    const plan = await planForChange(gxFiles(), "src/math.ts", "export const add = (a: number, b: number) => b + a;\n");
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests].sort(), ["src/math.spec.ts"]);
  });

  it("a change reaching both projects selects the unit and the integration test", async () => {
    const plan = await planForChange(gxFiles(), "src/text.ts", "export const shout = (s: string) => s.toUpperCase() + '';\n");
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests].sort(), ["src/text.spec-integration.ts", "src/text.spec.ts"]);
  });

  for (const changed of ["src/tests/setTestEnvVars.js", "src/tests/teardown.js"]) {
    it(`a change to the project setup file ${changed} runs every test`, async () => {
      const plan = await planForChange(gxFiles(), changed, "// changed\n");
      assert.equal(plan.mode, "FULL");
      assert.deepEqual([...plan.selectedTests].sort(), ALL_TESTS);
      assert.ok(plan.fallbackReasons.some((reason) => reason.includes(changed)), plan.fallbackReasons.join("; "));
    });
  }

  it("a change to a project config file runs every test", async () => {
    const plan = await planForChange(gxFiles(), "jest-unit.config.js", UNIT_CONFIG.replace("testEnvironment: 'node'", "testEnvironment: 'node', bail: true"));
    assert.equal(plan.mode, "FULL");
    assert.ok(plan.fallbackReasons.some((reason) => reason.includes("jest-unit.config.js")), plan.fallbackReasons.join("; "));
  });
});

describe("Jest literal rootDir without projects (#480)", () => {
  const jestOnly = (config: string, extra: Record<string, string> = {}) => ({
    "package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "jest" }, devDependencies: { jest: "29.7.0" } }),
    "jest.config.js": config,
    ...extra,
  });

  it("rebases <rootDir>/ and **/ testMatch globs, and roots, against rootDir", () => {
    assert.deepEqual(discover(jestOnly(`module.exports = { rootDir: 'app', testMatch: ['<rootDir>/tests/**/*.test.js'] };`)).configs[0]!.includes, ["app/tests/**/*.test.js"]);
    assert.deepEqual(discover(jestOnly(`module.exports = { rootDir: './app/', testMatch: ['**/*.test.js'] };`)).configs[0]!.includes, ["app/**/*.test.js"]);
    assert.deepEqual(discover(jestOnly(`module.exports = { rootDir: 'app', roots: ['<rootDir>/a', 'b'], testMatch: ['**/*.test.js', '!**/skip/**'] };`)).configs[0]!.includes, ["app/a/**/*.test.js", "app/b/**/*.test.js"]);
    // No testMatch or testRegex: Jest's documented defaults, under rootDir.
    const defaults = discover(jestOnly(`module.exports = { rootDir: 'app', preset: 'ts-jest' };`)).configs[0]!;
    assert.equal(defaults.discoveryError, undefined);
    assert.deepEqual(defaults.includes, ["app/**/__tests__/**/*.?([mc])[jt]s?(x)", "app/**/?(*.)+(spec|test).?([mc])[jt]s?(x)"]);
  });

  it("a test the rebased universe holds is selected", async () => {
    const files = {
      ...jestOnly(`module.exports = { rootDir: 'app', testMatch: ['<rootDir>/tests/**/*.test.js'] };`),
      "src/value.js": "export const value = 1;\n",
      "tests/other.test.js": "export const unrelated = true;\n",
      "app/tests/affected.test.js": "import { value } from '../../src/value.js'; export const checked = value;\n",
    };
    const plan = await planForChange(files, "src/value.js", "export const value = 2;\n");
    assert.equal(plan.mode, "SELECTIVE", plan.fallbackReasons.join("; "));
    assert.deepEqual([...plan.selectedTests], ["app/tests/affected.test.js"]);
  });
});

describe("Jest rootDir shapes that keep the full fallback (#480)", () => {
  const cases: Array<[string, Record<string, string>, RegExp]> = [
    ["a testRegex that is not a filename suffix", gxFiles({ "jest-unit.config.js": String.raw`module.exports = { rootDir: 'src', testRegex: '(/__tests__/.*|(\\.|/)(test|spec))\\.[jt]sx?$' };` }), /testRegex/],
    ["a project path without <rootDir>", gxFiles({ "jest.config.js": `module.exports = { projects: ['./jest-unit.config.js'], rootDir: 'src' };` }), /project \.\/jest-unit\.config\.js/],
    ["a glob project", gxFiles({ "jest.config.js": `module.exports = { projects: ['<rootDir>/../jest-*.config.js'], rootDir: 'src' };` }), /project/],
    ["a missing project file", gxFiles({ "jest.config.js": `module.exports = { projects: ['<rootDir>/../jest-e2e.config.js'], rootDir: 'src' };` }), /could not be read|not a file/],
    ["a computed project list", gxFiles({ "jest.config.js": `const p = require('./projects'); module.exports = { projects: p, rootDir: 'src' };` }), /projects/],
    ["a project with a computed rootDir", gxFiles({ "jest-unit.config.js": `module.exports = { rootDir: process.env.ROOT, testRegex: '.*\\\\.spec\\\\.ts$' };` }), /rootDir is not a literal/],
    ["a rootDir that leaves the repository", { "package.json": "{}", "jest.config.js": `module.exports = { rootDir: '..', testMatch: ['**/*.test.js'] };` }, /rootDir is not a literal/],
    ["an unknown preset", gxFiles({ "jest-unit.config.js": `module.exports = { rootDir: 'src', preset: '@shelf/jest-mongodb' };` }), /preset/],
    ["a spread into the project", gxFiles({ "jest-unit.config.js": `const base = require('./base'); module.exports = { ...base, rootDir: 'src' };` }), /static configuration object/],
    ["a write to the root config", gxFiles({ "jest.config.js": `${ROOT_CONFIG}\nmodule.exports.roots = ['<rootDir>/x'];\n` }), /roots outside/],
    ["testMatch beside projects", gxFiles({ "jest.config.js": `module.exports = { projects: ['<rootDir>/../jest-unit.config.js'], rootDir: 'src', testMatch: ['**/*.ts'] };` }), /testMatch beside projects/],
    ["a relative testMatch", { "package.json": "{}", "jest.config.js": `module.exports = { rootDir: 'app', testMatch: ['tests/**/*.test.js'] };` }, /neither <rootDir>\/ nor \*\*\//],
  ];
  for (const [name, files, reason] of cases) {
    it(name, () => {
      const [config] = discover(files).configs;
      assert.ok(config!.discoveryError?.startsWith("Unsupported jest rootDir; "), config!.discoveryError);
      assert.match(config!.discoveryError!, reason);
      assert.equal(config!.authoritative, false);
    });
  }
});
